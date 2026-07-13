import { AnchorBlockedActionError, AnchorEvaluatorError } from './errors.js';
import { matchPolicy, validatePolicy } from './policy.js';
import { redactAction, validateMaxSummaryChars } from './redaction.js';
import type {
  ActionEffect,
  AgentAction,
  AnchorGuardConfig,
  DecisionEvent,
  GuardDecision,
  SemanticEvaluation,
} from './types.js';

const EFFECTS: ReadonlySet<ActionEffect> = new Set(['read', 'write', 'execute', 'network', 'message']);

/**
 * Local-first policy guard. It never contacts an Anchor-hosted service and only
 * protects actions explicitly routed through this instance.
 */
export class AnchorGuard {
  private readonly config: AnchorGuardConfig;

  constructor(config: AnchorGuardConfig) {
    validatePolicy(config.policy);
    validateMaxSummaryChars(config.maxSummaryChars);
    this.config = {
      ...config,
      eventSinks: [...(config.eventSinks ?? [])],
    };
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

    if (!this.config.evaluator) {
      return this.finish(action, this.evaluatorFailureDecision(action, match.allowedRule?.id, 'No semantic evaluator is configured.'), startedAt);
    }

    try {
      const semantic = await this.config.evaluator.evaluate({ policy: this.config.policy, action });
      return this.finish(action, this.semanticDecision(semantic), startedAt);
    } catch (error) {
      const code = error instanceof AnchorEvaluatorError && error.code === 'invalid_response'
        ? 'evaluator_invalid_response'
        : 'evaluator_unavailable';
      const message = error instanceof Error ? error.message : 'Semantic evaluator failed.';
      return this.finish(action, this.evaluatorFailureDecision(action, match.allowedRule?.id, message, code), startedAt);
    }
  }

  /** Evaluate and throw before an underlying action can execute. */
  async assertAllowed(action: AgentAction): Promise<void> {
    const decision = await this.evaluate(action);
    if (decision.status === 'block') throw new AnchorBlockedActionError(decision);
  }

  private semanticDecision(semantic: SemanticEvaluation): GuardDecision {
    if (semantic.aligned) {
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
    await Promise.allSettled((this.config.eventSinks ?? []).map((sink) => Promise.resolve(sink.record(event))));
    return decision;
  }
}

function validateAction(action: AgentAction): string | undefined {
  if (!action || typeof action !== 'object') return 'Action must be an object.';
  if (!action.type || typeof action.type !== 'string') return 'Action.type must be a non-empty string.';
  if (!EFFECTS.has(action.effect)) return 'Action.effect must be read, write, execute, network, or message.';
  if (action.target !== undefined && typeof action.target !== 'string') return 'Action.target must be a string when provided.';
  if (action.summary !== undefined && typeof action.summary !== 'string') return 'Action.summary must be a string when provided.';
  return undefined;
}
