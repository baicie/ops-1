#!/usr/bin/env node
/**
 * TASK-58B: what a receipt may CLAIM, derived from what it can SHOW.
 *
 * THE DEFECT
 *
 * `release-receipt.mjs` has four states in `CERTIFICATION_STATES` and one in
 * `STATES_THIS_FILE_PROVES`:
 *
 *     CODE_CERTIFIED -> ARTIFACT_VERIFIED -> STAGING_ACCEPTED -> PRODUCTION_APPROVED
 *     ^ only this one
 *
 * so `ARTIFACT_VERIFIED` and above are refused outright. That refusal is correct and
 * it was the right answer when nothing could produce registry evidence. It stops being
 * the whole answer once `scripts/lib/registry-verify.mjs` exists: a receipt CAN now
 * carry a registry readback, and refusing to look at it means an operator has to
 * certify by hand something the machine already checked.
 *
 * WHAT THIS ADDS, AND WHAT IT REFUSES TO ADD
 *
 * A `state` is no longer a word the writer chooses. It is the HIGHEST level whose
 * evidence block is present AND independently verifiable:
 *
 *     CODE_CERTIFIED      required suites green on this exact commit   (existing check)
 *     ARTIFACT_VERIFIED   + an artifactEvidence block whose observed digests came from
 *                           a registry read, and whose recorded verificationState is
 *                           VERIFIED, and which matches the artifact the build reports
 *     STAGING_ACCEPTED    + a deploymentEvidence block whose served commit equals the
 *                           subject commit, with a business request and its observed
 *                           result
 *     PRODUCTION_APPROVED  NEVER. It is a human act; nothing here can spell it.
 *
 * The brief says it exactly: "Receipt 不能仅检查自己写下的字段. verify 必须独立读取可信
 * 来源." So this module does not trust `artifactEvidence.verificationState` on its own -
 * the caller passes a reader that re-checks it against the registry, or the elevation
 * does not happen.
 */

export const LEVELS = Object.freeze([
  'CODE_CERTIFIED',
  'ARTIFACT_VERIFIED',
  'STAGING_ACCEPTED',
  'PRODUCTION_APPROVED',
]);

/** The levels this module can ever award. PRODUCTION_APPROVED is deliberately absent. */
export const MACHINE_PROVABLE = Object.freeze(['CODE_CERTIFIED', 'ARTIFACT_VERIFIED', 'STAGING_ACCEPTED']);

/**
 * How far can this receipt's evidence take it?
 *
 * @param {object} receipt the document being considered
 * @param {object} opts
 * @param {boolean} opts.codeEstablished  the existing merge-gate check returned clean
 * @param {(artifact: object) => Promise<object>} [opts.registryReader]
 *        re-reads the registry. Receives `artifactEvidence`; returns
 *        `{ state, observedIndexDigest, observedManifestDigest, observedPlatform }`.
 *        REQUIRED for ARTIFACT_VERIFIED - without it the receipt would be grading its
 *        own homework, which is the defect the brief names.
 * @returns {Promise<{level: string, reached: string[], refused: object[], reasons: string[]}>}
 */
export async function highestProvableLevel(receipt, { codeEstablished, registryReader = null } = {}) {
  const reached = [];
  const refused = [];

  if (!codeEstablished) {
    return { level: null, reached, refused, reasons: ['CODE_CERTIFIED was not established, so nothing above it can be'] };
  }
  reached.push('CODE_CERTIFIED');

  // ---- ARTIFACT_VERIFIED -------------------------------------------------
  const art = receipt.artifactEvidence;
  if (!art) {
    refused.push({ level: 'ARTIFACT_VERIFIED', why: 'no artifactEvidence block: nothing about a registry was recorded' });
  } else if (art.verificationState !== 'VERIFIED') {
    refused.push({ level: 'ARTIFACT_VERIFIED', why: `artifactEvidence.verificationState is ${JSON.stringify(art.verificationState)}, not VERIFIED` });
  } else if (!art.expectedImageDigest) {
    refused.push({ level: 'ARTIFACT_VERIFIED', why: 'artifactEvidence.expectedImageDigest is missing: there was nothing to verify against' });
  } else if (!registryReader) {
    // THE IMPORTANT ONE. A receipt that only checks its own fields can be forged by
    // writing VERIFIED into it. The elevation requires a reader, and the caller has
    // to supply one.
    refused.push({ level: 'ARTIFACT_VERIFIED', why: 'no registry reader was supplied, so the recorded verification was not independently re-checked' });
  } else {
    let readback;
    try {
      readback = await registryReader(art);
    } catch (error) {
      refused.push({ level: 'ARTIFACT_VERIFIED', why: `the registry readback failed: ${String(error.message || error)}` });
      readback = null;
    }
    if (readback) {
      if (readback.state !== 'VERIFIED') {
        refused.push({ level: 'ARTIFACT_VERIFIED', why: `the independent registry readback returned ${readback.state}` });
      } else {
        // THE DIGESTS MUST AGREE, and the comparison has to say WHICH pair it compared.
        const pairs = [
          ['expectedImageDigest', readback.observedManifestDigest],
          ['expectedImageDigest', readback.observedIndexDigest],
        ];
        const matched = pairs.some(([k, observed]) => art[k] && observed && art[k] === observed);
        if (!matched) {
          refused.push({
            level: 'ARTIFACT_VERIFIED',
            why: `the receipt records ${art.expectedImageDigest} but the registry reports `
              + `index ${readback.observedIndexDigest} / manifest ${readback.observedManifestDigest}`,
          });
        } else {
          reached.push('ARTIFACT_VERIFIED');
        }
      }
    }
  }

  // ---- STAGING_ACCEPTED --------------------------------------------------
  if (reached.includes('ARTIFACT_VERIFIED')) {
    const dep = receipt.deploymentEvidence;
    const bus = receipt.businessEvidence;
    if (!dep) {
      refused.push({ level: 'STAGING_ACCEPTED', why: 'no deploymentEvidence block' });
    } else if (!bus) {
      refused.push({ level: 'STAGING_ACCEPTED', why: 'no businessEvidence block: a deployment that was never exercised is not an acceptance' });
    } else if (dep.servedCommit !== receipt.subject?.sha) {
      refused.push({
        level: 'STAGING_ACCEPTED',
        why: `the deployment serves ${JSON.stringify(dep.servedCommit)}, not the certified commit ${receipt.subject?.sha}`,
      });
    } else if (!dep.activeRevisionId || !dep.generation) {
      refused.push({ level: 'STAGING_ACCEPTED', why: 'deploymentEvidence is missing activeRevisionId or generation' });
    } else if (!bus.observedResult || !bus.expectedResult) {
      refused.push({ level: 'STAGING_ACCEPTED', why: 'businessEvidence is missing expectedResult or observedResult' });
    } else {
      reached.push('STAGING_ACCEPTED');
    }
  }

  // ---- PRODUCTION_APPROVED ----------------------------------------------
  //
  // Never reached here, and the refusal is recorded so a reader of the artifact sees
  // that the absence is deliberate rather than forgotten.
  refused.push({ level: 'PRODUCTION_APPROVED', why: 'a human approval; no receipt can establish it on its own' });

  const level = reached[reached.length - 1] || null;
  return { level, reached, refused, reasons: [...reached.map((r) => `reached ${r}`), ...refused.map((r) => `refused ${r.level}: ${r.why}`)] };
}

/**
 * A state is legal only if it is at or below what the evidence proves.
 *
 * This is what `verifyReceipt` calls. It replaces `STATES_THIS_FILE_PROVES`, which
 * answered the same question with a fixed list and therefore could not tell a receipt
 * with registry evidence from one without it.
 */
export async function checkClaimedState(receipt, { codeEstablished, registryReader = null } = {}) {
  const claimed = receipt.state;
  if (claimed === undefined) return [];
  if (!LEVELS.includes(claimed)) {
    return [`receipt.state is ${JSON.stringify(claimed)}, which is not one of ${LEVELS.join(', ')}`];
  }

  const provable = await highestProvableLevel(receipt, { codeEstablished, registryReader });
  const problems = [];

  const claimIndex = LEVELS.indexOf(claimed);
  const provableIndex = provable.level ? LEVELS.indexOf(provable.level) : -1;

  if (claimIndex > provableIndex) {
    // Name the FIRST level that was not reached, because that is the one whose
    // evidence block the operator has to fill in.
    const missing = provable.refused.find((r) => LEVELS.indexOf(r.level) <= claimIndex);
    problems.push(`receipt.state is ${claimed}, but the evidence proves only ${provable.level ?? 'no level'}`
      + (missing ? `: ${missing.level} was refused because ${missing.why}` : ''));
  }
  return problems;
}
