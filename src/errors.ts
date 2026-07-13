import type { GuardDecision } from './types.js';

export class AnchorError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AnchorError';
  }
}

/** Thrown only by `assertAllowed` or a guarded tool before the underlying action runs. */
export class AnchorBlockedActionError extends AnchorError {
  readonly decision: GuardDecision;

  constructor(decision: GuardDecision) {
    super(decision.reason);
    this.name = 'AnchorBlockedActionError';
    this.decision = decision;
  }
}

export class AnchorEvaluatorError extends AnchorError {
  readonly code: 'unavailable' | 'invalid_response';

  constructor(code: 'unavailable' | 'invalid_response', message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AnchorEvaluatorError';
    this.code = code;
  }
}
