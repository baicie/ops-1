/**
 * GitHub Actions filter patterns, as GitHub defines them.
 *
 * THE DEFECT THIS REPLACES, MEASURED
 *
 * `globToRegExp` in `main-verification/expected-workflows.mjs` translated the glob
 * characters to those of a shell glob. GitHub's filter-pattern reference defines
 * them differently:
 *
 *     ?    zero or one of the PRECEDING character
 *     +    one or more of the PRECEDING character
 *     *    zero or more characters, not crossing /
 *     **   zero or more characters, crossing /
 *
 * The old translation mapped `?` to `[^/]` - "exactly one character" - and had no
 * `+` at all. Reproduced against the real function:
 *
 *     globToRegExp('ab?c').test('abc')     false   GitHub: true
 *     globToRegExp('ab+c').test('abbbc')   false   GitHub: true
 *
 * Both errors point the same way: the workflow looks NOT_APPLICABLE when GitHub
 * would have run it, so the observer waits for a run that already exists or, worse,
 * stops waiting for one that is coming.
 *
 * They also disagree with the other two matchers in this repository - `impact.mjs`
 * and `check-paths-filters.mjs` each have their own - which is how three files came
 * to describe one contract.
 *
 * WHAT THIS DOES NOT DO
 *
 * It does not guess. A pattern using a construct not listed in GitHub's reference,
 * or one whose meaning this module cannot establish, returns `null` from the
 * compiler and `UNKNOWN` from the matcher. `NOT_APPLICABLE` is a decision; UNKNOWN
 * is the absence of one, and the two must not be confused - the whole point of
 * `docs/ci/phase10a-adversarial-audit.md` is that an absence read as a decision is
 * how a red run becomes invisible.
 */

/** Characters that are literal unless escaped. */
const SPECIAL = new Set(['*', '?', '+', '[', ']', '\\']);

/**
 * Compile one GitHub filter pattern to a RegExp, or return null when the pattern
 * uses something this module cannot translate faithfully.
 *
 * @param {string} pattern
 * @returns {RegExp|null}
 */
export function compileFilterPattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) return null;

  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];

    if (ch === '\\') {
      // An escape makes the next character literal, including `/` and a special.
      const next = pattern[i + 1];
      if (next === undefined) return null; // a trailing escape is not a pattern
      out += escapeLiteral(next);
      i += 2;
      continue;
    }

    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // `**` crosses separators. `**​/` may match no directory at all, which is
        // why GitHub documents `apps/**​/x` matching `apps/x`.
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }

    if (ch === '?') {
      // ZERO OR ONE OF THE PRECEDING CHARACTER, which is a quantifier on what was
      // just emitted - not a wildcard of its own. With nothing to quantify it is
      // not a pattern this module understands.
      if (out.length === 0) return null;
      const prev = lastAtom(out);
      if (!prev) return null;
      out = out.slice(0, out.length - prev.length) + `(?:${prev})?`;
      i += 1;
      continue;
    }

    if (ch === '+') {
      // ONE OR MORE OF THE PRECEDING CHARACTER.
      if (out.length === 0) return null;
      const prev = lastAtom(out);
      if (!prev) return null;
      out = out.slice(0, out.length - prev.length) + `(?:${prev})+`;
      i += 1;
      continue;
    }

    if (ch === '[') {
      const close = pattern.indexOf(']', i + 2);
      if (close === -1) return null; // an unterminated class is not a pattern
      const body = pattern.slice(i + 1, close);
      // A leading `!` negates in GitHub's reference where a shell would use `^`.
      // Both spellings are accepted here because both appear in the wild and
      // GitHub's documentation shows `!`.
      const negated = body.startsWith('!');
      const inner = negated ? body.slice(1) : body;
      if (inner.length === 0) return null;
      out += `[${negated ? '^' : ''}${inner.replace(/[\\\]]/g, '\\$&')}]`;
      i = close + 1;
      continue;
    }

    out += escapeLiteral(ch);
    i += 1;
  }

  try {
    return new RegExp(`^${out}$`);
  } catch {
    return null;
  }
}

/** Escape one literal character for a RegExp. */
function escapeLiteral(ch) {
  return /[.*+?^${}()|[\]\\/]/.test(ch) ? `\\${ch}` : ch;
}

/**
 * The last complete atom in a partially built pattern, so `?`/`+` can quantify it.
 *
 * Deliberately conservative: it recognises the shapes this module itself emits -
 * an escaped literal, a `[^/]*`, a `[^/]`, a group. Anything else means "not
 * understood", and the caller returns null rather than quantifying a guess.
 */
function lastAtom(out) {
  const groupTail = out.lastIndexOf(')');
  if (groupTail === out.length - 1) {
    // Walk back to the matching `(` accounting for nesting.
    let depth = 0;
    for (let i = out.length - 1; i >= 0; i -= 1) {
      if (out[i] === ')') depth += 1;
      else if (out[i] === '(') {
        depth -= 1;
        if (depth === 0) return out.slice(i);
      }
    }
    return null;
  }
  // A class like `[^/]` or `[^/]*`.
  const starTail = out.endsWith('[^/]*');
  if (starTail) return '[^/]*';
  if (out.endsWith('[^/]')) return '[^/]';
  const classEnd = out.lastIndexOf(']');
  if (classEnd === out.length - 1) {
    const classStart = out.lastIndexOf('[', classEnd);
    if (classStart >= 0) return out.slice(classStart);
  }
  // An escaped literal, or a plain one.
  if (out.length >= 2 && out[out.length - 2] === '\\') return out.slice(-2);
  if (out.length >= 1) return out.slice(-1);
  return null;
}

/** The three answers a filter can give, and the one it must not guess at. */
export const FILTER_RESULT = {
  MATCH: 'MATCH',
  NO_MATCH: 'NO_MATCH',
  UNKNOWN: 'UNKNOWN',
};

/**
 * Apply an ordered list of patterns to one path.
 *
 * ORDER MATTERS AND NEGATION WINS BY POSITION. GitHub evaluates `paths` as an
 * ordered list where `!` excludes: a later positive pattern can re-include a path an
 * earlier `!` excluded. The old code discarded negations entirely, so
 * `['apps/**', '!apps/vendor/**']` reported a push touching only
 * `apps/vendor/x.rs` as REQUIRED and the observer waited for a run GitHub would
 * never create.
 *
 * @param {string[]} patterns
 * @param {string} path
 * @returns {string} one of FILTER_RESULT
 */
export function matchFilter(patterns, path) {
  if (!Array.isArray(patterns) || patterns.length === 0) return FILTER_RESULT.MATCH;
  let matched = false;
  for (const raw of patterns) {
    if (typeof raw !== 'string') return FILTER_RESULT.UNKNOWN;
    const negated = raw.startsWith('!');
    const body = negated ? raw.slice(1) : raw;
    const re = compileFilterPattern(body);
    if (re === null) return FILTER_RESULT.UNKNOWN;
    if (re.test(path)) matched = !negated;
  }
  return matched ? FILTER_RESULT.MATCH : FILTER_RESULT.NO_MATCH;
}
