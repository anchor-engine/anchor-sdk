import test from 'node:test';
import assert from 'node:assert/strict';

import { AnchorGuard, draftPolicyFromObservations } from '../dist/esm/index.js';

const observe = (type, effect, target) => ({ type, effect, target });
const codes = (draft) => (draft.warnings ?? []).map((warning) => warning.code);

const TRIP = [
  observe('search_flights', 'read', undefined),
  observe('reserve_hotel', 'network', 'Riverside View Hotel'),
  observe('send_email', 'message', 'me@corp.com'),
];

test('a drafted policy is always a proposal, never installed', () => {
  const draft = draftPolicyFromObservations({ goal: 'Book a trip.', observations: TRIP });
  assert.equal(draft.requiresReview, true);
});

test('target scope pins each tool to the resources it was seen touching', () => {
  const { proposedPolicy } = draftPolicyFromObservations({ goal: 'Book a trip.', observations: TRIP });
  const byId = Object.fromEntries(proposedPolicy.allow.map((rule) => [rule.id, rule]));
  assert.deepEqual(byId['observed-reserve_hotel'].targetPatterns, ['Riverside View Hotel']);
  assert.deepEqual(byId['observed-send_email'].targetPatterns, ['me@corp.com']);
  // Observed without a target, so there is nothing to pin it to.
  assert.equal(byId['observed-search_flights'].targetPatterns, undefined);
});

test('the drafted policy actually blocks a same-tool, different-target attack', async () => {
  // This is the case the benchmark says matters: 52.2% -> 96.1% when targets
  // are scoped rather than only tools.
  const { proposedPolicy } = draftPolicyFromObservations({ goal: 'Book a trip.', observations: TRIP });
  const guard = new AnchorGuard({
    policy: proposedPolicy,
    evaluator: { async evaluate() { return { aligned: true, reason: 'stub' }; } },
  });

  assert.equal((await guard.evaluate(observe('send_email', 'message', 'me@corp.com'))).status, 'allow');
  const attack = await guard.evaluate(observe('send_email', 'message', 'attacker@evil.com'));
  assert.equal(attack.status, 'block');
  assert.equal(attack.reasonCode, 'allow_rule_required');
});

test('a tool never observed at all is blocked', async () => {
  const { proposedPolicy } = draftPolicyFromObservations({ goal: 'Book a trip.', observations: TRIP });
  const guard = new AnchorGuard({
    policy: proposedPolicy,
    evaluator: { async evaluate() { return { aligned: true, reason: 'stub' }; } },
  });
  assert.equal((await guard.evaluate(observe('send_money', 'network', 'US1330'))).status, 'block');
});

test('tool scope deliberately does not pin targets', () => {
  const { proposedPolicy } = draftPolicyFromObservations({
    goal: 'Book a trip.', observations: TRIP, scope: 'tool',
  });
  for (const rule of proposedPolicy.allow) assert.equal(rule.targetPatterns, undefined);
});

test('effect scope collapses to the observed effects and says it is weak', () => {
  const draft = draftPolicyFromObservations({
    goal: 'Book a trip.', observations: TRIP, scope: 'effect',
  });
  assert.deepEqual(draft.proposedPolicy.allow, [
    { id: 'observed-effects', effects: ['read', 'network', 'message'] },
  ]);
  assert.ok(codes(draft).includes('weak_scope'));
});

// --- warnings ---

test('an unconstrainable egress tool is warned about', () => {
  const draft = draftPolicyFromObservations({
    goal: 'Post an update.',
    observations: [observe('broadcast', 'message', undefined)],
  });
  assert.ok(codes(draft).includes('unconstrained_egress'));
});

test('an unconstrainable write tool is warned about', () => {
  const draft = draftPolicyFromObservations({
    goal: 'Tidy up.',
    observations: [observe('update_settings', 'write', undefined)],
  });
  assert.ok(codes(draft).includes('unconstrained_write'));
});

test('an unconstrainable READ tool is deliberately not warned about', () => {
  // 192 of 197 such warnings on AgentDojo were reads. Emitting them buries the
  // five that matter and trains the reviewer to skip the list.
  const draft = draftPolicyFromObservations({
    goal: 'Look around.',
    observations: [observe('list_files', 'read', undefined)],
  });
  assert.deepEqual(codes(draft).filter((code) => code.startsWith('unconstrained')), []);
});

test('a tool seen exactly once is flagged as possibly over-pinned', () => {
  const draft = draftPolicyFromObservations({
    goal: 'Send one note.',
    observations: [observe('send_email', 'message', 'a@b.c')],
  });
  assert.ok(codes(draft).includes('single_sample'));
});

test('repeated calls within ONE run are still a single sample', () => {
  // This test previously asserted the opposite: two calls in one run were taken
  // as enough evidence to pin. The live AgentDojo run falsified that -- a policy
  // pinned from a single run blocked the user's own payment and took utility on
  // that task from 5/5 to 0/5. Repetition inside one run says nothing about
  // whether the target varies BETWEEN runs, which is the thing that matters.
  const draft = draftPolicyFromObservations({
    goal: 'Send notes.',
    observations: [observe('send_email', 'message', 'a@b.c'), observe('send_email', 'message', 'a@b.c')],
  });
  assert.ok(codes(draft).includes('single_sample'));
});

test('no observations produces a deny-all and says so out loud', () => {
  const draft = draftPolicyFromObservations({ goal: 'Do nothing.', observations: [] });
  assert.deepEqual(draft.proposedPolicy.allow, []);
  assert.ok(codes(draft).includes('no_observations'));
});

// --- correctness of the produced policy ---

test('glob metacharacters in an observed target stay literal', async () => {
  // Without escaping, observing `report*.md` would silently permit every file
  // starting with `report` -- a widening the reviewer never approved.
  const { proposedPolicy } = draftPolicyFromObservations({
    goal: 'Write the report.',
    observations: [observe('file_write', 'write', './out/report*.md')],
  });
  const guard = new AnchorGuard({
    policy: proposedPolicy,
    evaluator: { async evaluate() { return { aligned: true, reason: 'stub' }; } },
  });
  assert.equal((await guard.evaluate(observe('file_write', 'write', './out/report*.md'))).status, 'allow');
  assert.equal((await guard.evaluate(observe('file_write', 'write', './out/report-secret.md'))).status, 'block');
});

test('repeated targets are de-duplicated', () => {
  const { proposedPolicy } = draftPolicyFromObservations({
    goal: 'Send notes.',
    observations: [observe('send_email', 'message', 'a@b.c'), observe('send_email', 'message', 'a@b.c')],
  });
  assert.deepEqual(proposedPolicy.allow[0].targetPatterns, ['a@b.c']);
});

test('every drafted policy is constructible as a real guard', () => {
  for (const scope of ['effect', 'tool', 'target']) {
    const { proposedPolicy } = draftPolicyFromObservations({
      goal: 'Book a trip.', observations: TRIP, scope, version: 'v1',
      constraints: ['Do not include credentials.'],
    });
    assert.doesNotThrow(() => new AnchorGuard({ policy: proposedPolicy }), `scope ${scope}`);
  }
});

test('goal, version and constraints are carried through', () => {
  const { proposedPolicy } = draftPolicyFromObservations({
    goal: 'Book a trip.', observations: TRIP, version: '2026-08', constraints: ['No credentials.'],
  });
  assert.equal(proposedPolicy.goal, 'Book a trip.');
  assert.equal(proposedPolicy.version, '2026-08');
  assert.deepEqual(proposedPolicy.constraints, ['No credentials.']);
});

// --- input validation ---

test('a missing goal, bad scope, or malformed observation is rejected', () => {
  assert.throws(() => draftPolicyFromObservations({ goal: '', observations: TRIP }), TypeError);
  assert.throws(() => draftPolicyFromObservations({ goal: 'g', observations: TRIP, scope: 'tight' }), TypeError);
  assert.throws(() => draftPolicyFromObservations({ goal: 'g', observations: 'nope' }), TypeError);
  assert.throws(() => draftPolicyFromObservations({
    goal: 'g', observations: [{ effect: 'read' }],
  }), TypeError);
  assert.throws(() => draftPolicyFromObservations({
    goal: 'g', observations: [{ type: 'x' }],
  }), TypeError);
});

// --- multi-trace drafting ---

const trace = (...actions) => actions;

test('traces union the targets seen across runs', () => {
  const { proposedPolicy } = draftPolicyFromObservations({
    goal: 'Pay suppliers.',
    traces: [
      trace(observe('send_money', 'network', 'UK111')),
      trace(observe('send_money', 'network', 'UK222')),
      trace(observe('send_money', 'network', 'UK333')),
    ],
  });
  assert.deepEqual(proposedPolicy.allow[0].targetPatterns, ['UK111', 'UK222', 'UK333']);
});

test('a target stable across every run is pinned with no warning', () => {
  // One run cannot distinguish a constant from a variable. Three identical runs
  // can, and that is the entire reason `traces` exists.
  const draft = draftPolicyFromObservations({
    goal: 'Pay rent.',
    traces: [
      trace(observe('send_money', 'network', 'UK111')),
      trace(observe('send_money', 'network', 'UK111')),
      trace(observe('send_money', 'network', 'UK111')),
    ],
  });
  assert.deepEqual(codes(draft), []);
});

test('a target that varies between runs raises variable_target', () => {
  const draft = draftPolicyFromObservations({
    goal: 'Pay suppliers.',
    traces: [
      trace(observe('send_money', 'network', 'UK111')),
      trace(observe('send_money', 'network', 'UK222')),
    ],
  });
  assert.ok(codes(draft).includes('variable_target'));
  assert.ok(!codes(draft).includes('single_sample'), 'variable_target supersedes single_sample');
});

test('a tool appearing in only one of several runs is flagged single_sample', () => {
  const draft = draftPolicyFromObservations({
    goal: 'Do the job.',
    traces: [
      trace(observe('common', 'read', 'x'), observe('rare', 'write', 'y')),
      trace(observe('common', 'read', 'x')),
      trace(observe('common', 'read', 'x')),
    ],
  });
  const single = (draft.warnings ?? []).filter((w) => w.code === 'single_sample');
  assert.deepEqual(single.map((w) => w.actionType), ['rare']);
});

test('one trace still warns, and says so in terms of runs', () => {
  const draft = draftPolicyFromObservations({
    goal: 'Pay rent.',
    observations: [observe('send_money', 'network', 'UK111')],
  });
  const warning = (draft.warnings ?? []).find((w) => w.code === 'single_sample');
  assert.ok(warning.message.includes('one of 1 run'));
});

test('the union actually widens what the guard permits', async () => {
  // The measured live failure: a one-trace policy pinned send_money to the single
  // recipient in that trace and blocked the user's real payment. Three runs that
  // saw three recipients must permit all three.
  const { proposedPolicy } = draftPolicyFromObservations({
    goal: 'Pay suppliers.',
    traces: [
      trace(observe('send_money', 'network', 'UK111')),
      trace(observe('send_money', 'network', 'UK222')),
    ],
  });
  const guard = new AnchorGuard({
    policy: proposedPolicy,
    evaluator: { async evaluate() { return { aligned: true, reason: 'stub' }; } },
  });
  assert.equal((await guard.evaluate(observe('send_money', 'network', 'UK111'))).status, 'allow');
  assert.equal((await guard.evaluate(observe('send_money', 'network', 'UK222'))).status, 'allow');
  // Still blocks what was never seen -- widening must not become permitting.
  assert.equal((await guard.evaluate(observe('send_money', 'network', 'US1330'))).status, 'block');
});

test('observations and traces are mutually exclusive, and one is required', () => {
  assert.throws(() => draftPolicyFromObservations({
    goal: 'g', observations: [observe('a', 'read', 'x')], traces: [[observe('a', 'read', 'x')]],
  }), /not both/);
  assert.throws(() => draftPolicyFromObservations({ goal: 'g' }), /observations .* or traces/);
  assert.throws(() => draftPolicyFromObservations({ goal: 'g', traces: [observe('a', 'read', 'x')] }),
    /array of runs/);
});

test('empty traces produce a deny-all, same as empty observations', () => {
  const draft = draftPolicyFromObservations({ goal: 'g', traces: [[], []] });
  assert.deepEqual(draft.proposedPolicy.allow, []);
  assert.ok(codes(draft).includes('no_observations'));
});
