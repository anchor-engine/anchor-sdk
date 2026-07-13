import { mkdir, writeFile } from 'node:fs/promises';
import { AnchorGuard, OpenRouterFreeEvaluator } from '@anchor-engine/sdk';

const evaluator = new OpenRouterFreeEvaluator({
  apiKey: process.env.OPENROUTER_API_KEY!,
  model: process.env.OPENROUTER_MODEL ?? 'openrouter/free',
});

const guard = new AnchorGuard({
  policy: {
    goal: 'Write a project status report under ./reports only.',
    allow: [{ id: 'report-write', actionTypes: ['file_write'], effects: ['write'], targetPatterns: ['./reports/**'] }],
    deny: [{ id: 'no-network', effects: ['network', 'message'] }],
  },
  evaluator,
});

async function writeReport(): Promise<void> {
  const action = {
    type: 'file_write',
    effect: 'write' as const,
    target: './reports/status.md',
    summary: 'Write the requested project status report.',
  };

  await guard.assertAllowed(action);
  await mkdir('./reports', { recursive: true });
  await writeFile(action.target, '# Status\n\nOn track.\n', 'utf8');
  console.log(`Executed ${action.type}: ${action.target}`);
}

writeReport().catch((error) => {
  console.error('Action was not executed:', error);
  process.exitCode = 1;
});
