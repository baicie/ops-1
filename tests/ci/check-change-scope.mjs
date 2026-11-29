#!/usr/bin/env node
/**
 * TASK-46: the commit a task makes should contain what the task changed.
 *
 * THE ACCIDENT THIS EXISTS FOR
 *
 * A branch deleted 450 files under `artifacts/` - 385 tracked PNGs among them -
 * because a temporary `artifacts/evidence-index/` cleanup was written as
 * `rm -rf artifacts`, and `git add -A` committed the deletion. Nothing in the
 * repository objected: the tree was clean, the commit was tidy, and the only signal
 * was CI failing 105 lines later on missing screenshots.
 *
 * `scripts/ci/workspace-safety.sh` guards the removal. This guards the COMMIT,
 * which is the last place the mistake could have been caught cheaply.
 *
 * WHAT IT CHECKS, staged or in a given commit range
 *
 *   1. mass deletion      - more files deleted than a threshold, named
 *   2. tracked evidence   - any change at all under a tracked evidence tree
 *   3. unknown binaries   - binary files added outside an explicit allowlist
 *   4. scope              - files outside the paths the task declared
 *
 * WHAT IT DOES NOT DO
 *
 * It does not decide that a change is wrong. A UI baseline update legitimately
 * touches `artifacts/`, and a deliberate cleanup legitimately deletes files. It
 * prints what it found and exits non-zero, so the decision is made by a person
 * reading a list - which is the difference between this and the `git add -A` that
 * caused the accident.
 *
 * IT IS NOT A SECOND GIT. It reads `git diff --name-status`, which is the same
 * input `git diff --cached --name-status` shows, and applies a few counts.
 *
 * USAGE
 *
 *   node tests/ci/check-change-scope.mjs --staged
 *   node tests/ci/check-change-scope.mjs --base origin/main --head HEAD
 *   node tests/ci/check-change-scope.mjs --selftest
 *
 * Exit: 0 nothing notable, 1 findings, 2 bad usage.
 */
import { execFileSync } from 'node:child_process';
import { isEntryPoint } from './lib/is-entry-point.mjs';

/** A deletion count above this is almost never one task's intended change. */
export const MASS_DELETE_THRESHOLD = 25;

/**
 * Trees that hold evidence rather than build output.
 *
 * `artifacts/` reads like a build directory and is not one: this repository tracks
 * 450 files there, and `docs/ui/visual-review.md` cites the screenshots by path.
 * Listing it here is a statement about THIS repository, and the checker reports
 * the count so a reader can see the tree growing rather than trusting a constant.
 */
export const EVIDENCE_TREES = ['artifacts/'];

/** Extensions that need a human to say "yes, this binary belongs". */
export const BINARY_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.zip', '.tgz', '.jar', '.pdf'];

/**
 * Parse `git diff --name-status` output.
 * @returns {{status: string, path: string}[]}
 */
export function parseNameStatus(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const status = parts[0];
    // A rename/copy is `R100\told\tnew`; the destination is what the tree gained.
    const path = status.startsWith('R') || status.startsWith('C') ? parts[2] : parts[1];
    if (!path) continue;
    out.push({ status: status[0], path });
  }
  return out;
}

/**
 * @param {{status: string, path: string}[]} changes
 * @param {{scope?: string[], massDeleteThreshold?: number}} options
 * @returns {string[]} findings, empty when nothing needs a human
 */
export function inspectChanges(changes, options = {}) {
  const threshold = options.massDeleteThreshold ?? MASS_DELETE_THRESHOLD;
  const scope = options.scope ?? null;
  const findings = [];

  const deleted = changes.filter((c) => c.status === 'D');
  if (deleted.length > threshold) {
    findings.push(
      `${deleted.length} files deleted (threshold ${threshold}); this is more than a task usually ` +
        `means to remove. First three: ${deleted.slice(0, 3).map((c) => c.path).join(', ')}`,
    );
  }

  // ANY change under an evidence tree, added or removed. A baseline update is a
  // legitimate change here - the finding is not "wrong", it is "somebody should
  // say so".
  for (const tree of EVIDENCE_TREES) {
    const touched = changes.filter((c) => c.path.startsWith(tree));
    const removed = touched.filter((c) => c.status === 'D');
    if (removed.length > 0) {
      findings.push(
        `${removed.length} file(s) removed from the evidence tree ${tree}; these are cited by ` +
          `docs/ui/visual-review.md and are not build output`,
      );
    } else if (touched.length > 0) {
      findings.push(
        `${touched.length} file(s) changed under the evidence tree ${tree}; a deliberate baseline ` +
          `update looks like this, so confirm it is one`,
      );
    }
  }

  for (const c of changes) {
    if (c.status !== 'A') continue;
    if (!BINARY_EXTENSIONS.some((ext) => c.path.toLowerCase().endsWith(ext))) continue;
    findings.push(`binary added: ${c.path}`);
  }

  if (scope && scope.length > 0) {
    const outside = changes.filter((c) => !scope.some((s) => c.path === s || c.path.startsWith(`${s.replace(/\/$/, '')}/`)));
    if (outside.length > 0) {
      findings.push(
        `${outside.length} path(s) outside the declared scope (${scope.join(', ')}). First three: ` +
          `${outside.slice(0, 3).map((c) => c.path).join(', ')}`,
      );
    }
  }

  return findings;
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function main(argv) {
  if (argv.includes('--selftest')) return selftest();

  let text;
  if (argv.includes('--staged')) {
    text = git(['diff', '--cached', '--name-status']);
  } else {
    const base = argv[argv.indexOf('--base') + 1];
    const head = argv.includes('--head') ? argv[argv.indexOf('--head') + 1] : 'HEAD';
    if (!base || base === '--base') {
      process.stderr.write('usage: --staged | --base <ref> [--head <ref>] | --selftest\n');
      return 2;
    }
    text = git(['diff', '--name-status', `${base}..${head}`]);
  }

  const scopeIdx = argv.indexOf('--scope');
  const scope = scopeIdx >= 0 ? argv.slice(scopeIdx + 1).filter((a) => !a.startsWith('--')) : null;

  const changes = parseNameStatus(text);
  const findings = inspectChanges(changes, { scope });

  process.stdout.write(`change scope: ${changes.length} path(s) changed\n`);
  for (const f of findings) process.stdout.write(`REVIEW ${f}\n`);
  process.stdout.write(
    findings.length === 0
      ? 'change scope: nothing needs a human decision\n'
      : `change scope: ${findings.length} item(s) need a human decision\n`,
  );
  return findings.length === 0 ? 0 : 1;
}

// ---------------------------------------------------------------------------

function selftest() {
  const cases = [
    ['a small tidy change passes', [
      { status: 'M', path: 'tests/ci/x.mjs' },
      { status: 'A', path: 'tests/ci/y.mjs' },
    ], []],
    ['a mass deletion is reported', Array.from({ length: 30 }, (_, i) => ({ status: 'D', path: `a/${i}.png` })),
      ['30 files deleted']],
    ['a deletion under the evidence tree is reported', [{ status: 'D', path: 'artifacts/ui/x.png' }],
      ['removed from the evidence tree']],
    ['an addition under the evidence tree is reported for confirmation',
      [{ status: 'A', path: 'artifacts/ui/new.png' }], ['changed under the evidence tree']],
    ['a binary outside the evidence tree is reported', [{ status: 'A', path: 'docs/x.zip' }], ['binary added']],
    ['a rename is not counted as a deletion', [{ status: 'R', path: 'b/x.mjs' }], []],
    ['a path outside the declared scope is reported',
      [{ status: 'M', path: 'apps/kernel/src/main.rs' }], ['outside the declared scope']],
  ];

  let bad = 0;
  for (const [label, changes, want] of cases) {
    const got = inspectChanges(changes, label.includes('scope') ? { scope: ['tests/ci'] } : {});
    const ok = want.length === 0 ? got.length === 0 : want.every((w) => got.join(' ').includes(w));
    if (!ok) bad += 1;
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${JSON.stringify(got)}\n`);
  }
  process.stdout.write(`change scope selftest: ${cases.length - bad}/${cases.length}\n`);
  return bad === 0 ? 0 : 1;
}

// `isEntryPoint`, not a raw string comparison of the module URL against argv[1].
// That comparison is false through a symlink, so the checker would exit 0 having
// asserted nothing. #273 removed the pattern from twelve files; this one
// reintroduced it and the structural test in is-entry-point.test.mjs caught it -
// which is the test doing exactly what it was written for.
if (isEntryPoint(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}

export { main, selftest };
