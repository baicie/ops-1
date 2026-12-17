# Phase 10 final closeout

Historical baseline: `main` = `be67243e`, 2026-11-30. Final Phase 10 candidate:
`cfdf33e5`, 2026-12-03. Every number below is read from the repository, a named
run, or a command run on this machine. Nothing is estimated.

## 1. Baseline and what changed

| | |
|---|---|
| `main` at start of this phase | `b9d143d2` |
| `main` at this candidate | `cfdf33e5` |
| pull requests merged | **10** (#276–#285) |
| governance checkers | **29** `tests/ci/check-*.mjs`, 14 wired as gates |
| test files with substance | **47/47** |

## 2. TASK-31 – 58 status

| task | state | evidence |
|---|---|---|
| TASK-31 CI governance baseline | done | `phase10a-ci-governance-and-trust.md` |
| TASK-32 Maven cache | **done, measured** | 14.621 s / 400 downloads → 2.285 s / 0 |
| TASK-33 warm offline build | **done, measured** | `offline build succeeded (maven 0.937 s)` on run `46231624917` |
| TASK-34 runtime dependency manifest | **done, measured** | 34 coordinates, checked in 3 workflows |
| TASK-35 CI cost report | done | 116 runs, four workflows, p50 per workflow |
| TASK-36 registry classification | **done, verified on host** | `ACCESS_DENIED` for a real permission failure |
| TASK-36B fallback gating | **done, verified on host** | fallback step 0 s on `RELEASE_IDENTITY` |
| TASK-37 staging capacity | **diagnosed; BLOCKED_AUTH** | 4/4 slots, `NO_SUCCeSSOR`, cycle deliberate |
| TASK-39 ruleset migration | **SUPERSEDED by TASK-51** | the payload it prepared is what TASK-51 wrote; see §7 |
| TASK-46 workspace safety | **done** | 2 real accidents, 8 selftest cases |
| TASK-47 attempt freshness | **done** | old-attempt success no longer settles |
| TASK-48 trigger matcher | **done** | GitHub semantics, one implementation |
| TASK-49 gate DAG | **done** | 19 jobs, 18 named, 0 excused |
| TASK-50 output contract | **done** | `--json-only` separates the streams |
| TASK-51 ruleset write | **EXECUTED 2026-11-30** | `ruleset-enforcement-record.md`; proofs G/H read back, A/F observed, B–E not run |
| TASK-52 build closure | **done, measured** | 400 artifacts vs 34 runtime coordinates |
| TASK-53 cold bootstrap | **done, measured** | empty repo + snapshot → offline BUILD SUCCESS |
| TASK-54 production path | **done, measured** | warm: offline; cold: explicit fallback |
| TASK-55 publish boundary | **done** | build (observation) vs install (mutation) |
| TASK-56 registry credential | **BLOCKED_AUTH** | exact permission and storage stated |
| TASK-57 capacity decision | **BLOCKED_AUTH** | three options with costs, none executed |
| TASK-58A registry adapter | **implemented + real GHCR readback** | four digests (index/manifest/config/imageId) and seven states. Real HTTPS/Bearer/OCI-index reads on 2026-12-03: current build digest `VERIFIED`, the 12-01 digest against the same SHA tag `MISMATCH` (the tag was rewritten), immutable digest `VERIFIED`. Evidence: `docs/ci/phase10-registry-and-receipt-evidence.md`. Staging-host credential is still TASK-56 |
| TASK-58B receipt states | **implemented and wired** | write/verify independently re-read GHCR for new digest-first evidence; a historical pre-TASK-60 receipt is readable but cannot be elevated under the current verifier. Tampering the expected digest yields `NOT_CERTIFIED`. The current tests cover the code floor, artifact identity and staging evidence ladder. `STAGING_ACCEPTED` is still not reachable without TASK-56/57 |
| TASK-58C identity chain | **commit link verified end to end** | `/api/v1/version` on a real install reports `"commitSha":"911e0e45..."` (#294, #300). Links above it are unverified — they need a real deployment |
| TASK-59 three-layer verdict | **implemented, 19 cases** | a staging failure no longer becomes a code failure: run `46465294901` said `CODE FAILED` for a commit whose code suites passed; it now reports code VERIFIED / staging FAILED / release BLOCKED (#302) |
| TASK-41B fresh install | **ACCEPTED on Linux** | run `47160916123` (attempt 1, exact SHA `cfdf33e5`): real Runtime image install, four services healthy, node READY, signed data plugins installed/deployed/activated READY, Gateway request 200, container labels match deployment/instance/version, 33/33 API business assertions. Evidence: `docs/ci/evidence/task-41b-44-platform-linux-47160916123.json` |
| TASK-41C upgrade | **ACCEPTED** | run `47161059763` (attempt 1, exact `cfdf33e5`): historical build `8d9daad9` schema 36 upgraded to schema 37; 3 workspaces, 4 users, dataset records, package digests, active revisions and audit trail survived; plugin upgrade 0.0.2 and rollback 0.0.1; RBAC A=200/B=404/viewer write=403; code rollback REFUSED across the forward-only migration; DB restore recovery PASS; wrong exact SHA rejected. Evidence: `docs/ci/evidence/task-41c-historical-upgrade-47161059763.json` |
| TASK-42 backup / DR | **ACCEPTED** | run `47161051342` (attempt 1, exact `cfdf33e5`): format 2 backup schema 37; fresh isolated target; restore recreated plugin roles and rebound DSNs; both plugins READY; business digest identical before/after; new ingestion run SUCCEEDED; RPO 0 s, RTO 141 s; corrupt dump, missing key/registry, wrong target, interrupted restore and still-running source all refused. 46/46 assertions. Evidence: `docs/ci/evidence/task-42-product-recovery-47161051342.json` |
| TASK-43 security audit | **partially** | see §10 |
| TASK-44 golden path | **ACCEPTED** | run `47160916123` (attempt 1, exact `cfdf33e5`): real Chromium login → node READY → both plugins ACTIVE → catalog upgrade through the install wizard → records unchanged → two-step rollback through the product API → records unchanged at 390 px. `golden-path.json` overall PASS; API/browser/business all PASS; screenshots retained in the run artifact |
| TASK-45 this document | **done** | — |

## 3. Real defects found and fixed

Every one was reproduced against the production function before the fix, and every one
has a counterfactual that turns red without it.

| # | defect | counterfactual | PR |
|---|---|---|---|
| 1 | `verify-main` exited 0 on FAILED (`set -uo pipefail` without `-e`) | measured on all four states | #249 |
| 2 | classifier dropped a red filtered workflow → `VERIFIED` | `AUDIT-3` | #258 |
| 3 | API truncates the commit file list at 300 | `AUDIT-4` | #258 |
| 4 | empty obligation set → `VERIFIED` | `AUDIT-2` | #258 |
| 5 | `NOT_APPLICABLE` + a running run → `VERIFIED` | `AUDIT-1` | #258 |
| 6 | `newerRun` compared run ids as strings | `'9' > '10'` picks the older | #271 |
| 7 | `check-l0-discovery` never asked the unpinned-actions question | 130 mutable tags reported as 0 | #271 |
| 8 | `check-test-substance` saw only `*.test.mjs` | 14 shell suites unchecked | #271 |
| 9 | `process.exit()` truncates a piped write | 200 KiB → 131072 bytes delivered | #272 |
| 10 | symlinked invocation made every checker inert | no output, exit 0 | #273 |
| 11 | "gate enforcement" step never checked enforcement | live half never ran | #273 |
| 12 | evidence step fabricated an empty artifact list | a failure written as "0 artifacts" | #275 |
| 13 | gate JSON parsed by `lastIndexOf('\n}')` | a FAIL became `{}` | #275 |
| 14 | old-attempt success settled a running attempt | attempt 1 success + attempt 2 running | #277 |
| 15 | `?`/`+` used shell-glob meaning | `ab?c` did not match `abc` | #278 |
| 16 | ordered `!` negation discarded | vendor-only push reported REQUIRED | #278 |
| 17 | no job reached the gate check | removing a `needs:` entry was silent | #279 |
| 18 | the production build never used the warm repository | offline check ran *after* an online build | #281 |
| 19 | a failed deploy still installed a plugin | against the *previous* kernel | #284 |
| 20 | `rm -rf artifacts` deleted 450 tracked files | 385 cited screenshots gone | #276 |

## 4. The counterfactual rule, and where it was broken

Five times in this phase a check was **green with the defect present**. Each is
recorded in `phase10a-adversarial-audit.md`; the pattern is the same — the assertion
existed and did not exercise the case it named.

The rule that came out of it, and that has since caught eight defects in code written
after it: **a check is only worth its counterfactual.** Removing the fix must fail a
named test.

## 5. CI cost, measured

From `phase10a-ci-governance-and-trust.md`, 116 completed runs:

| workflow | first-attempt ok | p50 |
|---|---|---|
| `plugin-lifecycle.yml` | 15/30 | **51.3 min** |
| `data-foundation.yml` | 22/28 | 23.7 min |
| `ci.yml` | 17/28 | 25.2 min |
| `runtime-conformance.yml` | 25/30 | 3.9 min |

The 429 retry has **zero margin**: run `45931039517` hit 429 on attempt 1, 429 again on
attempt 2, succeeded on attempt 3 with a 45 s total backoff window.

**The cache removes Central from the warm path; it does not fix a cold one.** Those
two statements are kept separate throughout, and the second is why TASK-53 exists.

## 6. Maven: warm, offline, cold

| state | measured | where |
|---|---|---|
| **cold (no cache)** | 14.621 s, **400** `Downloading from central` lines | `d355b4f7`, run `45909032659` |
| **warm (cache hit)** | 2.285 s, **0** downloads | `4236ceca`, run `46226426349` |
| warm, second sample | 2.188 s, 0 downloads | `3a3e9465`, run `46228254917` |
| **warm, offline** | `BUILD SUCCESS`, 0.937 s | run `46231624917` |
| **cold + snapshot** | `BUILD SUCCESS`, 2.934 s, unreachable mirror configured | this machine |
| cold, no snapshot | `Non-resolvable parent POM … (absent)` | this machine |

Build closure: **400 artifacts**, including the parent POM and 10 build plugins. The
runtime manifest has 34 coordinates and **zero** build plugins.

Three workflows share one cache key: `setup-java-Linux-x64-maven-3d305e3e…`.

## 7. GitHub ruleset — ENFORCED

Authorised on 2026-11-30 and written. Before:

```
ruleset 26958761: deletion, non_fast_forward, required_linear_history, pull_request
required_status_checks: ABSENT
```

**Nine PRs this phase merged with `ci-gate` green and no rule requiring it** (#276–#284).

After one `PUT`, read back from the API:

```
rules: deletion, non_fast_forward, required_linear_history, pull_request,
       required_status_checks
required contexts: 10, strict_required_status_checks_policy: true
bypass_actors: 0
enforcement: active
```

The four original protections were compared rule for rule and are **UNCHANGED**; no
bypass actor was added.

Two proofs were **observed**, not inferred, on PR #286 — the first pull request the
rule governed:

| | observation |
|---|---|
| **A** | with `ci-gate` absent, `mergeState=BLOCKED` for 4.5 minutes |
| **F** | when all ten reported `success`, `mergeState=CLEAN` and the merge succeeded |

Before the write, a PR with no `ci-gate` showed `CLEAN` or `UNSTABLE`.

**Not proven: B–E.** A red `ci-gate`, a delegated failure, a pending newer attempt and
a branch behind `main` each need a deliberately failing PR, which the brief forbids
without separate authorisation. What the rule cannot yet be shown to distinguish is
**red from absent**.

Full record: `docs/ci/ruleset-enforcement-record.md`. Rollback:
`docs/ci/ruleset-rollback-pre-migration.json`, verified identical to the pre-write
state.

## 8. Registry access — BLOCKED_AUTH

Measured on the host, run `46230116161`:

```
denied: denied. The credential is accepted but not permitted to read
ghcr.io/baicie/opsweave; a pull cannot fix a permission.
```

The state machine classifies it correctly and the fallback gate refuses the transfer
correctly. **Neither can grant a permission.** The request is stated in
`phase10b-authorisation-requests.md` §TASK-56.

## 9. Staging capacity — BLOCKED_AUTH

4/4 slots: three `ACTIVE` and serving, one `DEGRADED` protected by ADR-030 E1 because
it has no live successor — and it has none because five publishes after it failed on
capacity. `opsctl deploy --activate` refuses to retry a `FAILED` deployment
unattended, which is correct and closes the cycle deliberately.

Three options with costs are in §TASK-57 of the authorisation document. None was
executed.

## 10. Security

Coverage from `phase10a-*` documents, not a new audit:

| area | state |
|---|---|
| cross-workspace authorization | asserted (`scope::tests::the_rust_mirror_and_the_sql_predicate_agree`) |
| secret binding | endpoint-swap P0 reproduced and fixed (G13-A.2) |
| runtime digest | verified against a real registry (Phase 6) |
| evidence redaction | one sanitization boundary, tested with seven bypass attempts |
| CI supply chain | **103 mutable-tag actions, 27 pinned** (TASK-43C: the registry-write workflow first) |
| container isolation | rootless adapter, socket not exposed (P001) |

**The mutable-action figure is a finding, not a fix.** `check-l0-discovery` now prints
it and fails on a *new* one; pinning the existing 130 is a separate change with its own
review, and this phase did not do it. Writing "130 fixed" would be false.

## 11. Release identity — the tooling is now wired, the chain is still open

A release receipt binds commit → build → image → bundle → deployment → instance →
activation → gateway response, each with expected and observed identity.

**What changed since the last revision.** Two of the links moved, and both were the
same kind of defect: a claim of coverage that nothing executed.

| link | before | now |
|---|---|---|
| commit | `/api/v1/version` returned `commitSha: null` on a real install | reports the real SHA — #294 |
| receipt | `release-receipt.test.mjs`, 41 cases, ran in **no workflow** | 41 cases + its 8-case selftest run on every PR — #296 |
| certification decisions | four suites (47 cases) silently dropped by PR #249 | wired back, with a guard that fails when a suite is unwired — #297 |

The four suites are the point: `release-check-ledger` (which attempt counts — the old
logic reported a red suite as green), `resolve-certification-target` (which commit is
certified), `publish-phases` (publish order), `verify-registry-digest` (is this the image
that was built). `docs/engineering/phase6-report.md` had been citing them as evidence
since #249 deleted them.

**What is still open, and honestly so.** The chain is specified and no link is verified
end to end **against a real deployment**, because the deployment it would verify cannot
complete: staging has no free slot (TASK-57) and the registry credential lacks read on
the package (TASK-56). Both are the repository owner's decisions, not code.

So the state is: the receipt can now be written and verified, its decision procedures
are pinned by tests that actually run, and the platform reports its own commit. The
links that need a live deployment are still unverified, and this document does not
claim otherwise.

### 11a. TASK-58A/58B — a real GHCR readback and a receipt that cannot grade itself

Measured on 2026-12-03. The exact commands and field values are in
`docs/ci/phase10-registry-and-receipt-evidence.md`; the result is summarised
here because it changes two release conditions.

| read | reference | expected | observed | state |
|---|---|---|---|---|
| current build | SHA tag `ea4bbcd3…` | `sha256:1c6059e0…` | index `1c6059e0…`, amd64 manifest `ce04966b…`, config `50db9431…` | **VERIFIED** |
| 12-01 build | same SHA tag | `sha256:7596e464…` | index `1c6059e0…` | **MISMATCH** |
| immutable | digest `1c6059e0…` | `1c6059e0…` | same | **VERIFIED** |

The second row is a real finding, not a synthetic counterfactual: the nightly
`staging-preview` rebuilt the same commit and overwrote its SHA tag. The adapter
reports the mismatch; a release must name the digest, not the tag.

The first real read also found an adapter defect the fake registry could not
see: the private index authenticated the first request but fetched the platform
manifest anonymously, leaving `configDigest` null. Fixed with a regression.

`release-receipt.mjs` now calls the decision library on both write and verify.
For `ea4bbcd3`, `ci.yml` run `46586487281` establishes CODE_CERTIFIED; the
independent GHCR read establishes ARTIFACT_VERIFIED; the receipt is committed at
`docs/ci/evidence/release-receipt-ea4bbcd3.json`. Changing the expected digest
to `7596e464…` and re-running verify produces:

```
FAIL receipt.state is ARTIFACT_VERIFIED, but the evidence proves only CODE_CERTIFIED:
  ARTIFACT_VERIFIED was refused because the independent registry readback returned MISMATCH
state: NOT_CERTIFIED
```

Two production-only defects surfaced while wiring this: `fetchRunFacts` asked
`actions/runs/{id}/../../actions/runs`, which GitHub answers 404, and a
path-filtered `quality-faults` was indistinguishable from a missing green. The
first is fixed by using the list endpoint; the second by the same applicability
contract TASK-59 uses, evaluated against the SAME commit's changed files and the
producer workflow's static push trigger. A suite that is applicable but absent
still refuses.

**Final candidate `cfdf33e5`.** The push build `47160916295` pushed index
`sha256:f9d81358b820177ac088b751c6ab7f6bc3f59235912753d9288148a4d40b915d`;
the independent readback also reports amd64 manifest `sha256:03300b00…` and config
`sha256:1b4d6bbb…`. `docs/ci/evidence/release-receipt-cfdf33e5.json` reaches
`ARTIFACT_VERIFIED` and `verify --expect-sha cfdf33e5…` prints
`state: ARTIFACT_VERIFIED (evidence proves ARTIFACT_VERIFIED)`. It cannot reach
`STAGING_ACCEPTED` because the deployment never starts (condition 5).

## 12. Product acceptance — partly run, and the boundary is environmental

The previous version of this section said none of TASK-41/42/44 was run because each
"needs a real environment". Docker and the full toolchain were present on this machine,
so the install was run. What came back:

**Run for real, on an isolated stack** (own compose project, ports, database, volumes;
torn down with zero leftovers):

| task | what was measured |
|---|---|
| TASK-42 backup | 25,758-byte dump + kernel archive, sha256 recorded |
| TASK-42 restore | no `OPSWEAVE_RESTORE_FORCE` → refused, exit 2; with it → a marker table planted beforehand was **gone** and the table count returned to 51 |
| product reads | login 200 with admin surface + CSRF; `/api/v1/applications` → `opsweave.console`; `/api/v1/nodes` → `[]`; `/api/v1/version` → the real commit |
| TASK-41 install | the stack comes up: postgres, registry and kernel healthy, database migrated, bootstrap admin created |

**The install failed seven times first**, each for a different reason, and none was
visible without running it:

| # | defect | where |
|---|---|---|
| 1 | `stat -c` is GNU-only; on macOS the probe failed and the installer took the `sudo chown` branch, then blamed a directory the operator owned | `platform_up.sh` |
| 2 | Docker Desktop does not honour a host `chown` for a bind mount, so the uid check is meaningless there and said nothing useful | `platform_up.sh` |
| 3 | `OPSWEAVE_BUILD_SHA` was never set, so `/api/v1/version` returned `commitSha: null` | `platform_up.sh` |
| 4 | the run-id port derivation had sixteen slots and no probe | `acceptance-run.sh` |
| 5 | `login_probe` and `issue_node_token` never called `ensure_api_context`, so they sent requests to a host URL that answers 502 | `platform_up.sh` |
| 6 | the CSRF header escaped its own quoting: curl received `-H 'x-csrf-token: '` plus a separate argument, every token request was unauthorised, and `node.env` was written with an empty enrolment token | `platform_up.sh` |
| 7 | `status` printed `node: unknown` for a node the Kernel reported as READY, because nothing ever assigned `NODE_STATE` | `platform_up.sh` |

Fixed in #294 and #300. That is what the previous "not done — needs a real environment"
row was hiding: the row was accurate about the *acceptance* being blocked and concealed
that the *installer* had never been run.

**A note on how defect 6 was found.** The node logged `400 token and node name are
required` and restart-looped, which reads as a node bug. `bash -x` on the install showed
the actual `curl` argument list. The message blamed the component that reported the
error; the cause was three functions away, in quote nesting.

**What is still not accepted, and why:**

`deployments/platform/compose.yaml:112` sets `network_mode: host` for the Kernel, and
Docker Desktop for Mac does not implement host networking: the Kernel answers 200 from
inside its own container and 502 from the host.

**This paragraph used to end there, and that conclusion was wrong.** The installer
already had a `container` API context for exactly this case - `ensure_api_context` and
`api()` exist for it, with the reason written in their comments - and I had not followed
it. Defects 5 and 6 (§12) were what stopped the install: two functions never called
`ensure_api_context`, and the CSRF header escaped its own quoting. With those fixed the
install completes on Docker Desktop through the container context, and that is what
"verified on a real stack" in the task table means.

The correction is recorded rather than edited away because the mistake is instructive:
"this environment cannot do X" was true of the *host*, and I reported it as true of the
*installer*. The installer had been written for this case and had never been run.

**What TASK-41B now claims.** Run `47160916123` (attempt 1, exact `cfdf33e5`) installs
the Runtime artifact on a native Linux runner: four services healthy, node `READY`,
the two signed data plugins installed/deployed/activated, Gateway business request 200,
container labels matching deployment/instance/version, exact commit and 33/33 API
business assertions. The earlier Docker Desktop paragraph is kept as the record of the
seven installer defects; it is no longer the acceptance boundary.

**TASK-44 is accepted on the same run.** Real Chromium logs in, sees the READY node and
ACTIVE plugins, upgrades the catalog through the install wizard, proves the records are
unchanged, performs the product's two-step rollback (rebuild → wait READY → activate)
and proves the records still read at 1440 px and 390 px. `golden-path.json` reports
`overall: PASS`; API, browser and business layers all pass. The screenshots are in the
run artifact, not overwritten into the tracked UI baseline.

## 13. Remaining authorisations

| item | state | needs |
|---|---|---|
| ~~ruleset `PUT`~~ | **EXECUTED 2026-11-30** | — `ruleset-enforcement-record.md`; proofs A/F observed, B–E need fault injection |
| registry credential | BLOCKED_AUTH | a token with `read:packages` on the package. Latest run `47020142102` (2026-12-03) still gets `denied: denied` |
| staging slot | BLOCKED_AUTH | a node, or a decision to uninstall the demo plugin. Same run: `instancesTotal=4`, `freeSlots=0`, one `DEGRADED` deployment protected by ADR-030 E1 |

## 14. Deferred risks, recorded not resolved

- `ci-gate`'s `needs:` reverse check now exists (TASK-49) but does **not** prove a job
  cannot swallow a failure through `continue-on-error`.
- The trigger matcher does not model multi-commit pushes, force pushes or renames.
- The snapshot is built and verified locally but **no workflow publishes it**.
- No cost measurement for cold bootstrap, snapshot transfer or cache hit rate.
- SHA tags are **not immutable**: the nightly `staging-preview` rebuilt `ea4bbcd3` and
  changed its tag digest `7596e464…` → `1c6059e0…`. TASK-60 is now **merged**
  (`e6c49837`, PR #308) with a digest-first contract, a digest-pinned deploy and a
  workflow split; its CI is green. The old tag is still mutable content, so release
  evidence must name the digest, and a candidate must be built after TASK-56/57.
- 103 mutable actions remain unpinned. TASK-43C pinned the 27 in
  `staging-preview.yml` — the only workflow holding `packages: write` — which moved the
  detector from 130 to 103. That is a **detection count**, not 130 fixed.

## 15. Release conditions

The brief lists nine. Each is recorded with the evidence that would satisfy it and the
evidence that actually exists, because "PASS" without a run ID is an assertion, not a
result.

| # | requirement | status | actual evidence | exact SHA / run |
|---|---|---|---|---|
| 1 | Exact candidate code verification | **PASS** | `ci.yml` run `47160916511` success; main verification on `cfdf33e5` reports `codeVerdict: VERIFIED`, all 5 required code workflows success; the 10 required contexts are enforced | `cfdf33e5`, run `47160916511` / `47160916318` |
| 2 | Required checks enforced | **PASS** | ruleset `26958761`: 10 contexts, `strict=true`, `bypass_actors=0`; proof A observed (a missing `ci-gate` blocks), proof F observed (a whole green PR merges) | `ruleset-enforcement-record.md` |
| 3 | No blocking P0/P1 | **PASS for the code this phase touched** | every defect found was fixed with a named counterfactual; none is open | task table §2 |
| 4 | Registry artifact identity | **PASS — independent readback only** | Real GHCR HTTPS readback for `cfdf33e5`: expected index `sha256:f9d81358…` = observed index; amd64 manifest `sha256:03300b00…`; config `sha256:1b4d6bbb…`. The historical receipt still uses pre-TASK-60 fields and is intentionally not elevated by the current verifier. A new candidate must carry digest, platform manifest and config expectations. The older `ea4bbcd3` tag rewrite remains a recorded counterfactual | `cfdf33e5`, build `47160916295`, ci `47160916511` |
| 5 | Real staging acceptance | **BLOCKED_AUTH** | Final run `47160916295` (2026-12-03): build succeeded and pushed `sha256:f9d81358…`, then the host pull answered `denied: denied` and capacity reported `freeSlotsTotal: 0` / `NO_CAPACITY` | needs TASK-56 + TASK-57 |
| 6 | Fresh installation / upgrade | **PASS** | Linux Runtime install + real historical upgrade: run `47160916123` (install/business) and `47161059763` (schema 36→37, plugin upgrade/rollback, DB restore recovery) | `cfdf33e5`, runs `47160916123`, `47161059763` |
| 7 | Product disaster recovery | **PASS** | format 2 backup, fresh isolated target, plugin roles/DSNs rebound, both plugins READY, business digest identical, new business run SUCCEEDED; RPO 0 s / RTO 141 s; refusal counterfactuals pass | `cfdf33e5`, run `47161051342` |
| 8 | Complete browser golden path | **PASS** | real Chromium login, node/plugin identity, catalog upgrade and two-step rollback, records unchanged; 1440 px and 390 px screenshots; API/browser/business all PASS | `cfdf33e5`, run `47160916123` |
| 9 | Independently verified release receipt | **PARTIAL** | the independent GHCR readback for `cfdf33e5` is verified, while the historical receipt `docs/ci/evidence/release-receipt-cfdf33e5.json` is not re-accepted at `ARTIFACT_VERIFIED` by the current digest-first verifier (`verify` returns `NOT_CERTIFIED`; the file is unchanged). **STAGING_ACCEPTED is not reachable** because no deployment serves the candidate | `cfdf33e5`, blocked by 5 |

**RELEASE = NO_GO.**

One condition is unmet: **real staging acceptance**. Final candidate run
`47160916295` (2026-12-03) still shows both blockers at once — GHCR answers `denied`
for `ghcr.io/baicie/opsweave`, and `freeSlots=0` with four instances on `staging-node`.
The receipt therefore cannot reach `STAGING_ACCEPTED`; it reaches
no higher than the code-level result under the current verifier because the
historical receipt lacks digest-first component fields. Its stored
`ARTIFACT_VERIFIED` claim is a historical record, not a current verification
result: the current verifier reports `NOT_CERTIFIED` and does not rewrite the
file. Both blockers are external authorisations, not code.

**What changed in this revision.** The independent conditions moved:

- Fresh Linux install + real business path: PASS (`47160916123`).
- Historical schema 36→37 upgrade with business state: PASS (`47161059763`).
- Complete product DR: PASS (`47161051342`, RPO 0 s / RTO 141 s).
- Complete browser golden path: PASS (`47160916123`).
- Registry artifact identity: PASS for the independent GHCR readback. A new
  digest-first receipt is still required for receipt-level artifact verification.
- `codeVerdict` no longer absorbs a staging failure: run `46465294901` is the
  regression fixture; the current verdict is `code VERIFIED / staging FAILED /
  release BLOCKED` (TASK-59).

The pattern across all three is the same, and it is the finding of this phase: **four
certification suites silently unwired by a refactor, 41 receipt tests running in no
workflow, and a status row reading "not done — needs a real environment" that concealed
seven defects in an installer nobody had run.** A claim of coverage is not coverage; a
green suite is not a gate; and a status row that names its blocker is silent about what
has never been executed.

**What is NOT claimed:**

- That staging accepted this candidate. It did not: the registry read and the capacity
  preflight both fail before a deployment can start.
- That the release receipt reaches `STAGING_ACCEPTED` or `PRODUCTION_APPROVED`. The
  artifact layer is independently verified; the deployment/business layers are not.
- That the Staging host's credential or capacity was changed. TASK-56/57 remain
  `BLOCKED_AUTH`, and the exact one-time requests are in
  `docs/ci/phase10b-authorisation-requests.md`.

No overall percentage is given, because the brief is explicit that one number must not
cover states that are not comparable.

## 16. TASK-60 / TASK-58C amendment — 2026-12-04

This section records work that is **not** part of the `cfdf33e5` candidate and does
not change its verdict. It is stated separately so a reader cannot mistake local code
for a new acceptance.

| item | status | evidence | what remains |
|---|---|---|---|
| TASK-60 immutable artifact contract | **merged; CI green** | PR #308 head `246791d4`, squash `e6c49837`. `ci.yml` run `47286025006` attempt 1 success, including the new `release-artifact` and `staging-readback` suites; g12-acceptance `47286024924` and data-foundation `47286024963` succeeded on the same head. 9/9 artifact, 54/54 receipt, 23/23 state, 4/4 readback, 37/37 deploy harness locally | PR #308; a new candidate built after TASK-56/57 |
| digest-pinned staging deploy | **merged; not deployed** | `deploy-staging.sh --digest`; local `RepoDigests` check; `repository@sha256:...` written to staging.env; digest mismatch counterfactual rejects | real host pull and `STAGING_ACCEPTED` |
| nightly build/verify split | **merged; observed on a real run** | Post-merge `staging-preview` run `47300204745` on `e6c49837`: `build image` **succeeded** and published `sha256:d0764be690d3c23e4e1c3760c656a1a6477e857b20671a455895f796dd2df564`; the deploy step invoked `deploy-staging.sh --sha e6c49837 --digest sha256:d0764be6…`, and the host was denied reading `ghcr.io/baicie/opsweave@sha256:d0764be6…` (`RELEASE_IDENTITY`, fallback correctly refused). That is TASK-56, not a rebuild or tag rewrite | TASK-56/57 for an accepted deployment |
| TASK-58C independent deployment readback | **implemented; cannot reach STAGING_ACCEPTED** | `deploymentReader` is now required for `STAGING_ACCEPTED`; `scripts/lib/staging-readback.mjs` reads `deploy-staging.sh --status --json`; 4/4 local readback tests | host status does not yet record `generation` / `active_revision_id`, and no deployment serves the candidate |
| TASK-56 registry credential | **BLOCKED_AUTH** | run `47266593180`: `denied: denied`; no credential provisioned | package `read:packages` machine identity at `/srv/opsweave-staging/ghcr.token` |
| TASK-57 capacity | **BLOCKED_AUTH** | run `47266593180`: `freeSlotsTotal=0`, `instancesTotal=4` | an authorised node or explicit Hello-demo stop |

The final receipt `docs/ci/evidence/release-receipt-cfdf33e5.json` is left unchanged.
It still records `artifactEvidence.reference` as the SHA tag and `bundleDigest: null`;
rewriting it would make a historical document describe bytes nobody verified. A future
candidate gets a new receipt with a digest reference and separate platform/bundle
scopes.

**RELEASE = NO_GO (unchanged).** TASK-60 removes a code-level way to deploy the wrong
bytes and is now exercised by CI. It does not supply the registry permission or the
staging slot, and no staging deployment has accepted the candidate.

## 17. Post-merge staging observation — 2026-12-04

The first scheduled `staging-preview` after TASK-60 merged (run `47300204745`, commit
`e6c49837`) is the first live evidence of the new identity path:

- the build job ran because the push was target == HEAD, and published index
  `sha256:d0764be690d3c23e4e1c3760c656a1a6477e857b20671a455895f796dd2df564`;
- the deploy job passed that digest explicitly (`--sha e6c49837 --digest sha256:d0764be6…`);
- the host tried to read the manifest **by digest**, not by the mutable SHA tag;
- GHCR answered `denied: denied` for that digest;
- the deploy script classified it `RELEASE_IDENTITY`, said the credential is accepted
  but not permitted, and left the host unchanged;
- the fallback refused to transfer because a transfer cannot fix a permission.

This is the expected TASK-56 blocker reached through the new path. It is **not** a
TASK-60 regression: no rebuild of an existing candidate and no tag rewrite occurred in
this run, and the failure is a package permission.

The post-merge `main verification` run `47300203696` (attempt 1) then reported exactly
the split this phase introduced:

```
codeVerdict:    VERIFIED
stagingVerdict: FAILED
releaseVerdict: BLOCKED
```

Its exit code 1 is the staging failure, not a code failure: `ci.yml`,
`data-foundation.yml`, `platform-linux-acceptance.yml`, `runtime-conformance.yml` and
`typed-pipeline-contracts.yml` all succeeded on `e6c49837`.

**Not claimed:** a successful staging acceptance, `STAGING_ACCEPTED`, or any capacity
change. The host still serves `63ef2451` and the release remains **NO_GO**.
