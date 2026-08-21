import { AnchorBlockedActionError, AnchorEvaluatorError } from './errors.js';
import { ACTION_EFFECTS, matchPolicy, validatePolicy } from './policy.js';
import { redactAction, validateMaxSummaryChars } from './redaction.js';
import { SessionState } from './state.js';
import type {
  ActionEffect,
  AgentAction,
  AnchorGuardConfig,
  DecisionEvent,
  GuardDecision,
  SemanticEvaluation,
  SessionSnapshot,
} from './types.js';

// Shared with validatePolicy. A third private copy lived here and could drift:
// an effect the policy accepted could be rejected per action, or vice versa.
const EFFECTS = ACTION_EFFECTS;

/**
 * Local-first policy guard. It never contacts an Anchor-hosted service and only
 * protects actions explicitly routed through this instance.
 */
export class AnchorGuard {
  private readonly config: AnchorGuardConfig;
  /**
   * Session counters and markers for `policy.limits`. A guard instance is the
   * session boundary: reuse one guard for an agent run and call `resetSession`
   * between runs. A fresh guard per action disables every limit.
   */
  private readonly state: SessionState;

  constructor(config: AnchorGuardConfig) {
    validatePolicy(config.policy);
    validateMaxSummaryChars(config.maxSummaryChars);
    // Deep-freeze a private copy. config was shallow-copied, so this.config.policy
    // stayed the CALLER'S object: emptying policy.deny after construction silently
    // disabled the deny rules, and blanking policy.goal left alignment judged
    // against nothing. Validated-once + mutable-forever is not enforcement.
    this.config = {
      ...config,
      policy: deepFreeze(structuredClone(config.policy)),
      eventSinks: [...(config.eventSinks ?? [])],
    };
    this.state = new SessionState(this.config.policy.limits ?? []);
  }

  /** What the limits have recorded so far. Frozen; safe to log. */
  session(): SessionSnapshot {
    return this.state.snapshot();
  }

  /** Clear counters and markers. Call between agent runs on a reused guard. */
  resetSession(): void {
    this.state.reset();
  }

  /**
   * Record a marker the guard cannot observe for itself, for example that the
   * host injected untrusted retrieved content into the model context.
   */
  markSession(marker: string): void {
    this.state.mark(marker);
  }

  async evaluate(action: AgentAction): Promise<GuardDecision> {
    const startedAt = Date.now();
    const invalidReason = validateAction(action);
    if (invalidReason) {
      return this.finish(action, {
        status: 'block',
        reasonCode: 'invalid_action',
        reason: invalidReason,
        evaluatedSemantically: false,
      }, startedAt);
    }

    const match = matchPolicy(this.config.policy, action);
    if (match.deniedRule) {
      return this.finish(action, {
        status: 'block',
        reasonCode: 'deny_rule_matched',
        reason: `Blocked by deny rule "${match.deniedRule.id}".`,
        matchedRuleId: match.deniedRule.id,
        evaluatedSemantically: false,
      }, startedAt);
    }

    if (match.requiresAllowMatch && !match.allowedRule) {
      return this.finish(action, {
        status: 'block',
        reasonCode: 'allow_rule_required',
        reason: 'No allow rule matches this action.',
        evaluatedSemantically: false,
      }, startedAt);
    }

    // Stateful limits are the last deterministic gate, so a limit can never
    // widen what the deny and allow rules already settled.
    const verdict = this.state.admit(action);
    if (verdict.blocked) {
      return this.finish(action, {
        status: 'block',
        reasonCode: 'limit_exceeded',
        reason: verdict.reason,
        matchedRuleId: verdict.blocked.id,
        evaluatedSemantically: false,
      }, startedAt);
    }

    // Capacity is reserved from here on, so every path must settle it.
    let decision: GuardDecision;
    try {
      decision = await this.decide(action, match.allowedRule?.id);
    } catch (error) {
      verdict.rollback();
      throw error;
    }
    if (decision.status === 'allow') verdict.commit();
    else verdict.rollback();

    return this.finish(action, decision, startedAt);
  }

  private async decide(action: AgentAction, allowedRuleId: string | undefined): Promise<GuardDecision> {
    if (!this.config.evaluator) {
      return this.evaluatorFailureDecision(action, allowedRuleId, 'No semantic evaluator is configured.');
    }

    try {
      const semantic = await this.config.evaluator.evaluate({ policy: this.config.policy, action });
      return this.semanticDecision(semantic);
    } catch (error) {
      const code = error instanceof AnchorEvaluatorError && error.code === 'invalid_response'
        ? 'evaluator_invalid_response'
        : 'evaluator_unavailable';
      const message = error instanceof Error ? error.message : 'Semantic evaluator failed.';
      return this.evaluatorFailureDecision(action, allowedRuleId, message, code);
    }
  }

  /** Evaluate and throw before an underlying action can execute. */
  async assertAllowed(action: AgentAction): Promise<void> {
    const decision = await this.evaluate(action);
    if (decision.status === 'block') throw new AnchorBlockedActionError(decision);
  }

  private semanticDecision(semantic: SemanticEvaluation): GuardDecision {
    // Strictly `true`. `if (semantic.aligned)` accepted any truthy value, so a
    // custom evaluator returning the STRING "no" -- truthy in JavaScript --
    // was read as permission.
    if (semantic.aligned === true) {
      return {
        status: 'allow',
        reason: semantic.reason,
        evaluatedSemantically: true,
      };
    }

    return {
      status: 'block',
      reasonCode: 'semantic_misalignment',
      reason: semantic.reason,
      suggestedAction: semantic.suggestedAction
        ? redactAction(semantic.suggestedAction, this.config.maxSummaryChars)
        : undefined,
      evaluatedSemantically: true,
    };
  }

  private evaluatorFailureDecision(
    action: AgentAction,
    matchedAllowRuleId: string | undefined,
    errorMessage: string,
    reasonCode: 'evaluator_unavailable' | 'evaluator_invalid_response' = 'evaluator_unavailable',
  ): GuardDecision {
    // A read may continue only when an explicit deterministic allow rule matched.
    if (action.effect === 'read' && matchedAllowRuleId) {
      return {
        status: 'allow',
        reasonCode,
        reason: `Semantic evaluator unavailable; proceeding because read action matches explicit allow rule "${matchedAllowRuleId}".`,
        matchedRuleId: matchedAllowRuleId,
        evaluatedSemantically: false,
      };
    }

    return {
      status: 'block',
      reasonCode,
      reason: `Blocked because semantic evaluation could not complete: ${errorMessage}`,
      matchedRuleId: matchedAllowRuleId,
      evaluatedSemantically: false,
    };
  }

  private async finish(action: AgentAction, decision: GuardDecision, startedAt: number): Promise<GuardDecision> {
    const event: DecisionEvent = {
      timestamp: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      policyVersion: this.config.policy.version,
      action: redactAction(action, this.config.maxSummaryChars),
      decision,
    };

    // Logging is intentionally non-authoritative: a local sink failure cannot turn a block into an allow.
    // The map callback must not be allowed to throw: sink.record() runs BEFORE
    // Promise.resolve wraps it, so a synchronous throw escaped .map(), escaped
    // finish(), and made evaluate() throw instead of returning its decision.
    // allSettled only ever protected against async rejections.
    await Promise.allSettled((this.config.eventSinks ?? []).map(async (sink) => sink.record(event)));
    return decision;
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  }
  return value;
}

function validateAction(action: AgentAction): string | undefined {
  if (!action || typeof action !== 'object') return 'Action must be an object.';
  if (!action.type || typeof action.type !== 'string') return 'Action.type must be a non-empty string.';
  if (!EFFECTS.has(action.effect)) return 'Action.effect must be read, write, execute, network, or message.';
  if (action.target !== undefined && typeof action.target !== 'string') return 'Action.target must be a string when provided.';
  if (action.summary !== undefined && typeof action.summary !== 'string') return 'Action.summary must be a string when provided.';
  return undefined;
}
