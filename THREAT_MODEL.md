# Anchor v1 threat model and limitations

## What Anchor protects

Anchor can block an action only when the host routes that action through `AnchorGuard.evaluate`, `AnchorGuard.assertAllowed`, or `guardedTool`. The host must classify each action effect accurately and provide an explicit policy. A LangChain callback alone is not an enforcement boundary.

`guardedTool` guards every execution entry point on the object it returns (`invoke`, `call`, `_call`, and `func`). It cannot guard a reference to the *original* tool that was captured before wrapping; pass the returned object to the executor and use `assertAllToolsGuarded` at startup to catch the mistake.

The intended boundary is tool execution inside a customer-controlled Node.js process. Anchor is not a sandbox, endpoint firewall, operating-system policy engine, or protection for an uninstrumented tool.

## Enforcement model

Deterministic deny/allow rules run before model evaluation. Deny rules always win. The bundled evaluator calls only OpenRouter's `openrouter/free` router or an explicit `:free` model, supplying a constrained semantic decision only after those rules pass.

If semantic evaluation fails, malformed output is returned, credentials are missing, or the provider is unavailable, Anchor blocks all `write`, `execute`, `network`, and `message` actions. A `read` action can continue only after an explicit deterministic allow-rule match.

## The semantic evaluator is itself injectable

The evaluator is an LLM judge, and the action it judges contains host-supplied `target` and `summary` text that may be derived from attacker-controlled content. That text is sent to the model with credential redaction and a length cap, but with no instruction-hierarchy defense: a summary that contains instructions can influence the verdict.

This is bounded by the evaluation order rather than by the model. Deny rules and the allow-match requirement run **before** the evaluator, and the evaluator's only outputs are "allow what the deterministic policy already permitted" or "block". There is no path by which it widens the permission set, so a fully injected or fully compromised evaluator degrades Anchor to exactly its deterministic policy.

Treat the semantic layer as advisory defense in depth against model error. Do not treat it as a security control, and do not express a security-critical boundary only in `goal` or `constraints` text — express it as a deny rule.

## Deterministic matching

Targets and patterns are canonicalized before matching, so `.` and `..` segments cannot be used to satisfy an allow rule for a location the resolved path falls outside of, and URL userinfo cannot be used to evade a host rule. A target-scoped deny rule is not cleared by omitting the target: an action with no target matches, because an unnamed target cannot be shown to fall outside the rule.

## Stateful limits and the session boundary

`policy.limits` adds per-session counters (`maxCount`) and ordering markers (`marks` / `blockedAfter`). They run after the deny rules and the allow-match requirement and before the evaluator, so a limit can only ever narrow what the stateless policy already permitted.

**A guard instance is the session.** State lives on the instance, so limits constrain only actions routed through that same guard. Reuse one guard for an agent run and call `resetSession()` between runs. A host that constructs a fresh guard per action silently gets no limit enforcement at all, and the SDK cannot detect that -- there is no observable difference between a new session and a new guard.

Counters move only on an allowed action. A blocked action rolls its reservation back, so a caller cannot exhaust a budget with calls that never executed. Capacity is reserved before the evaluator is awaited rather than counted after, because `evaluate` yields at that await: counting afterwards would let two concurrent calls both pass a `maxCount: 1` check.

Markers are recorded only once an action is allowed, since an action that was blocked never observed the content that would have tainted the session. A host can record a marker the guard cannot observe for itself -- untrusted retrieved content placed into the model context, for example -- with `markSession()`.

Limits match like deny rules, not allow rules: case-insensitively, and a target-scoped limit matches an action that supplies no target. Both exist to block, so matching more is the safe direction.

## Data handling

The customer-owned OpenRouter credential is held by the host and is sent only to `https://openrouter.ai/api/v1`. Anchor has no account, generated key, hosted policy API, or telemetry service.

Hosts should provide short, pre-redacted action summaries. Anchor additionally redacts common API-key, token, password, and secret patterns before model evaluation and local audit events. Action summaries are capped at 1,000 characters by default; a host may deliberately raise `maxSummaryChars` (on both the guard and evaluator), up to 50,000, after reviewing the increased disclosure. Do not place raw credentials or unbounded document contents in an action summary.

## Non-goals

- Auto-correcting and executing rewritten actions.
- Predicting hypothetical future agent branches.
- Claiming benchmark-driven safety or protection outside the wrapped action boundary.
- Persisting user data, policies, or model credentials.
- Background embedding calls. The v1 guard does not use embeddings; the optional future-facing embeddings client accepts only OpenRouter `:free` models.
