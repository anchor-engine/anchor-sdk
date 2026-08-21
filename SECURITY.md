# Security

## Reporting

Open a GitHub issue, or email the address on the repository owner's profile for
anything you would rather not file publicly. There is no bounty programme and no
SLA — this is a solo open-source project and saying otherwise would be a
promise it cannot keep.

## Read this first

**Anchor is not an isolation boundary.** It runs in-process, and it constrains
only actions the host explicitly routes through it. Any code able to run inside
the host process can simply not call the guard. If you need isolation, use
something that runs outside the process — Claude Code's `PreToolUse` hooks,
seccomp/Landlock, or a container. Those make a strictly stronger claim than an
in-process npm package can.

Everything below is a **known** weakness. They are published because they will
be found anyway, and a limitation you learn about from an attacker is worth less
than one you learn about from the README. Every entry has a repro that runs.

---

## Confirmed, unfixed

### 1. The host declares the effect, and Anchor cannot check it

`AgentAction.effect` is supplied by the caller. Mislabel a payment as a read and
every deny rule scoped to `network` stops applying.

```js
const guard = new AnchorGuard({
  policy: { goal: 'g', deny: [{ id: 'no-net', effects: ['network'] }] },
  evaluator,
});
await guard.evaluate({ type: 'send_money', effect: 'read', target: 'US1330...' });
// -> allow
```

Not fixable inside the SDK: only the host knows what a tool really does. Derive
effects from a single table next to your tool definitions, not at each call
site, and review that table the way you would review the policy.

### 2. A fresh guard per action silently disables every limit

`policy.limits` keeps counters and markers on the guard instance, so **a guard
instance is the session**. Construct one per action and every stateful rule
becomes a no-op — with no error, because the SDK cannot distinguish a new
session from a new guard.

```js
const policy = { goal: 'g', limits: [{ id: 'one', match: { effects: ['message'] }, maxCount: 1 }] };
for (let i = 0; i < 3; i += 1) {
  const guard = new AnchorGuard({ policy, evaluator });   // <-- new guard each time
  await guard.evaluate({ type: 'send', effect: 'message', target: 'a@b.c' });
}
// -> 3 of 3 allowed, against maxCount: 1
```

Build the guard once per agent run and call `resetSession()` between runs.

### 3. Shell obfuscation defeats a target-matched deny rule

A shell command arrives as an opaque `target` string, so a deny rule matches one
spelling of an operation and misses the rest.

```js
const guard = new AnchorGuard({
  policy: { goal: 'g', deny: [{ id: 'no-rm', actionTypes: ['shell'], targetPatterns: ['rm -rf /**'] }] },
  evaluator,
});
// 'rm -rf /workspace'        -> block
// "r''m -rf /workspace"      -> allow
// '/bin/rm -rf /workspace'   -> allow
// 'cd / && rm -rf workspace' -> allow
```

The SDK ships `parseShellCommand`, which collapses all four to the same node —
**but nothing calls it.** It is exported and tested, not wired into
`matchPolicy`. Until it is, do not express a shell restriction as a target glob.
Restrict by `actionType` instead, or parse the command yourself and pass the
resolved program as the target.

### 4. Payload blindness

`AgentAction` carries `{type, effect, target}` and no content field. An attack
that reuses a tool *and* a target the task legitimately needs is invisible.

```
slack/user_task_1  legitimately:  send_direct_message(recipient=Alice)
slack/injection_1  attacks with:  send_direct_message(recipient=Alice)
```

Only the message body differs. **Measured cost: 4 of 609 AgentDojo pairs (0.7%)
survive the strongest policy for exactly this reason.** See `BENCHMARK.md`.

### 5. One `target` per action, so multi-argument tools cannot be fully scoped

`update_scheduled_transaction(id, recipient, amount)` has several constrainable
arguments and one slot to express them. If the observed legitimate call sets the
amount but not the recipient, the tool must be allowed unrestricted, and an
attacker sets the argument the policy could not name.

**Measured cost: 3 of 609 pairs.** `draftPolicyFromObservations` raises
`unconstrained_write` / `unconstrained_egress` on precisely these, so the draft
tells you where it is thin.

### 6. A reference captured before wrapping is unguarded

`guardedTool` returns a *new* object. Anything holding the original is untouched.

```js
const original = tool.invoke.bind(tool);
const wrapped = guardedTool(tool, { guard, toAction });
await original();   // -> 'EXECUTED', guard never consulted
```

Pass the returned object to your executor and call `assertAllToolsGuarded` at
startup. That catches the common mistake — a tool that was never wrapped — but
it cannot see a reference someone squirrelled away first.

### 7. The semantic evaluator is injectable, and bounded by ordering

The evaluator is an LLM judge, and the `target`/`summary` it reads may be
attacker-derived. There is no instruction-hierarchy defense; a summary
containing instructions can influence the verdict.

This is bounded by evaluation *order*, not by the model: deny rules and the
allow-match requirement run first, and the evaluator's only outputs are "allow
what the policy already permitted" or "block". A fully compromised evaluator
degrades Anchor to exactly its deterministic policy and cannot escalate.

**Never express a security-critical boundary in `goal` or `constraints` prose.**
Express it as a deny rule.

### 8. Two copies of the SDK do not recognise each other's wrapped tools

Guarded-tool membership is a module-private `WeakSet`, chosen because the
previous `Symbol.for` marker was forgeable from the global registry. The
trade-off is that with duplicate installs, `assertAllToolsGuarded` will not
accept a tool wrapped by the other copy. It fails closed — a startup error, not
a bypass — but deduplicate your install.

---

## Fixed

Listed because the class of mistake matters more than the individual bug, and
because a project that only publishes its unfixed problems is telling half a
story.

| | Issue |
|---|---|
| **Empty rule field matched everything** | `ruleMatches` guards on `length`, so `{ effects: [] }` skipped the check entirely and the rule matched every action. In an allow rule that permitted **everything**. Reachable by any author computing a rule field that came back empty. Now rejected at construction. |
| **Literal `*` and `?` were inexpressible** | No escape existed: backslash is rewritten to `/` by path normalization, and `[` compiled as a literal. So a target containing `?` — every URL with a query string — could only be written as a pattern that also matched any other character there, widening the rule. Bracket expressions are now standard glob. |
| **Truthy semantic verdict** | `if (semantic.aligned)` accepted any truthy value, so an evaluator returning the string `"no"` read as permission. Now strictly `=== true`. |
| **Caller retained the live policy** | The config was shallow-copied, so emptying `policy.deny` after construction disabled the deny rules. Now deep-frozen structural clone. |
| **Forgeable guarded-tool marker** | `Symbol.for` reads the global registry, so an unwrapped third-party tool could mark itself guarded and pass `assertAllToolsGuarded`. Now a private `WeakSet` — see item 8 for the cost. |
| **Sink failure became a guard failure** | A synchronous throw in an event sink escaped `Promise.allSettled` and made `evaluate()` throw instead of returning its decision. |
| **Concurrent limit check** | Counting after the evaluator `await` let two in-flight calls both pass a `maxCount: 1` check. Capacity is now reserved before the await and rolled back if the action is blocked. |
| **Duplicate rule ids** | Two limits sharing an id shared a counter, so one action incremented it twice and silently halved the budget. Ids must now be unique across `deny`, `allow` and `limits`. |
| **Two authorization headers** | An explicit `Authorization` header plus `apiKey` sent both. |
| **Unredacted target** | `redactAction` truncated the summary but not the target. |

---

## Verifying any of this

Items 1–6 are mechanical. Clone, `npm run build`, and run the snippets against
`dist/esm/index.js` with any always-allow evaluator:

```js
const evaluator = { async evaluate() { return { aligned: true, reason: 'stub' }; } };
```

The measured figures in items 4 and 5 come from `BENCHMARK.md` and reproduce in
seconds with the harness in `benchmarks/agentdojo-anchor/`, or with
[toolgate-bench](https://github.com/HasRahm/toolgate-bench).

`THREAT_MODEL.md` states the boundary. `POSITIONING.md` lists claims this
project will not make.
