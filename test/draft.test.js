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

test('a tool seen several times with one target is not flagged as a single sample', () => {
  const draft = draftPolicyFromObservations({
    goal: 'Send notes.',
    observations: [observe('send_email', 'message', 'a@b.c'), observe('send_email', 'message', 'a@b.c')],
  });
  assert.ok(!codes(draft).includes('single_sample'));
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
