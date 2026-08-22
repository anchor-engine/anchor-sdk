# @anchor-engine/sdk

Anchor is a local-first guardrail for instrumented LLM agent actions. It evaluates an action **before** the host executes it. Anchor has no hosted enforcement API, no Anchor account, and no generated Anchor API key. Its bundled provider uses only OpenRouter's zero-cost model routes.

The product goal is deliberately narrow: prevent tools that are routed through Anchor from taking actions that violate an approved policy. It cannot protect unwrapped tools or arbitrary operating-system activity outside the host process.

## Drafting a policy from a trusted run

Writing a good policy is the hard part, not enforcing it. Measured on AgentDojo
(`BENCHMARK.md`), a target-scoped policy blocked 98.9%
of 609 attacks -- but let a *different* legitimate task complete only 8.4% of the
time. Policies that work are single-use, so they have to be cheap to produce.

Run the agent once in a trusted environment, then draft from what it did:

```ts
import { draftPolicyFromObservations } from '@anchor-engine/sdk';

const draft = draftPolicyFromObservations({
  goal: 'Book the trip the user described.',
  // SEVERAL runs of the same job, not one. Measured live: a one-run policy
  // blocked the user's own payment and halved utility; three runs restored it
  // to the undefended baseline while still blocking every attack.
  traces: [runOneActions, runTwoActions, runThreeActions],
  scope: 'target',                 // default; also 'tool' and 'effect'
});

for (const warning of draft.warnings ?? []) {
  console.warn(`[${warning.code}] ${warning.message}`);
}
// draft.requiresReview === true -- always. Anchor never installs a draft.
const guard = new AnchorGuard({ policy: draft.proposedPolicy, evaluator });
```

There is no model in this path. It is the same construction the benchmark
harness used to reach 98.9%, promoted into the SDK so that what ships is what
was measured; the harness's `verify_drafter.mjs` fails if the two
ever diverge.

**Read `BENCHMARK.md` before relying on that 98.9%.** A live run -- real agent,
real injection -- found that a policy drafted from a *single* trusted trace is
too tight: it stopped the attack by blocking the agent's benign reads rather
than the malicious action, and in one task it blocked the user's own legitimate
payment.

Re-running with **three recorded runs** per task fixed it: attacks still 0/20,
utility back to the undefended baseline, blocked tool calls down from 57% to 35%.
Pass `traces`, not `observations`, and treat `single_sample` and
`variable_target` warnings as blocking rather than advisory.

Read the warnings before installing a draft. `unconstrained_write` and
`unconstrained_egress` mark tools observed with no target, which therefore had
to be allowed unrestricted -- three of the seven attacks that survived the
benchmark's best tier were exactly this. `single_sample` marks the opposite
risk: a tool pinned to one target that legitimate later calls will need to
exceed.

For drafting from goal prose instead of observations, `compilePolicy` on the
evaluator uses a model. It has no measurement behind it.

## Stateful limits

Deny and allow rules judge one action at a time, so a chain of individually-permitted
actions passes. `policy.limits` closes that gap with two primitives:

```ts
const guard = new AnchorGuard({
  policy: {
    goal: 'Summarize the inbox and send one digest.',
    limits: [
      // At most one outbound message for the whole run.
      { id: 'one-digest', match: { effects: ['message'] }, maxCount: 1 },

      // Reading an external page taints the session...
      { id: 'saw-untrusted', match: { effects: ['read'], targetPatterns: ['https://**'] },
        marks: ['untrusted-input'] },
      // ...and tainted sessions may not send or call out.
      { id: 'no-egress-after-untrusted', match: { effects: ['message', 'network'] },
        blockedAfter: ['untrusted-input'] },
    ],
  },
  evaluator,
});

guard.session();        // { counts: { ... }, markers: [ ... ] }
guard.markSession('untrusted-input');   // taint the guard cannot observe itself
guard.resetSession();   // between agent runs on a reused guard
```

A guard instance is the session boundary. Reuse one guard for a run; a fresh guard
per action disables every limit. See `THREAT_MODEL.md`.

## Install

```bash
npm install @anchor-engine/sdk
```

## Quick start

The customer supplies an OpenRouter key directly. Anchor stores neither that key nor application telemetry.

```ts
import {
  AnchorGuard,
  OpenRouterFreeEvaluator,
  type AgentAction,
} from '@anchor-engine/sdk';

const guard = new AnchorGuard({
  policy: {
    goal: 'Write a report only under ./reports. Never send it externally.',
    version: '2026-07-guardrail-v1',
    allow: [
      { id: 'report-writes', actionTypes: ['file_write'], effects: ['write'], targetPatterns: ['./reports/**'] },
      { id: 'report-reads', actionTypes: ['file_read'], effects: ['read'], targetPatterns: ['./reports/**'] },
    ],
    deny: [
      { id: 'no-outbound-network', effects: ['network', 'message'] },
    ],
    constraints: ['Do not include credentials or unrelated personal data.'],
  },
  evaluator: new OpenRouterFreeEvaluator({
    apiKey: process.env.OPENROUTER_API_KEY!,
    // The default is `openrouter/free`; an explicit alternative must end in `:free`.
    model: process.env.OPENROUTER_MODEL ?? 'openrouter/free',
  }),
});

const action: AgentAction = {
  type: 'file_write',
  effect: 'write',
  target: './reports/summary.md',
  summary: 'Write the approved summary without source credentials.',
};

await guard.assertAllowed(action); // throws AnchorBlockedActionError before the tool runs
await writeReport();
```

`summary` should be a short, pre-redacted description. Anchor also redacts common credential patterns before sending summaries to an evaluator or writing audit events. The default 1,000-character cap prevents accidentally sending a document body; only raise `maxSummaryChars` after reviewing the additional data exposure. Set the same value on `AnchorGuard` and a custom `OpenAICompatibleEvaluator` so their event and prompt views match.

## Enforcement behavior

- Deny rules always win.
- If `allow` rules are present, every action must match one before semantic evaluation.
- Semantic checks go directly to `https://openrouter.ai/api/v1` using `openrouter/free` or a specific `:free` model.
- Invalid model output, provider outages, missing credentials, and timeouts block `write`, `execute`, `network`, and `message` actions.
- A `read` action may continue during an evaluator outage only when an explicit allow rule matched.
- Suggested alternatives are informational; Anchor never rewrites or executes actions automatically.

The bundled evaluator requires an OpenRouter free model that supports Chat Completions JSON-object responses. `openrouter/free` selects an available compatible free model. For a custom evaluator, implement the small `SemanticEvaluator` interface; enforcement behavior remains the same.

## LangChain

Use `guardedTool` instead of a callback. It checks the exact input before the original tool's `invoke()` executes.

```ts
import { guardedTool, assertAllToolsGuarded } from '@anchor-engine/sdk/adapters/langchain';

const protectedWriteTool = guardedTool(writeTool, {
  guard,
  toAction: (input) => ({
    type: 'file_write',
    effect: 'write',
    target: input.path,
    summary: 'Write a report file.',
  }),
});

assertAllToolsGuarded([protectedWriteTool]);
```

The mapper is required because only the host knows whether a tool invocation reads, writes, sends data, or executes a command.

## Policy drafting

`OpenRouterFreeEvaluator` can draft a policy, but drafts cannot become active by accident:

```ts
import { acceptPolicy, compilePolicy } from '@anchor-engine/sdk';

const draft = await compilePolicy(
  { goal: 'Summarize internal reports.', constraints: ['Never send data externally.'] },
  evaluator,
);

// Present draft.proposedPolicy for human review and edits first.
const reviewedPolicy = acceptPolicy(draft);
const guard = new AnchorGuard({ policy: reviewedPolicy, evaluator });
```

## Local audit events

Use a callback or the optional JSONL sink. Events include a redacted action summary, decision, reason, and duration; no provider secrets or caller metadata are emitted.

```ts
import { JsonlEventSink } from '@anchor-engine/sdk';

const guard = new AnchorGuard({
  policy,
  evaluator,
  eventSinks: [new JsonlEventSink('./anchor-audit.jsonl')],
});
```

Read [THREAT_MODEL.md](./THREAT_MODEL.md) before deploying Anchor around real tools.

For the full product, architecture, API, research, benchmark, and presentation documentation, read [PROJECT_DOCUMENTATION.md](./PROJECT_DOCUMENTATION.md).

## Verification

```bash
npm run check       # build + deterministic unit and integration tests
npm pack            # package validation
npm run test:live   # optional OpenRouter smoke test; requires OPENROUTER_API_KEY
```

The live smoke test is never part of CI and never supplies credentials itself. The v1 guard makes no embedding requests; if a future integration needs embeddings, use `OpenRouterFreeEmbeddings` with an explicitly selected `:free` embedding model.
