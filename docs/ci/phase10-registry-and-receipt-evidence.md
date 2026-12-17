# TASK-58A/58B: a real GHCR readback and an independently verified receipt

Measured 2026-12-03 against `main` = `ea4bbcd38f47f2d1247a85481d05850f3e376cc1`.
These are real registry reads over HTTPS, not a fake `fetchImpl`.

## The registry readback

`scripts/ci/registry-readback.mjs` drives `scripts/lib/registry-verify.mjs` with a
credential from the environment. The GHCR credential was the repository owner's
existing `gh` identity, never printed, never placed in a URL.

| case | reference | expected | observed index | observed linux/amd64 manifest | config | state |
|---|---|---|---|---|---|---|
| current build | `ea4bbcd3…` tag | `sha256:1c6059e0…` | `sha256:1c6059e0…` | `sha256:ce04966b…` | `sha256:50db9431…` | **VERIFIED** |
| 12-01 build | same tag | `sha256:7596e464…` | `sha256:1c6059e0…` | `sha256:ce04966b…` | `sha256:50db9431…` | **MISMATCH** |
| immutable digest | `sha256:1c6059e0…` | `sha256:1c6059e0…` | `sha256:1c6059e0…` | `sha256:ce04966b…` | `sha256:50db9431…` | **VERIFIED** |

Full values:

- `sha256:1c6059e0646d10b32a9497abf540bada7cdfe0ab390698715d06c4d156c89375`
  is the index built by run `47020142102` on 2026-12-03.
- `sha256:ce04966b798dc3751150bcd02daaa99436a366a95c93a5878f77d40225c7d2c7`
  is the `linux/amd64` manifest.
- `sha256:50db94317f9d05278918a62ae0ad2de4f6e54e27cb60bf914e9bc3eb354ac761`
  is the image config.
- `sha256:7596e46494a73aed60e5e3cc835266096d0e938f7f98628ccb83a3fd87e1ffba`
  is what run `46586487241` reported for the same SHA tag on 2026-12-01.

### Finding: the SHA tag is not immutable

The nightly `staging-preview` rebuilds whenever `target_sha == github.sha`, so a
second build of the same commit pushed a different index (`7596e4…` → `1c6059…`)
to the same tag. The tag still resolves, and a deploy that trusts the tag would
receive bytes different from the build record it claims to deploy.

The adapter reports this as `MISMATCH`; it does not silently accept the new
bytes. Release evidence must name the immutable digest, not the tag. The tag
rewrite itself is recorded as an open risk in the closeout; changing the build
workflow's reuse policy is not part of this readback.

### Finding: the adapter lost authentication on the platform-manifest read

The first real GHCR read returned `configDigest: null` for a private image. The
index request used the Bearer token; the follow-up `linux/amd64` manifest request
was anonymous and got 401. The fake-registry suite served both requests, so it
could not see this. The fix carries the token into the second request and adds
`a private multi-arch index authenticates the platform manifest fetch too`.

## The receipt

`ci.yml` run `46586487281` (attempt 1) is a successful push run on
`ea4bbcd3`. The pre-TASK-60 historical receipt was written with:

```
node scripts/release-receipt.mjs write \
  --repo baicie/ops-1 --run 46586487281 \
  --sha ea4bbcd3… --ref refs/heads/main \
  --image-digest sha256:1c6059e0… \
  --artifact-evidence <readback JSON>
```

At the time it was written, it recorded:

- `state: ARTIFACT_VERIFIED`
- `artifactEvidence.verificationState: VERIFIED`
- `observedIndexDigest: sha256:1c6059e0…`
- `observedManifestDigest: sha256:ce04966b…`
- `observedConfigDigest: sha256:50db9431…`
- `quality-faults: not_applicable`, because the same commit's changed files do
  not match `reliability.yml`'s static push trigger. This is the TASK-59
  applicability contract, not a spliced green from another commit.

The historical verifier accepted that receipt independently:

```
node scripts/release-receipt.mjs verify \
  --receipt release-receipt-ea4bbcd3.json \
  --expect-sha ea4bbcd3… --expect-repository baicie/ops-1 \
  --expect-ref refs/heads/main

state: ARTIFACT_VERIFIED (evidence proves ARTIFACT_VERIFIED)
```

The receipt itself is committed at
`docs/ci/evidence/release-receipt-ea4bbcd3.json` so a reader can run the old
verification command against the exact document, not a transcription. The
current TASK-60 verifier intentionally refuses to elevate this historical
receipt because its reference and expected fields predate the digest-first
platform manifest/config binding. Running the current `verify` command against
it reports `NOT_CERTIFIED` for the stored `ARTIFACT_VERIFIED` claim; the
historical file is not edited.

### Counterfactual: a rewritten tag cannot elevate

Changing only `artifactEvidence.expectedImageDigest` to `sha256:7596e4…` and
re-running `verify` produced:

```
FAIL receipt.state is ARTIFACT_VERIFIED, but the evidence proves only CODE_CERTIFIED:
  ARTIFACT_VERIFIED was refused because the independent registry readback returned MISMATCH
state: NOT_CERTIFIED
```

The registry was read again by `verify`; the receipt was not believed on its own
field.

## What this does not prove

- `STAGING_ACCEPTED`: staging still fails before a deployment can serve the
  candidate (GHCR permission and `freeSlots=0`; see the closeout).
- `PRODUCTION_APPROVED`: never machine-awardable.
- That every commit is certifiable: a commit whose producer workflow is
  applicable but produced no run still refuses. The exemption is only
  `NOT_APPLICABLE` with same-commit file evidence.
- That this historical receipt reaches `ARTIFACT_VERIFIED` under the current
  verifier. New candidates must include an immutable reference, the target
  platform manifest digest and the config digest.
