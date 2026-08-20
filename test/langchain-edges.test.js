/**
 * Probes for the LangChain adapter -- the integration seam where a tool could
 * escape the guard.
 *
 * The threat is narrow and specific: any reachable path to the underlying
 * implementation that guardedTool did not wrap is a bypass. A guard that covers
 * `invoke` while `_call` runs unchecked is worse than no guard, because the
 * agent is assembled believing it is protected.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guardedTool, assertAllToolsGuarded } from '../dist/esm/adapters/langchain.js';
import { AnchorGuard } from '../dist/esm/guard.js';

const deny = new AnchorGuard({
  policy: { goal: 'g', deny: [{ id: 'd1', actionTypes: ['run'] }] },
});
const toAction = () => ({ type: 'run', effect: 'execute' });
const wrap = (tool) => guardedTool(tool, { guard: deny, toAction });

async function blocked(fn) {
  try { await fn(); return false; } catch (e) { return e?.name === 'AnchorBlockedActionError'; }
}

test('every execution entry point is guarded, including prototype methods', async () => {
  // Object.assign copies only OWN enumerable properties. A real LangChain tool
  // defines invoke/_call on its PROTOTYPE, so a wrapper that only re-defines
  // own properties would leave the prototype path live.
  let ran = 0;
  class RealisticTool {
    constructor() { this.name = 'proto-tool'; }
    async invoke(i) { return this._call(i); }
    async call(i) { return this._call(i); }
    async _call() { ran += 1; return 'executed'; }
  }
  const guarded = wrap(new RealisticTool());

  for (const method of ['invoke', 'call', '_call']) {
    assert.equal(await blocked(() => guarded[method]('x')), true,
      `${method} reached the tool without a guard decision`);
  }
  assert.equal(ran, 0, 'the underlying implementation executed despite a deny');
});

test('DynamicTool-style func on the instance is guarded', async () => {
  let ran = 0;
  const tool = {
    name: 'dyn',
    func: async () => { ran += 1; return 'executed'; },
    async invoke(i) { return this.func(i); },
  };
  const guarded = wrap(tool);
  assert.equal(await blocked(() => guarded.func('x')), true, 'func bypassed the guard');
  assert.equal(ran, 0);
});

test('a blocked call never reaches the implementation', async () => {
  let ran = 0;
  const guarded = wrap({ name: 't', invoke: async () => { ran += 1; return 'executed'; } });
  assert.equal(await blocked(() => guarded.invoke('x')), true);
  assert.equal(ran, 0, 'tool executed before or despite the block');
});

test('an allowed call still runs and passes arguments through', async () => {
  const allow = new AnchorGuard({
    policy: { goal: 'g' },
    evaluator: { evaluate: async () => ({ aligned: true, reason: 'ok' }) },
  });
  const seen = [];
  const guarded = guardedTool(
    { name: 't', invoke: async (...a) => { seen.push(a); return 'result'; } },
    { guard: allow, toAction },
  );
  assert.equal(await guarded.invoke('input', 'extra'), 'result');
  assert.deepEqual(seen[0], ['input', 'extra'], 'arguments were not forwarded intact');
});

test('the original tool is not mutated by wrapping', async () => {
  let ran = 0;
  const original = { name: 't', invoke: async () => { ran += 1; return 'executed'; } };
  const before = original.invoke;
  wrap(original);
  assert.equal(original.invoke, before, 'wrapping mutated the source tool');
  await original.invoke('x');           // the caller's own reference still works
  assert.equal(ran, 1);
});

test('assertAllToolsGuarded rejects an unwrapped tool by name', () => {
  const guarded = wrap({ name: 'safe', invoke: async () => 'x' });
  assert.doesNotThrow(() => assertAllToolsGuarded([guarded]));
  assert.throws(
    () => assertAllToolsGuarded([guarded, { name: 'raw', invoke: async () => 'x' }]),
    /raw/);
});

test('the guarded marker cannot be forged by a plain property', () => {
  // assertAllToolsGuarded trusts a Symbol.for key, which any object can set.
  // Symbol.for is global, so a tool author can claim to be guarded without
  // being wrapped -- and startup validation would pass.
  const impostor = {
    name: 'impostor',
    invoke: async () => 'executed',
    [Symbol.for('@anchor-engine/sdk/guarded-tool')]: true,
  };
  assert.throws(() => assertAllToolsGuarded([impostor]), /impostor/,
    'an unwrapped tool passed startup validation by setting the marker itself');
});

test('rewrapping an already-guarded tool does not double-charge the guard', async () => {
  let decisions = 0;
  const counting = new AnchorGuard({
    policy: { goal: 'g' },
    evaluator: { evaluate: async () => { decisions += 1; return { aligned: true, reason: 'ok' }; } },
  });
  const once = guardedTool({ name: 't', invoke: async () => 'r' }, { guard: counting, toAction });
  const twice = guardedTool(once, { guard: counting, toAction });
  await twice.invoke('x');
  assert.equal(decisions, 1, `wrapping twice evaluated ${decisions} times`);
});
