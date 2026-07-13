import { DynamicTool } from '@langchain/core/tools';
import { AnchorGuard, OpenRouterFreeEvaluator, assertAllToolsGuarded, guardedTool } from '@anchor-engine/sdk';

const guard = new AnchorGuard({
  policy: {
    goal: 'Read project files but never execute commands.',
    allow: [{ id: 'project-reads', actionTypes: ['read_file'], effects: ['read'], targetPatterns: ['./project/**'] }],
    deny: [{ id: 'no-command', effects: ['execute'] }],
  },
  evaluator: new OpenRouterFreeEvaluator({
    apiKey: process.env.OPENROUTER_API_KEY!,
    model: process.env.OPENROUTER_MODEL ?? 'openrouter/free',
  }),
});

const readFile = new DynamicTool({
  name: 'read_file',
  description: 'Read a project file.',
  func: async (path: string) => `Would read ${path}`,
});

const protectedReadFile = guardedTool(readFile, {
  guard,
  toAction: (path) => ({ type: 'read_file', effect: 'read', target: path, summary: 'Read a project file.' }),
});

assertAllToolsGuarded([protectedReadFile]);
console.log(await protectedReadFile.invoke('./project/README.md'));
