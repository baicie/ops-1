# Release receipt evidence binding

## Worktree record

- `taskId`: `TASK-REVIEW-20261213-RECEIPT`
- `repository`: `baicie/ops-1`
- `baseSha`: `17b2297c0d3a3a89899d2fed84c7514e3f7a8b9a`
- `branch`: `main`
- `worktreePath`: `.`
- `initialGitStatus`: `main` behind `origin/main` by 4 commits, with two untracked acceptance drafts
- `ownedTemporaryDirectories`: `$TMPDIR/opsweave-user-drafts.<redacted>`
- `intendedChangeScope`: ADR, receipt contract, artifact and registry evidence binding, semantic contract validation, release closeout corrections, targeted tests

## Objective

Make `ARTIFACT_VERIFIED` mean that the exact platform artifact frozen by a
candidate manifest was independently observed in the registry. The evidence
must bind the image index, the selected platform manifest, the config object and
the target platform.

The change also documents how historical receipts are handled. A historical
receipt remains available for audit and can still prove its code-level result.
It cannot gain a new artifact-level claim from fields written under the old
format.

## Inputs

The verifier receives a receipt containing:

- `artifactEvidence.reference`
- `artifactEvidence.expectedImageDigest`
- `artifactEvidence.targetPlatform`
- `artifactEvidence.platformManifests`
- `artifactEvidence.verificationState`

The independent registry reader returns:

- `state`
- `observedIndexDigest`
- `observedManifestDigest`
- `observedConfigDigest`
- `observedPlatform`

## Outputs

`highestProvableLevel` returns:

- the highest proven level
- all levels reached
- refusals with stable reason text
- a reason list suitable for the receipt evidence decision

The verifier never mutates the registry or staging host.

## State rules

```text
codeEstablished = false
  -> no level

codeEstablished = true
  -> CODE_CERTIFIED

artifact evidence is missing or legacy
  -> CODE_CERTIFIED

all immutable artifact facts match
  -> ARTIFACT_VERIFIED

artifact facts match, then deployment or business evidence fails
  -> ARTIFACT_VERIFIED

all artifact, deployment and business facts match
  -> STAGING_ACCEPTED
```

## Code shape

The artifact comparison is intentionally explicit:

```js
const expectedPlatform = art.platformManifests
  .find((entry) => entry.platform === art.targetPlatform);

const mismatches = [];
if (readback.observedIndexDigest !== art.expectedImageDigest) {
  mismatches.push('ARTIFACT_INDEX_MISMATCH');
}
if (readback.observedManifestDigest !== expectedPlatform.manifestDigest) {
  mismatches.push('ARTIFACT_PLATFORM_MANIFEST_MISMATCH');
}
if (readback.observedConfigDigest !== expectedPlatform.configDigest) {
  mismatches.push('ARTIFACT_CONFIG_MISMATCH');
}
if (readback.observedPlatform !== art.targetPlatform) {
  mismatches.push('ARTIFACT_PLATFORM_MISMATCH');
}
```

The reader adapter must pass every observed field into this comparison. A
receipt with only an index match is incomplete.

For `STAGING_ACCEPTED`, the bundle evidence count and identities must equal the
frozen `pluginBundleDigests` set. A partial bundle list cannot elevate a
receipt.

## Verification commands

```bash
node --test scripts/release-receipt.test.mjs tests/ci/receipt-states.test.mjs
node --test scripts/lib/release-artifact.test.mjs scripts/lib/staging-readback.test.mjs
python3 tests/contract/validate_contracts.py
bash tests/scripts/platform-restore-safety.test.sh
find tests/acceptance tests/ci tests/scripts scripts -name '*.sh' -type f -print0 \
  | xargs -0 bash -n
find tests/acceptance tests/ci tests/scripts scripts -name '*.sh' -type f -print0 \
  | xargs -0 shellcheck --severity=error -x
find .github/workflows -maxdepth 1 -type f -name '*.yml' -print0 \
  | xargs -0 actionlint
```

## Boundaries

- Always preserve historical receipt files.
- Always fail closed when a required observed digest is absent.
- `observedPlatform` means the index entry selected for the target platform, or
  the caller-selected target for a single-arch manifest. The config blob's
  `os`/`architecture` are not re-read in this change.
- Always test the negative case for each identity field.
- Do not change Registry permissions or staging capacity as part of this code
  change.
- Do not claim a staging acceptance without a real deployment readback.

## Risks

Historical receipts will produce more explicit refusals under the new verifier.
That is an evidence classification change. It does not alter historical bytes or
rewrite their stored claims.
