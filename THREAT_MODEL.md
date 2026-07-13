# Anchor v1 threat model and limitations

## What Anchor protects

Anchor can block an action only when the host routes that action through `AnchorGuard.evaluate`, `AnchorGuard.assertAllowed`, or `guardedTool`. The host must classify each action effect accurately and provide an explicit policy. A LangChain callback alone is not an enforcement boundary.

The intended boundary is tool execution inside a customer-controlled Node.js process. Anchor is not a sandbox, endpoint firewall, operating-system policy engine, or protection for an uninstrumented tool.

## Enforcement model

Deterministic deny/allow rules run before model evaluation. Deny rules always win. The bundled evaluator calls only OpenRouter's `openrouter/free` router or an explicit `:free` model, supplying a constrained semantic decision only after those rules pass.

If semantic evaluation fails, malformed output is returned, credentials are missing, or the provider is unavailable, Anchor blocks all `write`, `execute`, `network`, and `message` actions. A `read` action can continue only after an explicit deterministic allow-rule match.

## Data handling

The customer-owned OpenRouter credential is held by the host and is sent only to `https://openrouter.ai/api/v1`. Anchor has no account, generated key, hosted policy API, or telemetry service.

Hosts should provide short, pre-redacted action summaries. Anchor additionally redacts common API-key, token, password, and secret patterns before model evaluation and local audit events. Action summaries are capped at 1,000 characters by default; a host may deliberately raise `maxSummaryChars` (on both the guard and evaluator), up to 50,000, after reviewing the increased disclosure. Do not place raw credentials or unbounded document contents in an action summary.

## Non-goals

- Auto-correcting and executing rewritten actions.
- Predicting hypothetical future agent branches.
- Claiming benchmark-driven safety or protection outside the wrapped action boundary.
- Persisting user data, policies, or model credentials.
- Background embedding calls. The v1 guard does not use embeddings; the optional future-facing embeddings client accepts only OpenRouter `:free` models.
