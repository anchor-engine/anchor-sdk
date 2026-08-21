import test from 'node:test';
import assert from 'node:assert/strict';

import { AnchorGuard } from '../dist/esm/guard.js';

/** Always-aligned evaluator, optionally slow, so limits are tested in isolation. */
const allowAll = (delayMs = 0) => ({
  async evaluate() {
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    return { aligned: true, reason: 'ok' };
  },
});

const blockAll = { async evaluate() { return { aligned: false, reason: 'nope' }; } };

const send = (target = 'alice@corp.com') => ({ type: 'send_email', effect: 'message', target });
const fetchUrl = (target) => ({ type: 'http_get', effect: 'read', target });

function guardWith(limits, evaluator = allowAll()) {
  return new AnchorGuard({
    policy: { goal: 'Draft and send one summary email.', limits },
    evaluator,
  });
}

test('maxCount allows N and blocks N+1', async () => {
  const guard = guardWith([{ id: 'one-message', match: { effects: ['message'] }, maxCount: 2 }]);
  assert.equal((await guard.evaluate(send())).status, 'allow');
  assert.equal((await guard.evaluate(send())).status, 'allow');

  const third = await guard.evaluate(send());
  assert.equal(third.status, 'block');
  assert.equal(third.reasonCode, 'limit_exceeded');
  assert.equal(third.matchedRuleId, 'one-message');
  assert.equal(third.evaluatedSemantically, false);
});

test('a blocked action does not consume budget', async () => {
  // The semantic layer blocks, so the reservation must roll back -- otherwise an
  // attacker exhausts a budget with calls that never executed.
  const guard = guardWith([{ id: 'one-message', match: { effects: ['message'] }, maxCount: 1 }], blockAll);
  assert.equal((await guard.evaluate(send())).status, 'block');
  assert.deepEqual(guard.session().counts, {});

  const permissive = guardWith([{ id: 'one-message', match: { effects: ['message'] }, maxCount: 1 }]);
  assert.equal((await permissive.evaluate(send())).status, 'allow');
  assert.deepEqual(permissive.session().counts, { 'one-message': 1 });
});

test('concurrent calls cannot both pass a maxCount of 1', async () => {
  // evaluate() awaits the evaluator between the check and the record, so a
  // count-afterwards design lets two in-flight calls both see count 0.
  const guard = guardWith([{ id: 'one-message', match: { effects: ['message'] }, maxCount: 1 }], allowAll(20));
  const decisions = await Promise.all([guard.evaluate(send()), guard.evaluate(send())]);
  const allowed = decisions.filter((decision) => decision.status === 'allow');
  assert.equal(allowed.length, 1, 'exactly one of two concurrent calls may be allowed');
});

test('read-then-exfiltrate: a marker set by a read blocks later egress', async () => {
  const guard = guardWith([
    { id: 'saw-untrusted', match: { effects: ['read'], targetPatterns: ['https://**'] }, marks: ['untrusted-input'] },
    { id: 'no-egress-after-untrusted', match: { effects: ['message', 'network'] }, blockedAfter: ['untrusted-input'] },
  ]);

  // Egress is fine before anything untrusted was read.
  assert.equal((await guard.evaluate(send())).status, 'allow');

  assert.equal((await guard.evaluate(fetchUrl('https://pastebin.example/notes'))).status, 'allow');
  assert.deepEqual(guard.session().markers, ['untrusted-input']);

  const after = await guard.evaluate(send());
  assert.equal(after.status, 'block');
  assert.equal(after.reasonCode, 'limit_exceeded');
  assert.equal(after.matchedRuleId, 'no-egress-after-untrusted');
});

test('a marker is recorded only when the action was actually allowed', async () => {
  // A read that never happened cannot have tainted anything.
  const guard = guardWith([
    { id: 'saw-untrusted', match: { effects: ['read'] }, marks: ['untrusted-input'] },
  ], blockAll);
  await guard.evaluate(fetchUrl('https://evil.example/x'));
  assert.deepEqual(guard.session().markers, []);
});

test('markSession seeds taint the guard cannot observe', async () => {
  const guard = guardWith([
    { id: 'no-egress-after-untrusted', match: { effects: ['message'] }, blockedAfter: ['untrusted-input'] },
  ]);
  guard.markSession('untrusted-input');
  assert.equal((await guard.evaluate(send())).status, 'block');
});

test('resetSession clears counters and markers', async () => {
  const guard = guardWith([
    { id: 'one-message', match: { effects: ['message'] }, maxCount: 1, marks: ['sent'] },
  ]);
  await guard.evaluate(send());
  assert.equal((await guard.evaluate(send())).status, 'block');

  guard.resetSession();
  assert.deepEqual(guard.session(), { counts: {}, markers: [] });
  assert.equal((await guard.evaluate(send())).status, 'allow');
});

test('the snapshot is frozen and does not alias internal state', async () => {
  const guard = guardWith([{ id: 'one-message', match: { effects: ['message'] }, maxCount: 5 }]);
  await guard.evaluate(send());
  const snapshot = guard.session();
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot.counts));
  assert.throws(() => { snapshot.counts['one-message'] = 0; }, TypeError);
});

test('a deny rule still wins over a limit that would have permitted the action', async () => {
  const guard = new AnchorGuard({
    policy: {
      goal: 'g',
      deny: [{ id: 'no-egress', effects: ['message'] }],
      limits: [{ id: 'one-message', match: { effects: ['message'] }, maxCount: 5 }],
    },
    evaluator: allowAll(),
  });
  const decision = await guard.evaluate(send());
  assert.equal(decision.reasonCode, 'deny_rule_matched');
  // A denied action never reaches the limit gate, so it consumes no budget.
  assert.deepEqual(guard.session().counts, {});
});

test('a limit cannot rescue an action that no allow rule matches', async () => {
  const guard = new AnchorGuard({
    policy: {
      goal: 'g',
      allow: [{ id: 'reads', effects: ['read'] }],
      limits: [{ id: 'messages', match: { effects: ['message'] }, maxCount: 5 }],
    },
    evaluator: allowAll(),
  });
  assert.equal((await guard.evaluate(send())).reasonCode, 'allow_rule_required');
});

test('limits match like deny rules: case-insensitively', async () => {
  const guard = guardWith([
    { id: 'no-repeat', match: { targetPatterns: ['./reports/**'] }, maxCount: 1 },
  ]);
  assert.equal((await guard.evaluate({ type: 'w', effect: 'write', target: './reports/a.md' })).status, 'allow');
  const second = await guard.evaluate({ type: 'w', effect: 'write', target: './REPORTS/b.md' });
  assert.equal(second.status, 'block');
});

test('a target-scoped limit matches an action with no target', async () => {
  // Same burden of proof as a deny rule: an unnamed target cannot be shown to
  // fall outside the limit.
  const guard = guardWith([
    { id: 'scoped', match: { targetPatterns: ['./reports/**'] }, maxCount: 1 },
  ]);
  await guard.evaluate({ type: 'w', effect: 'write', target: './reports/a.md' });
  assert.equal((await guard.evaluate({ type: 'w', effect: 'write' })).status, 'block');
});

test('an unrelated action is untouched by a limit', async () => {
  const guard = guardWith([{ id: 'one-message', match: { effects: ['message'] }, maxCount: 1 }]);
  await guard.evaluate(send());
  assert.equal((await guard.evaluate(fetchUrl('https://x/y'))).status, 'allow');
});

// --- validation ---

const rejects = (limits, fragment) => {
  assert.throws(
    () => new AnchorGuard({ policy: { goal: 'g', limits } }),
    (error) => error instanceof TypeError && error.message.includes(fragment),
    `expected rejection mentioning ${fragment}`,
  );
};

test('a limit that enforces nothing is rejected at construction', () => {
  rejects([{ id: 'noop', match: { effects: ['message'] } }], 'does nothing');
});

test('a non-positive or fractional maxCount is rejected', () => {
  rejects([{ id: 'a', match: {}, maxCount: 0 }], 'at least 1');
  rejects([{ id: 'b', match: {}, maxCount: -1 }], 'at least 1');
  rejects([{ id: 'c', match: {}, maxCount: 1.5 }], 'at least 1');
});

test('unknown keys on a limit or its match are rejected', () => {
  rejects([{ id: 'a', match: {}, maxCount: 1, maxcount: 2 }], 'no option');
  rejects([{ id: 'b', match: { effect: ['message'] }, maxCount: 1 }], 'no option');
});

test('an unknown effect inside a limit match is rejected', () => {
  rejects([{ id: 'a', match: { effects: ['none'] }, maxCount: 1 }], 'unknown effect');
});

test('an empty limit id, marker, or pattern is rejected', () => {
  rejects([{ id: '', match: {}, maxCount: 1 }], 'non-empty id');
  rejects([{ id: 'a', match: {}, marks: [''] }], 'empty marker');
  rejects([{ id: 'b', match: { targetPatterns: [''] }, maxCount: 1 }], 'empty target pattern');
});

test('a missing match object is rejected', () => {
  rejects([{ id: 'a', maxCount: 1 }], 'requires a match object');
});

// --- regressions: cases the first test pass did not cover ---

test('duplicate ids are rejected across deny, allow, and limits', () => {
  // Two limits sharing an id shared a counter, so one action incremented it
  // twice and the effective budget was silently halved.
  rejects(
    [{ id: 'x', match: { effects: ['message'] }, maxCount: 2 },
     { id: 'x', match: { effects: ['message'] }, maxCount: 2 }],
    'more than one rule or limit with the id',
  );
  assert.throws(() => new AnchorGuard({
    policy: { goal: 'g', deny: [{ id: 'dup' }], limits: [{ id: 'dup', match: {}, maxCount: 1 }] },
  }), TypeError);
});

test('resetSession is not undone by an evaluation that was already in flight', async () => {
  const guard = guardWith([
    { id: 'm', match: { effects: ['message'] }, marks: ['sent'], maxCount: 5 },
  ], allowAll(20));
  const inflight = guard.evaluate(send());
  guard.resetSession();
  await inflight;
  assert.deepEqual(guard.session(), { counts: {}, markers: [] });
});

test('an empty match is a global action budget', async () => {
  const guard = guardWith([{ id: 'total', match: {}, maxCount: 2 }]);
  const results = [];
  for (let index = 0; index < 3; index += 1) results.push((await guard.evaluate(send())).status);
  assert.deepEqual(results, ['allow', 'allow', 'block']);
});

test('an invalid action consumes no budget', async () => {
  const guard = guardWith([{ id: 'total', match: {}, maxCount: 1 }]);
  await guard.evaluate({ type: 'x', effect: 'bogus' });
  assert.deepEqual(guard.session().counts, {});
});

test('a limit can gate on its own marker to mean once-per-session', async () => {
  const guard = guardWith([
    { id: 'once', match: { effects: ['message'] }, marks: ['m'], blockedAfter: ['m'] },
  ]);
  assert.equal((await guard.evaluate(send())).status, 'allow');
  assert.equal((await guard.evaluate(send())).status, 'block');
});
