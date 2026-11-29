import test from 'node:test';
import assert from 'node:assert/strict';
import { compileFilterPattern, matchFilter, FILTER_RESULT } from './lib/github-filter.mjs';

/**
 * GitHub's filter-pattern reference, as tests.
 *
 * THE TWO DEFECTS THIS PINS, both measured against the function it replaced:
 *
 *     globToRegExp('ab?c').test('abc')     false   GitHub: true  (zero of preceding)
 *     globToRegExp('ab+c').test('abbbc')   false   GitHub: true  (one or more)
 *
 * The old translation used shell-glob meaning: `?` was `[^/]` (exactly one
 * character) and `+` was not supported at all.
 */

const matches = (glob, path) => {
  const re = compileFilterPattern(glob);
  assert.notEqual(re, null, `pattern ${glob} must compile`);
  return re.test(path);
};

test('? is zero or one of the PRECEDING character, not a one-character wildcard', () => {
  assert.equal(matches('ab?c', 'ac'), true, 'zero of the preceding');
  assert.equal(matches('ab?c', 'abc'), true, 'one of the preceding');
  assert.equal(matches('ab?c', 'abbc'), false, 'never two');
  assert.equal(matches('ab?c', 'abbbc'), false);
});

test('+ is one or more of the preceding character', () => {
  assert.equal(matches('ab+c', 'ac'), false, 'at least one is required');
  assert.equal(matches('ab+c', 'abc'), true);
  assert.equal(matches('ab+c', 'abbbc'), true);
});

test('* does not cross a separator, ** does', () => {
  assert.equal(matches('*.rs', 'a.rs'), true);
  assert.equal(matches('*.rs', 'a/b.rs'), false);
  assert.equal(matches('**', 'a/b/c'), true);
});

test('**/ may match no directory at all', () => {
  assert.equal(matches('**/x', 'x'), true);
  assert.equal(matches('apps/**/x', 'apps/x'), true);
  assert.equal(matches('apps/**/x', 'apps/a/b/x'), true);
});

test('character classes, including a leading ! for negation', () => {
  assert.equal(matches('[abc].rs', 'b.rs'), true);
  assert.equal(matches('[abc].rs', 'd.rs'), false);
  assert.equal(matches('[!abc].rs', 'd.rs'), true);
  assert.equal(matches('[!abc].rs', 'a.rs'), false);
});

test('a pattern it cannot translate returns null, not a guess', () => {
  // A quantifier with nothing to quantify is not a pattern.
  assert.equal(compileFilterPattern('?x'), null);
  assert.equal(compileFilterPattern('+x'), null);
  // An unterminated class.
  assert.equal(compileFilterPattern('[abc'), null);
  // A trailing escape.
  assert.equal(compileFilterPattern('a\\'), null);
});

test('matchFilter applies negation in document order', () => {
  const patterns = ['apps/**', '!apps/vendor/**'];
  assert.equal(matchFilter(patterns, 'apps/core/x.rs'), FILTER_RESULT.MATCH);
  assert.equal(matchFilter(patterns, 'apps/vendor/x.rs'), FILTER_RESULT.NO_MATCH);
  assert.equal(matchFilter(patterns, 'docs/x.md'), FILTER_RESULT.NO_MATCH);
});

test('a later positive pattern re-includes what an earlier ! excluded', () => {
  const patterns = ['apps/**', '!apps/vendor/**', 'apps/vendor/keep/**'];
  assert.equal(matchFilter(patterns, 'apps/vendor/keep/x.rs'), FILTER_RESULT.MATCH);
  assert.equal(matchFilter(patterns, 'apps/vendor/other/x.rs'), FILTER_RESULT.NO_MATCH);
});

test('an empty pattern list matches everything, which is what paths: [] means', () => {
  assert.equal(matchFilter([], 'anything'), FILTER_RESULT.MATCH);
});

test('a pattern it cannot compile makes the whole answer UNKNOWN, never NO_MATCH', () => {
  // The distinction matters: NO_MATCH means "GitHub will not run this", which the
  // observer acts on by not waiting. UNKNOWN means "nobody knows", which it must
  // not act on at all.
  assert.equal(matchFilter(['[abc'], 'x'), FILTER_RESULT.UNKNOWN);
  assert.equal(matchFilter(['ok/**', '?bad'], 'ok/x'), FILTER_RESULT.UNKNOWN);
});
