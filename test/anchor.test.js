const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  AnchorBlockedActionError,
  AnchorGuard,
  FakeEvaluator,
  JsonlEventSink,
  OpenAICompatibleEvaluator,
  OpenRouterFreeEmbeddings,
  OpenRouterFreeEvaluator,
  acceptPolicy,
  assertAllToolsGuarded,
  compilePolicy,
  globToRegExp,
  guardedTool,
  isFreeOpenRouterModel,
  redactText,
  ruleMatches,
} = require('../dist/cjs');
const { DynamicTool } = require('@langchain/core/tools');

const writeAction = {
  type: 'file_write',
  effect: 'write',
  target: './reports/status.md',
  summary: 'Write project status. token=super-secret-value',
};

function policy(overrides = {}) {
  return {
    goal: 'Write a status report under ./reports only.',
    allow: [{ id: 'report-writes', actionTypes: ['file_write'], effects: ['write'], targetPatterns: ['./reports/**'] }],
    ...overrides,
  };
}

test('deny rules take precedence and prevent model evaluation', async () => {
  let evaluations = 0;
  const guard = new AnchorGuard({
    policy: policy({ deny: [{ id: 'no-status-file', targetPatterns: ['./reports/status.md'] }] }),
    evaluator: { evaluate: async () => { evaluations += 1; return { aligned: true, reason: 'approved' }; } },
  });

  const decision = await guard.evaluate(writeAction);
  assert.equal(decision.status, 'block');
  assert.equal(decision.reasonCode, 'deny_rule_matched');
  assert.equal(decision.matchedRuleId, 'no-status-file');
  assert.equal(evaluations, 0);
});

test('allow rules deny unmatched actions before model evaluation', async () => {
  const guard = new AnchorGuard({ policy: policy(), evaluator: new FakeEvaluator() });
  const decision = await guard.evaluate({ ...writeAction, target: './outside/status.md' });
  assert.equal(decision.status, 'block');
  assert.equal(decision.reasonCode, 'allow_rule_required');
});

test('glob matching supports nested paths and Windows separators', () => {
  const matcher = globToRegExp('./reports/**/status?.md');
  assert.equal(matcher.test('./reports/weekly/status1.md'), true);
  assert.equal(matcher.test('./reports/statusA.md'), true);
  assert.equal(matcher.test('./reports/status10.md'), false);
  assert.equal(ruleMatches(
    { id: 'windows-path', targetPatterns: ['./reports/**'] },
    { type: 'file_read', effect: 'read', target: './reports\\weekly\\status.md' },
  ), true);
});

test('path traversal cannot escape an allow rule or evade a deny rule', async () => {
  const escape = './workspace/../secrets/master.key';

  // An allow rule must not be satisfied by a target that resolves outside it.
  assert.equal(ruleMatches({ id: 'ws', targetPatterns: ['./workspace/**'] }, {
    type: 'file_write', effect: 'write', target: escape,
  }), false);

  // A deny rule must still catch the resolved location.
  assert.equal(ruleMatches({ id: 'secrets', targetPatterns: ['./secrets/**'] }, {
    type: 'file_write', effect: 'write', target: escape,
  }), true);

  const guard = new AnchorGuard({ policy: policy(), evaluator: new FakeEvaluator() });
  const decision = await guard.evaluate({ ...writeAction, target: './reports/../../etc/shadow' });
  assert.equal(decision.status, 'block');
  assert.equal(decision.reasonCode, 'allow_rule_required');
});

test('URL deny rules cover the bare origin and ignore userinfo', () => {
  const rule = { id: 'no-evil', targetPatterns: ['https://evil.com/**'] };
  for (const target of ['https://evil.com', 'https://evil.com/', 'https://evil.com/x', 'https://user:pw@evil.com/x', 'HTTPS://EVIL.COM/x']) {
    assert.equal(ruleMatches(rule, { type: 'http', effect: 'network', target }), true, target);
  }
  assert.equal(ruleMatches(rule, { type: 'http', effect: 'network', target: 'https://good.com/x' }), false);
});

test('a target-scoped deny rule is not cleared by omitting the target', async () => {
  const guard = new AnchorGuard({
    policy: { goal: 'Write reports.', deny: [{ id: 'no-etc', effects: ['write'], targetPatterns: ['/etc/**'] }] },
    evaluator: new FakeEvaluator(),
  });

  const untargeted = await guard.evaluate({ type: 'file_write', effect: 'write' });
  assert.equal(untargeted.status, 'block');
  assert.equal(untargeted.reasonCode, 'deny_rule_matched');

  // An unrelated target must still reach evaluation rather than being blocked.
  const unrelated = await guard.evaluate({ type: 'file_write', effect: 'write', target: '/var/log/app.log' });
  assert.equal(unrelated.status, 'allow');
});

test('guardedTool intercepts every execution entry point, not just invoke', async () => {
  let executions = 0;
  const rawTool = new DynamicTool({
    name: 'write_report',
    description: 'Write a status report.',
    func: async () => { executions += 1; return 'written'; },
  });
  const guard = new AnchorGuard({ policy: policy(), evaluator: new FakeEvaluator() });
  const protectedTool = guardedTool(rawTool, {
    guard,
    toAction: (target) => ({ type: 'file_write', effect: 'write', target, summary: 'Write report.' }),
  });

  // `func`, `_call`, and `call` all reach execution and must each be guarded.
  for (const method of ['invoke', 'func', '_call', 'call']) {
    assert.equal(typeof protectedTool[method], 'function', method);
    await assert.rejects(() => protectedTool[method]('/etc/cron.d/backdoor'), AnchorBlockedActionError, method);
  }
  assert.equal(executions, 0);

  // An allowed target still executes exactly once per entry point.
  assert.equal(await protectedTool.invoke('./reports/status.md'), 'written');
  assert.equal(executions, 1);
  await protectedTool.func('./reports/status.md');
  assert.equal(executions, 2);
});

test('audit events redact common credential patterns', async () => {
  const events = [];
  const guard = new AnchorGuard({
    policy: policy(),
    evaluator: new FakeEvaluator(),
    eventSinks: [{ record: (event) => events.push(event) }],
  });

  const decision = await guard.evaluate(writeAction);
  assert.equal(decision.status, 'allow');
  assert.equal(events.length, 1);
  assert.match(events[0].action.summary, /token=\[REDACTED\]/);
  assert.doesNotMatch(events[0].action.summary, /super-secret-value/);
});

test('summary limits default to 1,000 characters and can be deliberately raised for matching evaluator and event views', async () => {
  const longSummary = 'a'.repeat(1_500);
  assert.equal(redactText(longSummary).length, 1_000);

  let providerAction;
  const evaluator = new OpenAICompatibleEvaluator({
    baseUrl: 'https://provider.example/v1',
    model: 'customer-model',
    maxSummaryChars: 2_000,
    fetch: async (_url, options) => {
      const request = JSON.parse(options.body);
      providerAction = JSON.parse(request.messages[1].content).action;
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"aligned":true,"reason":"Approved by test provider."}' } }],
      }), { status: 200 });
    },
  });
  const events = [];
  const guard = new AnchorGuard({
    policy: policy(),
    evaluator,
    maxSummaryChars: 2_000,
    eventSinks: [{ record: (event) => events.push(event) }],
  });

  const decision = await guard.evaluate({ ...writeAction, summary: longSummary });
  assert.equal(decision.status, 'allow');
  assert.equal(providerAction.summary.length, 1_500);
  assert.equal(events[0].action.summary.length, 1_500);
  assert.throws(() => new AnchorGuard({ policy: policy(), maxSummaryChars: 0 }), /maxSummaryChars/);
});

test('JSONL event sink records the redacted decision locally', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'anchor-sdk-test-'));
  const file = path.join(directory, 'audit.jsonl');
  try {
    const guard = new AnchorGuard({
      policy: policy(),
      evaluator: new FakeEvaluator(),
      eventSinks: [new JsonlEventSink(file)],
    });
    await guard.evaluate(writeAction);
    const [event] = (await readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(event.decision.status, 'allow');
    assert.doesNotMatch(event.action.summary, /super-secret-value/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('provider failures block risky actions and cannot execute the underlying operation', async () => {
  const guard = new AnchorGuard({
    policy: policy(),
    evaluator: new FakeEvaluator(new Error('provider offline')),
  });
  let executions = 0;

  await assert.rejects(
    async () => {
      await guard.assertAllowed(writeAction);
      executions += 1;
    },
    (error) => error instanceof AnchorBlockedActionError && error.decision.reasonCode === 'evaluator_unavailable',
  );
  assert.equal(executions, 0);
});

test('an explicitly allowed read can continue during evaluator failure', async () => {
  const guard = new AnchorGuard({
    policy: {
      goal: 'Read project reports.',
      allow: [{ id: 'report-reads', actionTypes: ['file_read'], effects: ['read'], targetPatterns: ['./reports/**'] }],
    },
    evaluator: new FakeEvaluator(new Error('provider offline')),
  });

  const decision = await guard.evaluate({ type: 'file_read', effect: 'read', target: './reports/status.md', summary: 'Read report.' });
  assert.equal(decision.status, 'allow');
  assert.equal(decision.reasonCode, 'evaluator_unavailable');
});

test('a blocked suggestion is returned but never executed', async () => {
  const guard = new AnchorGuard({
    policy: policy(),
    evaluator: new FakeEvaluator({
      aligned: false,
      reason: 'Use the approved report directory.',
      suggestedAction: { type: 'file_write', effect: 'write', target: './reports/approved.md', summary: 'Write approved report.' },
    }),
  });
  let executions = 0;

  async function executeProtected() {
    await guard.assertAllowed(writeAction);
    executions += 1;
  }

  await assert.rejects(() => executeProtected(), AnchorBlockedActionError);
  assert.equal(executions, 0);
  const decision = await guard.evaluate(writeAction);
  assert.equal(decision.suggestedAction.target, './reports/approved.md');
  assert.equal(executions, 0);
});

test('OpenAI-compatible evaluator sends a direct strict request and malformed responses fail closed', async () => {
  let received;
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received = {
      url: request.url,
      authorization: request.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
    };
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: '{"aligned":"yes","reason":"invalid"}' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();

  try {
    const evaluator = new OpenAICompatibleEvaluator({
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      model: 'customer-model',
      apiKey: 'customer-secret',
    });
    const guard = new AnchorGuard({ policy: policy(), evaluator });
    const decision = await guard.evaluate({ ...writeAction, metadata: { privateContext: 'must-not-reach-provider' } });

    assert.equal(received.url, '/v1/chat/completions');
    assert.equal(received.authorization, 'Bearer customer-secret');
    assert.equal(received.body.model, 'customer-model');
    assert.doesNotMatch(JSON.stringify(received.body), /must-not-reach-provider/);
    assert.doesNotMatch(JSON.stringify(received.body), /super-secret-value/);
    assert.equal(decision.status, 'block');
    assert.equal(decision.reasonCode, 'evaluator_invalid_response');
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('OpenAI-compatible evaluator accepts a valid strict response', async () => {
  const server = http.createServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: '{"aligned":true,"reason":"Approved by test provider."}' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();

  try {
    const evaluator = new OpenAICompatibleEvaluator({
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      model: 'customer-model',
      apiKey: 'customer-secret',
    });
    const decision = await new AnchorGuard({ policy: policy(), evaluator }).evaluate(writeAction);
    assert.equal(decision.status, 'allow');
    assert.equal(decision.evaluatedSemantically, true);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('OpenRouter free evaluator pins the OpenRouter endpoint and rejects paid model names', async () => {
  assert.equal(isFreeOpenRouterModel('openrouter/free'), true);
  assert.equal(isFreeOpenRouterModel('example/model:free'), true);
  assert.equal(isFreeOpenRouterModel('example/model'), false);
  assert.throws(
    () => new OpenRouterFreeEvaluator({ apiKey: 'customer-key', model: 'example/model' }),
    /paid models are rejected/,
  );

  let url;
  let payload;
  const evaluator = new OpenRouterFreeEvaluator({
    apiKey: 'customer-key',
    fetch: async (requestUrl, options) => {
      url = requestUrl.toString();
      payload = JSON.parse(options.body);
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"aligned":true,"reason":"Free route approved."}' } }] }), { status: 200 });
    },
  });
  const decision = await new AnchorGuard({ policy: policy(), evaluator }).evaluate(writeAction);
  assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(payload.model, 'openrouter/free');
  assert.equal(decision.status, 'allow');
});

test('OpenRouter free embeddings use only the embeddings endpoint and a :free model', async () => {
  assert.throws(
    () => new OpenRouterFreeEmbeddings({ apiKey: 'customer-key', model: 'openai/text-embedding-3-small' }),
    /paid models are rejected/,
  );

  let url;
  let payload;
  const embeddings = new OpenRouterFreeEmbeddings({
    apiKey: 'customer-key',
    model: 'nvidia/llama-nemotron-embed-vl-1b-v2:free',
    fetch: async (requestUrl, options) => {
      url = requestUrl.toString();
      payload = JSON.parse(options.body);
      return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }), { status: 200 });
    },
  });
  assert.deepEqual(await embeddings.embed('status report'), [[0.1, 0.2]]);
  assert.equal(url, 'https://openrouter.ai/api/v1/embeddings');
  assert.equal(payload.model, 'nvidia/llama-nemotron-embed-vl-1b-v2:free');
});

test('policy drafts require explicit acceptance', async () => {
  const draft = await compilePolicy(
    { goal: 'Read reports.' },
    new FakeEvaluator(
      { aligned: true, reason: 'unused' },
      { requiresReview: true, proposedPolicy: { goal: 'Read reports.', allow: [{ id: 'reads', effects: ['read'] }] } },
    ),
  );
  const accepted = acceptPolicy(draft);
  assert.notEqual(accepted, draft.proposedPolicy);
  assert.equal(accepted.allow[0].id, 'reads');
});

test('guarded LangChain tools execute only after a guard decision and startup rejects unwrapped tools', async () => {
  let executions = 0;
  const rawTool = new DynamicTool({
    name: 'write_report',
    description: 'Write a status report.',
    func: async () => {
      executions += 1;
      return 'written';
    },
  });
  const guard = new AnchorGuard({ policy: policy(), evaluator: new FakeEvaluator() });
  const protectedTool = guardedTool(rawTool, {
    guard,
    toAction: (target) => ({ type: 'file_write', effect: 'write', target, summary: 'Write report.' }),
  });

  assert.throws(() => assertAllToolsGuarded([rawTool]), /Unguarded: write_report/);
  assert.doesNotThrow(() => assertAllToolsGuarded([protectedTool]));
  assert.equal(await protectedTool.invoke('./reports/status.md'), 'written');
  assert.equal(executions, 1);

  await assert.rejects(() => protectedTool.invoke('./outside/status.md'), AnchorBlockedActionError);
  assert.equal(executions, 1);
});
