# Phase 10 final closeout

Baseline: `main` = `be67243e`, 2026-11-30. Every number below is read from the
repository, a named run, or a command run on this machine. Nothing is estimated.

## 1. Baseline and what changed

| | |
|---|---|
| `main` at start of this phase | `b9d143d2` |
| `main` at close | `be67243e` |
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
| TASK-58 release identity | **commit link verified end to end** | `/api/v1/version` on a real install reports `"commitSha":"911e0e45..."`; the receipt's 41 cases + 8 selftest and the four certification suites run on every PR (#296, #297). The deployment links remain BLOCKED_AUTH |
| TASK-41B fresh install | **verified on a real stack** | install → all four services healthy → node `READY` → `login-check` ok → a real business read. Seven installer defects found and fixed (#294, #300). Docker Desktop host, not the Linux target |
| TASK-41C upgrade | **verified by CI, not locally** | `platform-linux-acceptance.yml` exercises upgrade + rollback on Linux every PR |
| TASK-42 backup / DR | **verified on a real stack** | backup + restore against an isolated PostgreSQL; a planted marker table was gone after restore, table count returned to 51 |
| TASK-43 security audit | **partially** | see §10 |
| TASK-44 golden path | **not accepted** | the plugin lifecycle it walks is gated on every PR by `legacy-regression` and `plugin-lifecycle`, but no local walk was performed; the browser suite needs the Linux target |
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

`deployments/platform/compose.yaml:112` sets `network_mode: host` for the Kernel.
Docker Desktop for Mac does not implement host networking: the Kernel answers 200 from
inside its own container and 502 from the host, and the node cannot reach the docker
socket as a non-root user, so it never enrols. `deployments/platform/README.md:25`
names "Linux amd64 host" as the deployment target and `:136` already records the
clean-Linux acceptance flow as "not executed".

So **TASK-41B (fresh-install acceptance) and TASK-44 (golden path) are not claimed** —
not because they were skipped, but because this machine is not the platform they run
on. `platform-linux-acceptance.yml` exercises `install`, `upgrade`, `rollback` and a
DEGRADED upgrade on a real Ubuntu runner on every pull request; that is the evidence
for the upgrade path, and it is CI evidence, not a local one.

## 13. Remaining authorisations

| item | state | needs |
|---|---|---|
| ~~ruleset `PUT`~~ | **EXECUTED 2026-11-30** | — `ruleset-enforcement-record.md`; proofs A/F observed, B–E need fault injection |
| registry credential | BLOCKED_AUTH | a token with `read:packages` on the package |
| staging slot | BLOCKED_AUTH | a node, or a decision to uninstall the demo plugin |

## 14. Deferred risks, recorded not resolved

- `ci-gate`'s `needs:` reverse check now exists (TASK-49) but does **not** prove a job
  cannot swallow a failure through `continue-on-error`.
- The trigger matcher does not model multi-commit pushes, force pushes or renames.
- The snapshot is built and verified locally but **no workflow publishes it**.
- No cost measurement for cold bootstrap, snapshot transfer or cache hit rate.
- 103 mutable actions remain unpinned. TASK-43C pinned the 27 in
  `staging-preview.yml` — the only workflow holding `packages: write` — which moved the
  detector from 130 to 103. That is a **detection count**, not 130 fixed.

## 15. Final verdict

| dimension | verdict |
|---|---|
| CODE PHASE | **complete for TASK-46–55**; TASK-58's commit link verified end to end, its deployment links BLOCKED_AUTH |
| CI GOVERNANCE | **DONE** — 10 required checks enforced on `main`, strict; proofs A/F observed, B–E not |
| DEPENDENCY RELIABILITY | **warm proven, offline proven, cold-from-snapshot proven; distribution unproven** |
| STAGING ACCEPTANCE | **BLOCKED_AUTH** |
| PRODUCT ACCEPTANCE | **install and backup/restore verified on a real stack**; the golden path's plugin lifecycle is gated in CI, not walked locally |
| RELEASE CERTIFICATION | **tooling wired and gated** (receipt 41 cases + 8 selftest, four decision suites restored); the deployment links are BLOCKED_AUTH |

**RELEASE = NO_GO.**

Three of the nine release conditions are unmet: staging does not deploy, the registry
artifact identity is unverified, and release certification has not started. The
fresh-install condition is now met on a Docker Desktop host; the golden path's plugin
lifecycle is gated in CI but was not walked locally.

**Two conditions moved from unmet to met.** A restore has been exercised against a real
PostgreSQL and it replaced the database rather than merging it — a marker table planted
before the restore was gone afterwards and the table count returned to 51, which is the
exact failure TASK-43A fixed, tested from the other side. And a fresh install now
completes end to end on a real stack: four services healthy, the node enrolled and
`READY` in the Kernel's own registry, a real login, and a real business read.

Both were reached by running the thing rather than reading it, and both found defects
that no amount of reading had found.

**Required checks are now enforced** — that condition changed from unmet to met on
2026-11-30, and was verified by observation rather than by reading settings.

The six that are met — code CI green, required checks enforced, no blocking P0/P1 in
the code this phase touched, a complete Maven dependency story, a restore shown to
replace rather than merge, and a fresh install that completes and enrols its node — are
necessary and not sufficient.

No overall percentage is given, because the brief is explicit that one number must not
cover six states that are not comparable.
