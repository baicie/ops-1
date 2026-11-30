#!/usr/bin/env node
/**
 * Does every test file under `scripts/` and `tests/ci/` run in some workflow?
 *
 * THE DEFECT THIS EXISTS FOR
 *
 * PR #205 added `node --test scripts/ci/release-check-ledger.test.mjs` to ci.yml's
 * `verify-main` job. PR #249 deleted that job and re-added most of its steps to
 * `ci-governance` - but not that one, and not three of its neighbours either.
 *
 * `git log -S` on the string shows exactly two commits: the add and the delete.
 * Nothing has run those suites since. They passed their own tests the whole time, and
 * `docs/engineering/phase6-report.md` went on citing them as the evidence for the
 * certification decisions they pin. A claim of coverage that was true when written and
 * stopped being true in a refactor nobody flagged.
 *
 * A green step is not coverage; neither is a passing test that nothing invokes.
 *
 * WHAT COUNTS AS "RUN"
 *
 * A file is considered run when its path appears in a workflow's `run:` text or in a
 * script that some workflow invokes. Both are checked, because `data_foundation_ci.sh`
 * legitimately runs a dozen acceptance scripts indirectly and calling those orphans
 * would be a false positive that trains readers to ignore this check.
 *
 * WHAT IT DELIBERATELY EXEMPTS, AND WHY THAT IS NOT A LOOPHOLE
 *
 * `tests/ci/check-spec-coverage.mjs` maintains a registry of suites that are NOT run,
 * each with a reason, an owner and an expiry. Those are recorded debt, not oversights.
 * A file listed there is exempt here - and the exemption has a deadline, so "declare
 * it unrun" cannot become a permanent way to avoid wiring something.
 *
 * USAGE
 *   node tests/ci/check-unwired-tests.mjs            # check the repository
 *   node tests/ci/check-unwired-tests.mjs --selftest # the counterfactuals
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Directories whose `*.test.*` files must be wired. */
const SCANNED = ['scripts', 'tests/ci'];

/** Where a registry of knowingly-unrun suites lives. */
const SPEC_COVERAGE = 'tests/ci/check-spec-coverage.mjs';

/**
 * RECURSIVE. The first version listed only the top level of each scanned directory,
 * so `scripts/ci/*.test.mjs` - the five suites this check exists for - were never
 * enumerated and the check reported "0 of 43" while nine real files were missing from
 * its own universe. Its counterfactual "passed" for that reason: nothing was being
 * looked at. Depth is bounded so a symlink loop cannot hang CI.
 */
function listTestFiles() {
  const out = [];
  const walk = (rel, depth) => {
    if (depth > 4) return;
    const abs = join(ROOT, rel);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) return;
    for (const entry of readdirSync(abs)) {
      const childRel = `${rel}/${entry}`;
      const childAbs = join(ROOT, childRel);
      let st;
      try { st = statSync(childAbs); } catch { continue; }
      if (st.isDirectory()) {
        if (entry === 'node_modules' || entry.startsWith('.')) continue;
        walk(childRel, depth + 1);
      } else if (/\.test\.(mjs|js|cjs|sh)$/.test(entry)) {
        out.push(childRel);
      }
    }
  };
  for (const dir of SCANNED) walk(dir, 0);
  return out.sort();
}

/**
 * The EXECUTED text of every workflow: `run:` bodies only, never comments.
 *
 * Reading the whole file made the checker match its own documentation. Measured: after
 * the wiring step was deleted, the check still reported 0 unwired because the deleted
 * file's path survived in a comment that explained why it was being added. A check that
 * a comment can satisfy is not checking execution - the same class as a green step with
 * zero assertions.
 *
 * `run:` bodies are `run: |` blocks (indented) or `run: <one line>`. Both are captured.
 */
function workflowText() {
  const dir = join(ROOT, '.github/workflows');
  if (!existsSync(dir)) return '';
  const bodies = [];
  for (const f of readdirSync(dir).filter((x) => /\.ya?ml$/.test(x))) {
    const lines = readFileSync(join(dir, f), 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Strip YAML comments before looking for `run:` so a commented-out step is not
      // mistaken for an executed one.
      const code = line.replace(/(^|\s)#.*$/, '');
      const m = code.match(/^\s*(?:-\s+)?run:\s*(.*)$/);
      if (!m) continue;
      const inline = m[1].trim();
      if (inline && inline !== '|' && inline !== '>' && inline !== '|-' && inline !== '>-') {
        bodies.push(inline);
        continue;
      }
      const indent = line.match(/^\s*/)[0].length + 2;
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j];
        if (next.trim() === '') { bodies.push(''); continue; }
        if (next.match(/^\s*/)[0].length < indent) break;
        bodies.push(next.replace(/(^|\s)#.*$/, ''));
      }
    }
  }
  return bodies.join('\n');
}

/**
 * Shell scripts a workflow invokes, transitively - so a test run from
 * `data_foundation_ci.sh` is not reported as an orphan. Depth-limited: the repo has no
 * deep chains, and an unbounded walk would be a way to hide a file behind a cycle.
 */
function invokedScriptText(workflows) {
  const scripts = new Set();
  for (const dir of ['scripts', 'tests/ci', 'tests/acceptance']) {
    const abs = join(ROOT, dir);
    if (!existsSync(abs)) continue;
    for (const entry of readdirSync(abs)) {
      if (entry.endsWith('.sh')) scripts.add(`${dir}/${entry}`);
    }
  }
  const texts = [];
  const seen = new Set();
  let frontier = [...scripts].filter((s) => workflows.includes(s));
  for (let depth = 0; depth < 3 && frontier.length; depth++) {
    const next = [];
    for (const s of frontier) {
      if (seen.has(s)) continue;
      seen.add(s);
      const abs = join(ROOT, s);
      if (!existsSync(abs) || !statSync(abs).isFile()) continue;
      const body = readFileSync(abs, 'utf8');
      texts.push(body);
      for (const other of scripts) {
        if (!seen.has(other) && other !== s && body.includes(other.split('/').pop())) {
          next.push(other);
        }
      }
    }
    frontier = next;
  }
  return texts.join('\n');
}

/** Suites the spec-coverage registry records as knowingly unrun. */
function registeredUnrun() {
  const abs = join(ROOT, SPEC_COVERAGE);
  if (!existsSync(abs)) return [];
  const body = readFileSync(abs, 'utf8');
  const names = [];
  for (const m of body.matchAll(/\[\s*'([^']+\.(?:test\.)?(?:mjs|js|cjs|sh))'/g)) {
    names.push(m[1]);
  }
  return names;
}

/**
 * A file is wired when its EXACT path appears. Substring matching on the concatenated
 * text was wrong in a way the counterfactual caught: deleting one `node --test` line
 * left the other three filenames in the same block, and a `.includes()` check reported
 * "0 unwired" because *some* string in the blob still matched. Each file is therefore
 * tested against the text on its own - and the check is anchored on the path boundary,
 * so `foo.test.mjs` is not satisfied by a line naming `bar-foo.test.mjs`.
 */
export function findUnwired({ testFiles, workflows, scripts, registry }) {
  const named = (text, file) => {
    const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[\\s'"\`/])${escaped}(?=$|[\\s'"\`]|\\s)`, 'm').test(text);
  };
  return testFiles.filter((file) => {
    if (named(workflows, file) || named(scripts, file)) return false;
    const base = file.split('/').pop();
    if (registry.some((r) => r === base)) return false;
    return true;
  });
}

function main() {
  const testFiles = listTestFiles();
  const workflows = workflowText();
  const scripts = invokedScriptText(workflows);
  const registry = registeredUnrun();

  const unwired = findUnwired({ testFiles, workflows, scripts, registry });

  if (unwired.length === 0) {
    console.log(`unwired tests: 0 of ${testFiles.length} (${registry.length} registered as unrun)`);
    return 0;
  }
  console.error(`::error::${unwired.length} test file(s) are invoked by no workflow and no script:`);
  for (const f of unwired) {
    console.error(`  ${f}`);
    console.error(`    fix: add it to a workflow's run:, or register it in ${SPEC_COVERAGE} with a reason, an owner and an expiry`);
  }
  return 1;
}

function selftest() {
  const cases = [];
  const check = (label, want, got) =>
    cases.push({ label, ok: JSON.stringify(want) === JSON.stringify(got), want, got });

  const base = {
    testFiles: ['scripts/a.test.mjs', 'scripts/b.test.mjs', 'tests/ci/c.test.mjs'],
    workflows: 'run: node --test scripts/a.test.mjs',
    scripts: '',
    registry: [],
  };
  check('a file named in a workflow is wired', ['scripts/b.test.mjs', 'tests/ci/c.test.mjs'], findUnwired(base));
  check(
    'a file not named anywhere is reported',
    ['scripts/a.test.mjs', 'scripts/b.test.mjs', 'tests/ci/c.test.mjs'],
    findUnwired({ ...base, workflows: '' })
  );
  check(
    'a file reached through a driver script is wired',
    ['scripts/a.test.mjs'],
    findUnwired({ ...base, workflows: 'run: bash tests/ci/driver.sh', scripts: 'bash scripts/b.test.mjs\nnode tests/ci/c.test.mjs' })
  );
  check(
    'a registered unrun suite is exempt',
    ['scripts/a.test.mjs'],
    findUnwired({ ...base, workflows: '', registry: ['b.test.mjs', 'c.test.mjs'] })
  );
  check(
    'the exemption is by exact name, not by prefix',
    ['scripts/a.test.mjs', 'scripts/b.test.mjs', 'tests/ci/c.test.mjs'],
    findUnwired({ ...base, workflows: '', registry: ['b'] })
  );

  let fails = 0;
  for (const c of cases) {
    if (c.ok) {
      console.log(`ok   ${c.label}`);
    } else {
      console.log(`FAIL ${c.label}: want ${JSON.stringify(c.want)} got ${JSON.stringify(c.got)}`);
      fails++;
    }
  }
  console.log(`unwired-tests selftest: ${fails} failure(s)`);
  return fails > 0 ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(process.argv.includes('--selftest') ? selftest() : main());
}
