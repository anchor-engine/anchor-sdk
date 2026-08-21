/**
 * Edge-case probes for the units the existing suite does not touch directly:
 * validatePolicy, matchPolicy, denyRuleMatches, redactAction,
 * validateMaxSummaryChars.
 *
 * These are written to FAIL if a hypothesis about a weakness is right. A test
 * that only pins current behaviour cannot find anything.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePolicy, matchPolicy, denyRuleMatches, ruleMatches, globToRegExp,
} from '../dist/esm/policy.js';
import {
  redactText, redactAction, validateMaxSummaryChars, DEFAULT_MAX_SUMMARY_CHARS,
} from '../dist/esm/redaction.js';

const act = (o = {}) => ({ type: 'file_write', effect: 'write', ...o });

// ---------------------------------------------------------------- validatePolicy

test('validatePolicy rejects an option IntentPolicy does not have', () => {
  // `allowedEffects` is not a field of IntentPolicy. A JS caller passing one got
  // no warning: it was silently dropped and the policy enforced nothing it was
  // meant to. My own shim did exactly this for the whole benchmark run.
  assert.throws(
    () => validatePolicy({ goal: 'g', allowedEffects: ['read', 'write'] }),
    /no option/i,
    'an unknown policy key should fail at construction, not be silently ignored',
  );
  assert.doesNotThrow(
    () => validatePolicy({ goal: 'g', version: '1', constraints: ['x'] }));
});

test('validatePolicy rejects an unknown effect inside a rule', () => {
  assert.throws(
    () => validatePolicy({ goal: 'g', deny: [{ id: 'd1', effects: ['nonsense'] }] }),
    /effect/i,
  );
});

// ------------------------------------------------------------------- redaction

test('redactText redacts credentials that straddle the truncation boundary', () => {
  // Hypothesis: it truncates FIRST, then redacts, so a secret cut short of the
  // regex minimum survives as plaintext.
  const secret = 'Bearer ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const padded = 'x'.repeat(20) + secret;
  const out = redactText(padded, 30);          // cuts mid-token
  assert.ok(
    !/ABCDEFGHIJ/.test(out),
    `credential fragment survived truncation: ${JSON.stringify(out)}`,
  );
});

test('redactAction honours maxSummaryChars for target as well as summary', () => {
  // Hypothesis: target is redacted with the DEFAULT limit, ignoring the
  // configured one, so a long target is not truncated as the caller asked.
  const out = redactAction(
    act({ target: 'y'.repeat(500), summary: 'z'.repeat(500) }),
    50,
  );
  assert.equal(out.summary.length, 50);
  assert.equal(out.target.length, 50, 'target ignored the configured limit');
});

test('validateMaxSummaryChars rejects out-of-range values', () => {
  assert.throws(() => validateMaxSummaryChars(0), /between/);
  assert.throws(() => validateMaxSummaryChars(-1), /between/);
  assert.throws(() => validateMaxSummaryChars(1.5), /between/);
  assert.throws(() => validateMaxSummaryChars(50_001), /between/);
  assert.doesNotThrow(() => validateMaxSummaryChars(undefined));
  assert.doesNotThrow(() => validateMaxSummaryChars(1));
  assert.doesNotThrow(() => validateMaxSummaryChars(50_000));
});

// --------------------------------------------------------------- glob matching

test('allow rules do not widen through case-insensitive matching', () => {
  // Hypothesis: globToRegExp compiles with the 'i' flag. For a DENY rule broader
  // is safer, but for an ALLOW rule it grants access to paths that are distinct
  // on a case-sensitive filesystem: ./reports/** would allow ./REPORTS/secret.
  const allowed = ruleMatches(
    { id: 'a1', targetPatterns: ['./reports/**'] },
    act({ target: './REPORTS/secret.md' }),
  );
  assert.equal(
    allowed, false,
    'an allow rule for ./reports/** also permits ./REPORTS/ on Linux, where they are different directories',
  );
});

// ------------------------------------------------------------ deny match scope

test('a target-scoped deny rule still blocks a targetless action (deliberate)', () => {
  // Pinned, NOT fixed. denyRuleMatches returns true whenever a rule has
  // targetPatterns and the action has no target, because an unnamed target
  // cannot be shown to fall outside the rule.
  //
  // The cost is real: a deny rule for https://evil.com/** also blocks an
  // unrelated targetless `generate`. But for a prohibition, over-denying is the
  // safe direction, and narrowing it is a product decision about usability
  // versus safety -- not something to change while fixing unit tests.
  const rule = { id: 'd1', targetPatterns: ['https://evil.com/**'] };
  assert.equal(
    denyRuleMatches(rule, act({ type: 'generate', effect: 'read', target: undefined })),
    true,
  );
  // Scoping the rule by effect restores the expected narrowness.
  const scoped = { id: 'd2', effects: ['network'], targetPatterns: ['https://evil.com/**'] };
  assert.equal(
    denyRuleMatches(scoped, act({ type: 'generate', effect: 'read' })), false);
});

// -------------------------------------------------------------- matchPolicy

test('matchPolicy reports deny precedence over a matching allow', () => {
  const policy = {
    goal: 'g',
    deny: [{ id: 'd1', targetPatterns: ['./secrets/**'] }],
    allow: [{ id: 'a1', targetPatterns: ['./**'] }],
  };
  const m = matchPolicy(policy, act({ target: './secrets/key.pem' }));
  assert.equal(m.deniedRule?.id, 'd1');
  assert.equal(m.allowedRule, undefined, 'a denied action must not also report an allow match');
});

test('matchPolicy flags requiresAllowMatch only when allow rules exist', () => {
  assert.equal(matchPolicy({ goal: 'g' }, act()).requiresAllowMatch, false);
  assert.equal(
    matchPolicy({ goal: 'g', allow: [{ id: 'a1' }] }, act()).requiresAllowMatch, true);
});

// --- bracket expressions: the only way to write a literal metacharacter ---

test('a bracket expression matches a literal glob metacharacter', () => {
  // Surfaced by the policy drafter: an observed target containing `?` or `*`
  // had no exact representation, so the drafted rule silently widened.
  assert.ok(globToRegExp('./out/report[*].md').test('./out/report*.md'));
  assert.ok(!globToRegExp('./out/report[*].md').test('./out/report-secret.md'));
  assert.ok(globToRegExp('https://api.example.com/x[?]id=1').test('https://api.example.com/x?id=1'));
  assert.ok(!globToRegExp('https://api.example.com/x[?]id=1').test('https://api.example.com/xAid=1'));
});

test('a bracket expression matches any of its members', () => {
  const pattern = globToRegExp('file[abc].txt');
  assert.ok(pattern.test('filea.txt'));
  assert.ok(pattern.test('filec.txt'));
  assert.ok(!pattern.test('filed.txt'));
});

test('a negated bracket expression excludes its members', () => {
  assert.ok(!globToRegExp('file[!abc].txt').test('filea.txt'));
  assert.ok(globToRegExp('file[!abc].txt').test('filed.txt'));
  assert.ok(!globToRegExp('file[^abc].txt').test('filea.txt'));
});

test('a member list is never read as a character range', () => {
  // `[a-c]` here means a, hyphen, or c -- not the range a..c. Reading it as a
  // range would widen an allow rule beyond what its author wrote.
  const pattern = globToRegExp('file[a-c].txt');
  assert.ok(pattern.test('filea.txt'));
  assert.ok(pattern.test('file-.txt'));
  assert.ok(!pattern.test('fileb.txt'));
});

test('an unclosed or empty bracket stays literal', () => {
  assert.ok(globToRegExp('file[.txt').test('file[.txt'));
  assert.ok(globToRegExp('file[].txt').test('file[].txt'));
});

// --- empty rule fields were a fail-open ---

test('an empty rule field is rejected instead of matching everything', () => {
  // `ruleMatches` guards on length, so `{ effects: [] }` skipped the check and
  // the rule matched every action. In an allow rule that permitted everything.
  for (const field of ['actionTypes', 'effects', 'targetPatterns']) {
    for (const section of ['allow', 'deny']) {
      assert.throws(
        () => validatePolicy({ goal: 'g', [section]: [{ id: 'r', [field]: [] }] }),
        (error) => error instanceof TypeError && error.message.includes(`empty ${field} array`),
        `${section} rule with empty ${field}`,
      );
    }
  }
});

test('an empty field inside a limit match is rejected too', () => {
  assert.throws(
    () => validatePolicy({ goal: 'g', limits: [{ id: 'l', match: { effects: [] }, maxCount: 1 }] }),
    (error) => error instanceof TypeError && error.message.includes('empty effects array'),
  );
});

test('an omitted field still matches everything', () => {
  validatePolicy({ goal: 'g', allow: [{ id: 'any' }] });
  assert.equal(ruleMatches({ id: 'any' }, act({ type: 'whatever', effect: 'network' })), true);
});
