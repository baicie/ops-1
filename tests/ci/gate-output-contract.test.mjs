import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

/**
 * TASK-50: `--json-only` gives a consumer ONE document on stdout and nothing else.
 *
 * WHY THIS EXISTS
 *
 * Both the JSON verdict and the human summary went to stdout. A consumer had to find
 * where the JSON ended, and `lastIndexOf("\n}")` was exactly that guess - it turned a
 * FAIL into `{}` once the summary happened to contain a brace (fixed in #275).
 * Separating the streams removes the guess rather than making it better.
 *
 * The DEFAULT stays mixed, because `ci.yml`'s Evidence index step parses the mixed
 * stream today; changing the default under it would be a second, unasked-for change.
 */

const CLI = new URL('./ci-gate.mjs', import.meta.url).pathname;
const ARGS = ['--no-wait', '--needs-json', '{}', '--checks-json', '{}'];

function run(extra = [], env = {}) {
  // A non-zero exit is the NORMAL case here: an unsatisfied gate exits 1, and that
  // is the verdict being asserted on. `execFileSync` throws on that, so the
  // documented intent has to be implemented or every case reports "threw".
  try {
    return execFileSync(process.execPath, [CLI, ...ARGS, ...extra], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).toString();
  } catch (error) {
    if (typeof error.stdout === 'string' || Buffer.isBuffer(error.stdout)) {
      return String(error.stdout);
    }
    throw error;
  }
}

test('TASK-50: --json-only stdout parses as a single document', () => {
  const stdout = run(['--json-only']);
  const parsed = JSON.parse(stdout);
  assert.equal(typeof parsed.schemaVersion, 'number', 'the document carries a schema version');
  assert.equal(typeof parsed.verdict, 'string');
  assert.ok('subjectSha' in parsed, 'a consumer can tell which commit the verdict is about');
});

test('TASK-50: --json-only stdout contains no human summary', () => {
  const stdout = run(['--json-only']);
  assert.doesNotMatch(stdout, /^verdict: /m, 'the summary line moved to stderr');
  assert.doesNotMatch(stdout, /^  failed: /m);
});

test('TASK-50: --json-only puts the summary on stderr instead of dropping it', () => {
  // Dropping it would be a different failure: an operator reading the job log would
  // lose the reason. The line moves streams; it does not disappear.
  let stderr = '';
  try {
    execFileSync(process.execPath, [CLI, ...ARGS, '--json-only'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    stderr = String(error.stderr ?? '');
  }
  assert.match(stderr, /verdict: /, 'the human summary is on stderr');
});

test('TASK-50: the default mode is unchanged - JSON then summary, both on stdout', () => {
  const stdout = run([]);
  assert.match(stdout, /verdict: /, 'the default stream still carries the summary');
  const start = stdout.indexOf('{');
  let depth = 0;
  let end = -1;
  for (let i = start; i < stdout.length; i += 1) {
    if (stdout[i] === '{') depth += 1;
    else if (stdout[i] === '}') { depth -= 1; if (depth === 0) { end = i; break; } }
  }
  assert.ok(end > start, 'the default stream still begins with a JSON document');
  assert.doesNotThrow(() => JSON.parse(stdout.slice(start, end + 1)));
});

test('TASK-50: an unset subject SHA is null, not an empty string', () => {
  const parsed = JSON.parse(run(['--json-only'], { HEAD_SHA: '', GITHUB_SHA: '' }));
  assert.equal(parsed.subjectSha, null, '"no subject" must be distinguishable from ""');
});
