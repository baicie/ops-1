#!/usr/bin/env node
/**
 * TASK-59: which QUESTION does each workflow answer?
 *
 * THE DEFECT
 *
 * Main verification asked one question - "did every workflow that owes a run on this
 * push succeed?" - and reported the answer as `codeVerdict`. Measured on run
 * 46465294901, commit 3c68f1bf:
 *
 *     codeVerdict: FAILED
 *     reason: "1 workflow(s) failed on this commit: staging-preview.yml: completed failure"
 *
 * `staging-preview.yml` deploys to the staging host. Its failure says something about
 * staging - a capacity slot, a registry credential - and nothing about whether the
 * commit's code is sound. Reporting it as a CODE verdict states something false about
 * the code, and does it in the direction that hides real information: a reader who
 * sees CODE FAILED stops looking, and never learns that the code suites were all green
 * and the blocker is an authorisation on a different host.
 *
 * WHAT THIS ADDS, AND WHAT IT DELIBERATELY DOES NOT
 *
 * One explicit `domain` per workflow, and three separate verdicts derived from it. The
 * domains are a STATIC TABLE, not a guess from the filename: the brief is explicit
 * about that, and the reason is that a name is a convention while an obligation is a
 * fact. `staging-preview.yml` could be renamed tomorrow; a rename must not silently
 * move a staging failure back into the code verdict.
 *
 * A workflow absent from the table gets domain UNCLASSIFIED, which contributes an
 * UNAVAILABLE-level note rather than being folded silently into CODE. That is the same
 * rule this module's siblings already follow: an unknown obligation set is not a
 * passing one.
 *
 * WHAT IS NOT ADDED
 *
 * - No second vocabulary. The verdict names are the ones this repository already
 *   publishes (`VERIFIED`, `FAILED`, `INCOMPLETE`, `UNAVAILABLE`, `SUPERSEDED`), and
 *   the release level reuses the receipt's own words (`ELIGIBLE_FOR_CERTIFICATION`,
 *   `BLOCKED`, `NOT_EVALUATED`).
 * - No second GitHub transport, ledger or wait. `decide()` still classifies one
 *   snapshot; this module only partitions its records.
 */

/**
 * The obligation domains.
 *
 * CODE        what the commit's tests and analyzers say about the commit
 * STAGING     what happened when it was deployed to the staging host
 * RELEASE     what the certification/candidate workflows concluded
 * DIAGNOSTIC  observers that report but gate nothing
 */
export const DOMAIN = Object.freeze({
  CODE: 'CODE',
  STAGING: 'STAGING',
  RELEASE: 'RELEASE',
  DIAGNOSTIC: 'DIAGNOSTIC',
  UNCLASSIFIED: 'UNCLASSIFIED',
});

/**
 * THE TABLE. One entry per workflow file under `.github/workflows/`.
 *
 * Every workflow that can push-trigger is listed, including the ones whose domain is
 * obvious - a table with holes is a table whose holes nobody notices. A workflow added
 * without an entry here fails `check-obligation-domains.mjs`, so the list cannot rot
 * silently.
 *
 * `why` is not decoration: it is what a reader checks when they disagree about a
 * classification, and it is what makes the table reviewable in a diff.
 */
export const DOMAINS = Object.freeze({
  'ci.yml': { domain: DOMAIN.CODE, why: 'the test and analysis suites; this is what "the code is sound" means here' },
  'data-foundation.yml': { domain: DOMAIN.CODE, why: 'data plugin suites, E2E, offline Maven' },
  'plugin-lifecycle.yml': { domain: DOMAIN.CODE, why: 'plugin deploy/activate/rollback lifecycle' },
  'runtime-conformance.yml': { domain: DOMAIN.CODE, why: 'multi-language protocol conformance' },
  'platform-linux-acceptance.yml': { domain: DOMAIN.CODE, why: 'install/upgrade/rollback on a real Linux runner; it builds and asserts, it does not deploy to a shared environment' },
  'g12-acceptance.yml': { domain: DOMAIN.CODE, why: 'G11/G12 product acceptance against an isolated kernel' },
  'reliability.yml': { domain: DOMAIN.CODE, why: 'fault injection against an isolated stack' },
  'typed-pipeline-contracts.yml': { domain: DOMAIN.CODE, why: 'contract tests for the typed pipeline surface' },
  'phase11-real-zabbix.yml': { domain: DOMAIN.CODE, why: 'real Zabbix telemetry, plugin transport and browser acceptance in an isolated environment; it is evidence about the code and does not deploy to a shared host' },
  'phase11-physical-fault.yml': { domain: DOMAIN.DIAGNOSTIC, why: 'isolated physical CPU-contention evidence; its measurements are not a merge or release criterion' },
  'task85-real-prometheus.yml': { domain: DOMAIN.CODE, why: 'real Prometheus telemetry, connector transport and attested evidence in an isolated environment; it is code evidence and does not deploy to a shared host' },
  'task90-scenario-d.yml': { domain: DOMAIN.DIAGNOSTIC, why: 'dual-source product evidence over isolated Zabbix and Prometheus stacks; it is a diagnostic acceptance record, not a merge or release gate' },

  'staging-preview.yml': { domain: DOMAIN.STAGING, why: 'deploys the built image to the staging host; its failure is about that host, not about the commit' },

  'release-certification.yml': { domain: DOMAIN.RELEASE, why: 'writes and verifies the release receipt' },

  'main-verification.yml': { domain: DOMAIN.DIAGNOSTIC, why: 'this observer; it decides nothing and must not gate itself' },
  'registry-readback.yml': { domain: DOMAIN.DIAGNOSTIC, why: 'an on-demand GHCR readback that produces release evidence; it gates nothing' },
  'historical-upgrade.yml': { domain: DOMAIN.DIAGNOSTIC, why: 'TASK-41C historical upgrade evidence; dispatch-only, it gates nothing' },
  'product-recovery.yml': { domain: DOMAIN.DIAGNOSTIC, why: 'TASK-42 product recovery evidence; only its cheap guard job runs on PRs' },
});

/** The verdict vocabulary, reused from what this repository already publishes. */
export const VERDICT = Object.freeze({
  VERIFIED: 'VERIFIED',
  FAILED: 'FAILED',
  INCOMPLETE: 'INCOMPLETE',
  UNAVAILABLE: 'UNAVAILABLE',
  SUPERSEDED: 'SUPERSEDED',
  // staging-only
  NOT_EXECUTED: 'NOT_EXECUTED',
  // release-only
  ELIGIBLE_FOR_CERTIFICATION: 'ELIGIBLE_FOR_CERTIFICATION',
  BLOCKED: 'BLOCKED',
  NOT_EVALUATED: 'NOT_EVALUATED',
});

export function domainOf(workflow) {
  const entry = DOMAINS[workflow];
  return entry ? entry.domain : DOMAIN.UNCLASSIFIED;
}

/** The domain each record belongs to, with the reason attached for the artifact. */
export function tagRecords(records) {
  return records.map((r) => {
    const entry = DOMAINS[r.workflow] || null;
    return {
      ...r,
      domain: entry ? entry.domain : DOMAIN.UNCLASSIFIED,
      domainWhy: entry ? entry.why : 'not in the obligation table; its verdict is not attributed to any level',
    };
  });
}

/**
 * One domain's verdict from the records that belong to it.
 *
 * The precedence is the SAME precedence the whole-push classifier uses, and for the
 * same reasons - it is not re-derived here, it is the same ordering applied to a
 * subset. Duplicating the reasoning would let the two drift.
 *
 * `stillWaiting` distinguishes "collecting" from "the budget ran out", exactly as the
 * whole-push classifier does.
 */
export function verdictFor(records, { stillWaiting = false, emptyVerdict = 'UNAVAILABLE' } = {}) {
  const required = records.filter((r) => r.applicability === 'REQUIRED');
  const failed = required.filter((r) => r.observation === 'FAILURE' || r.observation === 'TIMED_OUT');
  const unavailable = required.filter((r) => r.observation === 'UNAVAILABLE');
  const cancelled = required.filter((r) => r.observation === 'CANCELLED');
  const pending = required.filter((r) => ['NOT_CREATED', 'QUEUED', 'RUNNING'].includes(r.observation)
    || r.applicability === 'UNKNOWN');
  const succeeded = required.filter((r) => r.observation === 'SUCCESS');

  if (records.length === 0) {
    // No obligation in this domain is not a pass. It is the answer "this level was not
    // exercised", which is a different fact from "it passed".
    return { verdict: emptyVerdict, reason: 'no workflow in this domain owed a result for this commit', counts: countsOf(records) };
  }
  if (failed.length) {
    return { verdict: VERDICT.FAILED, reason: `${failed.length} workflow(s) failed: ${failed.map((r) => r.workflow).join(', ')}`, counts: countsOf(records) };
  }
  if (unavailable.length) {
    return { verdict: VERDICT.UNAVAILABLE, reason: `${unavailable.length} workflow(s) could not be observed: ${unavailable.map((r) => r.workflow).join(', ')}`, counts: countsOf(records) };
  }
  if (pending.length) {
    return {
      verdict: VERDICT.INCOMPLETE,
      reason: stillWaiting
        ? `${pending.length} workflow(s) have no answer yet`
        : `${pending.length} workflow(s) still had no answer when the budget ran out`,
      counts: countsOf(records),
    };
  }
  if (cancelled.length) {
    return { verdict: VERDICT.SUPERSEDED, reason: `${cancelled.length} workflow(s) were superseded by a newer push`, counts: countsOf(records) };
  }
  if (succeeded.length === 0) {
    return { verdict: VERDICT.UNAVAILABLE, reason: `no workflow in this domain produced a passing result (${records.length} record(s))`, counts: countsOf(records) };
  }
  return {
    verdict: VERDICT.VERIFIED,
    reason: `all ${required.length} required workflow(s) in this domain completed success`,
    counts: countsOf(records),
  };
}

function countsOf(records) {
  const c = { records: records.length, required: 0, succeeded: 0, failed: 0, pending: 0, notApplicable: 0 };
  for (const r of records) {
    if (r.applicability === 'REQUIRED') c.required++;
    if (r.applicability === 'NOT_APPLICABLE') c.notApplicable++;
    if (r.observation === 'SUCCESS') c.succeeded++;
    if (r.observation === 'FAILURE' || r.observation === 'TIMED_OUT') c.failed++;
    if (['NOT_CREATED', 'QUEUED', 'RUNNING'].includes(r.observation)) c.pending++;
  }
  return c;
}

/**
 * The release verdict, from the other two.
 *
 * RULES, each of which is a case the brief names explicitly:
 *
 *   code FAILED / UNAVAILABLE / SUPERSEDED   -> BLOCKED  (rule 3)
 *   staging FAILED                           -> BLOCKED  (rule 4)
 *   code INCOMPLETE (still collecting)       -> NOT_EVALUATED
 *   code VERIFIED, staging VERIFIED          -> ELIGIBLE_FOR_CERTIFICATION
 *   code VERIFIED, staging NOT_EXECUTED      -> BLOCKED, and the reason says which
 *                                               levels were reached, because the
 *                                               difference between "staging passed"
 *                                               and "staging never ran" is the whole
 *                                               point of this change
 *
 * ELIGIBLE_FOR_CERTIFICATION IS NOT PRODUCTION_APPROVED. It means the evidence this
 * observer can read is complete; it is not a decision to ship, and the receipt's
 * PRODUCTION_APPROVED level remains a human act.
 */
export function releaseVerdictFrom(codeVerdict, stagingVerdict) {
  const blockedBy = [];
  if (codeVerdict === VERDICT.FAILED) blockedBy.push('code');
  if (codeVerdict === VERDICT.UNAVAILABLE) blockedBy.push('code evidence unavailable');
  if (codeVerdict === VERDICT.SUPERSEDED) blockedBy.push('code superseded by a newer push');
  if (stagingVerdict === VERDICT.FAILED) blockedBy.push('staging');
  if (stagingVerdict === VERDICT.UNAVAILABLE) blockedBy.push('staging evidence unavailable');
  if (stagingVerdict === VERDICT.SUPERSEDED) blockedBy.push('staging superseded by a newer push');
  if (stagingVerdict === VERDICT.NOT_EXECUTED) blockedBy.push('staging was never executed for this commit');

  if (blockedBy.length) {
    return { verdict: VERDICT.BLOCKED, reason: `blocked by: ${blockedBy.join('; ')}` };
  }
  if (codeVerdict === VERDICT.INCOMPLETE || stagingVerdict === VERDICT.INCOMPLETE) {
    return { verdict: VERDICT.NOT_EVALUATED, reason: 'a required level is still collecting, so the release question is not yet answerable' };
  }
  if (codeVerdict === VERDICT.VERIFIED && stagingVerdict === VERDICT.VERIFIED) {
    return { verdict: VERDICT.ELIGIBLE_FOR_CERTIFICATION, reason: 'code and staging both verified on this exact commit; certification is a separate decision' };
  }
  return { verdict: VERDICT.NOT_EVALUATED, reason: `unhandled combination: code=${codeVerdict} staging=${stagingVerdict}` };
}

/**
 * Build the three-layer result from already-classified records.
 *
 * Kept pure and separate from `decide()` so the test file can drive every case without
 * a GitHub call, and so `decide()` keeps its single responsibility.
 */
export function threeLayerVerdict(records, { stillWaiting = false } = {}) {
  const tagged = tagRecords(records);
  const byDomain = {
    [DOMAIN.CODE]: tagged.filter((r) => r.domain === DOMAIN.CODE),
    [DOMAIN.STAGING]: tagged.filter((r) => r.domain === DOMAIN.STAGING),
    [DOMAIN.RELEASE]: tagged.filter((r) => r.domain === DOMAIN.RELEASE),
    [DOMAIN.UNCLASSIFIED]: tagged.filter((r) => r.domain === DOMAIN.UNCLASSIFIED),
  };

  // CODE is the only level whose absence is a hard failure: a commit with no code
  // suites has nothing behind it.
  const code = verdictFor(byDomain[DOMAIN.CODE], { stillWaiting, emptyVerdict: VERDICT.UNAVAILABLE });

  // STAGING's absence is NORMAL and is reported as NOT_EXECUTED rather than as a
  // failure. Most commits never reach staging; calling that FAILED would make every
  // ordinary commit look broken, which is the same mistake in the opposite direction.
  const stagingRecords = byDomain[DOMAIN.STAGING];
  const staging = stagingRecords.length === 0
    ? { verdict: VERDICT.NOT_EXECUTED, reason: 'no staging workflow owed a result for this commit', counts: countsOf([]) }
    : verdictFor(stagingRecords, { stillWaiting, emptyVerdict: VERDICT.NOT_EXECUTED });

  const release = releaseVerdictFrom(code.verdict, staging.verdict);

  return {
    codeVerdict: code.verdict,
    stagingVerdict: staging.verdict,
    releaseVerdict: release.verdict,
    reasons: { code: code.reason, staging: staging.reason, release: release.reason },
    counts: { code: code.counts, staging: staging.counts },
    observations: tagged.map((r) => ({
      workflow: r.workflow,
      domain: r.domain,
      domainWhy: r.domainWhy,
      applicability: r.applicability,
      applicabilityReason: r.applicabilityReason,
      observation: r.observation,
      observationDetail: r.observationDetail,
      runId: r.runId ?? null,
      attempt: r.attempt ?? null,
    })),
    unclassified: byDomain[DOMAIN.UNCLASSIFIED].map((r) => r.workflow),
  };
}
