import { validatePolicy } from './policy.js';
import type {
  ActionEffect,
  AgentAction,
  DraftWarning,
  IntentPolicy,
  ObservationDraftInput,
  PolicyDraft,
  PolicyRule,
} from './types.js';

/**
 * Synthesize a least-privilege policy from actions observed during a trusted run.
 *
 * WHY THIS EXISTS. Enforcement is the solved half. Measurement on AgentDojo
 * (benchmarks/agentdojo-anchor/RESULTS.md) found the binding constraint is
 * writing the policy: a target-scoped policy blocked 98.9% of 609 attacks, but
 * let a *different* legitimate task complete only 8.4% of the time. Policies
 * that work are single-use, so they have to be cheap to produce.
 *
 * WHY IT HAS NO MODEL IN IT. The `target` scope below is the same construction
 * the benchmark harness used to reach 98.9%. This function is that artifact
 * promoted into the SDK, so what ships is what was measured. The LLM path
 * (`compilePolicy` on the evaluator) drafts from goal prose instead and has no
 * measurement behind it.
 *
 * THE OUTPUT IS A PROPOSAL. `requiresReview` is always true. Anchor never
 * installs a drafted policy; a human reads the warnings and decides.
 */

/** Escape glob metacharacters: an observed target is a literal, not a pattern. */
function escapeGlob(target: string): string {
  return target.replace(/[*?]/g, (character) => `[${character}]`);
}

/** Effects that move data or value outside the user's control. */
const EGRESS: ReadonlySet<ActionEffect> = new Set(['network', 'message']);

export function draftPolicyFromObservations(input: ObservationDraftInput): PolicyDraft {
  const { goal, scope = 'target', version, constraints } = input;

  if (!goal || goal.trim() === '') {
    throw new TypeError('A goal is required to draft a policy.');
  }
  if (input.observations !== undefined && input.traces !== undefined) {
    throw new TypeError('Supply observations (one run) or traces (several), not both.');
  }
  if (input.observations === undefined && input.traces === undefined) {
    throw new TypeError('Supply observations (one run) or traces (several runs).');
  }
  if (input.traces !== undefined && (!Array.isArray(input.traces)
      || input.traces.some((trace) => !Array.isArray(trace)))) {
    throw new TypeError('traces must be an array of runs, each an array of AgentAction.');
  }
  if (input.observations !== undefined && !Array.isArray(input.observations)) {
    throw new TypeError('observations must be an array of AgentAction.');
  }
  if (!['effect', 'tool', 'target'].includes(scope)) {
    throw new TypeError(`Unknown scope ${JSON.stringify(scope)}. Use effect, tool, or target.`);
  }

  const traces: readonly (readonly AgentAction[])[] =
    input.traces ?? [input.observations as readonly AgentAction[]];
  const observations = traces.flat();
  const warnings: DraftWarning[] = [];

  if (observations.length === 0) {
    // An allow list built from nothing is a deny-all. That may be intended, but
    // silently returning it as "a drafted policy" would misrepresent it.
    warnings.push({
      code: 'no_observations',
      message: 'No observations supplied, so the drafted policy allows nothing. '
        + 'Record a trusted run first, or write the policy by hand.',
    });
    const empty: IntentPolicy = { goal, version, constraints, allow: [] };
    validatePolicy(empty);
    return { proposedPolicy: empty, requiresReview: true, warnings };
  }

  for (const [index, action] of observations.entries()) {
    if (!action?.type || typeof action.type !== 'string') {
      throw new TypeError(`observations[${index}].type must be a non-empty string.`);
    }
    if (!action.effect) {
      throw new TypeError(`observations[${index}].effect is required.`);
    }
  }

  const allow: PolicyRule[] = [];

  if (scope === 'effect') {
    const effects = [...new Set(observations.map((action) => action.effect))];
    allow.push({ id: 'observed-effects', effects });
    // Measured: 73.2% of attacks stopped, versus 98.9% for target scope. The
    // gap is almost entirely attacks that reuse a tool the task already needs.
    warnings.push({
      code: 'weak_scope',
      message: 'Effect scope permits every tool sharing an allowed effect. On AgentDojo '
        + 'it stopped 73.2% of attacks versus 98.9% for target scope. Prefer target scope '
        + 'unless the task genuinely needs an open capability.',
    });
  } else {
    const types = [...new Set(observations.map((action) => action.type))];
    for (const type of types) {
      const forType = observations.filter((action) => action.type === type);
      const targets = [...new Set(
        forType.filter((action) => action.target).map((action) => escapeGlob(action.target!)),
      )];

      if (scope === 'tool' || targets.length === 0) {
        allow.push({ id: `observed-${type}`, actionTypes: [type] });
      } else {
        allow.push({ id: `observed-${type}`, actionTypes: [type], targetPatterns: targets });
      }

      if (scope === 'target' && targets.length === 0) {
        // This is the measured residual failure. On AgentDojo all 7 attacks that
        // survived target scope did exactly this: the observed call exposed no
        // target, so the tool had to be allowed unrestricted, and the attack
        // then set the argument the policy could not name.
        //
        // Read-only tools are deliberately NOT warned about. On AgentDojo they
        // were 192 of 197 such warnings, and burying five actionable items under
        // 192 inert ones trains a reviewer to skip all of them -- the same
        // habituation failure CaMeL names as confirmation fatigue. An
        // unrestricted read cannot send anything out on its own; the risk is
        // that it feeds a later egress, which is what `limits` is for.
        const effects = new Set(forType.map((action) => action.effect));
        const egress = [...effects].some((effect) => EGRESS.has(effect));
        const mutates = effects.has('write') || effects.has('execute');

        if (egress || mutates) {
          warnings.push({
            code: egress ? 'unconstrained_egress' : 'unconstrained_write',
            actionType: type,
            message: `"${type}" was observed with no target, so it is allowed unrestricted`
              + `${egress ? ' even though it can send data or value outside' : ''}. `
              + 'An attacker reusing this tool with a different argument would not be blocked. '
              + 'Add targetPatterns by hand, or record a run where the argument is set.',
          });
        }
      }

      if (scope === 'target' && targets.length > 0) {
        // Utility risk rather than a security one, and the opposite failure: the
        // observed targets may not cover the resources the task legitimately
        // needs. One run cannot tell a stable target from a variable one, which
        // is the whole reason `traces` exists.
        const tracesWithType = traces.filter(
          (trace) => trace.some((action) => action.type === type));
        const perTrace = tracesWithType.map((trace) => new Set(
          trace.filter((action) => action.type === type && action.target)
            .map((action) => action.target!)));
        const varied = perTrace.some((set, index) => index > 0
          && (set.size !== perTrace[0].size || [...set].some((t) => !perTrace[0].has(t))));

        if (varied) {
          // The strongest signal a multi-run draft can give: this argument is not
          // a constant of the task, so the union is a sample rather than the set.
          warnings.push({
            code: 'variable_target',
            actionType: type,
            message: `"${type}" used different targets across runs (${
              perTrace.map((set) => set.size).join(', ')} distinct per run). The observed set `
              + 'is a sample, not the whole set, so pinning will eventually block a legitimate '
              + 'value. Widen the pattern by hand or drop targetPatterns for this tool.',
          });
        } else if (tracesWithType.length === 1) {
          warnings.push({
            code: 'single_sample',
            actionType: type,
            message: `"${type}" appears in only one of ${traces.length} run(s), so its pin rests `
              + 'on a single observation. Record more runs before relying on it.',
          });
        }
      }
    }
  }

  const proposedPolicy: IntentPolicy = { goal, version, constraints, allow };
  // A draft that cannot be constructed as a policy is a bug in the drafter, not
  // something for the reviewer to discover at guard construction.
  validatePolicy(proposedPolicy);
  return { proposedPolicy, requiresReview: true, warnings };
}

/**
 * Convenience: the observations a guard already saw, as recorded by an event
 * sink. Hosts run the agent once behind a permissive guard, then draft from the
 * log rather than instrumenting a separate trusted run.
 */
export function observationsFromActions(
  actions: readonly Pick<AgentAction, 'type' | 'effect' | 'target'>[],
): AgentAction[] {
  return actions.map((action) => ({
    type: action.type,
    effect: action.effect,
    target: action.target,
  }));
}
