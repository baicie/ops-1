# ADR-033: receipt evidence binding and historical compatibility

- **Status**: Proposed
- **Date**: 2026-12-13
- **Baseline**: `17b2297c`
- **Depends on**: ADR-032 (immutable release artifact identity)
- **Scope**: release receipt verification and evidence records

## Problem

TASK-60 introduced immutable artifact identity, but the receipt verifier still
awarded `ARTIFACT_VERIFIED` when the expected index digest matched a registry
read. It did not require the receipt's frozen platform manifest and config
digests to match the independently observed platform object.

The repository also contains historical receipts written before TASK-60. Those
receipts use `expectedDigest` and a commit or tag reference. They remain useful
historical records, but they do not contain enough evidence for the new
digest-first verifier to award `ARTIFACT_VERIFIED`.

The old evidence must remain inspectable. A historical document must not be
rewritten to describe a candidate that was never frozen under the new contract.

## Decision

### D1 — A new artifact elevation requires four matching facts

`ARTIFACT_VERIFIED` can be reached only when all four facts are independently
confirmed:

1. `artifactEvidence.reference` is a bare digest or `repository@sha256:<digest>`.
2. `artifactEvidence.expectedImageDigest` equals the observed image index digest.
3. `artifactEvidence.platformManifests` has exactly one entry for
   `artifactEvidence.targetPlatform`, and its `manifestDigest` equals the
   observed platform manifest digest.
4. That same entry's `configDigest` equals the observed config digest, and the
   observed platform equals `targetPlatform`.

OCI manifests do not carry platform fields. For a multi-arch image the reader
takes `observedPlatform` from the index entry it selected; for a single-arch
manifest it is the caller-selected target. The binding is enforced by the
manifest digest, index digest and config digest, not by trusting a free-form
platform string. This change does not fetch the config blob to re-read its
`os` and `architecture` fields.

The registry reader therefore returns `observedIndexDigest`,
`observedManifestDigest`, `observedConfigDigest` and `observedPlatform`.

Any missing expected field, missing observed field or mismatch produces a
refusal. The receipt remains at `CODE_CERTIFIED` when the code evidence is
valid.

### D2 — Historical receipts are readable and remain below artifact verification

Receipts using `expectedDigest`, a SHA tag, a commit reference or missing
platform manifest/config expectations remain parseable. They cannot be elevated
by the new verifier.

The verifier reports a stable reason code in its human-readable refusal:

- `LEGACY_ARTIFACT_EVIDENCE` when the new expected identity fields are absent
- `TAG_REFERENCE_NOT_IMMUTABLE` when the reference is not a digest
- `ARTIFACT_INDEX_MISMATCH`
- `ARTIFACT_PLATFORM_MANIFEST_MISMATCH`
- `ARTIFACT_CONFIG_MISMATCH`
- `ARTIFACT_PLATFORM_MISMATCH`
- `BUNDLE_EVIDENCE_INCOMPLETE`
- `BUNDLE_EVIDENCE_DUPLICATE`
- `BUNDLE_EVIDENCE_INVALID`

Existing historical receipt files are preserved. A future candidate receives a
new receipt with digest-first fields.

### D3 — Write and verify use the same decision procedure

The write path may perform an early candidate-to-readback check for a clearer
operator error. The final elevation still goes through
`highestProvableLevel`, so write and verify cannot disagree about whether the
platform artifact is proven.

The verify path passes every observed digest from `readArtifactEvidence` into
the decision procedure. No observed config digest is dropped at the CLI
boundary.

### D4 — Full deployment evidence covers the complete bundle set

`STAGING_ACCEPTED` requires one verified bundle evidence entry for every
`artifactEvidence.pluginBundleDigests` entry. Missing entries, duplicate entries,
extra entries or digest mismatches refuse the staging level.

### D5 — Contract examples and semantic checks agree

The release artifact example carries the candidate ID derived from its identity
fields. Contract validation checks both JSON Schema validity and the
candidate-ID derivation rule.

The JSON Schema remains the structural contract. The JavaScript and Python
semantic checks remain implementation and validation guards.

### D6 — Explicit digest presence, trusted business assertions, and wired certification

1. Both expected and observed artifact fields (`expectedImageDigest`,
   `manifestDigest`, `configDigest`, `targetPlatform`, and their `observed*`
   counterparts) must independently be present and well-formed (`sha256:...` /
   `os/arch`) before comparison; missing fields on both sides are never equal.
2. `STAGING_ACCEPTED` evaluates `businessEvidence.expectedResult`,
   `businessEvidence.observedResult`, and the independent host
   `readback.businessResult` against a trusted business acceptance case
   (`contracts/examples/staging-business-acceptance.json`, conforming to
   `contracts/schema/staging-business-acceptance.v1.schema.json`) specifying
   `expectedStatusCode`, `matchMode`, and `requiredFields`. A receipt cannot
   self-declare a failing expectation and promote a consistent failure.
3. `deploy-staging.sh --status --json` probes the live `/readyz` endpoint and
   queries authenticated Kernel APIs (`/api/v1/plugins`, `/api/v1/plugins/{id}`)
   for `current.active_revision_id`, `current.generation`, and `business_result`,
   emitting `null` when unavailable so readback stays fail-closed.
4. `staging-preview.yml` builds and uploads the frozen candidate manifest and
   plugin bundle evidence; `release-certification.yml` passes candidate,
   registry, bundle, and staging status evidence into `release-receipt.mjs`
   `write` and `verify`.

## State and error semantics

| Condition | Receipt level | Reason |
|---|---|---|
| Code suites are green, no artifact evidence | `CODE_CERTIFIED` | `ARTIFACT_EVIDENCE_MISSING` |
| Registry cannot be read | `CODE_CERTIFIED` | Registry state is preserved |
| Digest reference is a tag or commit | `CODE_CERTIFIED` | `TAG_REFERENCE_NOT_IMMUTABLE` |
| Index digest differs | `CODE_CERTIFIED` | `ARTIFACT_INDEX_MISMATCH` |
| Platform manifest differs | `CODE_CERTIFIED` | `ARTIFACT_PLATFORM_MANIFEST_MISMATCH` |
| Config digest differs | `CODE_CERTIFIED` | `ARTIFACT_CONFIG_MISMATCH` |
| Target platform differs or is absent | `CODE_CERTIFIED` | `ARTIFACT_PLATFORM_MISMATCH` |
| Bundle evidence is incomplete | `ARTIFACT_VERIFIED` | `BUNDLE_EVIDENCE_INCOMPLETE` |
| All artifact facts match | `ARTIFACT_VERIFIED` | Independent registry evidence |

No error path upgrades a receipt. No error path silently downgrades a failed
code verification into a release result.

## Implementation

### Files

- `scripts/lib/receipt-states.mjs`
  - require immutable reference and new expected artifact identity
  - compare index, platform manifest, config and platform
- `scripts/release-receipt.mjs`
  - forward `observedConfigDigest` from the registry reader
  - keep write-time candidate checks aligned with verification
- `scripts/release-receipt.test.mjs`
  - cover missing identity, platform mismatch and config mismatch
- `tests/ci/receipt-states.test.mjs`
  - cover the state ladder with complete artifact evidence
- `tests/contract/validate_contracts.py`
  - validate the derived candidate ID for the release artifact example
- `contracts/examples/release-artifact.json`
  - use the derived candidate ID
- `docs/ci/phase10-final-closeout.md`
  - distinguish historical receipt evidence from current TASK-60 verification
  - correct the final DR RTO evidence

## Acceptance

- A receipt with matching index, platform manifest, config and platform reaches
  `ARTIFACT_VERIFIED`.
- A receipt with any one of those facts mismatched remains at
  `CODE_CERTIFIED`.
- A historical SHA-reference receipt remains readable and is refused at the
  artifact level with a named reason.
- The CLI verify path forwards observed config evidence.
- The release artifact example passes both Schema and candidate-ID checks.
- Targeted JavaScript, contract, restore-safety, Bash syntax, ShellCheck and
  actionlint checks pass.

## Rollback

Revert the verifier and its tests together. Historical receipts remain
unchanged. No database migration or staging mutation is part of this ADR.
