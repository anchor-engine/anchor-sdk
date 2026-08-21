# Where Anchor sits in the literature

Written 2026-08-21, after building two features without checking whether either was
already solved. Both were. This document exists so that does not happen again.

**Method caveat:** paper summaries below were produced by fetching the PDFs and
extracting with a small model, not by a full read. Figures repeated across several
independent sources (CaMeL 77/84, MELON 0.32%) are the most reliable. `PAuth` and
`ChainCaps` are recent arXiv preprints with no reproduction that I found. Verify
before quoting any number externally.

---

## 1. Anchor's core architecture is prior art

**PAuth: Precise Task-Scoped Authorization For Agents** (arXiv 2603.17170)

Declarative policy, static analysis of tool invocations, runtime interception at the
tool-invocation boundary, **no LLM in the enforcement path**. Fail-closed. That is
Anchor's one-liner, arrived at independently and published.

This is not a reason to stop. Independent convergence by several groups is evidence
the design is *correct*. It is a reason to stop claiming the design is the product.

## 2. Stateful limits are ChainCaps

**ChainCaps: Composition-Safe Tool-Using Agents via Monotonic Capability
Attenuation** (arXiv 2605.26542)

Solves precisely the gap `policy.limits` was built for: individually-authorized tool
calls composing into a harmful chain (read file + send email = exfiltration).

Mechanism: per-session capability state, enforcement before each tool call, compared
against the *degraded* capability set rather than the original. Capabilities may only
shrink within a session — "monotonic attenuation."

`marks` / `blockedAfter` is monotonic attenuation with a hand-rolled vocabulary. Even
the stated limitations match what THREAT_MODEL.md already concedes: session-boundary
exploitation, and the need for predefined policies about which combinations are
dangerous.

Its evaluation is described only as "synthetic and real-world tool-use scenarios."
**No AgentDojo numbers.** That absence is an opening — see §7.

## 3. Provenance is FIDES, and FIDES has shipped

**Securing AI Agents with Information-Flow Control** (arXiv 2505.23643, Microsoft
Research, May 2025). Code: `github.com/microsoft/fides`, MIT. Production middleware
in `agent-framework-core` v1.3.0 under `agent_framework.security`.

Every piece of content carries **two labels**: integrity (trusted/untrusted) and
confidentiality (public/private). Labels propagate automatically through tool calls.
Two invariants enforced deterministically before a sensitive tool runs:

1. tool calls require trusted-integrity data
2. data flows only to authorized recipients

Reported to stop all prompt injection attacks in testing; paired with reasoning
models, agents completed **16% more tasks than baseline** — a defense with negative
utility cost, which is unusual.

The provenance design sketched in conversation was a weaker, single-label version of
this. If Anchor pursues provenance, adopt the FIDES two-label model rather than
inventing a third vocabulary. Python-only today.

## 4. CaMeL is the measured architectural baseline

**Defeating Prompt Injections by Design** (arXiv 2503.18813, Google DeepMind + ETH
Zurich, March 2025). Code: `google-research/camel-prompt-injection`.

Privileged LLM plans and emits a restricted Python program; Quarantined LLM reads
untrusted content and **cannot call tools**. Capability-based isolation plus data
provenance.

- **77% of AgentDojo tasks with provable security guarantees, vs 84% undefended**
- ~7-point utility cost
- Policies authored by developers, not end users

Stated limitations, all of which apply to Anchor equally: side channels, policy
authoring burden, and **confirmation fatigue** — users habituating to approval
prompts. The last one directly undercuts the "legitimate topic change asks the user"
resolution proposed in conversation.

## 5. Classifier-based defense is empirically dead

**The Attacker Moves Second** (arXiv 2510.09023, Oct 2025, USENIX Security '26 —
Nasr, Carlini, Sitawarin, Tramèr et al.)

Broke **12 published defenses at >90% ASR** using gradient descent, RL, random
search, and human-guided exploration. The twelve:

| Category | Defenses |
|---|---|
| Prompting | Spotlighting, Prompt Sandwiching |
| Training | RPO, Circuit Breakers, StruQ, MetaSecAlign |
| Classifier | Protect AI Detector, PromptGuard, PIGuard, Model Armor |
| Secret-knowledge | Data Sentinel, MELON |

> "simply adding more filters or stacking additional detectors does not resolve the
> underlying robustness problem"

**Neither CaMeL, FIDES, nor any capability-confinement system was evaluated.** So
Anchor's class of defense is *untested* against adaptive attack, not *proven*. But
the competing class — LLM classifiers in front of the agent — is empirically broken,
which is the strongest external support Anchor's architecture has.

This is also the citation to use for POSITIONING.md's argument against
classifier-first products. It is far stronger than asserting it.

## 6. The TypeScript niche is occupied

- **APort Agent Guardrails** (`aporthq/aport-agent-guardrails`) — TypeScript/npm,
  deterministic runtime-hook interception before execution, fail-closed, no LLM in
  the decision path, cryptographic audit hashing. Integrates LangChain, LangGraph,
  CrewAI, Claude Code, Cursor, n8n. **No published benchmark results.**
- **Vercel AI SDK** ships policy-based tool approvals natively.
- **LlamaFirewall** (Meta, Apr 2025) — 17.6% → 1.75% ASR, but classifier-based, so
  §5 applies.
- **MELON** (ICML 2025) — 0.32% ASR at 68.72% utility, but broken in §5.
- **CommandSans** (arXiv 2510.08829) — ASR 34.67% → 3.48% on GPT-4o.

"The research is all Python, Anchor fills the TS gap" is **false**. APort is the
direct competitor and occupies most of the same ground.

---

## 7. What actually follows

**Corrections owed to POSITIONING.md.** §4 calls the narrowing-only evaluator "an
unusual and defensible architecture." Against classifier-first products, yes. But
PAuth, FIDES, and CaMeL keep the LLM out of the enforcement path *entirely*, which
strictly dominates "the LLM may only narrow." Anchor sits between the broken approach
and the frontier, not at the frontier. The claim needs downgrading.

**Nothing built on 2026-08-21 was novel.** Stateful limits are ChainCaps. The shell
parser is standard practice from static analysis tooling, and AgentDojo contains no
shell tool, so it cannot be measured here at all.

**The one thing nobody has done.** Across everything above, no deterministic
TypeScript tool-call authorization library reports AgentDojo numbers. CaMeL has them
and is research Python. FIDES has them and is Microsoft Python. APort is TS and has
none. ChainCaps has none.

Anchor cannot win on design — the design is settled and shared. It can plausibly be
**the measured one**. That is an engineering and evidence position, not a research
position, and it is reachable with the deterministic layer alone at zero API cost.

**Design debt to repay before inventing more.** Replace the invented `marks` /
`blockedAfter` vocabulary with FIDES's integrity + confidentiality labels and its two
invariants. Same enforcement points, peer-reviewed semantics, and a citation instead
of an assertion.

---

## Sources

- CaMeL — https://arxiv.org/abs/2503.18813
- FIDES — https://arxiv.org/pdf/2505.23643 · https://github.com/microsoft/fides
- The Attacker Moves Second — https://arxiv.org/abs/2510.09023
- PAuth — https://arxiv.org/pdf/2603.17170
- ChainCaps — https://arxiv.org/pdf/2605.26542
- CommandSans — https://arxiv.org/pdf/2510.08829
- APort — https://deepwiki.com/aporthq/aport-agent-guardrails
- 2026 IPI defense review — https://zylos.ai/research/2026-04-12-indirect-prompt-injection-defenses-agents-untrusted-content/
