import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The defect: `process.exit()` does not wait for stdout to drain on a pipe.
 *
 * Measured on Node 22.12.0 before the fix:
 *
 *     a 200 KiB process.stdout.write followed by process.exit(0)
 *       -> 131072 bytes reached the reader (35 % dropped)
 *     the same write with process.exitCode = 0
 *       -> 204800 bytes reached the reader
 *
 * `ci-gate --json` is that shape: one large document written once, then exit. A
 * consumer that parses a truncated document either throws (visible) or, with a
 * lenient parser, reads a partial `failed` list as a complete one (not visible).
 *
 * These tests drive a REAL child process through a REAL pipe, because the bug does
 * not exist when stdout is a file - which is why it went unnoticed.
 */
const WRITE_AND_EXIT = `
const chunk = 'x'.repeat(1024);
let s = '';
for (let i = 0; i < 200; i += 1) s += chunk;
process.stdout.write(s);
`;

function throughPipe(source) {
  const dir = mkdtempSync(join(tmpdir(), 'drain-'));
  const file = join(dir, 'prog.mjs');
  writeFileSync(file, source, 'utf8');
  // execFileSync with a pipe captures exactly what a downstream parser would see.
  return execFileSync(process.execPath, [file], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).length;
}

test('the harness can observe the defect: exit() truncates a 200 KiB pipe write', () => {
  const got = throughPipe(`${WRITE_AND_EXIT}\nprocess.exit(0);\n`);
  assert.ok(
    got < 204800,
    `expected truncation with process.exit(); got all ${got} bytes. If this now passes, ` +
    `the test cannot demonstrate the defect it exists for - check the Node version.`,
  );
});

test('exitCode drains the same write completely', () => {
  const got = throughPipe(`${WRITE_AND_EXIT}\nprocess.exitCode = 0;\n`);
  assert.equal(got, 204800, 'every byte must reach the reader');
});

test('ci-gate ends with exitCode, not exit', async () => {
  // The production assertion. A future edit that switches back to exit() would
  // re-introduce silent truncation of `--json`, and nothing else would notice.
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('./ci-gate.mjs', import.meta.url), 'utf8');
  const tail = source.trimEnd().split('\n').slice(-12).join('\n');
  assert.match(tail, /process\.exitCode\s*=/, 'ci-gate must set exitCode so stdout drains');
  assert.doesNotMatch(
    tail,
    /^\s*process\.exit\(/m,
    'ci-gate must not call process.exit() after writing its JSON document',
  );
});
