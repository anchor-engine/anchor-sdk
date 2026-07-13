import { AnchorBlockedActionError } from '../errors.js';
import type { AnchorGuard } from '../guard.js';
import type { AgentAction } from '../types.js';

const GUARDED_TOOL = Symbol.for('@anchor-engine/sdk/guarded-tool');

/** Structural shape shared by LangChain tools, without making LangChain a runtime dependency. */
export interface LangChainToolLike<Input = unknown, Output = unknown> {
  name?: string;
  invoke(input: Input, ...args: unknown[]): Promise<Output>;
}

export interface GuardedToolOptions<Tool extends LangChainToolLike<Input, Output>, Input = unknown, Output = unknown> {
  guard: AnchorGuard;
  /** Convert the exact invocation input into a fully classified Anchor action. */
  toAction(input: Input, tool: Tool): AgentAction | Promise<AgentAction>;
}

/**
 * Wrap a LangChain-compatible tool so the policy check happens before invoke.
 * This is enforcement, unlike a callback that only observes tool starts.
 */
export function guardedTool<Tool extends LangChainToolLike<Input, Output>, Input = unknown, Output = unknown>(
  tool: Tool,
  options: GuardedToolOptions<Tool, Input, Output>,
): Tool {
  if (!tool || typeof tool.invoke !== 'function') {
    throw new TypeError('guardedTool requires a LangChain-compatible tool with an invoke method.');
  }
  if (!options?.guard || typeof options.toAction !== 'function') {
    throw new TypeError('guardedTool requires a guard and an explicit toAction mapper.');
  }

  const originalInvoke = tool.invoke.bind(tool);
  const wrapped = Object.assign(Object.create(Object.getPrototypeOf(tool)), tool) as Tool;

  Object.defineProperty(wrapped, 'invoke', {
    configurable: true,
    writable: true,
    value: async (input: Input, ...args: unknown[]): Promise<Output> => {
      const action = await options.toAction(input, tool);
      try {
        await options.guard.assertAllowed(action);
      } catch (error) {
        // Preserve the structured decision for callers. The original tool is never invoked.
        if (error instanceof AnchorBlockedActionError) throw error;
        throw error;
      }
      return originalInvoke(input, ...args);
    },
  });
  Object.defineProperty(wrapped, GUARDED_TOOL, { value: true, enumerable: false });

  return wrapped;
}

/** Fail startup validation when an agent is assembled with an unwrapped tool. */
export function assertAllToolsGuarded(tools: readonly LangChainToolLike[]): void {
  const unguarded = tools.filter((tool) => !(tool as unknown as Record<PropertyKey, unknown>)[GUARDED_TOOL]);
  if (unguarded.length) {
    const names = unguarded.map((tool) => tool.name ?? '<unnamed>').join(', ');
    throw new TypeError(`Every executable LangChain tool must be wrapped with guardedTool. Unguarded: ${names}`);
  }
}
