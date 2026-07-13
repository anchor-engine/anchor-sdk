import type { PolicyCompiler, PolicyDraft, SemanticEvaluation, SemanticEvaluator, SemanticEvaluatorInput } from './types.js';

/** Deterministic evaluator for tests and local examples. It never calls a network service. */
export class FakeEvaluator implements SemanticEvaluator, PolicyCompiler {
  constructor(
    private readonly evaluation: SemanticEvaluation | Error = { aligned: true, reason: 'Test evaluator approved the action.' },
    private readonly draft?: PolicyDraft,
  ) {}

  async evaluate(_input: SemanticEvaluatorInput): Promise<SemanticEvaluation> {
    if (this.evaluation instanceof Error) throw this.evaluation;
    return this.evaluation;
  }

  async compilePolicy(_input: { goal: string; constraints?: string[] }): Promise<PolicyDraft> {
    if (!this.draft) throw new Error('FakeEvaluator was not configured with a policy draft.');
    return this.draft;
  }
}
