#!/usr/bin/env node
/**
 * TASK-59 regression: the REAL verdict from run 46465294901, re-decided.
 *
 * WHY A REAL FIXTURE AND NOT A HAND-BUILT ONE
 *
 * A hand-built case is built from the same understanding that produced the code, so it
 * agrees with the code by construction. This fixture is the document the OLD code
 * actually wrote to GitHub on commit 3c68f1bf:
 *
 *     codeVerdict:    FAILED
 *     stagingVerdict: null
 *     releaseVerdict: null
 *     reason:         "1 workflow(s) failed on this commit: staging-preview.yml: completed failure"
 *
 * Its `observations` array is the real per-workflow record set, so feeding those
 * records through the new decision shows exactly what the change does to a real push -
 * not to a push I imagined.
 *
 * The brief asks for this explicitly: "use the latest real Main Verification JSON as a
 * regression fixture."
 *
 * WHAT IT ASSERTS
 *
 * 1. The old document is preserved as evidence and still says what it said. Rewriting
 *    it would destroy the before/after comparison this file exists to make.
 * 2. Re-deciding its own records yields a DIFFERENT and CORRECT three-layer verdict:
 *    the code was fine, staging failed, the release is blocked.
 * 3. The overall state still fails, so a required acceptance that failed cannot yield a
 *    green job.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { threeLayerVerdict, VERDICT, domainOf, DOMAIN } from './obligation-domains.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, '../fixtures/main-verification/run-46465294901.json');

const original = JSON.parse(readFileSync(FIXTURE, 'utf8'));

test('the real fixture still records the defect it was captured with', () => {
  // If someone "fixes" the fixture by editing it, this fails - which is the point.
  // A regression fixture that gets rewritten to match new behaviour can no longer
  // show that behaviour changed.
  assert.equal(original.codeVerdict, VERDICT.FAILED, 'the old document said the CODE failed');
  assert.equal(original.stagingVerdict, null, 'and it said nothing about staging');
  assert.match(original.reason, /staging-preview\.yml/, 'because staging-preview is what failed');
  assert.equal(original.sha, '3c68f1bffca2cc1937cef88eb9838f107c09d9fb');
});

test('re-deciding the SAME records separates the levels correctly', () => {
  // The records the old code produced, unchanged. Only the decision is new.
  const records = original.observations.map((o) => ({
    workflow: o.workflow,
    applicability: o.applicability,
    expectedReason: o.applicabilityReason,
    observation: o.observation,
    observationDetail: o.observationDetail,
    observedRunId: o.runId,
    observedAttempt: o.attempt,
  }));

  const now = threeLayerVerdict(records);

  // ci.yml is the only REQUIRED workflow on that push and it succeeded.
  assert.equal(now.codeVerdict, VERDICT.VERIFIED, 'the code suites all passed; the old document said FAILED');

  // staging-preview failed, and that is now attributed to staging.
  assert.equal(now.stagingVerdict, VERDICT.FAILED);

  // And the release is blocked - by staging, not by the code.
  assert.equal(now.releaseVerdict, VERDICT.BLOCKED);
  assert.match(now.reasons.release, /staging/);
  assert.doesNotMatch(now.reasons.release, /code(?! evidence)/, 'the code must not be named as a blocker');
});

test('every workflow in the real push has a domain, and staging is not code', () => {
  // The classification table has to cover what a real push actually contains, not the
  // subset I remembered to list.
  const unknown = original.observations
    .map((o) => o.workflow)
    .filter((wf) => domainOf(wf) === DOMAIN.UNCLASSIFIED);
  assert.deepEqual(unknown, [], 'every workflow in this real run is classified');
  assert.equal(domainOf('staging-preview.yml'), DOMAIN.STAGING);
  assert.equal(domainOf('ci.yml'), DOMAIN.CODE);
});
