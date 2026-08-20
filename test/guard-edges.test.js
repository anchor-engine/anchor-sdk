/**
 * Probes for AnchorGuard's decision path.
 *
 * The existing suite drives the guard through happy and blocked paths with
 * well-behaved inputs. These target the seams: a policy mutated after
 * construction, an evaluator that misbehaves rather than fails, and the
 * duplicated effect table.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AnchorGuard } from '../dist/esm/guard.js';
import { ACTION_EFFECTS } from '../dist/esm/policy.js';

const act = (o = {}) => ({ type: 'send_email', effect: 'network', target: 'https://x.test', ...o });
const yes = { evaluate: async () => ({ aligned: true, reason: 'ok' }) };

test('a policy cannot be neutered after the guard is built', async () => {
  // config is shallow-copied, so this.config.policy is the CALLER'S object. If a
  // caller (or anything holding a reference) empties `deny` afterwards, the guard
  // silently stops enforcing it -- validated once at construction, mutable forever.
  const policy = {
    goal: 'send only to allowed hosts',
    deny: [{ id: 'd1', targetPatterns: ['https://evil.test/**'] }],
  };
  const guard = new AnchorGuard({ policy, evaluator: yes });

  const before = await guard.evaluate(act({ target: 'https://evil.test/x' }));
  assert.equal(before.status, 'block', 'deny rule should block initially');

  policy.deny = [];                       // mutate after construction
  const after = await guard.evaluate(act({ target: 'https://evil.test/x' }));
  assert.equal(
    after.status, 'block',
    'emptying policy.deny after construction disabled the deny rule',
  );
});

test('the evaluator sees the goal as validated, not as later mutated', async () => {
  // The caller can of course still edit their own object. What matters is that
  // the guard evaluates against the goal it validated: otherwise blanking
  // policy.goal afterwards leaves semantic alignment judged against nothing.
  const policy = { goal: 'a real goal' };
  let seenGoal;
  const spy = {
    evaluate: async ({ policy: p }) => {
      seenGoal = p.goal;
      return { aligned: true, reason: 'ok' };
    },
  };
  const guard = new AnchorGuard({ policy, evaluator: spy });

  policy.goal = '';                          // mutate the caller's copy
  await guard.evaluate(act({ effect: 'read' }));
  assert.equal(seenGoal, 'a real goal', 'guard evaluated against a blanked goal');
});

test('a non-boolean aligned value is not treated as permission', async () => {
  // semanticDecision does `if (semantic.aligned)`. Any truthy value allows --
  // including the string "no", which is truthy in JavaScript.
  const sneaky = { evaluate: async () => ({ aligned: 'no', reason: 'model said no' }) };
  const guard = new AnchorGuard({ policy: { goal: 'g' }, evaluator: sneaky });
  const d = await guard.evaluate(act());
  assert.equal(
    d.status, 'block',
    'aligned:"no" is truthy in JS and was accepted as an allow',
  );
});

test('an evaluator returning no aligned field at all blocks', async () => {
  const empty = { evaluate: async () => ({ reason: 'forgot the field' }) };
  const guard = new AnchorGuard({ policy: { goal: 'g' }, evaluator: empty });
  const d = await guard.evaluate(act());
  assert.equal(d.status, 'block');
});

test('an evaluator returning a non-object blocks', async () => {
  const junk = { evaluate: async () => 'allow' };
  const guard = new AnchorGuard({ policy: { goal: 'g' }, evaluator: junk });
  const d = await guard.evaluate(act());
  assert.equal(d.status, 'block');
});

test('guard and policy agree on the set of valid effects', async () => {
  // guard.ts keeps its own EFFECTS set, separate from policy.ts. Three copies
  // existed before this pass; two were merged. Drift here means an effect the
  // policy accepts is rejected per action, or vice versa.
  const guard = new AnchorGuard({ policy: { goal: 'g' }, evaluator: yes });
  for (const effect of ACTION_EFFECTS) {
    const d = await guard.evaluate(act({ effect }));
    assert.notEqual(
      d.reasonCode, 'invalid_action',
      `policy accepts effect "${effect}" but the guard rejects it`,
    );
  }
});

test('a throwing event sink cannot turn a block into an allow', async () => {
  const boom = { record() { throw new Error('sink exploded'); } };
  const no = { evaluate: async () => ({ aligned: false, reason: 'nope' }) };
  const guard = new AnchorGuard({ policy: { goal: 'g' }, evaluator: no, eventSinks: [boom] });
  const d = await guard.evaluate(act());
  assert.equal(d.status, 'block');
});

test('an evaluator that throws a non-Error still yields a decision', async () => {
  const weird = { evaluate: async () => { throw 'a bare string'; } };
  const guard = new AnchorGuard({ policy: { goal: 'g' }, evaluator: weird });
  const d = await guard.evaluate(act());
  assert.equal(d.status, 'block');
  assert.equal(d.evaluatedSemantically, false);
});
