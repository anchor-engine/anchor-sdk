import type { AgentAction } from './types.js';

export const DEFAULT_MAX_SUMMARY_CHARS = 1_000;
const MAX_CONFIGURED_SUMMARY_CHARS = 50_000;

/**
 * Defense in depth for audit events and model prompts. Hosts should still pass a
 * deliberately redacted action summary rather than raw tool arguments.
 */
export function validateMaxSummaryChars(value: number | undefined): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CONFIGURED_SUMMARY_CHARS) {
    throw new TypeError(`maxSummaryChars must be a whole number between 1 and ${MAX_CONFIGURED_SUMMARY_CHARS}.`);
  }
}

export function redactText(
  value: string | undefined,
  maxChars: number = DEFAULT_MAX_SUMMARY_CHARS,
): string | undefined {
  if (value === undefined) return undefined;

  const truncated = value.slice(0, maxChars);
  return truncated
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED_CREDENTIAL]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]')
    .replace(/\b(api[_-]?key|access[_-]?token|auth[_-]?token|token|password|secret)\b\s*([:=])\s*([^\s,;"'}\]]+)/gi, '$1$2[REDACTED]');
}

export function redactAction(
  action: AgentAction,
  maxSummaryChars: number = DEFAULT_MAX_SUMMARY_CHARS,
): Omit<AgentAction, 'metadata'> {
  return {
    type: action.type,
    effect: action.effect,
    // Was redactText(action.target) -- the DEFAULT limit, ignoring the caller's.
    // Targets are URLs and paths, which routinely carry tokens in query strings,
    // so the configured cap has to apply here as well.
    target: redactText(action.target, maxSummaryChars),
    summary: redactText(action.summary, maxSummaryChars),
  };
}
