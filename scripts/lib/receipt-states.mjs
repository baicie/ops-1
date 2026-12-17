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

import { evaluateBusinessEvidence } from './business-acceptance.mjs';

export const LEVELS = Object.freeze([
  'CODE_CERTIFIED',
  'ARTIFACT_VERIFIED',
  'STAGING_ACCEPTED',
  'PRODUCTION_APPROVED',
]);

/** The levels this module can ever award. PRODUCTION_APPROVED is deliberately absent. */
export const MACHINE_PROVABLE = Object.freeze(['CODE_CERTIFIED', 'ARTIFACT_VERIFIED', 'STAGING_ACCEPTED']);

const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const PLATFORM_RE = /^[a-z0-9]+\/[a-z0-9]+$/;

function isDigest(value) {
  return typeof value === 'string' && DIGEST_RE.test(value);
}

/**
 * A receipt reference may name bytes (`repo@sha256:...`) or a bare digest.
 * `repo:sha` is a tag lookup and is refused: a later build can move it, which
 * is the TASK-60 defect. A missing reference is refused at receipt elevation,
 * even when `expectedImageDigest` is present, because the receipt must carry its
 * immutable identity explicitly.
 */
function judgeArtifactReference(art) {
  const reference = art.reference;
  if (reference === undefined || reference === null || reference === '') {
    return {
      ok: false,
      digest: null,
      why: 'ARTIFACT_REFERENCE_MISSING: artifactEvidence.reference must name an immutable digest',
    };
  }
  if (typeof reference !== 'string') {
    return { ok: false, digest: null, why: `artifactEvidence.reference is ${typeof reference}, not a string` };
  }
  if (DIGEST_RE.test(reference)) return { ok: true, digest: reference, why: null };
  const at = reference.lastIndexOf('@');
  if (at > 0 && DIGEST_RE.test(reference.slice(at + 1))) {
    return { ok: true, digest: reference.slice(at + 1), why: null };
  }
  return {
    ok: false,
    digest: null,
    why: `TAG_REFERENCE_NOT_IMMUTABLE: artifactEvidence.reference ${JSON.stringify(reference)} `
      + 'is not a sha256 digest (tag, commit or malformed reference); '
      + 'a frozen candidate must be referenced by sha256 digest, not by a mutable tag',
  };
}

function artifactComponentMismatches(art, readback) {
  const mismatches = [];
  const targetPlatform = art.targetPlatform;
  const platformManifests = Array.isArray(art.platformManifests)
    ? art.platformManifests
    : [];
  const matchingPlatforms = platformManifests.filter((entry) => entry?.platform === targetPlatform);
  const expectedPlatform = matchingPlatforms[0];

  if (!targetPlatform || !PLATFORM_RE.test(targetPlatform) || matchingPlatforms.length !== 1) {
    mismatches.push(
      'LEGACY_ARTIFACT_EVIDENCE: artifactEvidence.targetPlatform must have exactly one platformManifests entry',
    );
    return mismatches;
  }
  if (!isDigest(art.expectedImageDigest) || !isDigest(readback.observedIndexDigest)) {
    mismatches.push(
      `ARTIFACT_INDEX_MISSING: expected index ${art.expectedImageDigest ?? '<missing>'}, `
        + `observed ${readback.observedIndexDigest ?? '<missing>'}`,
    );
  } else if (readback.observedIndexDigest !== art.expectedImageDigest) {
    mismatches.push(
      `ARTIFACT_INDEX_MISMATCH: registry index ${readback.observedIndexDigest}`
        + ` != expected ${art.expectedImageDigest}`,
    );
  }
  if (!isDigest(expectedPlatform?.manifestDigest) || !isDigest(readback.observedManifestDigest)) {
    mismatches.push(
      `ARTIFACT_PLATFORM_MANIFEST_MISSING: expected ${targetPlatform} manifest `
        + `${expectedPlatform?.manifestDigest ?? '<missing>'}, observed ${readback.observedManifestDigest ?? '<missing>'}`,
    );
  } else if (readback.observedManifestDigest !== expectedPlatform.manifestDigest) {
    mismatches.push(
      `ARTIFACT_PLATFORM_MANIFEST_MISMATCH: registry ${targetPlatform} manifest `
        + `${readback.observedManifestDigest} != expected ${expectedPlatform.manifestDigest}`,
    );
  }
  if (!isDigest(expectedPlatform?.configDigest) || !isDigest(readback.observedConfigDigest)) {
    mismatches.push(
      `ARTIFACT_CONFIG_MISSING: expected ${targetPlatform} config `
        + `${expectedPlatform?.configDigest ?? '<missing>'}, observed ${readback.observedConfigDigest ?? '<missing>'}`,
    );
  } else if (readback.observedConfigDigest !== expectedPlatform.configDigest) {
    mismatches.push(
      `ARTIFACT_CONFIG_MISMATCH: registry config ${readback.observedConfigDigest}`
        + ` != expected ${expectedPlatform.configDigest}`,
    );
  }
  if (typeof readback.observedPlatform !== 'string' || !PLATFORM_RE.test(readback.observedPlatform)) {
    mismatches.push(
      `ARTIFACT_PLATFORM_MISSING: registry platform ${readback.observedPlatform ?? '<missing>'} is absent or invalid`,
    );
  } else if (readback.observedPlatform !== targetPlatform) {
    mismatches.push(
      `ARTIFACT_PLATFORM_MISMATCH: registry platform ${readback.observedPlatform}`
        + ` != expected ${targetPlatform}`,
    );
  }
  return mismatches;
}

/**
 * How far can this receipt's evidence take it?
 *
 * @param {object} receipt the document being considered
 * @param {object} opts
 * @param {boolean} opts.codeEstablished  the existing merge-gate check returned clean
 * @param {(artifact: object) => Promise<object>} [opts.registryReader]
 *        re-reads the registry. Receives `artifactEvidence`; returns
 *        `{ state, observedIndexDigest, observedManifestDigest,
 *           observedConfigDigest, observedPlatform }`.
 *        REQUIRED for ARTIFACT_VERIFIED - without it the receipt would be grading its
 *        own homework, which is the defect the brief names.
 * @param {(deployment: object, business: object) => Promise<object>} [opts.deploymentReader]
 *        re-reads the live deployment/business API. Receives `deploymentEvidence`
 *        and `businessEvidence`; returns
 *        `{ state, servedCommit, imageDigest, activeRevisionId, generation, businessResult }`.
 *        REQUIRED for STAGING_ACCEPTED for the same reason.
 * @returns {Promise<{level: string, reached: string[], refused: object[], reasons: string[]}>}
 */
export async function highestProvableLevel(receipt, {
  codeEstablished,
  registryReader = null,
  deploymentReader = null,
  businessCase = null,
} = {}) {
  const reached = [];
  const refused = [];

  if (!codeEstablished) {
    return { level: null, reached, refused, reasons: ['CODE_CERTIFIED was not established, so nothing above it can be'] };
  }
  reached.push('CODE_CERTIFIED');

  // ---- ARTIFACT_VERIFIED -------------------------------------------------
  const art = receipt.artifactEvidence;
  if (!art) {
    refused.push({
      level: 'ARTIFACT_VERIFIED',
      why: 'ARTIFACT_EVIDENCE_MISSING: no artifactEvidence block: nothing about a registry was recorded',
    });
  } else if (art.verificationState !== 'VERIFIED') {
    refused.push({ level: 'ARTIFACT_VERIFIED', why: `artifactEvidence.verificationState is ${JSON.stringify(art.verificationState)}, not VERIFIED` });
  } else if (!judgeArtifactReference(art).ok) {
    refused.push({ level: 'ARTIFACT_VERIFIED', why: judgeArtifactReference(art).why });
  } else if (!art.expectedImageDigest) {
    refused.push({ level: 'ARTIFACT_VERIFIED', why: 'artifactEvidence.expectedImageDigest is missing: there was nothing to verify against' });
  } else if (judgeArtifactReference(art).digest && art.expectedImageDigest !== judgeArtifactReference(art).digest) {
    refused.push({
      level: 'ARTIFACT_VERIFIED',
      why: `artifactEvidence.reference names ${judgeArtifactReference(art).digest} but expectedImageDigest is ${art.expectedImageDigest}`,
    });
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
        const mismatches = artifactComponentMismatches(art, readback);
        if (mismatches.length) {
          refused.push({
            level: 'ARTIFACT_VERIFIED',
            why: mismatches.join('; '),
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
    const bundle = receipt.bundleEvidence;
    if (!dep) {
      refused.push({ level: 'STAGING_ACCEPTED', why: 'no deploymentEvidence block' });
    } else if (!bus) {
      refused.push({ level: 'STAGING_ACCEPTED', why: 'no businessEvidence block: a deployment that was never exercised is not an acceptance' });
    } else if (!bundle) {
      refused.push({ level: 'STAGING_ACCEPTED', why: 'no bundleEvidence block: a platform image is not proof that plugin bundles were verified' });
    } else if (bundle.state !== 'VERIFIED') {
      refused.push({ level: 'STAGING_ACCEPTED', why: `bundleEvidence.state is ${JSON.stringify(bundle.state)}, not VERIFIED` });
    } else if (!Array.isArray(bundle.bundles) || bundle.bundles.length === 0) {
      refused.push({ level: 'STAGING_ACCEPTED', why: 'bundleEvidence has no bundles: there is nothing that could have been verified' });
    } else if (!Array.isArray(art.pluginBundleDigests) || art.pluginBundleDigests.length === 0) {
      refused.push({ level: 'STAGING_ACCEPTED', why: 'artifactEvidence records no pluginBundleDigests to verify the bundle evidence against' });
    } else if (art.pluginBundleDigests.some((entry) => !entry
      || typeof entry.bundleId !== 'string' || entry.bundleId === ''
      || !DIGEST_RE.test(entry.digest ?? ''))) {
      refused.push({
        level: 'STAGING_ACCEPTED',
        why: 'BUNDLE_EVIDENCE_INVALID: artifactEvidence.pluginBundleDigests contains a missing or malformed identity',
      });
    } else if (bundle.bundles.some((entry) => !entry || !DIGEST_RE.test(entry.digest ?? '') || entry.observedDigest !== entry.digest)) {
      refused.push({ level: 'STAGING_ACCEPTED', why: 'bundleEvidence contains a bundle whose digest was not observed to match' });
    } else if (bundle.bundles.length !== art.pluginBundleDigests.length) {
      refused.push({
        level: 'STAGING_ACCEPTED',
        why: `BUNDLE_EVIDENCE_INCOMPLETE: observed ${bundle.bundles.length} bundle(s), expected ${art.pluginBundleDigests.length}`,
      });
    } else if (new Set(bundle.bundles.map((entry) => entry?.bundleId)).size !== bundle.bundles.length
      || new Set(art.pluginBundleDigests.map((entry) => entry?.bundleId)).size !== art.pluginBundleDigests.length) {
      refused.push({
        level: 'STAGING_ACCEPTED',
        why: 'BUNDLE_EVIDENCE_DUPLICATE: bundle evidence or frozen bundle identities repeat a bundleId',
      });
    } else if (bundle.bundles.some((entry) => {
      const expected = art.pluginBundleDigests.find((candidate) => candidate.bundleId === entry.bundleId);
      return !expected || expected.digest !== entry.digest;
    }) || art.pluginBundleDigests.some((expected) => {
      const observed = bundle.bundles.find((entry) => entry.bundleId === expected.bundleId);
      return !observed || observed.digest !== expected.digest;
    })) {
      refused.push({ level: 'STAGING_ACCEPTED', why: 'bundleEvidence contains a bundle identity the artifact manifest did not freeze' });
    } else if (art.verificationScope !== 'FULL_DEPLOYMENT') {
      refused.push({ level: 'STAGING_ACCEPTED', why: `artifactEvidence.verificationScope is ${JSON.stringify(art.verificationScope)}, not FULL_DEPLOYMENT` });
    } else if (dep.servedCommit !== receipt.subject?.sha) {
      refused.push({
        level: 'STAGING_ACCEPTED',
        why: `the deployment serves ${JSON.stringify(dep.servedCommit)}, not the certified commit ${receipt.subject?.sha}`,
      });
    } else if (!isDigest(dep.imageDigest)) {
      refused.push({
        level: 'STAGING_ACCEPTED',
        why: 'deploymentEvidence.imageDigest is missing or not a sha256 digest',
      });
    } else if (dep.imageDigest !== art.expectedImageDigest) {
      refused.push({
        level: 'STAGING_ACCEPTED',
        why: `the deployment ran ${dep.imageDigest}, not the verified artifact ${art.expectedImageDigest}`,
      });
    } else if (typeof dep.activeRevisionId !== 'string' || dep.activeRevisionId.length === 0
      || !Number.isInteger(dep.generation) || dep.generation < 1) {
      refused.push({ level: 'STAGING_ACCEPTED', why: 'deploymentEvidence is missing activeRevisionId or positive integer generation' });
    } else if (!bus.observedResult || !bus.expectedResult) {
      refused.push({ level: 'STAGING_ACCEPTED', why: 'businessEvidence is missing expectedResult or observedResult' });
    } else if (!deploymentReader) {
      // THE SAME DEFECT AS THE ARTIFACT. A deploymentEvidence block is a
      // document the writer controls; the host, its active revision and the
      // business response have to be read from the running system.
      refused.push({ level: 'STAGING_ACCEPTED', why: 'no deployment reader was supplied, so the recorded deployment and business result were not independently re-checked' });
    } else {
      let readback;
      try {
        readback = await deploymentReader(dep, bus);
      } catch (error) {
        readback = { state: 'UNAVAILABLE', reason: String(error.message || error) };
      }
      if (!readback || readback.state !== 'VERIFIED') {
        refused.push({
          level: 'STAGING_ACCEPTED',
          why: `the independent deployment readback returned ${readback?.state ?? 'UNKNOWN'}`
            + `${readback?.reason ? `: ${readback.reason}` : ''}`,
        });
      } else {
        const mismatches = [];
        if (readback.servedCommit !== dep.servedCommit) {
          mismatches.push(`served commit ${readback.servedCommit} != ${dep.servedCommit}`);
        }
        if (readback.imageDigest !== dep.imageDigest) {
          mismatches.push(`image ${readback.imageDigest} != ${dep.imageDigest}`);
        }
        if (typeof readback.activeRevisionId !== 'string' || readback.activeRevisionId.length === 0
          || String(readback.activeRevisionId) !== String(dep.activeRevisionId)) {
          mismatches.push(`active revision ${readback.activeRevisionId} != ${dep.activeRevisionId}`);
        }
        if (!Number.isInteger(readback.generation) || readback.generation < 1
          || String(readback.generation) !== String(dep.generation)) {
          mismatches.push(`generation ${readback.generation} != ${dep.generation}`);
        }
        const businessEval = evaluateBusinessEvidence({
          businessEvidence: bus,
          readbackResult: readback.businessResult,
          businessCase,
        });
        if (!businessEval.ok) {
          mismatches.push(businessEval.why);
        }
        if (mismatches.length) {
          refused.push({ level: 'STAGING_ACCEPTED', why: `the independent deployment readback disagrees: ${mismatches.join('; ')}` });
        } else {
          reached.push('STAGING_ACCEPTED');
        }
      }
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
export async function checkClaimedState(receipt, {
  codeEstablished,
  registryReader = null,
  deploymentReader = null,
  businessCase = null,
} = {}) {
  const claimed = receipt.state;
  if (claimed === undefined) return [];
  if (!LEVELS.includes(claimed)) {
    return [`receipt.state is ${JSON.stringify(claimed)}, which is not one of ${LEVELS.join(', ')}`];
  }

  const provable = await highestProvableLevel(receipt, {
    codeEstablished,
    registryReader,
    deploymentReader,
    businessCase,
  });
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
