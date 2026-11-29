#!/usr/bin/env node
/**
 * L0 discovery and supply chain. TASK-29.
 *
 * TWO QUESTIONS, and the first is the one that rots:
 *
 *   1. Does a NEW shell script or workflow get checked, or does it have to be
 *      added to a list? A list is a rule that stops applying the moment someone
 *      adds a file in a hurry - and the file added in a hurry is exactly the one
 *      that needed checking.
 *
 *   2. Are the things this pipeline trusts pinned? A third-party action on a tag
 *      is a dependency that can change under us; a tag is a mutable pointer and
 *      the action's author can retarget it.
 *
 * WHAT IT DOES NOT DO
 *
 * It does not lint. `actionlint` and `shellcheck` run separately in `ci.yml`.
 * This checks that THOSE runs would see a newly added file, which is a different
 * question and the one nothing was asking.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from './lib/is-entry-point.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Directories that hold shell scripts a maintainer would expect to be linted. */
export const SHELL_DIRS = ['tests/acceptance', 'tests/ci', 'tests/scripts', 'scripts'];

/** Walk a directory for `*.sh`, skipping node_modules and target. */
export function shellScriptsUnder(root, dirs = SHELL_DIRS) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === 'node_modules' || name === 'target' || name === '.git') continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith('.sh')) out.push(relative(root, full));
    }
  };
  for (const d of dirs) walk(join(root, d));
  return out.sort();
}

/**
 * The shellcheck invocation's argument list from `ci.yml`.
 *
 * @returns {{args: string[], globs: string[], literal: string[]}}
 */
export function shellcheckInvocation(ciYml) {
  // A `find ... -name '*.sh' | xargs shellcheck` is discovery, and it is strictly
  // better than a glob list: `dir/*.sh` does not descend, so scripts one level
  // down were never linted. Detected and returned as `discovers: true` so the
  // caller does not then complain that the argument list is empty.
  if (/find\s+[^\n]*-name\s+'?\*\.sh'?[\s\S]*?xargs[\s\S]*?shellcheck/.test(ciYml)) {
    return { args: ['<find>'], globs: [], literal: [], discovers: true };
  }
  const m = /shellcheck\s+(--severity=\S+[^\n]*)/.exec(ciYml);
  if (!m) return { args: [], globs: [], literal: [] };
  // `-x` is "follow sourced files", not a path. Flags are dropped; a bare word
  // that is not a flag is a literal file name. The first version kept `-x` and
  // reported it as a hardcoded file list, which is the sort of false positive
  // that teaches people to ignore the checker.
  const words = m[1].split(/\s+/).filter((w) => w && !w.startsWith('-'));
  const args = words;
  return {
    args,
    globs: args.filter((a) => a.includes('*')),
    literal: args.filter((a) => !a.includes('*')),
  };
}

/** Does a glob pattern cover `path`? Only `dir/*.sh` and `dir/**` shapes are supported. */
export function globCovers(pattern, path) {
  if (pattern.endsWith('/**')) return path.startsWith(pattern.slice(0, -3) + '/');
  if (pattern.endsWith('/*.sh')) {
    const dir = pattern.slice(0, -'/*.sh'.length);
    // One level only, which is what `dir/*.sh` means to the shell.
    return path.startsWith(dir + '/') && !path.slice(dir.length + 1).includes('/');
  }
  return pattern === path;
}

/** Third-party `uses:` entries that are not pinned to a 40-hex commit SHA. */
export function unpinnedActions(ciFiles) {
  const out = [];
  for (const [file, text] of Object.entries(ciFiles)) {
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^\s+(?:-\s+)?uses:\s*(\S+)/.exec(lines[i]);
      if (!m) continue;
      const ref = m[1];
      // A locally-defined action (`./...`) has no version to pin.
      if (ref.startsWith('./')) continue;
      const at = ref.indexOf('@');
      if (at === -1) {
        out.push({ file, line: i + 1, ref, why: 'no @ref at all' });
        continue;
      }
      const pin = ref.slice(at + 1);
      if (!/^[0-9a-f]{40}$/.test(pin)) {
        out.push({ file, line: i + 1, ref, why: `pinned to "${pin}", which is mutable` });
      }
    }
  }
  return out;
}

/** @returns {string[]} problems */
export function inspect({ ciYml, workflows, scripts }) {
  const problems = [];
  const inv = shellcheckInvocation(ciYml);
  if (inv.args.length === 0) {
    problems.push('ci.yml has no shellcheck invocation; nothing is linted');
    return problems;
  }
  if (inv.literal.length > 0) {
    problems.push(
      `shellcheck names files literally (${inv.literal.join(', ')}); a new script in those ` +
      'areas would not be checked unless someone remembers to add it',
    );
  }
  if (inv.discovers) {
    // Nothing more to check: the command discovers by extension, so any script in
    // those trees is covered by construction.
    return problems;
  }
  for (const script of scripts) {
    if (!inv.globs.some((g) => globCovers(g, script))) {
      problems.push(
        `${script} is not covered by any shellcheck glob (${inv.globs.join(' ') || 'none'}); ` +
        'it would ship unlinted',
      );
    }
  }
  return problems;
}

/**
 * The unpinned actions, against a frozen baseline.
 *
 * THE COMMENT ABOVE USED TO SAY "counts change in the output" AND NOTHING PRINTED
 * THE COUNT. `unpinnedActions` existed, was exported, had three selftests - and the
 * production path never called it. Measured before this change: it finds 130
 * mutable-tag `uses:` entries across the workflows, and the check reported 0
 * problems. A checker that owns a question and never asks it is the same family as
 * the six defects in `docs/ci/phase10a-adversarial-audit.md`.
 *
 * Making all 130 fatal would fail every build on the day it landed and teach people
 * to bypass the checker - the reason the original comment gave. So the existing set
 * is frozen in `l0-unpinned-baseline.json` and only a NEW one fails:
 *
 *   - every current entry is recorded, so the count is visible rather than assumed;
 *   - an entry not in the baseline is a NEW mutable dependency and fails;
 *   - a baseline entry that is gone is reported so the file cannot rot (a pin fixed
 *     in one workflow and the baseline left behind is how a baseline becomes a lie).
 *
 * `key` is file+ref WITHOUT the line number: adding a step shifts every line below
 * it, and a baseline keyed on lines would report the whole file as new.
 */
export function compareUnpinned(actions, baseline) {
  const key = (a) => `${a.file}\u0000${a.ref}`;
  // COUNTED, NOT SET-MATCHED. The set version of this function reported "130 on
  // mutable tags, 59 in the baseline" on a baseline of 130, because `ci.yml` uses
  // `actions/checkout@v4` twenty times and a Set collapses them. Under set
  // matching, adding a 21st checkout to an existing file is not "new" - so the
  // one case the baseline exists to catch is the one it would miss.
  const counts = (list) => {
    const m = new Map();
    for (const a of list) m.set(key(a), (m.get(key(a)) ?? 0) + 1);
    return m;
  };
  const frozen = counts(baseline);
  // Occurrences beyond the allowance are the new ones: `ci.yml` may hold twenty
  // `checkout@v4` entries; the twenty-first is what this must catch.
  const seenPerKey = new Map();
  const addedCounted = [];
  for (const a of actions) {
    const k = key(a);
    const n = (seenPerKey.get(k) ?? 0) + 1;
    seenPerKey.set(k, n);
    if (n > (frozen.get(k) ?? 0)) addedCounted.push(a);
  }
  const fixed = [];
  for (const b of baseline) {
    const k = key(b);
    if ((seenPerKey.get(k) ?? 0) < (frozen.get(k) ?? 0)) fixed.push(b);
  }
  return { added: addedCounted, fixed, total: actions.length, known: baseline.length };
}

// ---------------------------------------------------------------------------

const GOOD_CI = `
      - name: actionlint
        uses: raven-actions/actionlint@0123456789abcdef0123456789abcdef01234567
      - run: |
          shellcheck --severity=error -x tests/acceptance/*.sh tests/ci/*.sh scripts/*.sh
`;

function selftest() {
  const scripts = ['scripts/a.sh', 'scripts/sub/b.sh', 'tests/ci/c.sh', 'deployments/loose.sh'];
  const cases = [
    ['a glob covers the script it names',
      globCovers('scripts/*.sh', 'scripts/a.sh') === true],
    ['a one-level glob does NOT cover a nested script',
      globCovers('scripts/*.sh', 'scripts/sub/b.sh') === false],
    ['a directory outside the globs is reported',
      inspect({ ciYml: GOOD_CI, workflows: { 'ci.yml': GOOD_CI }, scripts }).some((p) => /deployments\/loose\.sh/.test(p))],
    ['a literal file list is reported',
      inspect({
        ciYml: 'shellcheck --severity=error -x scripts/a.sh',
        workflows: { 'x.yml': GOOD_CI },
        scripts: ['scripts/a.sh'],
      }).some((p) => /names files literally/.test(p))],
    ['a tag-pinned action is reported',
      unpinnedActions({ 'ci.yml': '      - uses: raven-actions/actionlint@v2' }).length === 1],
    ['a SHA-pinned action is accepted',
      unpinnedActions({ 'ci.yml': '      - uses: raven-actions/actionlint@0123456789abcdef0123456789abcdef01234567' }).length === 0],
    ['a local action needs no pin',
      unpinnedActions({ 'ci.yml': '      - uses: ./.github/actions/x' }).length === 0],
    // THE BASELINE COMPARISON. Each of these is a way the production path could
    // report zero while a new mutable dependency landed.
    ['a frozen baseline reports nothing new',
      compareUnpinned(
        unpinnedActions({ 'ci.yml': '      - uses: a/b@v1' }),
        [{ file: 'ci.yml', ref: 'a/b@v1' }],
      ).added.length === 0],
    ['a NEW unpinned action is added, not absorbed by the baseline',
      compareUnpinned(
        unpinnedActions({ 'ci.yml': '      - uses: a/b@v1\n      - uses: c/d@v2' }),
        [{ file: 'ci.yml', ref: 'a/b@v1' }],
      ).added.length === 1],
    ['a duplicate of an ALREADY-frozen action is still new - counted, not set-matched',
      compareUnpinned(
        unpinnedActions({ 'ci.yml': '      - uses: a/b@v1\n      - uses: a/b@v1' }),
        [{ file: 'ci.yml', ref: 'a/b@v1' }],
      ).added.length === 1],
    ['pinning one that the baseline froze is reported, so the file cannot rot',
      compareUnpinned(
        unpinnedActions({ 'ci.yml': '      - uses: a/b@0123456789abcdef0123456789abcdef01234567' }),
        [{ file: 'ci.yml', ref: 'a/b@v1' }],
      ).fixed.length === 1],
  ];
  let bad = 0;
  for (const [label, ok] of cases) {
    if (!ok) bad += 1;
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${label}\n`);
  }
  process.stdout.write(`L0 discovery selftest: ${cases.length - bad}/${cases.length}\n`);
  process.exit(bad === 0 ? 0 : 1);
}

// From this branch: `realpathSync` rather than a string compare, so a symlinked
// invocation still runs the checker. The version merged to main compares paths as
// strings and goes inert through a symlink.
const RUN_AS_PROGRAM = isEntryPoint(import.meta.url);
/** Regenerate the frozen baseline. Deliberately a flag, not the default: a checker
 *  that rewrites its own baseline on every run asserts nothing. */
const WRITE_BASELINE = process.argv.includes('--write-unpinned-baseline');
const BASELINE_PATH = join(ROOT, 'tests/ci/l0-unpinned-baseline.json');

if (RUN_AS_PROGRAM) {
  if (process.argv[2] === '--selftest') selftest();
  const workflows = {};
  for (const f of readdirSync(join(ROOT, '.github/workflows')).filter((n) => n.endsWith('.yml'))) {
    workflows[f] = readFileSync(join(ROOT, '.github/workflows', f), 'utf8');
  }
  const problems = inspect({
    ciYml: workflows['ci.yml'] ?? '',
    workflows,
    scripts: shellScriptsUnder(ROOT),
  });

  // THE QUESTION THIS CHECKER OWNS AND DID NOT ASK ON THE PRODUCTION PATH.
  const unpinned = unpinnedActions(workflows);

  if (WRITE_BASELINE) {
    const rows = unpinned
      .map((a) => ({ file: a.file, ref: a.ref }))
      .sort((x, y) => (x.file + x.ref).localeCompare(y.file + y.ref));
    writeFileSync(BASELINE_PATH, `${JSON.stringify({ why: 'Frozen 2026-11-29. Every entry is a mutable-tag action that existed when the production path started asking. Remove an entry when you pin it; do not add one.', actions: rows }, null, 2)}\n`);
    process.stdout.write(`wrote ${rows.length} baseline entries to tests/ci/l0-unpinned-baseline.json\n`);
    process.exit(problems.length === 0 ? 0 : 1);
  }

  let baseline = [];
  try {
    baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')).actions ?? [];
  } catch (error) {
    problems.push(
      `cannot read tests/ci/l0-unpinned-baseline.json (${error.message}); without it a NEW unpinned ` +
      'action cannot be told from an old one, and reporting zero would be a guess',
    );
  }
  const cmp = compareUnpinned(unpinned, baseline);
  // VISIBLE, NOT FAILING: the frozen set. This is the count the old comment promised
  // in the output and nothing printed.
  process.stdout.write(
    `L0 unpinned actions: ${cmp.total} on mutable tags, ${cmp.known} in the baseline` +
    `${cmp.fixed.length > 0 ? `, ${cmp.fixed.length} pinned since the baseline` : ''}\n`,
  );
  for (const a of cmp.added) {
    problems.push(
      `${a.file}:${a.line} adds a mutable dependency (${a.ref}); pin it to a 40-hex SHA or add it ` +
      'to tests/ci/l0-unpinned-baseline.json deliberately',
    );
  }
  for (const b of cmp.fixed) {
    problems.push(
      `${b.file} ${b.ref} is pinned now but still in tests/ci/l0-unpinned-baseline.json; remove the ` +
      'entry so the baseline does not claim a dependency is mutable when it is not',
    );
  }

  for (const p of problems) process.stdout.write(`ERROR ${p}\n`);
  process.stdout.write(`L0 discovery: ${problems.length} problem(s)\n`);
  process.exit(problems.length === 0 ? 0 : 1);
}
