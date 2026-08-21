import type { ActionEffect, ActionMatcher, AgentAction, IntentPolicy, PolicyLimit, PolicyRule } from './types.js';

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

/**
 * An omitted field matches everything, so an EMPTY field did too: `ruleMatches`
 * guards on `length`, and `[].length` is 0. An allow rule written
 * `{ effects: [] }` therefore permitted every action instead of none -- a
 * fail-open reachable by any author who computes a rule field and gets back an
 * empty result. Since "match everything" is already spelled by omitting the
 * field, an explicit empty array is never what anyone meant.
 */
function assertNotEmpty(matcher: ActionMatcher, where: string): void {
  for (const field of ['actionTypes', 'effects', 'targetPatterns'] as const) {
    if (matcher[field] !== undefined && matcher[field]!.length === 0) {
      throw new TypeError(
        `${where} has an empty ${field} array, which would match every action rather than none. `
        + `Omit ${field} to match everything, or list the values you mean.`,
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
  const KNOWN = new Set(['goal', 'version', 'deny', 'allow', 'limits', 'constraints']);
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
    assertNotEmpty(rule, `Policy rule ${rule.id}`);
    for (const pattern of rule.targetPatterns ?? []) {
      if (!pattern || pattern.trim() === '') {
        throw new TypeError(`Policy rule ${rule.id} contains an empty target pattern.`);
      }
      // Validate the pattern early so an invalid policy cannot silently weaken enforcement.
      globToRegExp(pattern);
    }
  }

  for (const limit of policy.limits ?? []) validateLimit(limit);

  // Two limits sharing an id share a counter, so one action increments it twice
  // and silently halves the budget. Ids also surface as `matchedRuleId`, so a
  // duplicate makes the audit trail ambiguous about which rule fired.
  const seen = new Set<string>();
  for (const { id } of [...(policy.deny ?? []), ...(policy.allow ?? []), ...(policy.limits ?? [])]) {
    if (seen.has(id)) {
      throw new TypeError(
        `IntentPolicy contains more than one rule or limit with the id ${JSON.stringify(id)}. ` +
        `Ids must be unique across deny, allow, and limits.`,
      );
    }
    seen.add(id);
  }
}

const KNOWN_LIMIT_KEYS = new Set(['id', 'match', 'maxCount', 'marks', 'blockedAfter']);
const KNOWN_MATCH_KEYS = new Set(['actionTypes', 'effects', 'targetPatterns']);

function validateLimit(limit: PolicyLimit): void {
  if (!limit?.id || limit.id.trim() === '') {
    throw new TypeError('Every policy limit requires a non-empty id.');
  }
  for (const key of Object.keys(limit as unknown as Record<string, unknown>)) {
    if (!KNOWN_LIMIT_KEYS.has(key)) {
      throw new TypeError(
        `Policy limit ${limit.id} has no option ${JSON.stringify(key)}. ` +
        `Valid options are ${[...KNOWN_LIMIT_KEYS].join(', ')}.`,
      );
    }
  }

  if (!limit.match || typeof limit.match !== 'object') {
    throw new TypeError(`Policy limit ${limit.id} requires a match object.`);
  }
  for (const key of Object.keys(limit.match as unknown as Record<string, unknown>)) {
    if (!KNOWN_MATCH_KEYS.has(key)) {
      throw new TypeError(
        `Policy limit ${limit.id} match has no option ${JSON.stringify(key)}. ` +
        `Valid options are ${[...KNOWN_MATCH_KEYS].join(', ')}.`,
      );
    }
  }
  assertEffects(limit.match.effects, `Policy limit ${limit.id} match`);
  assertNotEmpty(limit.match, `Policy limit ${limit.id} match`);
  for (const pattern of limit.match.targetPatterns ?? []) {
    if (!pattern || pattern.trim() === '') {
      throw new TypeError(`Policy limit ${limit.id} contains an empty target pattern.`);
    }
    globToRegExp(pattern);
  }

  if (limit.maxCount !== undefined
      && (!Number.isInteger(limit.maxCount) || limit.maxCount < 1)) {
    throw new TypeError(
      `Policy limit ${limit.id} maxCount must be an integer of at least 1. ` +
      `Use a deny rule to forbid an action outright.`,
    );
  }
  for (const [field, markers] of [['marks', limit.marks], ['blockedAfter', limit.blockedAfter]] as const) {
    for (const marker of markers ?? []) {
      if (typeof marker !== 'string' || marker.trim() === '') {
        throw new TypeError(`Policy limit ${limit.id} ${field} contains an empty marker.`);
      }
    }
  }

  // A limit with no maxCount, no marks and no blockedAfter enforces nothing.
  // Silently accepting it would leave the author believing it did.
  if (limit.maxCount === undefined && !limit.marks?.length && !limit.blockedAfter?.length) {
    throw new TypeError(
      `Policy limit ${limit.id} does nothing: set maxCount, marks, or blockedAfter.`,
    );
  }
}

/**
 * A limit matches like a deny rule, not like an allow rule: both exist to block,
 * so both match case-insensitively and both treat an action with no target as
 * matching a target-scoped predicate.
 */
export function limitMatches(limit: PolicyLimit, action: AgentAction): boolean {
  return denyRuleMatches({ id: limit.id, ...limit.match }, action);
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
    // A bracket expression, as in standard glob. `[*]` and `[?]` are the only
    // way to write a LITERAL metacharacter: backslash cannot serve as an escape
    // because normalizeTarget rewrites it to `/` for Windows paths. Without
    // this, a target containing `?` -- every URL with a query string -- can only
    // be written as a pattern that also matches any other character there,
    // silently widening the allow rule the author wrote.
    if (character === '[') {
      const close = body.indexOf(']', index + 1);
      // An unclosed bracket stays a literal, which is the narrower reading.
      if (close > index + 1) {
        let members = body.slice(index + 1, close);
        let negated = '';
        if (members.startsWith('!') || members.startsWith('^')) {
          negated = '^';
          members = members.slice(1);
        }
        // `\` and `]` cannot occur here; `^` is only special leading, and a `-`
        // is escaped so a member list can never be read as a range.
        expression += `[${negated}${members.replace(/[-^\]\\]/g, (match) => `\\${match}`)}]`;
        index = close + 1;
        continue;
      }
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
