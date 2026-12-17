#!/usr/bin/env node
/**
 * Write and verify a release receipt. TASK-09.
 *
 * A receipt is the only thing in this repository that says "this exact SHA was
 * certified", and it is worth nothing unless it can be checked by someone who
 * does not trust the person who wrote it. So verification does not read the
 * receipt's own claims back to itself: it re-reads the workflow run the receipt
 * cites and compares.
 *
 * WHAT VERIFY REFUSES
 *
 *   - a run that did not succeed
 *   - a SHA that is not the run's head SHA
 *   - a receipt citing a run of a different repository
 *   - a suite the receipt claims as `success` that the run has no check for
 *   - a suite the run has as failed (the receipt is stale or forged)
 *   - a missing or unknown schema version
 *
 * WHAT IT CANNOT CHECK, STATED RATHER THAN IMPLIED
 *
 * The image digest recorded in `artifacts` is build provenance. An
 * `artifactEvidence` block is elevated only after the registry reader confirms
 * the immutable index, target-platform manifest, config and platform facts.
 * A receipt without that independent read remains at `CODE_CERTIFIED`.
 *
 * USAGE
 *
 *   node scripts/release-receipt.mjs write \
 *     --run 12345 --sha <40hex> --ref refs/tags/v0.0.1 \
 *     --image-digest sha256:... --bundle-digest sha256:... \
 *     --out receipt.json
 *
 *   node scripts/release-receipt.mjs verify --receipt receipt.json
 *
 * Both need `gh` with read access to the repository named in the receipt.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attributeChecks, checkState } from '../tests/ci/check-run-ledger.mjs';
import { fetchPushFiles } from '../tests/ci/main-verification/github.mjs';
import { APPLICABILITY, expectedPushWorkflows } from '../tests/ci/main-verification/expected-workflows.mjs';
import { DEFAULT_BUSINESS_CASE_PATH, loadTrustedBusinessCase } from './lib/business-acceptance.mjs';
import { checkClaimedState, highestProvableLevel, LEVELS } from './lib/receipt-states.mjs';
import { verifyRegistryReference } from './lib/registry-verify.mjs';
import {
  DIGEST_RE as ARTIFACT_DIGEST_RE,
  resolveDeploymentReference,
  validateReleaseArtifact,
  validateCandidateAgainstRun,
} from './lib/release-artifact.mjs';
import { deploymentReaderFromStatus, loadStagingStatus } from './lib/staging-readback.mjs';

export const SCHEMA = 'opsweave.release-receipt/v1';

/** Suites a certification must have a result for, by check name. */
export const REQUIRED_SUITES = [
  'rust', 'web', 'web-unit', 'contracts', 'spec-coverage',
  'platform-only', 'platform-image-build', 'quality-faults', 'linux-runtime',
  'ci-gate',
];

/**
 * The certification states, in the order they can be reached.
 *
 * WHY ONE `CERTIFIED` WAS NOT ENOUGH
 *
 * The receipt used to carry a single verdict, and `write` hard-coded it to
 * `CERTIFIED`. That word was read by people as "this release is good", while it
 * actually meant "a commit's MERGE-GATE checks were green" - and nothing else.
 *
 * Measured on commit f06835cb, the ledger of that commit's own checks contains
 *
 *     deploy to staging host=failed
 *
 * alongside twenty-nine green ones. The receipt would still say CERTIFIED for it,
 * because staging is not in `REQUIRED_SUITES` - correctly, since a deployment is a
 * fact about a host and must never block a merge. But a reader who sees CERTIFIED
 * and then a red staging deploy has been told two things that sound contradictory
 * and is given nothing to reconcile them.
 *
 * So the states are separate and each says exactly what was checked:
 *
 *   CODE_CERTIFIED       every merge-gate suite green on the commit (this file)
 *   ARTIFACT_VERIFIED    the immutable image index, target-platform manifest and
 *                        config were read back FROM THE REGISTRY and matched
 *   STAGING_ACCEPTED     the release actually served from the staging host
 *                        (staging-preview.yml; not this file's evidence)
 *   PRODUCTION_APPROVED  a human decision, recorded (never automatic)
 *
 * NOTHING HERE IMPLIES THE NEXT ONE. `CODE_CERTIFIED` says nothing about whether
 * the image exists in a registry, and neither says anything about staging. A
 * receipt carrying `CODE_CERTIFIED` must not be read as a release approval, and
 * the CLI prints the state rather than the word "CERTIFIED" for that reason.
 */
export const CERTIFICATION_STATES = [
  'CODE_CERTIFIED',
  'ARTIFACT_VERIFIED',
  'STAGING_ACCEPTED',
  'PRODUCTION_APPROVED',
];

/**
 * States this file can actually establish.
 *
 * The synchronous `verifyReceipt` function establishes the code floor. The
 * asynchronous `elevateReceipt` and CLI verify paths can establish higher levels
 * only when independent readers are supplied.
 */
export const STATES_THIS_FILE_PROVES = ['CODE_CERTIFIED'];

/**
 * Re-read an artifactEvidence block from the registry, using the same adapter
 * the readback CLI uses.
 *
 * Credentials come from the environment only, exactly as in
 * `scripts/ci/registry-readback.mjs`; they never reach a URL or a log. The
 * low-level readback helper may use an expected digest when collecting raw
 * registry facts, but receipt elevation still requires an explicit immutable
 * `reference`.
 */
export async function readArtifactEvidence(block, { fetchImpl = globalThis.fetch } = {}) {
  // Accept the readback CLI's spelling (`expectedDigest`) as well as the receipt's
  // (`expectedImageDigest`). They are the same value; refusing one spelling would
  // make an operator translate a field by hand and risk the wrong one.
  const expectedImageDigest = block.expectedImageDigest || block.expectedDigest || null;
  const requestedReference = block.reference || expectedImageDigest;
  let registryReference = expectedImageDigest;
  // A TAG IS NOT AN ARTIFACT IDENTITY. `repo:<sha>` reads whatever a later
  // build last wrote; the measured TASK-60 defect moved one such tag between
  // two digests. Refuse before the registry so the answer cannot depend on
  // which build happened to be visible.
  if (requestedReference && !ARTIFACT_DIGEST_RE.test(requestedReference)) {
    const resolved = resolveDeploymentReference(requestedReference);
    if (resolved.state !== 'VERIFIED') {
      return {
        ...block,
        expectedImageDigest,
        reference: requestedReference,
        referenceKind: 'TAG',
        verificationState: 'REFUSED',
        reasonCode: 'TAG_REFERENCE_NOT_IMMUTABLE',
        reason: resolved.reason,
      };
    }
    registryReference = resolved.digest;
  } else if (requestedReference) {
    registryReference = requestedReference;
  }
  const username = process.env.GHCR_USERNAME || process.env.REGISTRY_USERNAME || null;
  const password = process.env.GHCR_TOKEN || process.env.REGISTRY_PASSWORD || null;
  const credentialProvider = username && password
    ? async () => ({ username, password })
    : null;
  const result = await verifyRegistryReference({
    registry: block.registry,
    repository: block.repository,
    reference: registryReference,
    expectedDigest: expectedImageDigest,
    targetPlatform: block.targetPlatform || 'linux/amd64',
    credentialProvider,
    fetchImpl,
  });
  return {
    ...block,
    expectedImageDigest,
    reference: block.repository && result.indexDigest
      ? `${block.repository}@${result.indexDigest}`
      : (expectedImageDigest || requestedReference),
    referenceKind: 'DIGEST',
    indexDigest: result.indexDigest,
    observedIndexDigest: result.indexDigest,
    observedManifestDigest: result.manifestDigest,
    observedPlatform: result.observedPlatform,
    observedMediaType: result.observedMediaType,
    observedConfigDigest: result.configDigest,
    verificationState: result.state,
    verificationScope: 'PLATFORM_ARTIFACT',
    reasonCode: result.reasonCode,
    reason: result.reason,
  };
}

/**
 * Set `receipt.state` to the highest level its evidence actually proves.
 *
 * The code level is established by the caller having run `verifyReceipt`; this
 * function only adds the independent registry read. `registryReader` is REQUIRED
 * for an artifact claim: without it the only honest answer is CODE_CERTIFIED,
 * and the refusal is recorded in `evidenceDecision`.
 */
export async function elevateReceipt(receipt, {
  registryReader = null,
  deploymentReader = null,
  businessCase = null,
} = {}) {
  const provable = await highestProvableLevel(receipt, {
    codeEstablished: true,
    registryReader,
    deploymentReader,
    businessCase,
  });
  receipt.state = provable.level;
  receipt.verdict = provable.level;
  receipt.evidenceDecision = {
    reached: provable.reached,
    refused: provable.refused,
    reasons: provable.reasons,
  };
  return provable;
}

/**
 * Which workflow must have produced each required context.
 *
 * WHY THIS BELONGS IN THE RECEIPT AND NOT ONLY IN `ci-gate`
 *
 * `checkState` can say `impostor` and `ambiguous`, but only when the caller tells it
 * which workflow it expects. The merge gate does - `DELEGATED_CHECK_OWNERS` - and
 * the certification path did not, so it accepted any producer of a name.
 *
 * A check name is a string an author chooses. Nothing stops another workflow, or an
 * app, from reporting `rust`. Without an owner, "the commit has a green check called
 * `rust`" and "this repository's `rust` job passed" are the same statement, and the
 * second is the one a certification is worth anything about.
 *
 * The nine entries below are DERIVED, not typed: eight from the gate's own tables
 * and `ci-gate` named directly (it is not in `JOB_TO_SUITE` because it asserts no
 * suite - it reads the map). `check-release-provenance` below asserts this stays a
 * complete cover of `REQUIRED_SUITES`, so a suite added without an owner is a test
 * failure rather than an unowned check.
 */
export const REQUIRED_SUITE_PRODUCER = {
  rust: 'ci.yml',
  web: 'ci.yml',
  'web-unit': 'ci.yml',
  contracts: 'ci.yml',
  'spec-coverage': 'ci.yml',
  'platform-only': 'ci.yml',
  'platform-image-build': 'ci.yml',
  'quality-faults': 'reliability.yml',
  'linux-runtime': 'platform-linux-acceptance.yml',
  // Produced by `ci.yml`'s own `ci-gate` job. Named here rather than looked up in
  // `JOB_TO_SUITE`, which maps jobs to the impact suites they assert - and the gate
  // asserts none.
  'ci-gate': 'ci.yml',
};

/**
 * Required suites with no declared producer.
 *
 * Exported so a test can assert it is empty rather than a reader noticing by eye.
 * @returns {string[]}
 */
export function suitesWithoutProducer() {
  return REQUIRED_SUITES.filter((s) => !(s in REQUIRED_SUITE_PRODUCER));
}

function gh(repo, path) {
  return JSON.parse(execFileSync('gh', ['api', `repos/${repo}/${path}`], { encoding: 'utf8' }));
}

/**
 * Reduce a run's check runs to `{name: state}`.
 *
 * WHAT THIS USED TO DO, AND WHY IT CERTIFIED FAILURES
 *
 * The first version was four lines:
 *
 *     for (const run of checkRuns ?? []) {
 *       if (out[name] === 'success') continue;   // <- a success is STICKY
 *       out[name] = state;
 *     }
 *
 * Two defects, both measured against this function:
 *
 *   1. `verifyReceipt` only compared a suite when the RECEIPT claimed `success`.
 *      A receipt claiming `rust: "failure"` skipped the comparison entirely, so a
 *      receipt and a run that BOTH said failure came back CERTIFIED. A
 *      certification that passes when a required suite is red is not a
 *      certification.
 *
 *   2. The sticky-success rule is not attempt identity. Once `rust` was seen as
 *      `success`, any later `failure` was dropped - including a NEWER attempt.
 *      A re-run cannot clear it, and an old green masks a fresh red.
 *
 * The replacement is `checkState` from `tests/ci/check-run-ledger.mjs`, which is
 * where this repository's attempt-ordering rules already live and are already
 * tested (20 cases, wired into `lint`): latest completed attempt decides, an
 * unfinished attempt that started AFTER the latest completed one means the answer
 * is not settled, and a name claimed by more than one workflow is `ambiguous`
 * rather than guessed. Writing a second implementation here is exactly the
 * "two tables, one fact" defect this repository keeps removing.
 *
 * `expectedWorkflow` narrows the lookup to a named producer. Without it a check
 * name that two workflows both produce is reported `ambiguous`, never credited.
 *
 * @param {object[]} checkRuns raw `check_runs` entries from the API
 * @param {Record<string,string>} [expectedWorkflow] name -> workflow that must own it
 * @returns {{states: Record<string,string>, reasons: Record<string,string>,
 *            unattributed: string[], duplicates: string[]}}
 */
export function suiteStates(checkRuns, expectedWorkflow = {}, workflowRuns = []) {
  const ledger = attributeChecks(checkRuns, workflowRuns);
  const states = {};
  const reasons = {};
  const names = new Set([...Object.keys(ledger.byName), ...Object.keys(expectedWorkflow)]);
  for (const name of names) {
    const r = checkState(ledger.byName, name, { workflow: expectedWorkflow[name] ?? null });
    states[name] = r.state;
    if (r.reason) reasons[name] = r.reason;
  }
  return { states, reasons, unattributed: ledger.unattributed, duplicates: ledger.duplicates };
}

/**
 * Conclusions that are never a pass, spelled out so the default is visible.
 *
 * `checkState` already collapses these to `failed`, but this list is what a reader
 * checks against when adding a new status: anything not in `PASSING_STATES` is a
 * refusal, including a status nobody has seen before.
 */
export const PASSING_STATES = new Set(['success']);

/**
 * Verify a receipt against the run it cites AND against externally supplied
 * expectations.
 *
 * @param {object} receipt
 * @param {Function} fetchRun
 * @param {{repository: string, sha: string, ref?: string, workflow?: string,
 *          event?: string}|null} [expected] facts the CALLER knows independently
 * @returns {string[]} problems; empty means CERTIFIED
 */
export function verifyReceipt(receipt, fetchRun, expected = null) {
  const problems = [];
  if (!receipt || typeof receipt !== 'object') return ['not a JSON object'];
  if (receipt.schema !== SCHEMA) problems.push(`unknown schema ${JSON.stringify(receipt.schema)}`);

  const subject = receipt.subject ?? {};
  const trigger = receipt.trigger ?? {};
  if (!/^[0-9a-f]{40}$/.test(subject.sha ?? '')) problems.push('subject.sha is not a 40-hex commit');
  if (!subject.repository) problems.push('subject.repository is missing');
  if (!trigger.runId) problems.push('trigger.runId is missing');

  // THE EXPECTATION MUST COME FROM OUTSIDE THE RECEIPT.
  //
  // Comparing a receipt to fields the receipt itself supplies proves nothing: a
  // forged receipt says repo X, run Y, SHA Z and agrees with itself perfectly. A
  // certifier that was asked to certify a particular SHA, in a particular
  // repository, has to be told that separately, and the receipt has to match.
  //
  // Without `expected`, this function still checks the receipt against the RUN -
  // which is the strongest thing it can do with no outside input - and the CLI
  // refuses to print CERTIFIED unless the caller supplied it.
  if (expected) {
    if (expected.repository && subject.repository !== expected.repository) {
      problems.push(`receipt repository is ${subject.repository}, expected ${expected.repository}`);
    }
    if (expected.sha && subject.sha !== expected.sha) {
      problems.push(`receipt sha is ${subject.sha}, expected ${expected.sha}`);
    }
    if (expected.ref && subject.ref !== expected.ref) {
      problems.push(`receipt ref is ${JSON.stringify(subject.ref)}, expected ${expected.ref}`);
    }
  }

  if (problems.length) return problems;

  let run;
  try {
    run = fetchRun(subject.repository, trigger.runId);
  } catch (error) {
    return [`cannot read run ${trigger.runId}: ${String(error).split('\n')[0]}`];
  }

  const headSha = run.headSha ?? run.head_sha;
  if (String(headSha) !== subject.sha) {
    // The REST field is `head_sha`; a caller-supplied fact object may use either
    // spelling. The message names the REST one so an operator searching the API
    // docs for it lands on the right field.
    problems.push(`the run's head_sha is ${headSha}, but the receipt claims ${subject.sha}`);
  }
  if (run.conclusion !== 'success') {
    problems.push(`run ${trigger.runId} concluded ${run.conclusion}, not success`);
  }
  if (expected?.workflow && run.workflow && run.workflow !== expected.workflow) {
    problems.push(`run ${trigger.runId} belongs to ${run.workflow}, expected ${expected.workflow}`);
  }
  if (expected?.event && run.event && run.event !== expected.event) {
    problems.push(`run ${trigger.runId} is a ${run.event} run, expected ${expected.event}`);
  }
  if (trigger.attempt != null && run.attempt != null && String(trigger.attempt) !== String(run.attempt)) {
    problems.push(`receipt cites attempt ${trigger.attempt}, but the run is attempt ${run.attempt}`);
  }
  // INCOMPLETE DATA IS NOT A PASS. `fetchRunFacts` marks a truncated check-run
  // page; a certification computed from part of the evidence must say so rather
  // than produce a receipt that looks whole.
  if (run.incomplete) {
    problems.push(`the run's check data is INCOMPLETE: ${run.incomplete}`);
  }

  const states = run.suites ?? {};
  const reasons = run.reasons ?? {};

  // A STATE THAT REQUIRES OTHER EVIDENCE IS NOT THIS FILE'S TO GRANT.
  //
  // `STAGING_ACCEPTED` is a statement about a deployment; `ARTIFACT_VERIFIED` is a
  // statement about a registry. Neither is derived from merge-gate checks.
  //
  // TASK-58B changed the question from "is the claimed state on an allowlist" to "is
  // there an evidence BLOCK that supports the claimed state". The allowlist answered
  // correctly while nothing could produce registry evidence; once
  // `scripts/lib/registry-verify.mjs` existed, a receipt really can carry a readback,
  // and refusing to look at it forced an operator to certify by hand something the
  // machine had already checked.
  //
  // The two answers agree on every document that has no evidence blocks, which is
  // every receipt written before this change. That is why the old list is still here
  // as the floor.
  const claimedState = receipt.state;
  if (claimedState !== undefined) {
    if (!CERTIFICATION_STATES.includes(claimedState)) {
      problems.push(`receipt.state is ${JSON.stringify(claimedState)}, which is not one of`
        + ` ${CERTIFICATION_STATES.join(', ')}`);
    } else {
      const hasEvidence = Boolean(receipt.artifactEvidence || receipt.deploymentEvidence || receipt.businessEvidence);
      if (!hasEvidence && !STATES_THIS_FILE_PROVES.includes(claimedState)) {
        problems.push(`receipt.state is ${claimedState}, which needs evidence this receipt does not`
          + ' contain. This file can establish only'
          + ` ${STATES_THIS_FILE_PROVES.join(', ')}`);
      } else if (hasEvidence && LEVELS.indexOf(claimedState) > 0) {
        // A state above the floor REQUIRES an evidence block, and the block has to
        // describe the artifact rather than merely exist. The independent registry
        // readback is the async half; it runs in `verifyReceiptWithRegistry`, and
        // this synchronous path holds the line that the block must be there at all.
        const required = claimedState === 'ARTIFACT_VERIFIED'
          ? ['artifactEvidence']
          : claimedState === 'STAGING_ACCEPTED'
            ? ['artifactEvidence', 'deploymentEvidence', 'businessEvidence']
            : ['artifactEvidence', 'deploymentEvidence', 'businessEvidence'];
        for (const block of required) {
          if (!receipt[block]) {
            problems.push(`receipt.state is ${claimedState}, which requires a ${block} block; the receipt has none`);
          }
        }
        if (receipt.artifactEvidence) {
          const reference = receipt.artifactEvidence.reference;
          if (reference !== undefined && reference !== null && reference !== '') {
            const resolved = resolveDeploymentReference(reference);
            if (resolved.state !== 'VERIFIED') {
              problems.push(`artifactEvidence.reference ${JSON.stringify(reference)} is not an immutable`
                + ' digest reference; a tag cannot identify a frozen candidate');
            }
          }
        }
        if (claimedState === 'PRODUCTION_APPROVED') {
          problems.push('receipt.state is PRODUCTION_APPROVED, which is a human approval; no receipt can establish it');
        }
      }
    }
  }

  // A RECEIPT CANNOT CLAIM A SUITE THE RUN DOES NOT HAVE, OR THAT FAILED.
  for (const [name, claimed] of Object.entries(receipt.suites ?? {})) {
    if (claimed !== 'success') continue;
    if (!(name in states)) {
      problems.push(`receipt claims "${name}" succeeded, but run ${trigger.runId} has no such check`);
    } else if (states[name] !== 'success') {
      problems.push(`receipt claims "${name}" succeeded, but the run has it as ${states[name]}`
        + `${reasons[name] ? ` (${reasons[name]})` : ''}`);
    }
  }

  // EVERY REQUIRED SUITE MUST BE PRESENT AND GREEN, ON BOTH SIDES.
  //
  // This is the defect the file exists to close. It used to check only that the
  // RECEIPT mentioned each required suite, so:
  //
  //     receipt.suites.rust = "failure"
  //     run.suites.rust     = "failure"
  //     run.conclusion      = "success"
  //       -> CERTIFIED
  //
  // The receipt and the run agreeing that a required suite is red is not
  // agreement about certification; it is two sources describing the same failure.
  // Anything that is not `success` on BOTH sides is a refusal, and an unknown
  // state fails closed because `PASSING_STATES` is an allowlist.
  for (const name of REQUIRED_SUITES) {
    const claimed = (receipt.suites ?? {})[name];
    const actual = states[name];
    if (claimed === undefined) {
      problems.push(`receipt does not mention the required suite "${name}"`);
      continue;
    }
    if (claimed !== 'not_applicable' && !PASSING_STATES.has(claimed)) {
      problems.push(`receipt records the required suite "${name}" as ${JSON.stringify(claimed)}; only success certifies`);
    }
    if (actual === 'not_applicable') {
      // A PATH-FILTERED WORKFLOW THAT DID NOT OWE A RUN ON THIS COMMIT.
      //
      // The brief is explicit that missing checks must not be papered over by
      // splicing another commit's green results. This is the different, supported
      // case: the SAME commit's changed files are evaluated against the producer
      // workflow's own push trigger, and the answer is recorded with its reason.
      // `fetchRunFacts` computes it from the API; a receipt cannot make it up
      // because `verifyReceipt` re-reads the same commit.
      if (claimed !== 'not_applicable') {
        problems.push(`the required suite "${name}" did not run on this commit (not applicable),`
          + ` but the receipt claims ${JSON.stringify(claimed)}`);
      } else if (run.applicability?.[name] !== APPLICABILITY.NOT_APPLICABLE) {
        problems.push(`the required suite "${name}" is recorded as not_applicable, but the run's`
          + ` applicability evidence says ${JSON.stringify(run.applicability?.[name])}`);
      }
      continue;
    }
    if (actual === undefined) {
      problems.push(`the run has no check named "${name}", which is required`);
      continue;
    }
    if (actual === 'impostor' || actual === 'ambiguous') {
      // A green check with the right NAME from the wrong workflow is the failure
      // mode an owner declaration exists for. `checkState` only produces these two
      // when it was told who the producer should be, which `fetchRunFacts` now does.
      problems.push(`the required suite "${name}" cannot be attributed to ${REQUIRED_SUITE_PRODUCER[name]}`
        + `: ${reasons[name] ?? actual}`);
      continue;
    }
    if (!PASSING_STATES.has(actual)) {
      problems.push(`the required suite "${name}" is ${actual} on the run${reasons[name] ? ` (${reasons[name]})` : ''}; only success certifies`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------

function arg(argv, name) {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? null : argv[i + 1];
}

/**
 * Everything about a run that a receipt asserts. Injected in tests.
 *
 * PAGINATION IS A REFUSAL, NOT A SILENT TRUNCATION.
 *
 * Both endpoints are requested with `per_page=100` and only that page was read.
 * This repository's largest commit currently carries fewer than 100 check runs,
 * so nothing observed so far is wrong — but a receipt computed from the first
 * hundred rows of a longer list is CERTIFIED on partial evidence, which is the
 * one thing this file exists to prevent. Until paging is implemented, a response
 * whose `total_count` exceeds what arrived marks the facts INCOMPLETE, and
 * `verifyReceipt` refuses an incomplete run.
 *
 * Calling this PREVENTIVE rather than a live defect is deliberate: no run has
 * been observed to cross the page boundary.
 */
export function fetchRunFacts(repo, runId, { ghImpl = gh, filesResult = null } = {}) {
  const run = ghImpl(repo, `actions/runs/${runId}`);
  const jobs = ghImpl(repo, `actions/runs/${runId}/jobs?per_page=100`);

  // SUITES COME FROM THE COMMIT, NOT FROM THIS RUN.
  //
  // The first version asked only this run's jobs, so a `ci.yml` run could never
  // satisfy a receipt: `quality-faults` lives in `reliability.yml`, `linux-runtime`
  // in `platform-linux-acceptance.yml`. The receipt was refused - correctly, and
  // the refusal is the point: a certification is about a COMMIT, and this
  // repository spreads its required checks across nine workflows.
  const checkRuns = ghImpl(repo, `commits/${run.head_sha}/check-runs?per_page=100`);

  // The workflow runs are needed for ATTRIBUTION, not for status: the check-run
  // API carries `check_suite.id` and the workflow-run API carries the same value
  // plus the workflow path. Without this join every check is unattributable, and
  // a check name that two workflows both produce cannot be told apart.
  // NOT `actions/runs/${runId}/../../actions/runs`. GitHub's REST router does not
  // normalise `..`; the real call answers 404, and every unit test missed it
  // because it injected the post-fetch facts. The list endpoint is what this
  // needs, and it is reachable without inventing a path.
  const workflowRuns = ghImpl(repo, `actions/runs?head_sha=${run.head_sha}&per_page=100`);

  const incomplete = [];
  const checkTotal = Number(checkRuns.total_count ?? (checkRuns.check_runs ?? []).length);
  const checkSeen = (checkRuns.check_runs ?? []).length;
  if (checkTotal > checkSeen) {
    incomplete.push(`check runs: ${checkSeen} of ${checkTotal} read (one page requested)`);
  }
  const jobTotal = Number(jobs.total_count ?? (jobs.jobs ?? []).length);
  const jobSeen = (jobs.jobs ?? []).length;
  if (jobTotal > jobSeen) {
    incomplete.push(`jobs: ${jobSeen} of ${jobTotal} read (one page requested)`);
  }
  const wfTotal = Number(workflowRuns.total_count ?? (workflowRuns.workflow_runs ?? []).length);
  const wfSeen = (workflowRuns.workflow_runs ?? []).length;
  if (wfTotal > wfSeen) {
    incomplete.push(`workflow runs: ${wfSeen} of ${wfTotal} read (one page requested)`);
  }

  // The declared owners are passed in, so a name produced by the wrong workflow
  // comes back `impostor` instead of being credited by name alone.
  const attributed = suiteStates(checkRuns.check_runs ?? [], REQUIRED_SUITE_PRODUCER,
    workflowRuns.workflow_runs ?? []);

  // WHY A COMMIT CAN LEGITIMATELY LACK `quality-faults` AND STILL BE CERTIFIABLE.
  //
  // `reliability.yml` has a push `paths:` filter. A release-tooling commit can
  // touch none of its paths, so GitHub creates no run, and the check never exists.
  // The old receipt treated that exactly like a missing green and refused every
  // such commit. The supportable distinction is the one TASK-59 already made for
  // main verification: applicability comes from the SAME commit's changed files
  // and the workflow's static trigger, and only `NOT_APPLICABLE` is exempt.
  //
  // An unavailable file list, an unparseable workflow, or `UNKNOWN` applicability
  // does NOT exempt anything: absence then remains a refusal.
  const files = filesResult ?? fetchPushFiles({ sha: run.head_sha, repo });
  const expected = expectedPushWorkflows({ files: files.ok ? files.files : null });
  const byWorkflow = new Map(expected.expected.map((r) => [r.workflow, r]));
  const applicability = {};
  const applicabilityReasons = {};
  for (const suite of REQUIRED_SUITES) {
    const producer = REQUIRED_SUITE_PRODUCER[suite];
    const record = byWorkflow.get(producer) || null;
    applicability[suite] = record ? record.applicability : APPLICABILITY.UNKNOWN;
    applicabilityReasons[suite] = record
      ? record.expectedReason
      : `${producer} has no push trigger in the static workflow configuration`;
    if ((attributed.states[suite] === undefined || attributed.states[suite] === 'absent')
      && applicability[suite] === APPLICABILITY.NOT_APPLICABLE) {
      attributed.states[suite] = 'not_applicable';
      attributed.reasons[suite] = applicabilityReasons[suite];
    }
  }

  return {
    headSha: run.head_sha,
    workflow: run.path ? String(run.path).replace(/^\.github\/workflows\//, '') : null,
    conclusion: run.conclusion,
    attempt: run.run_attempt,
    event: run.event,
    suites: attributed.states,
    reasons: attributed.reasons,
    applicability,
    applicabilityReasons,
    duplicates: attributed.duplicates,
    // An unattributed check is not automatically wrong - a check produced by an
    // app rather than a workflow has no workflow path. It is reported so a
    // certifier can see it, not silently dropped.
    unattributed: attributed.unattributed,
    incomplete: incomplete.length ? incomplete.join('; ') : null,
    jobs: (jobs.jobs ?? []).map((j) => ({ name: j.name, conclusion: j.conclusion })),
  };
}

function selftest() {
  const good = {
    schema: SCHEMA,
    subject: { repository: 'o/r', sha: 'a'.repeat(40), ref: 'refs/tags/v1', tag: 'v1' },
    trigger: { event: 'push', runId: 7, attempt: 1 },
    suites: Object.fromEntries(REQUIRED_SUITES.map((n) => [n, 'success'])),
    artifacts: { imageDigest: 'sha256:x', bundleDigest: 'sha256:y' },
    verdict: 'CERTIFIED',
  };
  const runFor = (over = {}) => () => ({
    headSha: 'a'.repeat(40), conclusion: 'success', attempt: 1, event: 'push',
    suites: Object.fromEntries(REQUIRED_SUITES.map((n) => [n, 'success'])),
    ...over,
  });
  const cases = [
    ['a matching receipt verifies', () => verifyReceipt(good, runFor()).length === 0],
    ['a different head SHA is refused',
      () => verifyReceipt(good, runFor({ headSha: 'b'.repeat(40) })).some((p) => /head_sha/.test(p))],
    ['a failed run is refused',
      () => verifyReceipt(good, runFor({ conclusion: 'failure' })).some((p) => /concluded failure/.test(p))],
    ['a claimed suite missing from the run is refused',
      () => { const s = { ...good.suites }; delete s.rust; return verifyReceipt(good, runFor({ suites: s })).some((p) => /no such check/.test(p)); }],
    ['a suite the run has as failed is refused',
      () => verifyReceipt(good, runFor({ suites: { ...good.suites, rust: 'failure' } })).some((p) => /has it as failure/.test(p))],
    ['an unreachable run is refused rather than passed',
      () => verifyReceipt(good, () => { throw new Error('boom'); }).some((p) => /cannot read run/.test(p))],
    ['a bad schema is refused',
      () => verifyReceipt({ ...good, schema: 'x' }, runFor()).some((p) => /unknown schema/.test(p))],
    ['a receipt omitting a required suite is refused',
      () => { const s = { ...good.suites }; delete s['ci-gate']; return verifyReceipt({ ...good, suites: s }, runFor()).some((p) => /does not mention.*ci-gate/.test(p)); }],
  ];
  let bad = 0;
  for (const [label, fn] of cases) {
    let ok = false;
    try { ok = fn(); } catch { ok = false; }
    if (!ok) bad += 1;
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${label}\n`);
  }
  process.stdout.write(`release receipt selftest: ${cases.length - bad}/${cases.length}\n`);
  process.exit(bad === 0 ? 0 : 1);
}

export function attachStagingReadback(receipt, {
  status,
  businessResult = null,
  businessCase = null,
}) {
  const trustedCase = businessCase ?? loadTrustedBusinessCase(DEFAULT_BUSINESS_CASE_PATH);
  const current = status?.current ?? {};
  const observedRaw = businessResult
    ?? (typeof status?.business_result === 'string'
      ? status.business_result
      : status?.business_result
        ? JSON.stringify(status.business_result)
        : null);
  receipt.deploymentEvidence = {
    servedCommit: status?.served_commit?.sha ?? null,
    activeRevisionId: current.active_revision_id ?? current.activeRevisionId ?? null,
    generation: current.generation ?? null,
    imageDigest: current.digest ?? null,
  };
  receipt.businessEvidence = {
    caseId: trustedCase.caseId,
    expectedResult: JSON.stringify({
      caseId: trustedCase.caseId,
      expectedStatusCode: trustedCase.assertion.expectedStatusCode,
      matchMode: trustedCase.assertion.matchMode,
      requiredFields: trustedCase.assertion.requiredFields,
    }),
    observedResult: observedRaw,
  };
  return {
    trustedCase,
    deploymentReader: deploymentReaderFromStatus(status, { businessResult }),
  };
}

const RUN_AS_PROGRAM = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (RUN_AS_PROGRAM) {
  const argv = process.argv.slice(2);
  const mode = argv[0];
  if (mode === '--selftest') selftest();
  else if (mode === 'write') {
    const runId = Number(arg(argv, 'run'));
    const repo = arg(argv, 'repo') || process.env.REPO || 'baicie/ops-1';
    const facts = fetchRunFacts(repo, runId);
    const receipt = {
      schema: SCHEMA,
      subject: {
        repository: repo,
        sha: arg(argv, 'sha') || facts.headSha,
        ref: arg(argv, 'ref'),
        tag: arg(argv, 'tag') || (arg(argv, 'ref') ?? '').replace(/^refs\/tags\//, '') || null,
      },
      trigger: { event: facts.event, runId, attempt: facts.attempt },
      suites: facts.suites,
      artifacts: {
        // PROVENANCE, stated so nobody reads this as registry truth: both digests
        // are what the caller reported. TASK-15 (registry-side verification) is
        // what would make them checked rather than claimed.
        imageDigest: arg(argv, 'image-digest'),
        bundleDigest: arg(argv, 'bundle-digest'),
        source: 'build-reported (not registry-verified; see TASK-15)',
      },
      certifiedAt: new Date().toISOString(),
      // THE STATE, NOT THE WORD. `verdict: 'CERTIFIED'` was read as a release
      // approval; what this file actually establishes is that a commit's
      // merge-gate checks were green. The other states need evidence this run does
      // not carry - see CERTIFICATION_STATES.
      state: 'CODE_CERTIFIED',
      // Kept alongside so a reader of an older receipt is not silently misled by a
      // field that changed meaning.
      verdict: 'CODE_CERTIFIED',
    };
    const problems = verifyReceipt(receipt, () => ({ ...facts, headSha: facts.headSha }));
    if (problems.length) {
      for (const p of problems) process.stderr.write(`refusing to write: ${p}\n`);
      process.exit(1);
    }
    const candidateFile = arg(argv, 'candidate-manifest');
    let candidate = null;
    if (candidateFile) {
      try {
        candidate = JSON.parse(readFileSync(candidateFile, 'utf8'));
      } catch (error) {
        process.stderr.write(`refusing to write: cannot read --candidate-manifest ${candidateFile}: ${error.message}\n`);
        process.exit(1);
      }
      const candidateProblems = validateReleaseArtifact(candidate);
      let expectedBuildRunId = arg(argv, 'build-run') || runId;
      let expectedBuildAttempt = arg(argv, 'build-attempt') || facts.attempt;
      if (candidate.build?.workflowId && candidate.build.workflowId !== '.github/workflows/ci.yml') {
        try {
          const buildRun = gh(repo, `actions/runs/${candidate.build.runId}`);
          if (buildRun.head_sha !== receipt.subject.sha) {
            candidateProblems.push(`build run ${candidate.build.runId} head_sha is ${buildRun.head_sha}, not ${receipt.subject.sha}`);
          }
          const normalizeWorkflow = (value) => String(value ?? '').replace(/^\.github\/workflows\//, '');
          if (normalizeWorkflow(buildRun.path) !== normalizeWorkflow(candidate.build.workflowId)) {
            candidateProblems.push(`build run ${candidate.build.runId} belongs to ${buildRun.path}, not ${candidate.build.workflowId}`);
          }
          expectedBuildRunId = buildRun.id;
          expectedBuildAttempt = buildRun.run_attempt;
        } catch (error) {
          candidateProblems.push(`cannot verify build run ${candidate.build?.runId}: ${String(error.message || error)}`);
        }
      }
      candidateProblems.push(...validateCandidateAgainstRun(candidate, {
        commitSha: receipt.subject.sha,
        runId: expectedBuildRunId,
        runAttempt: expectedBuildAttempt,
      }));
      if (candidateProblems.length) {
        for (const p of candidateProblems) process.stderr.write(`refusing to write: candidate manifest: ${p}\n`);
        process.exit(1);
      }
      receipt.candidate = {
        candidateId: candidate.candidateId,
        sourceCommitSha: candidate.source.commitSha,
        buildRunId: candidate.build.runId,
        buildAttempt: candidate.build.runAttempt,
        buildInputsFingerprint: candidate.build.buildInputsFingerprint,
      };
      receipt.artifacts.imageDigest = candidate.artifact.imageIndexDigest;
    }

    const artifactFile = arg(argv, 'artifact-evidence');
    let registryReader = null;
    if (artifactFile || candidate) {
      let block = null;
      if (candidate) {
        const repository = candidate.artifact.registryRepository;
        block = {
          registry: repository.split('/')[0],
          repository,
          reference: `${repository}@${candidate.artifact.imageIndexDigest}`,
          expectedImageDigest: candidate.artifact.imageIndexDigest,
          targetPlatform: candidate.build.targetPlatform,
        };
      }
      if (artifactFile) {
        try {
          block = { ...(block || {}), ...JSON.parse(readFileSync(artifactFile, 'utf8')) };
        } catch (error) {
          process.stderr.write(`refusing to write: cannot read --artifact-evidence ${artifactFile}: ${error.message}\n`);
          process.exit(1);
        }
      }
      // Read the registry ONCE, then let the receipt's own decision procedure
      // consume that read. Re-reading here would not add evidence; it would only
      // give the registry a second chance to answer differently.
      const reviewed = await readArtifactEvidence(block);
      receipt.artifactEvidence = { ...reviewed };
      if (candidate) {
        const target = candidate.artifact.platformManifests.find((entry) => entry.platform === candidate.build.targetPlatform);
        if (!target) {
          process.stderr.write(`refusing to write: candidate has no manifest for ${candidate.build.targetPlatform}\n`);
          process.exit(1);
        }
        const mismatches = [];
        if (reviewed.verificationState === 'VERIFIED') {
          if (!reviewed.observedIndexDigest || reviewed.observedIndexDigest !== candidate.artifact.imageIndexDigest) {
            mismatches.push(`index ${reviewed.observedIndexDigest ?? '<missing>'} != ${candidate.artifact.imageIndexDigest}`);
          }
          if (!reviewed.observedManifestDigest || reviewed.observedManifestDigest !== target.manifestDigest) {
            mismatches.push(`manifest ${reviewed.observedManifestDigest ?? '<missing>'} != ${target.manifestDigest}`);
          }
          if (!reviewed.observedConfigDigest || reviewed.observedConfigDigest !== target.configDigest) {
            mismatches.push(`config ${reviewed.observedConfigDigest ?? '<missing>'} != ${target.configDigest}`);
          }
          if (!reviewed.observedPlatform || reviewed.observedPlatform !== candidate.build.targetPlatform) {
            mismatches.push(`platform ${reviewed.observedPlatform ?? '<missing>'} != ${candidate.build.targetPlatform}`);
          }
        }
        if (mismatches.length) {
          process.stderr.write(`refusing to write: candidate manifest does not describe the observed artifact: ${mismatches.join('; ')}\n`);
          process.exit(1);
        }
        receipt.artifactEvidence.candidateId = candidate.candidateId;
        receipt.artifactEvidence.platformManifests = candidate.artifact.platformManifests;
        receipt.artifactEvidence.pluginBundleDigests = candidate.artifact.pluginBundleDigests;
        receipt.artifactEvidence.verificationScope = 'PLATFORM_ARTIFACT';
        receipt.artifacts.bundleDigest = candidate.artifact.pluginBundleDigests.length === 1
          ? candidate.artifact.pluginBundleDigests[0].digest
          : null;
      }
      registryReader = async () => ({
        state: reviewed.verificationState,
        observedIndexDigest: reviewed.observedIndexDigest,
        observedManifestDigest: reviewed.observedManifestDigest,
        observedConfigDigest: reviewed.observedConfigDigest,
        observedPlatform: reviewed.observedPlatform,
      });

      const bundleFile = arg(argv, 'bundle-evidence');
      if (bundleFile && candidate) {
        let bundle;
        try {
          bundle = JSON.parse(readFileSync(bundleFile, 'utf8'));
        } catch (error) {
          process.stderr.write(`refusing to write: cannot read --bundle-evidence ${bundleFile}: ${error.message}\n`);
          process.exit(1);
        }
        const bundles = Array.isArray(bundle.bundles) ? bundle.bundles : [];
        const problemsForBundles = [];
        for (const expected of candidate.artifact.pluginBundleDigests) {
          const observed = bundles.find((entry) => entry.bundleId === expected.bundleId);
          if (!observed) problemsForBundles.push(`${expected.bundleId} was not read back`);
          else if (observed.observedDigest !== expected.digest || observed.digest !== expected.digest) {
            problemsForBundles.push(`${expected.bundleId} observed ${observed.observedDigest ?? observed.digest}, expected ${expected.digest}`);
          }
        }
        if (bundles.length !== candidate.artifact.pluginBundleDigests.length) {
          problemsForBundles.push(`bundle evidence has ${bundles.length} entries, the candidate froze ${candidate.artifact.pluginBundleDigests.length}`);
        }
        if (problemsForBundles.length) {
          for (const p of problemsForBundles) process.stderr.write(`refusing to write: bundle evidence: ${p}\n`);
          process.exit(1);
        }
        receipt.bundleEvidence = {
          state: 'VERIFIED',
          bundles: bundles.map((entry) => ({
            bundleId: entry.bundleId,
            digest: entry.digest,
            observedDigest: entry.observedDigest,
          })),
        };
        receipt.artifactEvidence.verificationScope = 'FULL_DEPLOYMENT';
      } else if (candidate) {
        receipt.bundleEvidence = {
          state: 'UNAVAILABLE',
          bundles: candidate.artifact.pluginBundleDigests.map((entry) => ({
            bundleId: entry.bundleId,
            digest: entry.digest,
            observedDigest: null,
          })),
          reason: 'no --bundle-evidence file was supplied; plugin bundle digests were not read back',
        };
      }
      process.stdout.write(`artifact evidence: ${reviewed.verificationState} (${reviewed.reasonCode})\n`);
      if (receipt.artifactEvidence.verificationScope) {
        process.stdout.write(`artifact verification scope: ${receipt.artifactEvidence.verificationScope}\n`);
      }
    }

    const stagingStatusFile = arg(argv, 'staging-status');
    const businessCaseFile = arg(argv, 'business-case');
    let trustedCase = null;
    try {
      trustedCase = loadTrustedBusinessCase(businessCaseFile || DEFAULT_BUSINESS_CASE_PATH);
    } catch (error) {
      process.stderr.write(`refusing to write: ${error.message}\n`);
      process.exit(1);
    }
    let deploymentReader = null;
    if (stagingStatusFile) {
      let status;
      try {
        status = loadStagingStatus(stagingStatusFile);
      } catch (error) {
        process.stderr.write(`refusing to write: cannot read --staging-status ${stagingStatusFile}: ${error.message}\n`);
        process.exit(1);
      }
      let businessResult = null;
      const businessFile = arg(argv, 'business-evidence');
      if (businessFile) {
        try {
          businessResult = readFileSync(businessFile, 'utf8').trim();
        } catch (error) {
          process.stderr.write(`refusing to write: cannot read --business-evidence ${businessFile}: ${error.message}\n`);
          process.exit(1);
        }
      }
      ({ deploymentReader } = attachStagingReadback(receipt, {
        status,
        businessResult,
        businessCase: trustedCase,
      }));
    }

    const provable = await elevateReceipt(receipt, {
      registryReader,
      deploymentReader,
      businessCase: trustedCase,
    });
    for (const refused of provable.refused) {
      if (refused.level !== 'PRODUCTION_APPROVED') {
        process.stdout.write(`  not elevated to ${refused.level}: ${refused.why}\n`);
      }
    }
    const requireLevel = arg(argv, 'require-level');
    if (requireLevel) {
      if (!LEVELS.includes(requireLevel)) {
        process.stderr.write(`refusing to write: unknown --require-level ${requireLevel}\n`);
        process.exit(2);
      }
      if (LEVELS.indexOf(receipt.state) < LEVELS.indexOf(requireLevel)) {
        process.stderr.write(`refusing to write: evidence proved ${receipt.state}, required ${requireLevel}\n`);
        process.exit(1);
      }
    }
    writeFileSync(arg(argv, 'out') || 'release-receipt.json', `${JSON.stringify(receipt, null, 2)}\n`);
    process.stdout.write(`receipt written for ${receipt.subject.sha} at ${receipt.state}\n`);
  } else if (mode === 'verify') {
    const receipt = JSON.parse(readFileSync(arg(argv, 'receipt'), 'utf8'));
    // THE CLI MUST HAND `verifyReceipt` EVERYTHING IT CAN SEE.
    //
    // This adapter used to forward three fields - head_sha, conclusion, suites -
    // and drop the rest. Every check added to `verifyReceipt` that reads any other
    // field was therefore dead on the CLI path while passing its unit tests: the
    // function was correct and the caller bypassed it. That is the same shape as
    // a checker whose counterfactuals exercise a copy.
    //
    // The expectations are REQUIRED, not optional. Without them, "the receipt
    // agrees with the run" is the strongest claim available, and a receipt can be
    // generated for any commit - including one the operator did not ask to
    // certify. `--expect-sha` and `--expect-repository` are what bind the answer
    // to the question that was asked.
    const expectSha = arg(argv, 'expect-sha');
    const expectRepo = arg(argv, 'expect-repository');
    const expectRef = arg(argv, 'expect-ref');
    if (!expectSha || !expectRepo) {
      process.stderr.write('REFUSED: verify needs --expect-sha and --expect-repository.\n'
        + '  A receipt that only agrees with the run it cites proves nothing about WHICH run you asked about;\n'
        + '  the expectation has to be supplied independently of the document being checked.\n');
      process.exit(2);
    }
    const problems = verifyReceipt(receipt, (repo, runId) => {
      const f = fetchRunFacts(repo, runId);
      return {
        head_sha: f.headSha,
        workflow: f.workflow,
        conclusion: f.conclusion,
        attempt: f.attempt,
        event: f.event,
        suites: f.suites,
        reasons: f.reasons,
        applicability: f.applicability,
        applicabilityReasons: f.applicabilityReasons,
        incomplete: f.incomplete,
      };
    }, { repository: expectRepo, sha: expectSha, ref: expectRef ?? undefined });

    // The code check above establishes the floor. An evidence block above it is
    // re-read from the registry HERE, not trusted because the receipt says so.
    let cachedReadback = null;
    const registryReader = receipt.artifactEvidence
      ? async () => {
        if (!cachedReadback) cachedReadback = await readArtifactEvidence(receipt.artifactEvidence);
        return {
          state: cachedReadback.verificationState,
          observedIndexDigest: cachedReadback.observedIndexDigest,
          observedManifestDigest: cachedReadback.observedManifestDigest,
          observedConfigDigest: cachedReadback.observedConfigDigest,
          observedPlatform: cachedReadback.observedPlatform,
        };
      }
      : null;
    // STAGING_ACCEPTED is not a field check. The host report is supplied
    // independently (`ssh ... deploy-staging.sh --status --json`); without it
    // the level is refused rather than inferred from the receipt.
    let deploymentReader = null;
    const stagingStatusFile = arg(argv, 'staging-status');
    if (receipt.deploymentEvidence || stagingStatusFile) {
      let status = null;
      if (stagingStatusFile) {
        try {
          status = loadStagingStatus(stagingStatusFile);
        } catch (error) {
          process.stderr.write(`deployment readback: cannot read ${stagingStatusFile}: ${error.message}\n`);
        }
      }
      let businessResult = null;
      const businessFile = arg(argv, 'business-evidence');
      if (businessFile) {
        try {
          businessResult = readFileSync(businessFile, 'utf8').trim();
        } catch (error) {
          process.stderr.write(`deployment readback: cannot read ${businessFile}: ${error.message}\n`);
        }
      }
      if (status) deploymentReader = deploymentReaderFromStatus(status, { businessResult });
    }
    let businessCase = null;
    const businessCaseFile = arg(argv, 'business-case');
    try {
      businessCase = loadTrustedBusinessCase(businessCaseFile || DEFAULT_BUSINESS_CASE_PATH);
    } catch (error) {
      problems.push(error.message);
    }
    const provable = await highestProvableLevel(receipt, {
      codeEstablished: problems.length === 0,
      registryReader,
      deploymentReader,
      businessCase,
    });
    const stateProblems = await checkClaimedState(receipt, {
      codeEstablished: problems.length === 0,
      registryReader,
      deploymentReader,
      businessCase,
    });
    problems.push(...stateProblems);
    for (const p of problems) process.stdout.write(`FAIL ${p}\n`);
    if (problems.length) {
      process.stdout.write('state: NOT_CERTIFIED\n');
    } else {
      process.stdout.write(`state: ${receipt.state || 'CODE_CERTIFIED'} (evidence proves ${provable.level})\n`);
      if (provable.level === 'CODE_CERTIFIED') {
        process.stdout.write('  merge-gate checks only; staging and registry are separate claims\n');
      }
    }
    process.exit(problems.length ? 1 : 0);
  } else {
    process.stderr.write('usage: release-receipt.mjs write|verify|--selftest\n');
    process.exit(2);
  }
}
