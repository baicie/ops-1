# TASK-60: immutable release artifact identity

Status: **code implemented and locally verified; no CI run is claimed.**
Release remains **NO_GO** because staging never accepted the candidate.

## The measured defect

Commit `ea4bbcd3` had two different image index digests under the same SHA tag:

```
2026-12-01 build   sha256:7596e46494a73aed60e5e3cc835266096d0e938f7f98628ccb83a3fd87e1ffba
2026-12-03 build   sha256:1c6059e0646d10b32a9497abf540bada7cdfe0ab390698715d06c4d156c89375
```

The nightly `staging-preview` rebuilt `main` HEAD whenever
`target_sha == github.sha` and pushed `IMAGE_REPO:$SHA` again. The registry
adapter could report `MISMATCH`; it could not stop the next tag lookup from
receiving the newer bytes.

## What changed

| layer | change |
|---|---|
| contract | `contracts/schema/release-artifact.v1.schema.json` records source, build and artifact identity; `candidateId` is derived from them |
| ADR | `docs/adr/ADR-032-immutable-release-artifact-identity.md` |
| verifier | `scripts/lib/release-artifact.mjs` builds, validates and independently verifies a candidate; rejects tag deploy references |
| receipt | `artifactEvidence.reference` is a digest; platform, bundle and full-deployment scopes are separate; a tag reference cannot elevate |
| deploy | `scripts/deploy-staging.sh --sha <commit> --digest sha256:<...>` pins `repository@sha256:...`, verifies index/manifest/config, and checks local `RepoDigests` |
| workflow | `staging-preview.yml` nightly resolves an existing digest; it does not rebuild or move the SHA tag. A new artifact requires `build_new_artifact=true` or `candidate_digest` |

The GHCR HTTPS/Bearer Challenge chain is unchanged; no second OCI client was
written. A mirror is skipped for digest deployments because `docker tag` cannot
alias an `@digest` reference; the authoritative registry is used.

## The eight acceptance counterfactuals

Run locally in the TASK-60 worktree:

```
node --test scripts/lib/release-artifact.test.mjs
9 tests, 9 pass, 0 fail
```

The nine tests cover the eight required cases plus the platform-only refusal:

1. same commit, two builds → different index digest and different `candidateId`;
2. a frozen candidate keeps referencing its original digest when a later build exists;
3. `repo:sha` is refused as a deploy identity; `repo@sha256:...` is accepted;
4. the original digest verifies when the reader returns it;
5. a missing digest returns `UNAVAILABLE`, not an empty series/pass;
6. a multi-platform index is checked against the selected platform manifest and config; arm64 cannot satisfy amd64;
7. editing `build.runAttempt` invalidates the derived `candidateId`;
8. a plugin bundle mismatch leaves `PLATFORM_ARTIFACT` verified but refuses `FULL_DEPLOYMENT`;
9. a platform-only candidate with no bundle digests cannot claim bundle verification.

## Receipt and deploy evidence

```
node --test scripts/release-receipt.test.mjs
54 tests, 54 pass, 0 fail

node --test tests/ci/receipt-states.test.mjs
23 tests, 23 pass, 0 fail

node --test scripts/lib/staging-readback.test.mjs
4 tests, 4 pass, 0 fail

bash tests/scripts/deploy-served-sha.test.sh
37 passed, 0 failed
```

The deploy harness adds three cases to the existing 26: a matching digest deploys
and records the digest, a registry manifest with different bytes is refused
before a record or pointer move, and `--rollback` pins the previous release by
its recorded digest instead of its SHA tag. The other 26 cases are the
pre-existing served-commit/rollback regressions, still green.

Workflow and contract guards:

```
node tests/ci/workflow-snapshot.test.mjs        23/23 pass
node tests/ci/check-staging-concurrency.mjs     0 error(s)
node tests/ci/check-publish-after-failure.mjs   0 error(s)
python3 tests/contract/validate_contracts.py    passed; 18 schemas, 7 examples
```

## What is NOT proven

- No CI run, PR, exact-SHA artifact or staging deployment is claimed for this
  change. The worktree is uncommitted; the numbers above are local command
  output.
- `STAGING_ACCEPTED` is not reachable. The receipt can now express a
  full-deployment scope, but it requires a real deployment/business readback.
  The host still fails TASK-56 (`ACCESS_DENIED`) and TASK-57 (`freeSlots=0`).
- The existing final receipt `docs/ci/evidence/release-receipt-cfdf33e5.json`
  is a historical document. It says `artifactEvidence.reference` names the SHA
  tag and `bundleDigest: null`; it must not be edited to look like the new
  contract. The current verifier does not re-accept it at `ARTIFACT_VERIFIED`
  (`verify` reports `NOT_CERTIFIED`); the historical file is unchanged. A
  future candidate gets a new receipt.
- No registry read of a new digest was possible without TASK-56 authorisation.
- The nightly's first run under the new workflow has not happened; its
  `resolve` step is covered by local static/guard tests, not by a live Actions
  run.

## Next authorised action

After TASK-56 and TASK-57 are unblocked, build a new candidate with
`build_new_artifact=true`, read its index/manifest/config from GHCR, write a
receipt with `--candidate-manifest` and `--bundle-evidence`, and independently
verify with the host's `deploy-staging.sh --status --json`. Until then, the
release verdict stays `NO_GO`.
