#!/usr/bin/env node
/**
 * Counterfactuals for the bounded wait.
 *
 * The property under test is not "the gate waits". It is "the gate does not
 * return PASS on a result that does not exist". Every case below that fails to
 * settle must end in a timeout, and a timeout must be a FAIL at the call site -
 * which `ci-gate.mjs`'s main() decides and `tests/ci/ci-gate.wait.test.mjs` pins.
 *
 * Time is injected: `sleep` advances a virtual clock and `now` reads it. No
 * case below takes real time, so this file costs nothing in CI and cannot flake
 * on a slow runner.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { awaitDelegated, whatToAwait, latestAttemptIn, DEFAULT_BUDGET_MS, MAX_POLL_MS } from './await-delegated.mjs';
import { attributeChecks } from './check-run-ledger.mjs';

const check = (name, status, conclusion, suiteId) => ({
  name, status, conclusion, check_suite: { id: suiteId }, started_at: null, id: 0,
});
const wf = (path, checkSuiteId, status = 'completed') => ({ path, check_suite_id: checkSuiteId, status });

/** A clock and a sleeper sharing one virtual time. */
function clock() {
  let t = 0;
  const sleeps = [];
  return {
    now: () => t,
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
    elapsed: () => t,
    sleeps,
  };
}

const DF = '.github/workflows/data-foundation.yml';
const wanted = [
  { name: 'golden-path', workflow: DF },
  { name: 'legacy-regression', workflow: DF },
];

test('every suite already answered: one read, no sleep', async () => {
  const c = clock();
  const out = await awaitDelegated({
    read: () => ({
      ledger: attributeChecks(
        [check('golden-path', 'completed', 'success', 1), check('legacy-regression', 'completed', 'success', 1)],
        [wf(DF, 1)],
      ),
      workflowRuns: [wf(DF, 1)],
    }),
    wanted, sleep: c.sleep, now: c.now,
  });
  assert.equal(out.attempts, 1);
  assert.deepEqual(out.timedOut, []);
  assert.equal(c.sleeps.length, 0);
});

test('a suite that finishes mid-wait settles without timing out', async () => {
  const c = clock();
  let reads = 0;
  const out = await awaitDelegated({
    read: () => {
      reads += 1;
      // Answer only on the third read.
      const green = reads >= 3;
      return {
        ledger: attributeChecks([
          check('golden-path', green ? 'completed' : 'in_progress', green ? 'success' : null, 1),
          check('legacy-regression', green ? 'completed' : 'queued', green ? 'success' : null, 1),
        ], [wf(DF, 1)]),
        workflowRuns: [wf(DF, 1, green ? 'completed' : 'in_progress')],
      };
    },
    wanted, sleep: c.sleep, now: c.now,
  });
  assert.equal(out.timedOut.length, 0);
  assert.equal(reads, 3);
  assert.ok(out.elapsedMs > 0);
});

test('a suite that never finishes TIMES OUT - it never becomes a pass', async () => {
  const c = clock();
  const out = await awaitDelegated({
    read: () => ({
      ledger: attributeChecks([check('golden-path', 'in_progress', null, 1)], [wf(DF, 1, 'in_progress')]),
      workflowRuns: [wf(DF, 1, 'in_progress')],
    }),
    wanted, sleep: c.sleep, now: c.now, budgetMs: 60_000,
  });
  assert.equal(out.timedOut.length, 2, 'both facets were still unanswered');
  assert.ok(out.elapsedMs >= 60_000, `budget respected: ${out.elapsedMs}`);
  // The critical assertion: the outcome is a timeout, and nothing here says pass.
  assert.ok(out.settled.every((s) => s.state !== 'success'));
});

test('the deadline is the deadline - sleep is clipped to the remaining budget', async () => {
  const c = clock();
  await awaitDelegated({
    read: () => ({
      ledger: attributeChecks([check('golden-path', 'in_progress', null, 1)], [wf(DF, 1, 'in_progress')]),
      workflowRuns: [wf(DF, 1, 'in_progress')],
    }),
    wanted, sleep: c.sleep, now: c.now, budgetMs: 25_000, pollMs: 20_000,
  });
  // 20s, then 5s - not 20s, then 30s overshooting the budget.
  assert.deepEqual(c.sleeps, [20_000, 5_000]);
  assert.equal(c.elapsed(), 25_000);
});

test('a suite nobody started is NOT waited for - absent is immediate', async () => {
  // No check, and no workflow run for the owning file. Waiting 30 minutes for a
  // workflow that was never triggered produces nothing; the answer is absent now.
  const c = clock();
  const out = await awaitDelegated({
    read: () => ({ ledger: attributeChecks([], []), workflowRuns: [] }),
    wanted, sleep: c.sleep, now: c.now,
  });
  assert.equal(out.attempts, 1);
  assert.deepEqual(out.timedOut, []);
  assert.equal(c.sleeps.length, 0);
  assert.ok(out.settled.every((s) => s.state === 'absent'));
});

test('a workflow that is running but has not created its check yet IS waited for', async () => {
  // Real behaviour: a job's check run appears when the job starts. A queued
  // workflow has a run and no check, and giving up on it would report absent for
  // a suite that is about to report.
  const c = clock();
  let reads = 0;
  const out = await awaitDelegated({
    read: () => {
      reads += 1;
      const done = reads >= 2;
      return {
        ledger: attributeChecks(
          done ? [check('golden-path', 'completed', 'success', 1)] : [],
          [wf(DF, 1, done ? 'completed' : 'queued')],
        ),
        workflowRuns: [wf(DF, 1, done ? 'completed' : 'queued')],
      };
    },
    wanted, sleep: c.sleep, now: c.now, budgetMs: 120_000,
  });
  assert.equal(reads, 2);
  // legacy-regression never reported and its workflow has FINISHED, so it is
  // settled absent on the first read - it is not something to wait for. The
  // distinction this pins: absent-and-not-coming is immediate, pending-and-running
  // is waited for. Only the latter can become a timeout.
  assert.deepEqual(out.timedOut, []);
  assert.equal(out.settled.find((s) => s.name === 'legacy-regression').state, 'absent');
  assert.equal(out.settled.find((s) => s.name === 'golden-path').state, 'success');
});

test('the default budget covers the slowest measured suite', () => {
  // data-foundation.yml p95 measured at 1530 s on 2026-11-17. A budget below
  // that fails healthy runs, which is the failure mode that teaches people to
  // bypass the gate.
  // data-foundation.yml: p50 1476 s, p95 2040 s over 16 completed runs
  // (measured 2026-11-19). The number this test used to assert - 1530 s - was a
  // single run's duration that an earlier comment mislabelled as a p95, so the
  // assertion passed while the budget was below the real p95.
  const P95_SLOWEST_MS = 2040 * 1000;
  assert.ok(DEFAULT_BUDGET_MS > P95_SLOWEST_MS,
    `budget ${DEFAULT_BUDGET_MS}ms must exceed the slowest p95 ${P95_SLOWEST_MS}ms`);
});

// The wiring, not just the default: a budget nobody can set is not configurable.
test('ci.yml passes the gate a budget at least as large as the default', async () => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const ci = readFileSync(fileURLToPath(new URL('../../.github/workflows/ci.yml', import.meta.url)), 'utf8');

  assert.match(ci, /GATE_BUDGET_MS:/,
    'ci.yml must SET GATE_BUDGET_MS in the step env; `--budget-ms "${GATE_BUDGET_MS:-...}"` '
    + 'with the variable never assigned means the default is the only value it can take');

  const m = /GATE_BUDGET_MS:\s*\$\{\{\s*vars\.OPSWEAVE_GATE_BUDGET_MS\s*\|\|\s*'(\d+)'\s*\}\}/.exec(ci);
  assert.ok(m, 'GATE_BUDGET_MS must be a vars override with a numeric literal default');
  const configuredMs = Number(m[1]);
  assert.ok(configuredMs >= DEFAULT_BUDGET_MS,
    `ci.yml default ${configuredMs}ms must not be below the module default ${DEFAULT_BUDGET_MS}ms`);

  // No silent fallback in the run block. `${VAR:-default}` meant a lost env block
  // quietly changed the budget to a smaller number - measured: env said 2100000
  // (35 min) while the run block's fallback said 1800000 (30 min), below the
  // data-foundation p95 of 2040 s. `${VAR:?}` fails loudly instead.
  // Look only at the line that actually passes the flag, not at prose that
  // mentions the old form.
  const budgetLine = ci.split('\n').find((l) => /--budget-ms/.test(l) && !/^\s*#/.test(l));
  assert.ok(budgetLine, 'ci.yml must pass --budget-ms');
  assert.ok(!/GATE_BUDGET_MS:-/.test(budgetLine),
    `the --budget-ms line must not carry a fallback; got: ${budgetLine.trim()}`);
  assert.match(budgetLine, /GATE_BUDGET_MS:\?/,
    'the --budget-ms line should use ${GATE_BUDGET_MS:?...} so a missing env is a hard error');
});

// The job timeout must exceed the wait budget by enough for the rest of the step.
// A job killed by its own timeout reports `cancelled`, which is a worse signal
// than a gate timeout that says why.
test('ci.yml gives the gate a job timeout above its wait budget', async () => {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const ci = readFileSync(fileURLToPath(new URL('../../.github/workflows/ci.yml', import.meta.url)), 'utf8');

  const budgetMatch = /GATE_BUDGET_MS:\s*\$\{\{\s*vars\.OPSWEAVE_GATE_BUDGET_MS\s*\|\|\s*'(\d+)'/.exec(ci);
  assert.ok(budgetMatch, 'GATE_BUDGET_MS must have a numeric default');
  const budgetMs = Number(budgetMatch[1]);

  // The gate job block, then its timeout-minutes.
  //
  // Sliced to the NEXT job rather than a fixed character count. The 2000-char
  // window this used was a guess about how much comment a job could carry, and
  // it stopped being true when `ci-gate` gained a measured budget rationale: the
  // `timeout-minutes:` line fell outside the window and the test failed with
  // "ci-gate must declare timeout-minutes" while the declaration was right there.
  //
  // A test that breaks when a comment grows is measuring the comment.
  const gateStart = ci.indexOf('  ci-gate:');
  assert.ok(gateStart > 0, 'ci-gate job must exist');
  const rest = ci.slice(gateStart + 1);
  const nextJob = rest.search(/\n  [a-z0-9-]+:\s*\n/);
  const gateBlock = nextJob > 0 ? rest.slice(0, nextJob) : rest;
  // `ci-gate` is the LAST job in the file, so "everything after it" is a
  // legitimate 24 KB. The guard only needs to catch a scan that failed to start.
  assert.ok(gateBlock.length > 200, `the ci-gate block is implausibly small (${gateBlock.length} chars)`);
  const timeoutMatch = /timeout-minutes:\s*(\d+)/.exec(gateBlock);
  assert.ok(timeoutMatch, 'ci-gate must declare timeout-minutes');
  const timeoutSec = Number(timeoutMatch[1]) * 60;

  // The rest of the step (checkout, two ledger reads) measured at ~27 s on the
  // longest observed run. Demand at least five minutes of slack on top of that.
  const SLACK_SEC = 300;
  assert.ok(timeoutSec > budgetMs / 1000 + SLACK_SEC,
    `job timeout ${timeoutSec}s must exceed the ${budgetMs / 1000}s budget plus ${SLACK_SEC}s of slack`);
});

test('the poll interval backs off but is capped', async () => {
  const c = clock();
  await awaitDelegated({
    read: () => ({
      ledger: attributeChecks([check('golden-path', 'in_progress', null, 1)], [wf(DF, 1, 'in_progress')]),
      workflowRuns: [wf(DF, 1, 'in_progress')],
    }),
    wanted, sleep: c.sleep, now: c.now, budgetMs: 10 * 60_000, pollMs: 20_000,
  });
  assert.ok(c.sleeps.every((s) => s <= MAX_POLL_MS),
    `no sleep exceeded the cap: ${c.sleeps.join(',')}`);
  assert.ok(c.sleeps.length > 3, 'it kept polling');
});

test('an API error is not an empty commit', async () => {
  // The old pipeline ended in `2>/dev/null || echo '{}'`, so a TLS handshake
  // timeout - measured against api.github.com in this session - became "no checks
  // exist" and then "absent" for every suite. A thrown reader must propagate, not
  // be folded into a verdict.
  const c = clock();
  await assert.rejects(
    awaitDelegated({
      read: () => { throw new Error('TLS handshake timeout'); },
      wanted, sleep: c.sleep, now: c.now,
    }),
    /TLS handshake timeout/,
  );
});

/**
 * TASK-47 - a settled check from an EARLIER attempt is not the answer while a
 * later attempt is running.
 *
 * GitHub's re-run creates a new attempt and leaves attempt 1's check runs
 * `completed/success` untouched for the whole of attempt 2. `checkState` handles
 * the case where BOTH attempts have check runs, by ordering them on start time.
 * The gap is the window before attempt 2 creates its check run: the ledger holds
 * only attempt 1 and looks settled.
 *
 * Measured against the real function before the fix:
 *
 *   attempt 1 SUCCESS + attempt 2 IN_PROGRESS -> settled [{state: "success"}]
 */
const attemptRun = (path, attempt, status) => ({ path, status, run_attempt: attempt });
const ledgerWithAttempt = (name, workflow, attempt, state = 'success') => ({
  byName: { [name]: [{ state, workflow, attempt }] },
});

test('TASK-47: a success from attempt 1 does not settle while attempt 2 is running', () => {
  const wanted = [{ name: 'acceptance', workflow: 'g12-acceptance.yml' }];
  const { waiting, settled } = whatToAwait(
    ledgerWithAttempt('acceptance', 'g12-acceptance.yml', 1),
    [attemptRun('.github/workflows/g12-acceptance.yml', 2, 'in_progress')],
    wanted,
  );
  assert.equal(settled.length, 0, 'the earlier attempt must not settle it');
  assert.match(waiting.join(' '), /attempt 2/, 'the wait names the attempt it is waiting for');
});

test('TASK-47: a QUEUED attempt 2 also blocks - the gap is not only "in progress"', () => {
  const wanted = [{ name: 'acceptance', workflow: 'g12-acceptance.yml' }];
  const { settled } = whatToAwait(
    ledgerWithAttempt('acceptance', 'g12-acceptance.yml', 1),
    [attemptRun('.github/workflows/g12-acceptance.yml', 2, 'queued')],
    wanted,
  );
  assert.equal(settled.length, 0);
});

test('TASK-47: once attempt 2 has its own check, the earlier one no longer blocks', () => {
  const wanted = [{ name: 'acceptance', workflow: 'g12-acceptance.yml' }];
  const { waiting, settled } = whatToAwait(
    ledgerWithAttempt('acceptance', 'g12-acceptance.yml', 2),
    [attemptRun('.github/workflows/g12-acceptance.yml', 2, 'completed')],
    wanted,
  );
  assert.equal(waiting.length, 0, 'attempt 2 finished; there is nothing left to wait for');
  assert.equal(settled[0].state, 'success');
});

test('TASK-47: a first attempt is not treated as superseded', () => {
  // `latestAttemptIn` defaults to 1; defaulting to 0 would make every ordinary run
  // look like it had a later attempt.
  assert.equal(latestAttemptIn({ acceptance: [{ workflow: 'g12-acceptance.yml' }] }, 'acceptance', 'g12-acceptance.yml'), 1);
  assert.equal(latestAttemptIn({}, 'acceptance', 'g12-acceptance.yml'), 1);
});

test('TASK-47: a normal single-attempt run settles as before', () => {
  const wanted = [{ name: 'acceptance', workflow: 'g12-acceptance.yml' }];
  const { waiting } = whatToAwait(
    ledgerWithAttempt('acceptance', 'g12-acceptance.yml', 1),
    [attemptRun('.github/workflows/g12-acceptance.yml', 1, 'completed')],
    wanted,
  );
  assert.equal(waiting.length, 0);
});

test('whatToAwait names the reason, so the wait log is readable', () => {
  const ledger = attributeChecks([check('golden-path', 'in_progress', null, 1)], [wf(DF, 1, 'in_progress')]);
  const { waiting, settled } = whatToAwait(ledger, [wf(DF, 1, 'in_progress')], wanted);
  assert.equal(waiting.length, 2);
  assert.ok(waiting.some((w) => /check unfinished/.test(w)));
  assert.ok(waiting.some((w) => /has not reported yet/.test(w)));
  assert.equal(settled.length, 0);
});
