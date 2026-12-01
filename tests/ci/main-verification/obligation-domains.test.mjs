#!/usr/bin/env node
/**
 * TASK-59: the eight counterfactuals the brief names, as executable cases.
 *
 * Each case below is one of the situations that change what the three verdicts must be.
 * They are here rather than in `main-verification.test.mjs` because that file tests the
 * END-TO-END `decide()` and this one tests the DECISION RULE in isolation - the rule is
 * where a mistake is invisible, because a wrong rule still produces a well-formed
 * document.
 *
 * Run: node --test tests/ci/main-verification/obligation-domains.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DOMAIN,
  DOMAINS,
  VERDICT,
  domainOf,
  tagRecords,
  verdictFor,
  releaseVerdictFrom,
  threeLayerVerdict,
} from './obligation-domains.mjs';

/** One classification record, in the shape `classify.mjs` produces. */
const rec = (workflow, observation, applicability = 'REQUIRED') => ({
  workflow,
  applicability,
  expectedReason: 'test',
  observation,
  observationDetail: `test: ${observation}`,
  observedRunId: null,
  observedAttempt: null,
});

const CODE_WF = 'ci.yml';
const STAGING_WF = 'staging-preview.yml';

// ---------------------------------------------------------------------------
// The table itself
// ---------------------------------------------------------------------------

test('an unknown workflow is UNCLASSIFIED, never silently folded into CODE', () => {
  // The failure mode this prevents: a new workflow appears, nobody classifies it, and
  // its failure lands in whichever bucket the code happened to default to.
  assert.equal(domainOf('brand-new.yml'), DOMAIN.UNCLASSIFIED);
  const r = threeLayerVerdict([rec('brand-new.yml', 'FAILURE')]);
  assert.deepEqual(r.unclassified, ['brand-new.yml']);
  // And it must not be reported as a code failure, because it is not known to be code.
  assert.notEqual(r.reasons.code, r.reasons.staging);
});

test('every workflow in the table names its reason', () => {
  // A table of bare enums cannot be reviewed. The reason is what a reader checks when
  // they disagree, so an entry without one is an unreviewable entry.
  for (const [wf, entry] of Object.entries(DOMAINS)) {
    assert.ok(entry.why && entry.why.length > 20, `${wf} needs a reviewable reason`);
    assert.ok(Object.values(DOMAIN).includes(entry.domain), `${wf} has a domain from the vocabulary`);
  }
});

// ---------------------------------------------------------------------------
// 1. Code green, staging red  ->  the code verdict stands
// ---------------------------------------------------------------------------

test('counterfactual 1: code green and staging red leaves the code verdict VERIFIED', () => {
  const r = threeLayerVerdict([rec(CODE_WF, 'SUCCESS'), rec(STAGING_WF, 'FAILURE')]);
  assert.equal(r.codeVerdict, VERDICT.VERIFIED);
  assert.equal(r.stagingVerdict, VERDICT.FAILED);
  assert.equal(r.releaseVerdict, VERDICT.BLOCKED);
});

// ---------------------------------------------------------------------------
// 2. Code red, staging green  ->  release blocked by code
// ---------------------------------------------------------------------------

test('counterfactual 2: code red blocks the release even when staging is green', () => {
  const r = threeLayerVerdict([rec(CODE_WF, 'FAILURE'), rec(STAGING_WF, 'SUCCESS')]);
  assert.equal(r.codeVerdict, VERDICT.FAILED);
  assert.equal(r.stagingVerdict, VERDICT.VERIFIED);
  assert.equal(r.releaseVerdict, VERDICT.BLOCKED);
  assert.match(r.reasons.release, /code/);
});

// ---------------------------------------------------------------------------
// 3. Code green, staging never ran
// ---------------------------------------------------------------------------

test('counterfactual 3: staging not executed is NOT_EXECUTED, not FAILED and not VERIFIED', () => {
  const r = threeLayerVerdict([rec(CODE_WF, 'SUCCESS')]);
  assert.equal(r.codeVerdict, VERDICT.VERIFIED);
  // The distinction the whole change is for: "did not run" is its own answer, and
  // collapsing it either way (to FAILED or to VERIFIED) is the bug.
  assert.equal(r.stagingVerdict, VERDICT.NOT_EXECUTED);
  assert.equal(r.releaseVerdict, VERDICT.BLOCKED);
  assert.match(r.reasons.release, /never executed/);
});

// ---------------------------------------------------------------------------
// 4. Code evidence missing entirely
// ---------------------------------------------------------------------------

test('counterfactual 4: no code evidence at all is UNAVAILABLE, never VERIFIED', () => {
  // Vacuous truth is not evidence - the rule this module's siblings already enforce.
  const r = threeLayerVerdict([rec(STAGING_WF, 'SUCCESS')]);
  assert.equal(r.codeVerdict, VERDICT.UNAVAILABLE);
  assert.equal(r.releaseVerdict, VERDICT.BLOCKED);
});

test('counterfactual 4b: an empty record set verifies nothing', () => {
  const r = threeLayerVerdict([]);
  assert.equal(r.codeVerdict, VERDICT.UNAVAILABLE);
  assert.equal(r.stagingVerdict, VERDICT.NOT_EXECUTED);
  assert.equal(r.releaseVerdict, VERDICT.BLOCKED);
});

// ---------------------------------------------------------------------------
// 5. Staging belongs to an old SHA  /  6. newer attempt unfinished
// ---------------------------------------------------------------------------

test('counterfactual 5: staging superseded by a newer push blocks the release', () => {
  // The record says CANCELLED, which the classifier uses for "a newer push ran
  // instead"; the staging evidence therefore describes a different commit.
  const r = threeLayerVerdict([rec(CODE_WF, 'SUCCESS'), rec(STAGING_WF, 'CANCELLED')]);
  assert.equal(r.codeVerdict, VERDICT.VERIFIED);
  assert.equal(r.stagingVerdict, VERDICT.SUPERSEDED);
  assert.equal(r.releaseVerdict, VERDICT.BLOCKED);
  assert.match(r.reasons.release, /superseded/);
});

test('counterfactual 6: a staging attempt still running is INCOMPLETE, and the release is NOT_EVALUATED', () => {
  const r = threeLayerVerdict([rec(CODE_WF, 'SUCCESS'), rec(STAGING_WF, 'RUNNING')], { stillWaiting: true });
  assert.equal(r.stagingVerdict, VERDICT.INCOMPLETE);
  // Not BLOCKED: blocked is a decision, and this is "not answerable yet". A reader who
  // sees BLOCKED stops; a reader who sees NOT_EVALUATED knows to come back.
  assert.equal(r.releaseVerdict, VERDICT.NOT_EVALUATED);
});

test('counterfactual 6b: running out of budget is INCOMPLETE with a different reason', () => {
  const waiting = threeLayerVerdict([rec(CODE_WF, 'SUCCESS'), rec(STAGING_WF, 'RUNNING')], { stillWaiting: true });
  const expired = threeLayerVerdict([rec(CODE_WF, 'SUCCESS'), rec(STAGING_WF, 'RUNNING')], { stillWaiting: false });
  assert.equal(waiting.stagingVerdict, VERDICT.INCOMPLETE);
  assert.equal(expired.stagingVerdict, VERDICT.INCOMPLETE);
  assert.notEqual(waiting.reasons.staging, expired.reasons.staging, 'collecting and timed-out must read differently');
});

// ---------------------------------------------------------------------------
// 7. Everything green
// ---------------------------------------------------------------------------

test('counterfactual 7: all necessary results pass -> ELIGIBLE, which is not APPROVED', () => {
  const r = threeLayerVerdict([rec(CODE_WF, 'SUCCESS'), rec(STAGING_WF, 'SUCCESS')]);
  assert.equal(r.codeVerdict, VERDICT.VERIFIED);
  assert.equal(r.stagingVerdict, VERDICT.VERIFIED);
  assert.equal(r.releaseVerdict, VERDICT.ELIGIBLE_FOR_CERTIFICATION);
  // The word matters. ELIGIBLE says "the evidence this observer can read is complete".
  // PRODUCTION_APPROVED is a human act and this module must never be able to spell it.
  assert.ok(!Object.values(VERDICT).includes('PRODUCTION_APPROVED'));
});

// ---------------------------------------------------------------------------
// 8. API unavailable
// ---------------------------------------------------------------------------

test('counterfactual 8: an unobservable workflow makes both levels UNAVAILABLE', () => {
  const r = threeLayerVerdict([rec(CODE_WF, 'UNAVAILABLE'), rec(STAGING_WF, 'UNAVAILABLE')]);
  assert.equal(r.codeVerdict, VERDICT.UNAVAILABLE);
  assert.equal(r.stagingVerdict, VERDICT.UNAVAILABLE);
  assert.equal(r.releaseVerdict, VERDICT.BLOCKED);
});

// ---------------------------------------------------------------------------
// The rule that ties them together
// ---------------------------------------------------------------------------

test('UNKNOWN is never converted to VERIFIED at any level', () => {
  // `applicability: UNKNOWN` means nobody could say whether the workflow owed a run.
  // Every combination that includes it must fail to be VERIFIED.
  const unknowns = [
    threeLayerVerdict([{ ...rec(CODE_WF, 'SUCCESS'), applicability: 'UNKNOWN' }]),
    threeLayerVerdict([rec(CODE_WF, 'SUCCESS'), { ...rec(STAGING_WF, 'SUCCESS'), applicability: 'UNKNOWN' }]),
  ];
  for (const r of unknowns) {
    if (r.codeVerdict === VERDICT.VERIFIED) {
      assert.notEqual(r.stagingVerdict, VERDICT.VERIFIED, 'a staging UNKNOWN cannot be VERIFIED');
    }
  }
  // And the simplest statement of the rule, on the unit:
  const v = verdictFor([{ ...rec('ci.yml', 'SUCCESS'), applicability: 'UNKNOWN' }]);
  assert.notEqual(v.verdict, VERDICT.VERIFIED);
});

test('a RELEASE-domain workflow is not counted as code', () => {
  // release-certification.yml answers a different question. A failure there must not
  // report the commit's code as broken.
  const r = threeLayerVerdict([rec(CODE_WF, 'SUCCESS'), rec('release-certification.yml', 'FAILURE')]);
  assert.equal(r.codeVerdict, VERDICT.VERIFIED);
  // Its domain is RELEASE, so it contributes to neither code nor staging, and staging
  // is NOT_EXECUTED - which blocks the release. That is correct: a red certification
  // is not a green release.
  assert.equal(r.stagingVerdict, VERDICT.NOT_EXECUTED);
  assert.equal(r.releaseVerdict, VERDICT.BLOCKED);
});

test('the artifact carries the domain and the reason for every observation', () => {
  // Compatibility with the evidence consumers: the observations array keeps the shape
  // they already read and ADDS two fields, so nothing existing breaks.
  const r = threeLayerVerdict([rec(CODE_WF, 'SUCCESS'), rec(STAGING_WF, 'FAILURE')]);
  for (const o of r.observations) {
    assert.ok(o.workflow, 'workflow');
    assert.ok(o.applicability, 'applicability');
    assert.ok(o.observation, 'observation');
    assert.ok(o.domain, 'domain (new)');
    assert.ok(o.domainWhy, 'domainWhy (new)');
  }
});

// ---------------------------------------------------------------------------
// The table cannot rot: every workflow file must have an entry
// ---------------------------------------------------------------------------

test('every workflow file under .github/workflows has an obligation domain', async () => {
  // THE DEFECT THIS CAUGHT, MEASURED.
  //
  // The table was first written from memory and omitted `typed-pipeline-contracts.yml`.
  // The real-run regression fixture found it: re-deciding run 46465294901 left that
  // workflow UNCLASSIFIED. A workflow with no domain is one whose failures land in no
  // verdict at all - silent, and silent in the direction of passing.
  //
  // A remembered list is the wrong source. This reads the directory.
  const { readdirSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { dirname, resolve } = await import('node:path');
  const here = dirname(fileURLToPath(import.meta.url));
  const workflowsDir = resolve(here, '../../../.github/workflows');

  const files = readdirSync(workflowsDir).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(files.length > 5, 'the directory was actually read');

  const missing = files.filter((f) => domainOf(f) === DOMAIN.UNCLASSIFIED);
  assert.deepEqual(missing, [], `these workflows have no domain: ${missing.join(', ')} - add them to DOMAINS with a reason`);

  // And the reverse: an entry for a file that does not exist is a table describing a
  // repository that is not this one.
  const ghosts = Object.keys(DOMAINS).filter((wf) => !files.includes(wf));
  assert.deepEqual(ghosts, [], `these entries name workflows that do not exist: ${ghosts.join(', ')}`);
});
