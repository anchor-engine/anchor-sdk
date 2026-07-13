import type { AgentAction, IntentPolicy, PolicyRule } from './types.js';

export interface PolicyMatch {
  deniedRule?: PolicyRule;
  allowedRule?: PolicyRule;
  requiresAllowMatch: boolean;
}

export function validatePolicy(policy: IntentPolicy): void {
  if (!policy.goal || policy.goal.trim() === '') {
    throw new TypeError('IntentPolicy.goal is required.');
  }

  for (const rule of [...(policy.deny ?? []), ...(policy.allow ?? [])]) {
    if (!rule.id || rule.id.trim() === '') {
      throw new TypeError('Every policy rule requires a non-empty id.');
    }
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
  const deniedRule = (policy.deny ?? []).find((rule) => ruleMatches(rule, action));
  if (deniedRule) {
    return { deniedRule, requiresAllowMatch: (policy.allow?.length ?? 0) > 0 };
  }

  const allowedRule = (policy.allow ?? []).find((rule) => ruleMatches(rule, action));
  return {
    allowedRule,
    requiresAllowMatch: (policy.allow?.length ?? 0) > 0,
  };
}

export function ruleMatches(rule: PolicyRule, action: AgentAction): boolean {
  if (rule.actionTypes?.length && !rule.actionTypes.includes(action.type)) return false;
  if (rule.effects?.length && !rule.effects.includes(action.effect)) return false;

  if (rule.targetPatterns?.length) {
    if (!action.target) return false;
    return rule.targetPatterns.some((pattern) => globToRegExp(pattern).test(normalizeTarget(action.target!)));
  }

  return true;
}

export function globToRegExp(pattern: string): RegExp {
  const normalizedPattern = normalizeTarget(pattern);
  let expression = '';

  for (let index = 0; index < normalizedPattern.length;) {
    const character = normalizedPattern[index];
    if (character === '*' && normalizedPattern[index + 1] === '*') {
      // `**/` represents zero or more nested path segments.
      if (normalizedPattern[index + 2] === '/') {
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
  return new RegExp(`^${expression}$`, 'i');
}

function normalizeTarget(value: string): string {
  return value.replace(/\\/g, '/').trim();
}
