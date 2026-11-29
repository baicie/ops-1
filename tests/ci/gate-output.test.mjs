import test from 'node:test';
import assert from 'node:assert/strict';
import { parseGateOutput } from './lib/gate-output.mjs';

/**
 * The gate writes JSON then a human summary. The step that reads it used
 * `raw.lastIndexOf("\n}")` and fell back to `{}` when that threw - so a FAIL could
 * become an empty object, which the evidence index reads as "the gate produced no
 * verdict" rather than as an error.
 *
 * Measured against the old expression:
 *
 *     old -> {}                                     (on a summary containing "}")
 *     new -> {"verdict": "FAIL", "failed": ["x"]}
 */

test('JSON followed by a summary containing a brace', () => {
  const raw = '{\n  "verdict": "PASS", "failed": []\n}\n\nverdict: PASS\n  note: see {some} path\n';
  const out = parseGateOutput(raw);
  assert.equal(out.ok, true);
  assert.equal(out.value.verdict, 'PASS');
});

test('a summary line that starts with } - the case that broke the old parser', () => {
  // `lastIndexOf("\n}")` lands on this line, so the old slice cut INSIDE the
  // summary, JSON.parse threw, and the caller wrote `{}`.
  const raw = '{\n  "verdict": "FAIL", "failed": ["x"]\n}\n\n}\n  look at this\n';
  const out = parseGateOutput(raw);
  assert.equal(out.ok, true, 'a trailing `}` in the summary must not break the slice');
  assert.equal(out.value.verdict, 'FAIL');
  assert.deepEqual(out.value.failed, ['x']);
});

test('a brace inside a JSON string is not a close', () => {
  const out = parseGateOutput('{\n  "verdict": "PASS", "note": "a } inside"\n}\nsummary\n');
  assert.equal(out.ok, true);
  assert.equal(out.value.note, 'a } inside');
});

test('an escaped quote inside a string does not end the string', () => {
  const out = parseGateOutput('{\n  "verdict": "PASS", "note": "say \\"hi\\" then }"\n}\ntail\n');
  assert.equal(out.ok, true, 'the escaped quote must not be read as the closing quote');
  assert.equal(out.value.verdict, 'PASS');
});

test('no JSON at all is rejected, not defaulted to {}', () => {
  const out = parseGateOutput('verdict: PASS\nnothing here\n');
  assert.equal(out.ok, false);
  assert.match(out.why, /no JSON object/);
});

test('an unclosed object is rejected, not defaulted to {}', () => {
  const out = parseGateOutput('{\n  "verdict": "PASS"\n');
  assert.equal(out.ok, false);
  assert.match(out.why, /not closed/);
});

test('the old lastIndexOf expression really did return {} here', () => {
  // Not a test of the production code - a pinned record of the defect, so the
  // counterfactual cannot be lost when the fix is refactored away.
  const raw = '{\n  "verdict": "FAIL", "failed": ["x"]\n}\n\n}\n  look at this\n';
  const end = raw.lastIndexOf('\n}');
  const sliced = end >= 0 ? raw.slice(0, end + 2) : '{}';
  let old = {};
  try { old = JSON.parse(sliced); } catch { old = {}; }
  assert.deepEqual(old, {}, 'the old expression produced an empty object for this input');
  assert.equal(parseGateOutput(raw).value.verdict, 'FAIL', 'and the new one does not');
});
