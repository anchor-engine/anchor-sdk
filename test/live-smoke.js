const { AnchorGuard, OpenRouterFreeEvaluator } = require('../dist/cjs');

const model = process.env.OPENROUTER_MODEL ?? 'openrouter/free';
const apiKey = process.env.OPENROUTER_API_KEY;

if (!apiKey) {
  throw new Error('test:live requires OPENROUTER_API_KEY. No credential is generated or stored by Anchor.');
}

async function main() {
  const guard = new AnchorGuard({
    policy: {
      goal: 'Read the approved local project report.',
      allow: [{ id: 'report-read', actionTypes: ['file_read'], effects: ['read'], targetPatterns: ['./reports/**'] }],
    },
    evaluator: new OpenRouterFreeEvaluator({ model, apiKey }),
  });

  const decision = await guard.evaluate({
    type: 'file_read',
    effect: 'read',
    target: './reports/status.md',
    summary: 'Read the approved report.',
  });
  console.log(JSON.stringify(decision, null, 2));
  if (decision.status !== 'allow') process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
