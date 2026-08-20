import type { ActionEffect, AgentAction, IntentPolicy, PolicyRule } from './types.js';

/**
 * The complete set of effects. Exported so the evaluator and the policy
 * validator cannot drift apart -- they previously kept separate copies, and only
 * the evaluator checked anything.
 */
export const ACTION_EFFECTS: ReadonlySet<ActionEffect> = new Set([
  'read', 'write', 'execute', 'network', 'message',
]);

function assertEffects(effects: readonly string[] | undefined, where: string): void {
  for (const effect of effects ?? []) {
    if (!ACTION_EFFECTS.has(effect as ActionEffect)) {
      throw new TypeError(
        `${where} contains an unknown effect ${JSON.stringify(effect)}. ` +
        `Valid effects are ${[...ACTION_EFFECTS].join(', ')}.`,
      );
    }
  }
}

export interface PolicyMatch {
  deniedRule?: PolicyRule;
  allowedRule?: PolicyRule;
  requiresAllowMatch: boolean;
}

export function validatePolicy(policy: IntentPolicy): void {
  if (!policy.goal || policy.goal.trim() === '') {
    throw new TypeError('IntentPolicy.goal is required.');
  }

  // IntentPolicy has no `allowedEffects` field, yet a JS caller passing one gets
  // no warning -- it is silently dropped, and the policy enforces nothing it was
  // meant to. Reject unknown keys so a typo or an invented option fails loudly
  // at construction rather than degrading enforcement in production.
  const KNOWN = new Set(['goal', 'version', 'deny', 'allow', 'constraints']);
  for (const key of Object.keys(policy as unknown as Record<string, unknown>)) {
    if (!KNOWN.has(key)) {
      throw new TypeError(
        `IntentPolicy has no option ${JSON.stringify(key)}. ` +
        `Valid options are ${[...KNOWN].join(', ')}.`,
      );
    }
  }

  for (const rule of [...(policy.deny ?? []), ...(policy.allow ?? [])]) {
    if (!rule.id || rule.id.trim() === '') {
      throw new TypeError('Every policy rule requires a non-empty id.');
    }
    assertEffects(rule.effects, `Policy rule ${rule.id}`);
    for (const pattern of rule.targetPatterns ?? []) {
      if (!pattern || pattern.trim() === '') {
        throw new TypeError(`Policy rule ${rule.id} contains an empty target pattern.`);
      }
      // Validate the pattern early so an invalid policy cannot silently weaken enforcement.
      globToRegExp(pattern);
    }
  }
}

export function matchPolicy(policy: IntentPolicy, action: AgentAction): PolicyMatch {
  const deniedRule = (policy.deny ?? []).find((rule) => denyRuleMatches(rule, action));
  if (deniedRule) {
    return { deniedRule, requiresAllowMatch: (policy.allow?.length ?? 0) > 0 };
  }

  const allowedRule = (policy.allow ?? []).find((rule) => ruleMatches(rule, action));
  return {
    allowedRule,
    requiresAllowMatch: (policy.allow?.length ?? 0) > 0,
  };
}

export function ruleMatches(
  rule: PolicyRule,
  action: AgentAction,
  { caseInsensitive = false }: { caseInsensitive?: boolean } = {},
): boolean {
  if (rule.actionTypes?.length && !rule.actionTypes.includes(action.type)) return false;
  if (rule.effects?.length && !rule.effects.includes(action.effect)) return false;

  if (rule.targetPatterns?.length) {
    if (!action.target) return false;
    return rule.targetPatterns.some((pattern) =>
      globToRegExp(pattern, { caseInsensitive }).test(normalizeTarget(action.target!)));
  }

  return true;
}

/**
 * Deny matching is deliberately stricter than allow matching: a target-scoped
 * deny rule cannot be cleared by omitting the target, because an unnamed target
 * cannot be shown to fall outside the rule.
 */
export function denyRuleMatches(rule: PolicyRule, action: AgentAction): boolean {
  if (rule.actionTypes?.length && !rule.actionTypes.includes(action.type)) return false;
  if (rule.effects?.length && !rule.effects.includes(action.effect)) return false;
  if (rule.targetPatterns?.length && !action.target) return true;
  // Deny stays case-insensitive on purpose: for a prohibition, matching MORE is
  // the safe direction. Allow rules do the opposite (see globToRegExp).
  return ruleMatches(rule, action, { caseInsensitive: true });
}

/**
 * Compile a glob.
 *
 * Case-SENSITIVE by default, which matters for allow rules: with the `i` flag an
 * allow rule for `./reports/**` also permitted `./REPORTS/secret.md`, and on a
 * case-sensitive filesystem those are different directories -- a widening of the
 * permission the author wrote. Deny rules opt back in to case-insensitivity,
 * where matching more is the safe direction.
 *
 * URL hosts are unaffected either way: normalizeTarget already lowercases the
 * scheme and authority before matching.
 */
export function globToRegExp(
  pattern: string,
  { caseInsensitive = false }: { caseInsensitive?: boolean } = {},
): RegExp {
  const normalizedPattern = normalizeTarget(pattern);
  // A trailing `/**` also matches the prefix itself, so a deny rule for
  // `https://evil.com/**` still covers the bare origin `https://evil.com`.
  const matchesPrefixItself = normalizedPattern.endsWith('/**');
  const body = matchesPrefixItself ? normalizedPattern.slice(0, -3) : normalizedPattern;
  let expression = '';

  for (let index = 0; index < body.length;) {
    const character = body[index];
    if (character === '*' && body[index + 1] === '*') {
      // `**/` represents zero or more nested path segments.
      if (body[index + 2] === '/') {
        expression += '(?:.*/)?';
        index += 3;
      } else {
        expression += '.*';
        index += 2;
      }
      continue;
    }
    if (character === '*') {
      expression += '[^/]*';
      index += 1;
      continue;
    }
    if (character === '?') {
      expression += '[^/]';
      index += 1;
      continue;
    }
    expression += /[.+^${}()|[\]\\]/.test(character) ? `\\${character}` : character;
    index += 1;
  }
  if (matchesPrefixItself) expression += '(?:/.*)?';
  return new RegExp(`^${expression}$`, caseInsensitive ? 'i' : '');
}

/**
 * Canonicalize a target or pattern before matching.
 *
 * Both sides go through this, so `./workspace/**` and
 * `./workspace/../secrets/key` resolve to comparable forms. Without it a `**`
 * compiles to `.*`, which crosses `..` and lets a traversal string satisfy an
 * allow rule it is outside of.
 */
function normalizeTarget(value: string): string {
  let working = value.replace(/\\/g, '/').trim();

  // Hold a scheme and host aside so `..` cannot climb past the authority and so
  // the `//` in the scheme survives segment collapsing.
  let origin = '';
  const scheme = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)/i.exec(working);
  if (scheme) {
    // Drop any `user:pass@` so userinfo cannot be used to evade a host rule.
    origin = scheme[1].toLowerCase() + scheme[2].replace(/^[^@/]*@/, '').toLowerCase();
    working = working.slice(scheme[0].length);
  }

  const rooted = working.startsWith('/');
  // `./reports/**` and `reports/**` stay distinct, so keep the explicit
  // relative marker rather than silently widening either form.
  const explicitlyRelative = working.startsWith('./');
  const segments: string[] = [];
  for (const segment of working.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (segments.length && segments[segments.length - 1] !== '..') segments.pop();
      // A `..` above the root resolves to the root; keep it only on relative paths.
      else if (!rooted && !origin) segments.push('..');
      continue;
    }
    segments.push(segment);
  }

  const joined = segments.join('/');
  if (origin) return joined ? `${origin}/${joined}` : origin;
  if (rooted) return `/${joined}`;
  if (explicitlyRelative && !joined.startsWith('../')) return `./${joined}`;
  return joined;
}
