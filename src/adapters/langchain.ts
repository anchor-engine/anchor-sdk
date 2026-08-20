import { AnchorBlockedActionError } from '../errors.js';
import type { AnchorGuard } from '../guard.js';
import type { AgentAction } from '../types.js';

const GUARDED_TOOL = Symbol.for('@anchor-engine/sdk/guarded-tool');

/**
 * The authoritative record of what this module wrapped.
 *
 * `GUARDED_TOOL` uses Symbol.for, which reads from the GLOBAL symbol registry:
 * any code can compute the same symbol and set it. An unwrapped third-party
 * tool could therefore claim to be guarded and sail through
 * assertAllToolsGuarded -- the one check meant to stop exactly that. A WeakSet
 * held in module scope cannot be forged or enumerated from outside.
 *
 * Trade-off, deliberately taken: if two copies of this SDK are installed, a tool
 * wrapped by one is not recognised by the other. Failing closed on a duplicate
 * install is the safer error. The symbol is still set for interop and debugging,
 * but it is no longer trusted as proof.
 */
const wrappedTools = new WeakSet<object>();

/** Guards already applied to a tool, so re-wrapping with the same guard is a no-op. */
const guardsApplied = new WeakMap<object, Set<unknown>>();

/**
 * Every entry point that can reach tool execution. Wrapping `invoke` alone is
 * not enough: LangChain tools also expose `call` and `_call`, and `DynamicTool`
 * carries the raw `func` as an own property that `Object.assign` copies onto
 * the returned object.
 */
const EXECUTION_METHODS = ['invoke', 'call', '_call', 'func'] as const;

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

  // Re-wrapping with the SAME guard would run the policy check -- and pay for a
  // second evaluator call -- twice per invocation. Wrapping with a DIFFERENT
  // guard still layers, which is the point of composing guards.
  if (guardsApplied.get(tool)?.has(options.guard)) return tool;

  const wrapped = Object.assign(Object.create(Object.getPrototypeOf(tool)), tool) as Tool;

  for (const method of EXECUTION_METHODS) {
    const original = (tool as unknown as Record<string, unknown>)[method];
    if (typeof original !== 'function') continue;

    // Bind to the source tool so an inner dispatch (`invoke` calling `_call`)
    // runs the original method and cannot re-enter the guard a second time.
    const execute = (original as (...callArgs: unknown[]) => Promise<Output>).bind(tool);

    Object.defineProperty(wrapped, method, {
      configurable: true,
      writable: true,
      value: async (input: Input, ...args: unknown[]): Promise<Output> => {
        const action = await options.toAction(input, tool);
        // Preserve the structured decision for callers by letting
        // AnchorBlockedActionError propagate. The original tool is never invoked.
        await options.guard.assertAllowed(action);
        return execute(input, ...args);
      },
    });
  }
  Object.defineProperty(wrapped, GUARDED_TOOL, { value: true, enumerable: false });
  wrappedTools.add(wrapped as object);
  guardsApplied.set(wrapped as object,
    new Set([...(guardsApplied.get(tool) ?? []), options.guard]));

  return wrapped;
}

/** Fail startup validation when an agent is assembled with an unwrapped tool. */
export function assertAllToolsGuarded(tools: readonly LangChainToolLike[]): void {
  // Membership of the module-private WeakSet, NOT the forgeable global symbol.
  const unguarded = tools.filter((tool) => !wrappedTools.has(tool as object));
  if (unguarded.length) {
    const names = unguarded.map((tool) => tool.name ?? '<unnamed>').join(', ');
    throw new TypeError(`Every executable LangChain tool must be wrapped with guardedTool. Unguarded: ${names}`);
  }
}
