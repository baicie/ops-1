/**
 * Extract the JSON document the gate printed, from a stream that has a human
 * summary after it.
 *
 * THE DEFECT THIS REPLACES
 *
 * The step used `raw.lastIndexOf("\n}")` and sliced to it. That finds the closing
 * brace of whichever line happens to START with `}`, and the summary can contain
 * such a line - so the slice ended inside the summary, `JSON.parse` threw, and the
 * code fell back to `{}`. The evidence index then read "the gate produced no
 * verdict", which is a success-shaped empty rather than an error.
 *
 * Measured against the old expression, on a gate output whose summary contains a
 * lone `}`:
 *
 *     old -> {}
 *     new -> {"verdict": "FAIL", "failed": ["x"]}
 *
 * The old parser turned a FAIL into an empty object.
 *
 * Scanning from the first `{` and tracking brace depth, ignoring braces inside
 * strings, ends at the matching close of the document the gate actually printed.
 */

const QUOTE = 34;
const BACKSLASH = 92;
const LBRACE = 123;
const RBRACE = 125;

/** @returns {{ok: true, value: unknown} | {ok: false, why: string}} */
export function parseGateOutput(raw) {
  const start = raw.indexOf('{');
  if (start < 0) return { ok: false, why: 'no JSON object in the gate output' };
  let depth = 0;
  let inStr = false;
  let esc = false;
  let end = -1;
  for (let i = start; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (c === BACKSLASH) esc = true;
      else if (c === QUOTE) inStr = false;
      continue;
    }
    if (c === QUOTE) inStr = true;
    else if (c === LBRACE) depth += 1;
    else if (c === RBRACE) {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end <= start) return { ok: false, why: 'the JSON object is not closed' };
  try {
    return { ok: true, value: JSON.parse(raw.slice(start, end + 1)) };
  } catch (error) {
    return { ok: false, why: String(error.message) };
  }
}
