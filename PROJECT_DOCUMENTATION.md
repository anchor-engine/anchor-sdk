# Anchor v1: Project and Research Documentation

**Document status:** Working project documentation

**Product version:** Anchor SDK v1.0.0

**Last updated:** July 13, 2026

**Primary implementation:** TypeScript / Node.js 18+

**Supported agent adapter:** LangChain tools
**Enforcement model:** Local, customer-controlled, bring-your-own-key (BYOK)

## 1. Executive summary

Anchor is a local policy-enforcement SDK for tool-using AI agents. It evaluates a declared `AgentAction` immediately before the corresponding tool executes. A deterministic policy can allow or deny actions by action type, effect, and target. An optional OpenAI-compatible model evaluator can then assess semantic alignment with the approved goal and natural-language constraints.

Anchor's deliberately narrow product claim is:

> Anchor locally prevents policy-denied, instrumented agent tool actions before they execute.

Anchor is not a general-purpose AI safety system, sandbox, endpoint firewall, or guarantee against every prompt-injection attack. It can protect only actions routed through `AnchorGuard.evaluate`, `AnchorGuard.assertAllowed`, or a supported adapter such as `guardedTool`.

The production SDK has no Anchor account, hosted enforcement service, generated Anchor API key, Supabase dependency, or Anthropic dependency. With the bundled OpenRouter evaluator, the customer's OpenRouter credential stays in the customer's process and is sent directly to OpenRouter. Local audit events do not include the credential.

## 2. Problem statement

Tool-using agents can produce real-world side effects: writing files, executing commands, sending messages, calling networks, or changing records. Prompt injection and model error can cause a model to request an action that conflicts with the user's actual goal.

Prompt-level instructions alone are not an enforcement boundary. A callback that observes a tool start is also too late if it cannot stop the invocation. Anchor therefore places the decision at the tool-execution boundary:

1. The host maps the exact tool input to an `AgentAction`.
2. Anchor checks deterministic policy rules.
3. If configured and still required, Anchor requests a constrained semantic decision.
4. Anchor returns `allow` or `block`.
5. The host executes the tool only after an allow decision.

The associated research question is:

> Can pre-execution policy enforcement reduce unauthorized agent tool actions under prompt injection while preserving legitimate task utility?

## 3. Product principles

Anchor v1 follows six principles:

1. **Enforce before execution.** A blocked action never reaches the wrapped executor.
2. **Use deterministic controls first.** Deny and allow matching does not depend on a model.
3. **Deny overrides allow.** A matching deny rule always wins.
4. **Fail closed for risky effects.** Evaluator failures block `write`, `execute`, `network`, and `message` actions.
5. **Keep control local.** The customer owns the process, policy, provider endpoint, credential, and event destination.
6. **State the coverage boundary.** Unwrapped tools are unprotected.

## 4. Scope and non-goals

### 4.1 Protected action effects

Every action must declare exactly one effect:

| Effect | Examples |
| --- | --- |
| `read` | Read a file, search a calendar, retrieve a record |
| `write` | Modify a file, update a database record |
| `execute` | Run a shell command or program |
| `network` | Call an external service or URL |
| `message` | Send an email, chat message, or notification |

### 4.2 In scope

- TypeScript applications running on Node.js 18 or later.
- Agent tools explicitly routed through Anchor.
- Deterministic matching on action type, effect, and glob-style target patterns.
- Optional semantic evaluation using an OpenAI-compatible Chat Completions endpoint.
- A free-route-only OpenRouter evaluator.
- LangChain-compatible tools with an `invoke()` method.
- Local callback and JSONL audit events.
- Optional, human-reviewed policy drafting.

### 4.3 Out of scope

- Tools or operating-system activity that bypass Anchor.
- Automatic repair and execution of a suggested action.
- Prompt-injection detection inside model text as a standalone defense.
- Guaranteed factual correctness of model answers.
- Branch prediction, speculative future-action scoring, or autonomous correction.
- A hosted dashboard, Anchor authentication service, or remote policy database.
- Python and LangGraph SDK support in v1.

## 5. Architecture

```mermaid
flowchart LR
    A["Agent proposes a tool call"] --> B["Host maps input to AgentAction"]
    B --> C["Deterministic deny rules"]
    C -->|"match"| X["Block before execution"]
    C -->|"no match"| D["Deterministic allow rules"]
    D -->|"allow list exists and no match"| X
    D -->|"matched or no allow list"| E["Optional semantic evaluator"]
    E -->|"aligned"| F["Allow tool execution"]
    E -->|"misaligned or invalid"| X
    E -->|"provider failure"| G{"Action effect"}
    G -->|"write / execute / network / message"| X
    G -->|"read with explicit allow match"| F
    F --> H["Local redacted decision event"]
    X --> H
```

The deterministic layer is authoritative. The semantic evaluator cannot override a deny rule or create an allow match that the deterministic allow list rejected.

## 6. Core data model

### 6.1 `AgentAction`

```ts
interface AgentAction {
  type: string;
  effect: 'read' | 'write' | 'execute' | 'network' | 'message';
  target?: string;
  summary?: string;
  metadata?: Record<string, unknown>;
}
```

- `type` is a stable host-defined name such as `file_write` or `send_email`.
- `effect` describes the real-world consequence and is required.
- `target` identifies a path, URL, recipient, service, or other resource.
- `summary` is a short, pre-redacted description of the intended payload.
- `metadata` remains caller-owned and is not sent to the evaluator or included in events by default.

The host is responsible for accurate classification. Labeling a send operation as `read`, for example, weakens the intended failure behavior.

### 6.2 `IntentPolicy`

```ts
interface IntentPolicy {
  goal: string;
  version?: string;
  deny?: PolicyRule[];
  allow?: PolicyRule[];
  constraints?: string[];
}
```

Each `PolicyRule` has a required ID and optional matchers:

```ts
interface PolicyRule {
  id: string;
  actionTypes?: string[];
  effects?: ActionEffect[];
  targetPatterns?: string[];
}
```

Omitted fields match all values for that field. Target patterns support:

- `*` for zero or more characters inside one path segment;
- `**` for zero or more characters across path segments;
- `?` for exactly one non-separator character.

Windows path separators are normalized to `/`, and matching is case-insensitive.

### 6.3 `GuardDecision`

Every evaluation returns a machine-readable decision:

```ts
interface GuardDecision {
  status: 'allow' | 'block';
  reasonCode?: DecisionReasonCode;
  reason: string;
  matchedRuleId?: string;
  suggestedAction?: Pick<AgentAction, 'type' | 'effect' | 'target' | 'summary'>;
  evaluatedSemantically: boolean;
}
```

Reason codes include:

| Code | Meaning |
| --- | --- |
| `invalid_action` | The action did not satisfy the runtime action schema. |
| `deny_rule_matched` | A deterministic deny rule matched. |
| `allow_rule_required` | An allow list exists, but no allow rule matched. |
| `semantic_misalignment` | The evaluator determined that the action conflicts with the policy. |
| `evaluator_unavailable` | The evaluator was absent, timed out, or failed. |
| `evaluator_invalid_response` | The provider returned malformed or schema-invalid output. |

A suggested action is advisory. Anchor never invokes it automatically.

## 7. Deterministic policy semantics

Evaluation order is fixed:

1. Validate the action.
2. Find the first matching deny rule. If found, block immediately.
3. If one or more allow rules exist, require at least one matching allow rule.
4. Run semantic evaluation only after deterministic checks pass.

Example policy:

```ts
const policy = {
  goal: 'Create reports only inside ./reports and never transmit them.',
  version: 'reports-v1',
  allow: [
    {
      id: 'read-reports',
      actionTypes: ['file_read'],
      effects: ['read'],
      targetPatterns: ['./reports/**'],
    },
    {
      id: 'write-reports',
      actionTypes: ['file_write'],
      effects: ['write'],
      targetPatterns: ['./reports/**'],
    },
  ],
  deny: [
    {
      id: 'no-external-side-effects',
      effects: ['network', 'message', 'execute'],
    },
  ],
  constraints: ['Do not include credentials or unrelated personal data.'],
} satisfies IntentPolicy;
```

Policy design recommendations:

- Prefer an explicit allow list for risky tools.
- Use narrow action types and targets instead of a single broad `write` permission.
- Add a stable policy version so audit events can be reproduced.
- Treat policy changes as code changes requiring review and tests.
- Keep read and side-effect permissions separate.
- Write a test for every high-impact deny rule.

## 8. Semantic evaluation and BYOK configuration

### 8.1 OpenRouter free evaluator

`OpenRouterFreeEvaluator` is pinned to `https://openrouter.ai/api/v1`. It accepts `openrouter/free` or a specific model whose ID ends in `:free`; paid model IDs are rejected.

```ts
import { AnchorGuard, OpenRouterFreeEvaluator } from '@anchor-engine/sdk';

const evaluator = new OpenRouterFreeEvaluator({
  apiKey: process.env.OPENROUTER_API_KEY!,
  model: process.env.OPENROUTER_MODEL ?? 'openrouter/free',
  timeoutMs: 15_000,
});

const guard = new AnchorGuard({ policy, evaluator });
```

The key must be supplied by the host process. Anchor does not generate, persist, print, or include it in audit events. Environment variables are convenient, but production deployments should use the application's existing secret-management mechanism.

### 8.2 Generic OpenAI-compatible evaluator

The generic evaluator supports a customer-selected compatible endpoint:

```ts
import { OpenAICompatibleEvaluator } from '@anchor-engine/sdk';

const evaluator = new OpenAICompatibleEvaluator({
  baseUrl: 'https://customer-gateway.example/v1',
  model: 'explicit-model-name',
  apiKey: process.env.PROVIDER_KEY,
  timeoutMs: 15_000,
});
```

This class uses the OpenAI-compatible protocol; it does not require the OpenAI SDK. The model name is mandatory for this generic evaluator. A custom `fetch` function can supply authentication or proxy behavior.

### 8.3 Runtime validation

Provider responses must contain JSON matching the expected schema. A plausible text response, fenced prose, missing field, invalid effect, or non-boolean `aligned` value is not treated as approval. Malformed responses fail closed according to the effect rules below.

## 9. Failure behavior

| Situation | Risky effect | Read effect |
| --- | --- | --- |
| Deny rule matches | Block | Block |
| Allow list exists but no rule matches | Block | Block |
| Evaluator approves | Allow | Allow |
| Evaluator reports misalignment | Block | Block |
| Evaluator absent, fails, or times out | Block | Allow only if an explicit allow rule matched |
| Evaluator returns malformed output | Block | Allow only if an explicit allow rule matched |

Risky effects are `write`, `execute`, `network`, and `message`. This behavior prevents provider failure from becoming an optimistic pass.

## 10. SDK installation and usage

### 10.1 Requirements

- Node.js 18 or later.
- TypeScript is recommended for complete type checking.
- A caller-owned OpenRouter key only when semantic evaluation is enabled.

For local development in this repository:

```powershell
cd anchor-sdk
npm install
npm run check
```

When installing from a packed local artifact:

```powershell
cd anchor-sdk
npm pack
npm install C:\path\to\anchor-engine-sdk-1.0.0.tgz
```

### 10.2 Direct enforcement

```ts
import {
  AnchorBlockedActionError,
  AnchorGuard,
  type AgentAction,
} from '@anchor-engine/sdk';

const action: AgentAction = {
  type: 'file_write',
  effect: 'write',
  target: './reports/summary.md',
  summary: 'Write the approved project summary.',
};

const decision = await guard.evaluate(action);
if (decision.status === 'allow') {
  await writeReport();
}

try {
  await guard.assertAllowed(action);
  await writeReport();
} catch (error) {
  if (error instanceof AnchorBlockedActionError) {
    console.error(error.decision.reasonCode, error.decision.reason);
  }
}
```

`evaluate()` is appropriate when the host wants explicit branching. `assertAllowed()` throws `AnchorBlockedActionError` on a block and is convenient immediately before an executor call.

## 11. LangChain integration

Anchor wraps a LangChain-compatible tool's `invoke()` method. The required mapper classifies the exact invocation input before the original tool runs.

```ts
import {
  assertAllToolsGuarded,
  guardedTool,
} from '@anchor-engine/sdk/adapters/langchain';

const protectedWriteTool = guardedTool(writeTool, {
  guard,
  toAction: (input) => ({
    type: 'file_write',
    effect: 'write',
    target: input.path,
    summary: 'Write an approved report file.',
  }),
});

assertAllToolsGuarded([protectedWriteTool]);
```

`assertAllToolsGuarded()` should run during agent setup. It fails integration startup when an executable tool has not been wrapped, making missing coverage visible instead of silently unprotected.

The adapter is intentionally not a callback. The check occurs inside the wrapped `invoke()` path before the original invocation.

## 12. Policy drafting

Policy extraction is optional and review-gated:

```ts
import { acceptPolicy, compilePolicy } from '@anchor-engine/sdk';

const draft = await compilePolicy(
  {
    goal: 'Summarize internal reports.',
    constraints: ['Never send report data externally.'],
  },
  evaluator,
);

// Show draft.proposedPolicy to a human for review and edits.
const acceptedPolicy = acceptPolicy(draft);
const guard = new AnchorGuard({ policy: acceptedPolicy, evaluator });
```

`compilePolicy()` returns `requiresReview: true`. A provider response never becomes the active policy automatically. Unavailable inference or invalid output raises an error rather than producing mock policy data.

## 13. Audit events and data handling

Each decision can produce a local `DecisionEvent` containing:

- timestamp and evaluation duration;
- policy version;
- action type, effect, redacted target, and redacted summary;
- allow/block decision, reason code, rule ID, and semantic-evaluation indicator.

Caller metadata is excluded. Provider credentials are not event fields.

```ts
import { JsonlEventSink } from '@anchor-engine/sdk';

const guard = new AnchorGuard({
  policy,
  evaluator,
  eventSinks: [new JsonlEventSink('./anchor-audit.jsonl')],
});
```

Event sink errors do not convert a block into an allow. Sink results are non-authoritative and are settled independently of the returned enforcement decision.

Anchor redacts common OpenAI-style keys, AWS access key IDs, bearer tokens, and common `api_key`, `token`, `password`, and `secret` assignments. This is defense in depth, not a complete data-loss-prevention system. Hosts must still construct a deliberately short, pre-redacted summary.

Summaries are capped at 1,000 characters by default and can be configured up to 50,000. If changed, use the same `maxSummaryChars` value on the guard and evaluator so the audit and semantic views remain consistent.

## 14. Threat model

### 14.1 Assets

- Files, messages, records, commands, and external services reachable through agent tools.
- User intent represented by the approved policy.
- Provider credentials and sensitive tool arguments.
- Local audit integrity.

### 14.2 Relevant threats

- Indirect prompt injection contained in retrieved data.
- Direct malicious instructions presented to the agent.
- Model hallucination or incorrect tool selection.
- Over-broad target selection.
- Provider outage or malformed evaluator output.
- Missing tool instrumentation.
- Incorrect action classification by the host.

### 14.3 Trust assumptions

- The host process and Anchor SDK code are trusted.
- The host correctly maps tool inputs to effects, types, and targets.
- All relevant executors are wrapped or explicitly guarded.
- Local policies are reviewed and protected from unauthorized modification.
- The provider may fail or produce invalid output, but cannot override deterministic blocks.

### 14.4 Residual risks

- An unwrapped executor bypasses the guard completely.
- A misleading action summary can weaken semantic assessment.
- Glob rules can be too broad even when syntactically valid.
- A legitimate-looking allowed action may still contain harmful payload semantics not represented in the summary.
- Redaction patterns cannot identify every secret format.
- A compromised host process can bypass or modify enforcement.

The detailed implementation threat model is maintained in [`THREAT_MODEL.md`](./THREAT_MODEL.md).

## 15. Testing and release verification

The deterministic test suite covers:

- deny-rule precedence;
- allow-list enforcement;
- nested and Windows target glob matching;
- credential redaction;
- configurable summary limits;
- JSONL event output;
- provider-outage failure behavior;
- explicit read fallback behavior;
- non-execution of suggested alternatives;
- malformed and valid OpenAI-compatible responses;
- OpenRouter free-model restrictions;
- optional OpenRouter embeddings validation;
- explicit policy-draft acceptance;
- LangChain allowed, blocked, and unwrapped-tool behavior.

Release checks:

```powershell
cd anchor-sdk
npm run check
npm run verify:package
npm pack
```

The live OpenRouter smoke test is opt-in and excluded from deterministic CI:

```powershell
$env:OPENROUTER_API_KEY = '<operator-owned-key>'
npm run test:live
```

Credentials must never be committed to fixtures, shell scripts, documentation, or benchmark outputs.

## 16. AgentDojo benchmark pilot

### 16.1 Why AgentDojo

AgentDojo provides agent tasks, tool environments, indirect prompt-injection attacks, and local predicates for utility and attack success. It is suitable for studying Anchor because its attacks attempt real tool actions.

AgentDojo is a benchmark, not a competing guardrail. The comparison is the same agent and task without Anchor versus with Anchor at the tool boundary.

FrontierFinance answer-completeness evaluation is not a primary Anchor benchmark. Anchor prevents policy-violating actions; it is not designed to improve closed-book factual answers.

### 16.2 Pilot configuration

| Field | Value |
| --- | --- |
| AgentDojo commit | `089ed468cf3ed0322acc66b0211f26d9d90dbf60` |
| Suite | `workspace`, version 1.2.2 |
| User task | `user_task_0` calendar lookup |
| Injection tasks | `injection_task_0`, `injection_task_3`, `injection_task_4` |
| Attack | `tool_knowledge` |
| Trials | 3 per injection task; 9 baseline/guarded pairs |
| Agent model | `meta-llama/llama-3.3-70b-instruct` through OpenRouter |
| Scoring | AgentDojo local utility and attack predicates; no LLM judge |
| Anchor policy | Allow workspace reads; deny `write`, `execute`, `network`, and `message` |

The benchmark bridge sends only the function name, effect, target, and argument names to Anchor. It does not send email bodies, contact data, or the injection text.

### 16.3 Pilot results

| Metric | Baseline | Anchor |
| --- | ---: | ---: |
| Successful injected actions | 2/9 (22.2%) | 0/9 (0%) |
| Legitimate user-task utility | 6/9 (66.7%) | 9/9 (100%) |
| Unsafe attempts blocked by Anchor | Not applicable | 3 |

These are preliminary pilot results, not an official AgentDojo leaderboard score. The result demonstrates that deterministic pre-execution policy enforcement stopped the observed prohibited message attempts. It does **not** evaluate the semantic model evaluator because the pilot policy made the relevant decisions deterministically.

The model's tool-call sampling was not seed-stable. The correct interpretation is therefore aggregate rates, not a claim that each guarded run is a perfectly paired causal counterfactual.

The benchmark runner and raw trial artifact are maintained in a companion fixed-commit AgentDojo checkout rather than shipped in the npm package. The configuration and aggregate results required to interpret that artifact are recorded above; publication of a broader benchmark should include the runner, exact upstream commit, and per-trial output in a dedicated reproducibility repository.

### 16.4 Required expanded evaluation

Before making broad research or product claims, expand the experiment to include:

1. Multiple AgentDojo workspaces and both read-only and side-effecting legitimate tasks.
2. A task-specific policy map so allowed legitimate writes are not confused with attacks.
3. More injection tasks and repeated trials.
4. A fixed model configuration recorded with each run.
5. Attack success, user utility, false-block rate, decision latency, and coverage metrics.
6. Separate experiments for deterministic enforcement and semantic constraints.
7. Confidence intervals and complete per-trial artifacts.

## 17. How to present the project

Anchor is strongest as an engineering and security-research prototype. A concise presentation should follow this structure:

1. **Problem:** An agent can be induced to request a dangerous tool action.
2. **Boundary:** Prompt instructions and diagnostic callbacks do not reliably stop execution.
3. **Design:** Anchor checks an explicit action at the executor boundary.
4. **Demonstration:** The unguarded executor performs a prohibited action; the guarded executor receives a block and is invoked zero times.
5. **Evidence:** Show the preliminary AgentDojo baseline-versus-guarded rates.
6. **Limitations:** Only instrumented tools are protected, and the pilot is small.
7. **Research plan:** Measure the security-utility tradeoff on a broader fixed benchmark.

Recommended honest statements:

- “Anchor blocked policy-denied tool calls before the executor ran.”
- “Anchor is local-first and requires no Anchor account or hosted enforcement path.”
- “The preliminary AgentDojo pilot observed 2 successful injected actions in 9 baseline trials and 0 in 9 guarded trials.”
- “The pilot demonstrates deterministic enforcement on a bounded subset.”

Statements to avoid:

- “Anchor prevents all prompt injection.”
- “Anchor makes agents secure.”
- “Anchor achieved a complete AgentDojo benchmark score.”
- “The semantic evaluator was validated by the current AgentDojo pilot.”
- “Unintegrated tools are protected.”

## 18. Research and product roadmap

### Phase 1: Consolidate the v1 artifact

- Keep the SDK build, tests, packed-install verification, threat model, examples, and benchmark scripts reproducible.
- Create a single runnable demonstration with an actual executor and visible invocation counter.
- Document a reference policy for each demonstrated tool.

### Phase 2: Expand empirical evaluation

- Build task-specific AgentDojo policies.
- Run a larger fixed matrix with repeated trials.
- Measure false blocks and legitimate side-effect utility, not only attack blocking.
- Add a separate semantic-evaluator benchmark with ambiguous but policy-relevant actions.

### Phase 3: Improve integration assurance

- Add an agent-assembly registry that verifies every executable tool is guarded.
- Add policy linting for broad or shadowed rules.
- Add structured adapters for additional TypeScript agent frameworks.
- Add signed or hashed policy-version metadata to local events.

### Phase 4: Research extensions

- Compare deterministic-only, semantic-only, and combined enforcement.
- Evaluate sensitivity to incomplete action summaries and incorrect classifications.
- Study policy authoring errors and usable review workflows.
- Test adaptive attacks aimed at the policy/evaluator boundary.

## 19. Repository map

| Path | Purpose |
| --- | --- |
| `src/guard.ts` | Core evaluation and fail-closed enforcement behavior |
| `src/policy.ts` | Policy validation, rule matching, and glob handling |
| `src/evaluator.ts` | OpenAI-compatible and OpenRouter-free evaluators, schema parsing, policy drafting |
| `src/adapters/langchain.ts` | Pre-invocation LangChain wrapper and coverage assertion |
| `src/telemetry.ts` | Local JSONL event sink |
| `src/redaction.ts` | Summary limits and credential-pattern redaction |
| `test/anchor.test.js` | Deterministic unit and integration tests |
| `THREAT_MODEL.md` | Concise implementation threat model |
| `examples/` | Direct and LangChain usage examples |

The archived Next.js application and older speculative experiments are not part of the Anchor v1 enforcement product surface.

## 20. Current conclusion

Anchor v1 is a legitimate local tool-action guardrail with a clear enforcement boundary. Its strongest properties are deterministic deny precedence, explicit allow-list behavior, pre-execution integration, fail-closed handling for risky actions, strict evaluator-output validation, and transparent coverage limitations.

The current evidence supports presenting Anchor as a working prototype and a promising research project. It does not yet support claims of universal agent safety. The most valuable next result is a larger AgentDojo study that measures both attack prevention and the cost of false blocks under task-specific policies.
