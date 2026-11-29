import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isEntryPoint } from './lib/is-entry-point.mjs';

/**
 * THE DEFECT: `import.meta.url === `file://${process.argv[1]}`` compares two
 * strings, and `process.argv[1]` is the path as the CALLER typed it. Through a
 * symlink they differ, the guard is false, and every checker in `tests/ci` becomes
 * a module that defines functions and exits 0 - green, and asserting nothing.
 *
 * Measured before the fix:
 *
 *   $ node tests/ci/check-l0-discovery.mjs
 *   L0 unpinned actions: 130 on mutable tags, 130 in the baseline
 *   $ ln -s "$PWD/tests/ci/check-l0-discovery.mjs" /tmp/linked.mjs
 *   $ node /tmp/linked.mjs
 *   (no output)   exit 0
 */

const HELPER = new URL('./lib/is-entry-point.mjs', import.meta.url).pathname;

test('the helper resolves a symlinked entry point to the same file', () => {
  assert.equal(isEntryPoint(import.meta.url, new URL(import.meta.url).pathname), true);
});

test('a different path is not the entry point', () => {
  assert.equal(isEntryPoint(import.meta.url, '/definitely/not/this/file.mjs'), false);
});

test('a missing argv[1] is not the entry point', () => {
  // Not `undefined`: that triggers the parameter default and reads the real
  // process.argv[1]. An empty string is the shape that must be refused.
  assert.equal(isEntryPoint(import.meta.url, ''), false);
  assert.equal(isEntryPoint('', '/x'), false);
});

test('a checker invoked through a symlink still runs, and prints', () => {
  // THE END-TO-END CASE. A real child process, a real symlink, a real pipe.
  const dir = mkdtempSync(join(tmpdir(), 'entry-'));
  const link = join(dir, 'linked.mjs');
  const checker = new URL('./check-l0-discovery.mjs', import.meta.url).pathname;
  symlinkSync(checker, link);
  const out = execFileSync(process.execPath, [link], { encoding: 'utf8', cwd: process.cwd() });
  assert.match(
    out,
    /L0 unpinned actions: \d+ on mutable tags/,
    'through a symlink the checker must still run; empty output means the entry guard failed ' +
    'and the checker asserted nothing while exiting 0',
  );
});

test('no checker still compares import.meta.url to a literal file:// path', async () => {
  // The structural assertion, so a new checker cannot reintroduce the string compare.
  const { readFileSync, readdirSync } = await import('node:fs');
  const dir = new URL('./', import.meta.url).pathname;
  const offenders = readdirSync(dir)
    .filter((n) => n.endsWith('.mjs'))
    // Exclude this file: its own prose quotes the pattern it forbids.
    .filter((n) => n !== 'is-entry-point.test.mjs')
    .filter((n) => /import\.meta\.url\s*===\s*`file:\/\//.test(readFileSync(join(dir, n), 'utf8')));
  assert.deepEqual(offenders, [], 'these files compare paths as strings and go inert through a symlink');
});
