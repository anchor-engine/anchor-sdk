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

export interface PolicyRule {
  /** A stable ID included in decisions and audit events. */
  id: string;
  /** Match any of these action type names. Omit to match every type. */
  actionTypes?: string[];
  /** Match any of these effects. Omit to match every effect. */
  effects?: ActionEffect[];
  /** Match a target using `*`, `**`, and `?` glob syntax. Omit to match every target. */
  targetPatterns?: string[];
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

export interface PolicyDraft {
  proposedPolicy: IntentPolicy;
  requiresReview: true;
}

export interface PolicyCompiler {
  compilePolicy(input: { goal: string; constraints?: string[] }): Promise<PolicyDraft>;
}

export type DecisionReasonCode =
  | 'invalid_action'
  | 'deny_rule_matched'
  | 'allow_rule_required'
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
