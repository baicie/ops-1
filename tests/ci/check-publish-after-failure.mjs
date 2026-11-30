#!/usr/bin/env node
/**
 * A step that must run after a failure must say so.
 *
 * THE DEFECT THIS EXISTS FOR, AND HOW IT WAS FOUND
 *
 * `.github/workflows/staging-preview.yml` has a `deploy` job whose steps are a
 * chain of gates. Two of them are meant to be independent of the deployment's
 * success:
 *
 *   - "Publish the data plugin bundles" builds the data plugins from source on
 *     the host, pushes their images to the host's own registry, and deploys them
 *     with `opsctl`. It reads NOTHING the SSH image transfer produces: the kernel
 *     it talks to is already running, and the images it publishes are built on the
 *     host, not pulled from ghcr.io.
 *   - The `pnpm` / `node` / `npm install` steps only feed that publish.
 *
 * Neither carried `always()`. GitHub's rule is that a step runs only if every
 * PREVIOUS step in its job succeeded - a rule that is invisible in the file. So
 * when the image-transfer gate refused (correctly, on a permission failure), all
 * four of these steps were skipped.
 *
 * MEASURED, run 46226426372 on main `4236ceca`:
 *
 *     9  Hand the image over SSH ...              => failure
 *     10 Run pnpm/action-setup@v4                 => skipped
 *     11 Run actions/setup-node@v4                => skipped
 *     12 Install workspace dependencies ...       => skipped
 *     13 Publish the data plugin bundles          => skipped
 *
 * Corrected: the publish DID run nine times on 2026-11-26, and every one of
 * them failed - on `opsctl`'s `RefuseFailed`, not on capacity. From 2026-11-27
 * (the first `schedule` run to pick up the newer workflow file) it is `skipped`
 * in every run, 20 in a row. The first measurement behind an earlier draft of
 * this comment used `runs?workflow_id=staging-preview.yml`, which does not
 * filter by workflow, and therefore counted runs of `ci` and `main-verification`
 * as if they were staging. The counts below are from the real workflow id.
 *
 * WHY THAT MATTERS BEYOND ONE STEP
 *
 * The publish is the only thing that creates a newer `data-catalog` deployment.
 * ADR-030 E1 (`NO_SUCCeSSOR`) requires one to exist before the `DEGRADED`
 * residue `data-catalog@0.0.3590` may be reclaimed, and the node is at 4/4. So a
 * skipped publish is not a missing convenience: it closes a cycle.
 *
 *     publish needs a slot -> a slot needs a successor -> a successor needs the
 *     publish
 *
 * The step's own comment, above the capacity collector, says "`always()` is the
 * whole point: the publish step is what fails on a full node". It has never
 * failed on a full node, because it has never run. An absence was read as a
 * result - the same family as the six defects in
 * `docs/ci/phase10a-adversarial-audit.md`.
 *
 * WHAT THIS CHECKS, AND WHAT IT DELIBERATELY DOES NOT
 *
 * It checks that the publish and the three steps that feed it carry a condition
 * that survives an earlier failure (`always()` or `!cancelled()`), and that the
 * publish is not conditioned on the deployment having succeeded.
 *
 * It does NOT try to compute, for every step in every workflow, whether GitHub
 * would skip it. That needs the full implicit-success rule, matrix expansion and
 * `needs:` resolution, and a checker that half-implements it would report green
 * on the cases it cannot see - the failure mode it exists to catch. The list
 * below is explicit and short on purpose: these are the steps whose whole reason
 * for existing is to run AFTER something else did not.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const FILE = fileURLToPath(new URL('../../.github/workflows/staging-preview.yml', import.meta.url));

/**
 * Steps that must survive an earlier failure, and the phrase that says why.
 *
 * Adding a step here is a statement that its input does not include any earlier
 * step's success. Keep the reasoning beside the entry, not in a commit message.
 */
export const MUST_RUN_AFTER_FAILURE = [
  {
    // TASK-55 split the old single step. The BUILD is observation: it produces a
    // file in the runner and touches no host, so it must run even when the platform
    // deploy failed - that is what makes the failure diagnosable. The INSTALL is
    // mutation and is deliberately gated on the deploy outcome; it is checked
    // separately below rather than listed here.
    name: 'Build the data plugin bundles',
    why:
      'it builds the plugin web assets and the bundle archive in the runner and ' +
      'installs nothing; a failed platform deploy must still produce this evidence',
  },
  {
    name: 'Install workspace dependencies for the plugin web bundles',
    why: 'it only feeds the publish step, and inherits its independence',
  },
  {
    // ADDRESSED BY ACTION, NOT BY `Run <action>@<ref>`. GitHub labels a bare `uses:`
    // step `Run <action>@<version>`, and a SHA-pinned action makes that label change -
    // which broke this checker the moment TASK-43C pinned the file. Matching on the
    // action repository is stable across pinning.
    name: 'pnpm/action-setup',
    why: 'setup for the publish step only',
    isAction: true,
  },
  {
    name: 'actions/setup-node',
    why: 'setup for the publish step only',
    isAction: true,
  },
];

/** A step header and the lines that follow it, up to the next step or dedent. */
export function stepBlocks(text) {
  const lines = text.split('\n');
  const out = new Map();
  let current = null;
  let buf = [];
  const STEP = /^(\s*)- (?:name: (.+)|uses: (.+))\s*$/;
  const flush = () => {
    if (current !== null) {
      const prev = out.get(current);
      out.set(current, prev ? `${prev}\n${buf.join('\n')}` : buf.join('\n'));
    }
    current = null;
    buf = [];
  };
  for (const line of lines) {
    const m = STEP.exec(line);
    if (m) {
      flush();
      const indent = m[1].length;
      // A step with `name:` is addressed by that name. A bare `uses:` step has no
      // name in the file, but GitHub labels it `Run <owner>/<repo>@<ref>` in the
      // UI and in `gh run view --json jobs`, which is the label the measured log
      // in the header quotes. Matching the label an operator greps for is the
      // point: using the bare `uses:` value would look at a different string, and
      // the first version of this file did exactly that and reported the two
      // setup steps as "not found" in a file where they were present.
      const name =
        m[2] !== undefined
          ? m[2].trim().replace(/^['"]|['"]$/g, '')
          : `Run ${m[3].trim()}`;
      current = `${indent}:${name}`;
      buf = [line];
      continue;
    }
    if (current !== null) {
      // A line at the step's own indent that is not a continuation ends it.
      buf.push(line);
    }
  }
  flush();
  return out;
}

/** The `if:` expression of a step block, or null when it has none. */
export function stepCondition(block) {
  const m = /^\s*if:\s*(.+)$/m.exec(block);
  if (!m) return null;
  return m[1].trim().replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '');
}

/**
 * Does this condition survive an earlier step failing?
 *
 * `always()` does. `!cancelled()` does. A bare `success()` does not, and neither
 * does anything that leans on a step outcome being the happy one.
 */
export function survivesEarlierFailure(condition) {
  if (condition === null) return false;
  // `always()` may be combined: `always() && inputs.x != true`.
  if (/\balways\(\)/.test(condition)) return true;
  // `!cancelled()` is the modern idiom and has the same effect for our purpose:
  // it runs after a failure, and only stops when the run is being cancelled.
  if (/!\s*cancelled\(\)/.test(condition)) return true;
  return false;
}

/** @returns {string[]} problems */
export function inspect(text) {
  const blocks = stepBlocks(text);
  const problems = [];
  for (const { name, why, isAction } of MUST_RUN_AFTER_FAILURE) {
    // The block key is `<indent>:<name>`; find it by name to survive reindenting.
    // For an action, the label is `Run <action>@<ref>` and the ref changes when the
    // action is pinned, so match the action prefix instead of the whole label.
    const label = (k) => k.slice(k.indexOf(':') + 1);
    const key = [...blocks.keys()].find((k) =>
      isAction ? label(k).startsWith(`Run ${name}@`) : label(k) === name,
    );
    if (!key) {
      problems.push(
        `step "${name}" not found; it is listed as one that must run after a failure, so either ` +
          `it was renamed (update this list) or deleted (say why)`,
      );
      continue;
    }
    const condition = stepCondition(blocks.get(key));
    if (!survivesEarlierFailure(condition)) {
      problems.push(
        `${name}: condition ${condition === null ? '(none)' : `"${condition}"`} skips the step when an ` +
          `earlier step fails, but ${why}. GitHub skips a step after any previous failure unless it ` +
          `carries always() or !cancelled(); this has kept it from ever running.`,
      );
    }
    // TASK-55: the INSTALL step is the opposite assertion - it MUST be gated on the
    // platform deploy having succeeded, because installing a plugin against a kernel
    // that is not this release is the boundary this task draws.
    if (name === 'Build the data plugin bundles') {
      const installKey = [...blocks.keys()].find((k) => k.slice(k.indexOf(':') + 1) === 'Install the data plugin bundles');
      if (!installKey) {
        problems.push(
          'step "Install the data plugin bundles" not found; TASK-55 split the publish into ' +
            'build (observation) and install (mutation), and the install gate is what keeps a ' +
            'plugin off a kernel that is not this release',
        );
      } else {
        const installCondition = stepCondition(blocks.get(installKey));
        if (!/steps\.deploy\.outcome\s*==\s*'success'/.test(installCondition ?? '')) {
          problems.push(
            `Install the data plugin bundles: condition ${JSON.stringify(installCondition)} does not ` +
              `require steps.deploy.outcome == 'success'; without it a plugin is installed and ` +
              `activated against whatever kernel happened to be running`,
          );
        }
      }
    }

    // Independent of the failure question: a publish that waits for the deploy
    // to have succeeded is the same defect wearing an `if:`.
    if (/needs\.deploy\.result\s*==\s*'success'|steps\.deploy\.outcome\s*==\s*'success'/.test(condition ?? '')) {
      problems.push(
        `${name}: condition "${condition}" requires the deployment to have succeeded, but its input ` +
          `does not include the deployment. A publish that only runs on a green deploy cannot create ` +
          `the successor that makes the next deploy possible.`,
      );
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------

const GOOD = `name: x
on: [push]
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - name: Deploy the release and verify health
        continue-on-error: true
        run: echo
      - name: Hand the image over SSH after a failed host pull, then deploy again
        if: \${{ steps.deploy.outcome == 'failure' }}
        run: echo
      - uses: pnpm/action-setup@v4
        if: \${{ always() && inputs.verify_only != true }}
      - uses: actions/setup-node@v4
        if: \${{ always() && inputs.verify_only != true }}
      - name: Install workspace dependencies for the plugin web bundles
        if: \${{ always() && inputs.verify_only != true }}
        run: echo
      - name: Build the data plugin bundles
        if: \${{ always() && inputs.verify_only != true }}
        run: echo
      - name: Install the data plugin bundles
        if: \${{ always() && inputs.verify_only != true && steps.deploy.outcome == 'success' }}
        run: echo
`;

function selftest() {
  const cases = [
    ['a file where every listed step survives a failure passes', GOOD, []],
    [
      'the measured defect - a bare inputs.verify_only condition - fails',
      GOOD.replace(
        "      - name: Build the data plugin bundles\n        if: ${{ always() && inputs.verify_only != true }}",
        '      - name: Build the data plugin bundles\n        if: ${{ inputs.verify_only != true }}',
      ),
      ['Build the data plugin bundles: condition "inputs.verify_only != true" skips the step'],
    ],
    [
      'a publish gated on the deploy having succeeded fails',
      // Anchor on the step name. A bare string replace matches the FIRST
      // `always() &&` line, which belongs to the install step - the fixture would
      // then test a different step than its label says.
      GOOD.replace(
        "      - name: Build the data plugin bundles\n        if: ${{ always() && inputs.verify_only != true }}",
        "      - name: Build the data plugin bundles\n        if: ${{ needs.deploy.result == 'success' }}",
      ),
      ['Build the data plugin bundles', 'requires the deployment to have succeeded'],
    ],
    [
      'a deleted publish step fails rather than passing silently',
      GOOD.replace(/      - name: Build the data plugin bundles\n.*\n/, ''),
      ['step "Build the data plugin bundles" not found'],
    ],
    [
      'the pnpm setup without always() fails',
      GOOD.replace('      - uses: pnpm/action-setup@v4\n        if: ${{ always() && inputs.verify_only != true }}', '      - uses: pnpm/action-setup@v4\n        if: ${{ inputs.verify_only != true }}'),
      ['pnpm/action-setup: condition'],
    ],
  ];
  let bad = 0;
  for (const [label, text, want] of cases) {
    let got = [];
    try {
      got = inspect(text);
    } catch (error) {
      got = [`threw: ${error.message}`];
    }
    const ok = want.length === 0 ? got.length === 0 : want.every((w) => got.join(' ').includes(w));
    if (!ok) bad += 1;
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${JSON.stringify(got)}\n`);
  }
  process.stdout.write(`publish-after-failure selftest: ${cases.length - bad}/${cases.length}\n`);
  return bad === 0;
}

if (process.argv[2] === '--selftest') process.exit(selftest() ? 0 : 1);

const problems = inspect(readFileSync(FILE, 'utf8'));
for (const p of problems) process.stdout.write(`ERROR ${p}\n`);
process.stdout.write(`publish-after-failure: ${problems.length} error(s)\n`);
process.exit(problems.length === 0 ? 0 : 1);
