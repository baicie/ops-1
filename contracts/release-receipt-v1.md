# OpsWeave release receipt v1

Status: source contract for `scripts/release-receipt.mjs`.

## Purpose

A release receipt records evidence for one source commit. Its state is the
highest level independently proven by the evidence attached to the receipt.
The receipt writer cannot award a higher state by typing that state into the
file.

## State ladder

```text
CODE_CERTIFIED
  -> ARTIFACT_VERIFIED
  -> STAGING_ACCEPTED
  -> PRODUCTION_APPROVED
```

- `CODE_CERTIFIED` requires the required code suites for the exact commit.
- `ARTIFACT_VERIFIED` requires an independent Registry read.
- `STAGING_ACCEPTED` requires independent deployment and business readback.
- `PRODUCTION_APPROVED` is a human decision and is never machine-awarded.

## Artifact evidence

For a new digest-first receipt, `artifactEvidence` must contain:

| field | meaning |
|---|---|
| `reference` | bare `sha256:<64 hex>` or `repository@sha256:<64 hex>` |
| `expectedImageDigest` | expected OCI image index digest |
| `targetPlatform` | selected platform such as `linux/amd64` |
| `platformManifests` | expected platform manifest and config digests |
| `verificationState` | state returned by the independent read |
| `observedIndexDigest` | observed OCI index digest |
| `observedManifestDigest` | observed selected platform manifest digest |
| `observedConfigDigest` | observed config digest |
| `observedPlatform` | observed platform |

`ARTIFACT_VERIFIED` requires all four comparisons to match:

```text
expectedImageDigest  == observedIndexDigest
platform.manifestDigest == observedManifestDigest
platform.configDigest   == observedConfigDigest
targetPlatform       == observedPlatform
```

Missing expected or observed values, or malformed digest strings, are refusals
(`ARTIFACT_INDEX_MISSING`, `ARTIFACT_PLATFORM_MANIFEST_MISSING`,
`ARTIFACT_CONFIG_MISSING`, `ARTIFACT_PLATFORM_MISSING`). They are never
treated as unknown values that can be skipped or equal when both are absent.

## Business acceptance for STAGING_ACCEPTED

`STAGING_ACCEPTED` cannot rely on non-empty string equality between
`businessEvidence.expectedResult`, `businessEvidence.observedResult`, and
`readback.businessResult`. A matching failure on both sides would still pass.

Instead:

1. Success criteria MUST come from a trusted acceptance case
   (`contracts/examples/staging-business-acceptance.json`, conforming to
   `schema/staging-business-acceptance.v1.schema.json`) that explicitly names
   `request` (`method`, `path`) and `assertion` (`expectedStatusCode`,
   `matchMode` = `JSON_SUBSET` | `EXACT_JSON`, `requiredFields`).
2. `businessEvidence.expectedResult` MUST itself satisfy the trusted acceptance
   case (a receipt whose own expectation encodes a failure is refused with
   `BUSINESS_EXPECTATION_INVALID`).
3. Both `businessEvidence.observedResult` and the independent host readback
   `readback.businessResult` MUST parse cleanly and satisfy the trusted
   acceptance case (`BUSINESS_ASSERTION_FAILED`, `BUSINESS_RESULT_UNAVAILABLE`).
4. `readback.businessResult` MUST match `businessEvidence.observedResult` under
   the trusted comparison mode (`BUSINESS_READBACK_MISMATCH`).
5. Host status (`deploy-staging.sh --status --json`) MUST emit real
   `current.active_revision_id`, `current.generation`, and `business_result`
   (or `null` when unavailable, never invented).

## Historical compatibility

Receipts written before the immutable artifact contract may contain
`expectedDigest`, a commit or tag reference, and no platform manifest/config
expectations. They remain readable for audit. The current verifier keeps them
at or below `CODE_CERTIFIED` and names the missing or non-immutable evidence.

Historical receipt files are immutable evidence records. They must not be
rewritten to look like new candidates.

## Error vocabulary

- `ARTIFACT_REFERENCE_MISSING`
- `ARTIFACT_EVIDENCE_MISSING`
- `ARTIFACT_INDEX_MISSING`
- `ARTIFACT_PLATFORM_MANIFEST_MISSING`
- `ARTIFACT_CONFIG_MISSING`
- `ARTIFACT_PLATFORM_MISSING`
- `TAG_REFERENCE_NOT_IMMUTABLE`
- `LEGACY_ARTIFACT_EVIDENCE`
- `ARTIFACT_INDEX_MISMATCH`
- `ARTIFACT_PLATFORM_MANIFEST_MISMATCH`
- `ARTIFACT_CONFIG_MISMATCH`
- `ARTIFACT_PLATFORM_MISMATCH`
- `BUNDLE_EVIDENCE_INCOMPLETE`
- `BUNDLE_EVIDENCE_DUPLICATE`
- `BUNDLE_EVIDENCE_INVALID`
- `BUSINESS_CASE_INVALID`
- `BUSINESS_EXPECTATION_INVALID`
- `BUSINESS_RESULT_UNAVAILABLE`
- `BUSINESS_ASSERTION_FAILED`
- `BUSINESS_READBACK_UNAVAILABLE`
- `BUSINESS_READBACK_MISMATCH`
