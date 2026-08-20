/**
 * Probes for OpenAICompatibleEvaluator's transport and config seams.
 *
 * Response PARSING is already strict and well covered. These target what
 * surrounds it: header construction, the timeout, error classification, and
 * whether the OpenRouter subclass can be steered off its pinned endpoint.
 *
 * Every test injects `fetch`, so no network and no nondeterminism.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OpenAICompatibleEvaluator, OpenRouterFreeEvaluator,
} from '../dist/esm/evaluator.js';

const ok = (obj) => ({
  ok: true, status: 200,
  json: async () => ({ choices: [{ message: { content: JSON.stringify(obj) } }] }),
});
const input = {
  policy: { goal: 'g' },
  action: { type: 't', effect: 'read' },
};
const aligned = { aligned: true, reason: 'fine' };

function spy(response = ok(aligned)) {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return response; };
  return { calls, fetchImpl };
}

test('a caller-supplied lowercase authorization header is not duplicated', async () => {
  // The guard is `!this.headers.Authorization` -- a case-SENSITIVE property
  // lookup. A caller passing `authorization` (valid HTTP, headers are
  // case-insensitive) leaves that check true, so apiKey adds a SECOND auth
  // header. Two conflicting credentials on one request.
  const { calls, fetchImpl } = spy();
  const evaluator = new OpenAICompatibleEvaluator({
    baseUrl: 'https://x.test/v1', model: 'm', apiKey: 'from-config',
    headers: { authorization: 'Bearer from-caller' }, fetch: fetchImpl,
  });
  await evaluator.evaluate(input);

  const sent = calls[0].init.headers;
  const authHeaders = Object.keys(sent).filter((k) => k.toLowerCase() === 'authorization');
  assert.equal(authHeaders.length, 1,
    `two authorization headers were sent: ${JSON.stringify(authHeaders)}`);
  assert.equal(sent[authHeaders[0]], 'Bearer from-caller',
    'an explicit caller header should win over apiKey');
});

test('a non-2xx response is classified unavailable, not invalid_response', async () => {
  // The guard maps these differently: invalid_response means the model spoke
  // nonsense, unavailable means the service did not answer. A 429 must be the
  // latter, or a rate limit reads as a broken model.
  const { fetchImpl } = spy({ ok: false, status: 429, json: async () => ({}) });
  const evaluator = new OpenAICompatibleEvaluator({
    baseUrl: 'https://x.test/v1', model: 'm', fetch: fetchImpl,
  });
  await assert.rejects(() => evaluator.evaluate(input), (e) => {
    assert.equal(e.code, 'unavailable');
    assert.match(e.message, /429/);
    return true;
  });
});

test('a timeout surfaces as unavailable and does not hang', async () => {
  const never = async (_u, init) => new Promise((_res, rej) => {
    init.signal.addEventListener('abort', () => rej(new Error('aborted')));
  });
  const evaluator = new OpenAICompatibleEvaluator({
    baseUrl: 'https://x.test/v1', model: 'm', fetch: never, timeoutMs: 50,
  });
  await assert.rejects(() => evaluator.evaluate(input), (e) => {
    assert.equal(e.code, 'unavailable');
    return true;
  });
});

test('the request pins temperature 0 and asks for JSON', async () => {
  const { calls, fetchImpl } = spy();
  const evaluator = new OpenAICompatibleEvaluator({
    baseUrl: 'https://x.test/v1', model: 'm', fetch: fetchImpl,
  });
  await evaluator.evaluate(input);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.temperature, 0);
  assert.equal(body.response_format?.type, 'json_object');
  assert.equal(body.model, 'm');
});

test('trailing slashes in baseUrl do not produce a doubled path', async () => {
  const { calls, fetchImpl } = spy();
  const evaluator = new OpenAICompatibleEvaluator({
    baseUrl: 'https://x.test/v1///', model: 'm', fetch: fetchImpl,
  });
  await evaluator.evaluate(input);
  assert.equal(calls[0].url, 'https://x.test/v1/chat/completions');
});

test('prose wrapped around the JSON is rejected rather than salvaged', async () => {
  const { fetchImpl } = spy({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: {
      content: 'Sure! Here is the result:\n{"aligned":true,"reason":"ok"}' } }] }),
  });
  const evaluator = new OpenAICompatibleEvaluator({
    baseUrl: 'https://x.test/v1', model: 'm', fetch: fetchImpl,
  });
  await assert.rejects(() => evaluator.evaluate(input), (e) => {
    assert.equal(e.code, 'invalid_response');
    return true;
  });
});

test('OpenRouterFreeEvaluator cannot be steered off its pinned endpoint', async () => {
  const { calls, fetchImpl } = spy();
  const evaluator = new OpenRouterFreeEvaluator({
    apiKey: 'k', model: 'x/y:free', fetch: fetchImpl,
    // A caller trying to redirect the request, e.g. to exfiltrate prompts.
    baseUrl: 'https://attacker.test/v1',
  });
  await evaluator.evaluate(input);
  assert.match(calls[0].url, /^https:\/\/openrouter\.ai\/api\/v1\//,
    `request went to ${calls[0].url}`);
});

test('OpenRouterFreeEvaluator rejects paid model names', () => {
  assert.throws(() => new OpenRouterFreeEvaluator({ apiKey: 'k', model: 'openai/gpt-4o' }),
    /free/i);
  assert.throws(() => new OpenRouterFreeEvaluator({ apiKey: '', model: 'x:free' }),
    /API key/i);
});

test('an empty content string is invalid_response, not an empty allow', async () => {
  const { fetchImpl } = spy({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: '' } }] }),
  });
  const evaluator = new OpenAICompatibleEvaluator({
    baseUrl: 'https://x.test/v1', model: 'm', fetch: fetchImpl,
  });
  await assert.rejects(() => evaluator.evaluate(input), (e) => {
    assert.equal(e.code, 'invalid_response');
    return true;
  });
});
