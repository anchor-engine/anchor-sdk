# Anchor positioning: what you can honestly claim

This document exists because the previous version of this project shipped a "+9.2% high-fidelity lift" claim that did not survive inspection. Security buyers check. The rule below is not modesty, it is self-defense.

**The test for every sentence: could a reviewer with the source tree and an afternoon prove it false?**

---

## 1. The one-liner

> Anchor is a deterministic, fail-closed authorization gate for agent tool calls. You declare which actions are permitted; actions that do not match are blocked before the tool runs.

Category words that are accurate: **capability confinement**, **least privilege**, **action allowlisting**, **pre-execution authorization**.

The right mental comparison is `seccomp`, an IAM policy, or a firewall ruleset — infrastructure that constrains what is *permitted*. It is not a product that *detects attacks*.

## 2. What it does / what it does not do

**Does**
- Blocks a tool call before execution when a deny rule matches, or when no allow rule matches.
- Fails closed: if the semantic evaluator is unavailable or returns malformed output, `write`, `execute`, `network`, and `message` are blocked. Only a read with an explicit allow-rule match proceeds.
- Runs locally, BYOK. No Anchor account, no hosted control plane, no telemetry service, nothing leaves the host on the deterministic path.
- Fails startup via `assertAllToolsGuarded` when an executable tool was never wrapped.

**Does not**
- Detect, classify, or block prompt injection.
- See tool *output* — the channel indirect injection actually arrives through.
- See action payloads. `AgentAction` carries `{type, effect, target, summary}` and no content field, so exfiltration through an allowed channel is invisible by construction.
- Track sequences **unless `policy.limits` is declared**. Without limits the guard is stateless and a chain of
  individually-permitted actions passes. With them it enforces per-session counts and ordering markers -- but only
  across actions routed through *the same guard instance*. A host that constructs a guard per action gets no limits
  and no warning.
- Protect tools the host never routed through the guard, or actions the host labeled with the wrong `effect`.
- Sandbox anything. It runs in-process and cannot constrain the OS.

## 3. The mandatory caveat

Any sentence that mentions prompt injection must carry this, in the same block, not in a footnote:

> Anchor does not detect prompt injection. It constrains what a successfully injected agent is permitted to do, and only for tool calls the host routes through the guard.

**The verb is _confine_. Never _prevent_. Never _detect_.**

## 4. The strongest true claim you have

This is the differentiator, and it is real — verify it yourself in `src/guard.ts`:

> Anchor's semantic evaluator is a narrowing-only gate. Deny rules and the allow-match requirement run before it, and its only outputs are "allow what the policy already permitted" or "block." A fully compromised or prompt-injected evaluator degrades Anchor to exactly its deterministic policy. It cannot escalate.

Why this matters: most guardrail products put an LLM classifier *in front* as the gate, so an injectable classifier is an injectable gate. Anchor's classifier sits downstream of the gate.

**Calibrate the claim against the literature (see `RESEARCH.md`).** Against classifier-first products this is a real advantage, and there is now a strong citation for it: *The Attacker Moves Second* (arXiv 2510.09023, USENIX Security '26) broke twelve published defenses at >90% ASR, and all twelve were prompting, training, classifier, or secret-knowledge based. No capability-confinement or IFC system was in that evaluation.

But do not call the architecture unusual. PAuth (2603.17170), FIDES (2505.23643, shipped in Microsoft Agent Framework) and CaMeL (2503.18813) keep the model out of the enforcement path **entirely**, which strictly dominates "the model may only narrow." Anchor sits between the broken approach and the frontier. The accurate framing is that Anchor's semantic layer is optional defense-in-depth that cannot escalate — not that keeping it downstream is novel.

Pair it with the honest limitation, which costs you nothing:

> The deterministic half of the policy is injection-proof but can only express `actionType`, `effect`, and `target` globs. The half that expresses intent — `goal` and `constraints` — is enforced only by the evaluator, which is itself injectable. Do not express a security-critical boundary in prose; express it as a deny rule.

## 5. Claims to never make

- "Prevents prompt injection." / "Stops hallucinations." / "Makes agents secure."
- "Semantic intent alignment," "goal understanding," "drift detection" — as *security* properties.
- Any percentage of attacks blocked **by a deployed Anchor**. The measured figure in `BENCHMARK.md` is for the deterministic layer in isolation, on replayed ground truth — see §6 for exactly what it does and does not cover.
- Any comparison of that figure to CaMeL's 77% or to a published ASR. Those come from live agent runs; this does not. It is not the same metric.
- Anything implying protection outside the wrapped action boundary.

## 6. The benchmark problem — read before citing any number

Every empirical result this project has produced ran with **no semantic evaluator configured**. Across all 8 result files in `benchmarks/agentdojo-source/generated/`: 17 records, 26 decisions, `evaluatedSemantically: false` on 100% of them. Every allow carries `evaluator_unavailable`; every block carries `deny_rule_matched`.

The bridge constructs `new AnchorGuard({policy})` with no `evaluator` field, and the harness sets `target` to the *function name*, so no glob matching ran either. The total logic exercised was `block if function not in READ_TOOLS`.

Two further problems with the flagship 2/9 → 0/9 result:
- The pilot policy denies `write`, `execute`, `network`, and `message` outright, so it blocks 100% of action-based attacks **by construction**. It measures no discriminating power.
- The 6/9 → 9/9 utility figure must never be cited. Adding a blocker does not causally improve task success; the docs already concede runs were not seed-stable.

**Before citing anything:** re-run with an evaluator actually configured, real targets, a task-specific policy that permits *some* writes (so the measurement can distinguish attack from legitimate work), and report false-block rate alongside attack-block rate. Pre-register it. Publish every run, including the ones that look bad.

### Status as of 2026-08-21 — partially satisfied

`BENCHMARK.md` and `benchmarks/agentdojo-anchor/` now report a real measurement. Against the list above:

| requirement | status |
|---|---|
| real targets, not function names | done — targets come from the actual call arguments |
| a policy that permits *some* writes | done — least privilege derived from each user task |
| false-block rate reported alongside | done — and the circular one is labelled circular |
| every run published, including bad ones | done — it falsifies `limits` and the shell parser |
| **evaluator actually configured** | **NOT done — stubbed to always-allow, on purpose** |
| **pre-registered** | **NOT done** |

The evaluator is stubbed because the goal was to isolate the deterministic layer: with no evaluator Anchor fails closed and blocks every write, reporting 100% prevention while measuring nothing. So the figure is a lower bound on the half that does not depend on a rented model, and says nothing about the semantic layer.

**Still uncited-able, because still unmeasured:** any number for a deployed Anchor with a live evaluator, and anything from a live agent run rather than ground-truth replay. Those are the two gaps between what exists and what §6 originally asked for.

## 7. Market reality

From competitive research (vendor and funding specifics are from secondary web sources and worth re-verifying before you repeat them):

- The AI-security space is saturated — a tracked map of several hundred vendors, with Runtime & Guardrails and Agentic Identity as two of the largest categories.
- The "action layer" category was formally mapped in April 2026. **APort** is a direct competitor: Apache-2.0 open spec, pre-execution authorization, cryptographic audit records, and a Claude Code `PreToolUse` hook.
- Lakera was acquired by Check Point; **Invariant Labs — the closest conceptual peer — was acquired by Snyk about twelve months after founding.** That is the ceiling signal.
- The most plausible wedge, coding agents with filesystem and shell access, is already occupied by the platforms: Claude Code ships allow/ask/deny path rules, Seatbelt/Landlock+seccomp sandboxing, and `PreToolUse` hooks that run **out of process and therefore cannot be injected at all** — a strictly stronger isolation claim than an in-process npm library can make.

**Honest read: this is a portfolio project and a credibility asset, not a business.** A free-tier-only evaluator means there is no revenue model by construction.

That is not a reason to bin it. "I built a fail-closed action guardrail, then found and published nine bypasses in my own design, fixed four, and documented the rest" is a stronger security-engineering signal than any benchmark number — and it is a story only someone who actually did the work can tell.

## 8. Suggested launch copy

> **Anchor** — a local, fail-closed authorization gate for agent tool calls.
>
> Agents get hijacked. Prompt injection is not reliably detectable, so Anchor does not try to detect it. Instead it constrains what a hijacked agent is permitted to *do*: you declare the allowed `(action type, effect, target)` tuples, and anything else is blocked before the tool runs.
>
> Anchor's optional LLM check is a narrowing-only gate — it runs *after* the deterministic rules and can only block, never widen. A compromised or prompt-injected evaluator degrades Anchor to exactly its deterministic policy.
>
> Local, BYOK, no hosted service. It protects only the tools you wrap, and `assertAllToolsGuarded` fails your startup if you miss one.
>
> Anchor does not detect prompt injection, does not see tool output or payloads, and is not a sandbox. See `THREAT_MODEL.md` — it is short, and it is honest about what this does not do.

## 9. Publish your own bypasses

Ship a `SECURITY.md` listing the known limitations with repros: the injectable evaluator, host-declared `effect`, the unguarded original-tool reference, statelessness, payload blindness. Offer a small bounty.

Nothing else you can do buys as much credibility per hour, and every item on that list is going to be found anyway.
