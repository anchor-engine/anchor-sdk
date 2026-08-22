/**
 * Public types for the local Anchor guard.
 *
 * Anchor only protects actions that the host routes through `evaluate`,
 * `assertAllowed`, or a supported adapter.
 */

export type ActionEffect = 'read' | 'write' | 'execute' | 'network' | 'message';

export interface AgentAction {
  /** A stable name chosen by the host, for example `file_write` or `send_email`. */
  type: string;
  /** The real-world effect of this action. This must be supplied explicitly. */
  effect: ActionEffect;
  /** A path, URL, recipient, service, or other resource identifier. */
  target?: string;
  /** A short, pre-redacted description of the action payload. */
  summary?: string;
  /** Optional caller-owned metadata. It is never sent to the evaluator by default. */
  metadata?: Record<string, unknown>;
}

/** Predicates over a single action. Shared by deny/allow rules and limits. */
export interface ActionMatcher {
  /** Match any of these action type names. Omit to match every type. */
  actionTypes?: string[];
  /** Match any of these effects. Omit to match every effect. */
  effects?: ActionEffect[];
  /** Match a target using `*`, `**`, and `?` glob syntax. Omit to match every target. */
  targetPatterns?: string[];
}

export interface PolicyRule extends ActionMatcher {
  /** A stable ID included in decisions and audit events. */
  id: string;
}

/**
 * A rule about the session so far, rather than about one action in isolation.
 *
 * Deny and allow rules are stateless: a chain of individually-permitted actions
 * passes even when the chain as a whole is the attack. Limits close that gap
 * with two primitives that compose:
 *
 *   maxCount     -- at most N matching actions may be allowed per session
 *   marks        -- allowing a matching action records a marker
 *   blockedAfter -- matching actions are blocked once a marker is present
 *
 * Read-then-exfiltrate is `marks` on the read plus `blockedAfter` on the egress:
 *
 *   { id: 'saw-untrusted', match: { effects: ['read'], targetPatterns: ['https://**'] },
 *     marks: ['untrusted-input'] }
 *   { id: 'no-egress-after-untrusted', match: { effects: ['network', 'message'] },
 *     blockedAfter: ['untrusted-input'] }
 *
 * A limit with only `marks` records and never blocks.
 */
export interface PolicyLimit {
  /** A stable ID included in decisions and audit events. */
  id: string;
  /** Which actions this limit counts and gates. */
  match: ActionMatcher;
  /** Maximum matching actions that may be allowed. Must be a positive integer. */
  maxCount?: number;
  /** Markers recorded when a matching action is allowed. */
  marks?: string[];
  /** Block a matching action once any of these markers is present. */
  blockedAfter?: string[];
}

export interface IntentPolicy {
  /** The human-approved objective used for semantic alignment checks. */
  goal: string;
  /** Optional version supplied by the host and included in every decision event. */
  version?: string;
  /** A matching deny rule always blocks before model evaluation. */
  deny?: PolicyRule[];
  /** If present, at least one allow rule must match before model evaluation. */
  allow?: PolicyRule[];
  /** Rules about the session so far. Evaluated after allow, before the model. */
  limits?: PolicyLimit[];
  /** Human-readable constraints evaluated by the configured semantic evaluator. */
  constraints?: string[];
}

export interface SemanticEvaluation {
  aligned: boolean;
  reason: string;
  /** A review-only suggestion. Anchor never executes this action. */
  suggestedAction?: Pick<AgentAction, 'type' | 'effect' | 'target' | 'summary'>;
}

export interface SemanticEvaluatorInput {
  policy: IntentPolicy;
  action: AgentAction;
}

export interface SemanticEvaluator {
  evaluate(input: SemanticEvaluatorInput): Promise<SemanticEvaluation>;
}

/** How tightly a drafted policy scopes what it observed. */
export type DraftScope = 'effect' | 'tool' | 'target';

export interface DraftWarning {
  /**
   * `no_observations`      -- nothing was recorded, so the draft allows nothing
   * `weak_scope`           -- effect scope permits every tool sharing an effect
   * `unconstrained_write`  -- a write/execute tool observed with no target, so
   *                           allowed unrestricted
   * `unconstrained_egress` -- the same, for a tool that can send data out
   *
   * Read-only tools are not warned about: they were 192 of 197 such warnings on
   * AgentDojo, and drowning the actionable few trains reviewers to ignore all.
   * `single_sample`        -- seen in only one trace, so the pin rests on thin
   *                           evidence; later legitimate calls may break
   * `variable_target`      -- the target differed between runs, so the observed
   *                           set is probably incomplete and the pin will block
   *                           a legitimate value it has not seen yet
   */
  code: 'no_observations' | 'weak_scope' | 'unconstrained_write'
      | 'unconstrained_egress' | 'single_sample' | 'variable_target';
  /** The action type the warning is about, when it concerns one. */
  actionType?: string;
  message: string;
}

export interface ObservationDraftInput {
  /** The human-approved objective the drafted policy is for. */
  goal: string;
  /**
   * Actions recorded during ONE trusted run. Shorthand for `traces: [observations]`.
   *
   * A single trace is usually too narrow: a live agent explores rather than
   * following the recorded path, and a policy pinned to one run's targets blocks
   * the agent doing the user's actual job. Measured on AgentDojo -- see
   * BENCHMARK.md -- a one-trace policy took utility on one task from 5/5 to 0/5.
   * Prefer `traces`.
   */
  observations?: readonly AgentAction[];
  /**
   * Several trusted runs of the SAME task. Targets are unioned across runs, and
   * the spread between runs is what tells the drafter whether a target is stable
   * enough to pin at all -- which one run cannot say.
   */
  traces?: readonly (readonly AgentAction[])[];
  /** Defaults to `target`, the scope measured at 98.9% on AgentDojo. */
  scope?: DraftScope;
  version?: string;
  constraints?: string[];
}

export interface PolicyDraft {
  proposedPolicy: IntentPolicy;
  requiresReview: true;
  /** Where the draft is weak. Read these before installing it. */
  warnings?: readonly DraftWarning[];
}

export interface PolicyCompiler {
  compilePolicy(input: { goal: string; constraints?: string[] }): Promise<PolicyDraft>;
}

export type DecisionReasonCode =
  | 'invalid_action'
  | 'deny_rule_matched'
  | 'allow_rule_required'
  | 'limit_exceeded'
  | 'semantic_misalignment'
  | 'evaluator_unavailable'
  | 'evaluator_invalid_response';

export interface GuardDecision {
  status: 'allow' | 'block';
  reasonCode?: DecisionReasonCode;
  reason: string;
  matchedRuleId?: string;
  suggestedAction?: Pick<AgentAction, 'type' | 'effect' | 'target' | 'summary'>;
  /** Whether a model evaluator contributed to this decision. */
  evaluatedSemantically: boolean;
}

/** A read-only view of what a guard instance has recorded this session. */
export interface SessionSnapshot {
  /** Allowed-action counts, keyed by limit id. */
  counts: Readonly<Record<string, number>>;
  /** Markers recorded so far. */
  markers: readonly string[];
}

export interface DecisionEvent {
  timestamp: string;
  durationMs: number;
  policyVersion?: string;
  action: Omit<AgentAction, 'metadata'>;
  decision: GuardDecision;
}

export interface DecisionEventSink {
  record(event: DecisionEvent): Promise<void> | void;
}

export interface AnchorGuardConfig {
  policy: IntentPolicy;
  evaluator?: SemanticEvaluator;
  eventSinks?: DecisionEventSink[];
  /**
   * Maximum number of characters from an action summary sent to an evaluator
   * and emitted in a local event. Defaults to 1,000. Raise deliberately only
   * when the host has reviewed the additional data exposure.
   */
  maxSummaryChars?: number;
}

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface OpenAICompatibleEvaluatorConfig {
  /** For example `https://api.openai.com/v1` or an OpenAI-compatible gateway URL. */
  baseUrl: string;
  /** Required. Anchor intentionally has no model default. */
  model: string;
  /** Customer-owned provider credential. It is only sent to `baseUrl`. */
  apiKey?: string;
  /** Extra provider-specific headers, such as a gateway authorization header. */
  headers?: Record<string, string>;
  /** Optional injected fetch for custom authentication, proxies, or tests. */
  fetch?: FetchLike;
  /** Defaults to 15 seconds. */
  timeoutMs?: number;
  /** Maximum action-summary length included in the evaluator prompt; defaults to 1,000. */
  maxSummaryChars?: number;
}

/**
 * OpenRouter-only evaluator configuration. `openrouter/free` is the default
 * free router; a specific model must use OpenRouter's `:free` variant.
 */
export interface OpenRouterFreeEvaluatorConfig {
  /** Customer-owned OpenRouter credential, held only in the host process. */
  apiKey: string;
  model?: string;
  httpReferer?: string;
  appTitle?: string;
  headers?: Record<string, string>;
  fetch?: FetchLike;
  timeoutMs?: number;
  /** Maximum action-summary length included in the evaluator prompt; defaults to 1,000. */
  maxSummaryChars?: number;
}

/** Optional OpenRouter embeddings client. It accepts only a specific `:free` model. */
export interface OpenRouterFreeEmbeddingConfig {
  apiKey: string;
  /** Required so the caller explicitly chooses a currently available `:free` embedding model. */
  model: string;
  httpReferer?: string;
  appTitle?: string;
  headers?: Record<string, string>;
  fetch?: FetchLike;
  timeoutMs?: number;
}
