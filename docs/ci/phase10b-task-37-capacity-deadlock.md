# TASK-37: the capacity deadlock, measured

Baseline `main` = `4236ceca`, measured 2026-11-29 from run **`46226426372`** — the
push run for that commit. Every number below is read from that run's
`staging-deploy` artifact (`capacity.json`, 2 790 bytes), not inferred.

This document exists because the previous three attempts at this task each named a
different cause, and two of them were wrong. It separates what was **measured** from
what is **inferred**, in columns, because that distinction is what went wrong before.

## What the node actually holds

`capacity.json` carries 13 occupant rows. Four of them hold the node's four slots:

| # | deployment | status | `active` | replicas | activated |
|---|---|---|---|---|---|
| 1 | `dev.opsweave.hello@0.0.1` | `ACTIVE` | true | 1 | 2026-10-30T09:39:10Z |
| 2 | `opsweave.data-catalog@0.0.2` | `ACTIVE` | true | 1 | 2026-10-28T15:03:14Z |
| 3 | `opsweave.data-integration@0.0.2` | `ACTIVE` | true | 1 | 2026-10-28T15:20:17Z |
| 4 | `opsweave.data-catalog@0.0.3590` | `DEGRADED` | **false** | 2 | — |

The node reports `instancesTotal: 4`, `instancesReady: 3`, `freeSlots: 0`,
`verdict: NO_CAPACITY`, `reason: INSTANCE_CAPACITY_EXCEEDED`.

Three of the four are `ACTIVE` and serving. **They are not garbage.** The fourth is
the `DEGRADED` residue this task has been about since ADR-030.

## The reclaim verdict, and what it actually means

The Kernel's own answer, from the same artifact:

```json
{"slots_freed": 0, "candidates": [],
 "detail": "1 candidate(s) examined and none released — opsweave.data-catalog@0.0.3590: NO_SUCCeSSOR",
 "protected": [{"deployment": "opsweave.data-catalog@0.0.3590", "code": "NO_SUCCeSSOR"}]}
```

`NO_SUCCeSSOR` implements ADR-030 **E1**. Both the ADR and the test that guards the
rule explain E1 as *"a plugin's only version"* — `placement_preflight.rs` names
`hello@0.0.1` and `data-integration@0.0.2` as the examples.

**That explanation does not fit the row it fired on.** `data-catalog` has **nine**
deployment rows — the most history of any plugin on this host. The rule is right; the
sentence describing it is about a different deployment.

What E1 actually asks is narrower: *is there a newer deployment of this plugin that
is still alive?* From `reclaim_facts`:

```sql
newer.status IN ('PENDING','PREPARING','READY','ACTIVE','DEGRADED')
```

`FAILED` is deliberately excluded, and that exclusion is correct: a deployment that
failed to place is not a replacement for the one it supersedes. Counting it would
let the platform reclaim the only version of a plugin on the strength of an attempt
that never ran.

## Why there is no live successor (measured)

Every `data-catalog` deployment in `created_at` order:

| version | status | created |
|---|---|---|
| `0.0.2` | **ACTIVE** | 2026-10-28T11:08:04Z |
| `0.0.3` | FAILED | 2026-11-16T10:42:54Z |
| **`0.0.3590`** | **DEGRADED** | 2026-11-16T14:22:52Z |
| `0.0.17455` | FAILED | 2026-11-17T04:21:36Z |
| `0.0.15749` | FAILED | 2026-11-20T08:33:42Z |
| `0.0.24497` | FAILED | 2026-11-20T09:15:15Z |
| `0.0.19142` | FAILED | 2026-11-20T09:41:42Z |
| `0.0.48829` | FAILED | 2026-11-20T15:26:41Z |
| `0.0.65450` | FAILED | 2026-11-21T06:51:23Z |

Five attempts after `0.0.3590`, **all five refused for capacity**. Their `status_reason`
is identical and self-explanatory:

```
never placed after <N>s: 0/1 replicas, and the last placement attempt was refused;
re-deploy to try again; ... [INSTANCE_CAPACITY_EXCEEDED] ... 4 instances already
scheduled on this node against a per-node limit of 4
```

**Nothing new has been created for this plugin since 2026-11-21T06:51:23Z** — eight
days before this baseline.

## The deadlock, stated exactly

```
publish a data-catalog successor  →  needs a free slot
free a slot                       →  needs a live successor (E1)
a live successor                  →  needs a publish that placed
```

The cycle is closed. It is not a defect in `reclaim_eligibility`: every clause of
ADR-030 is doing the job it was written for, and loosening any of them would reclaim
something that is serving or is a rollback target. It is also **deliberately not
self-healing** — `opsctl deploy --activate` refuses to retry a `FAILED` deployment
unattended (`main.rs:781`), which is the right call and is why the cycle has to be
broken by an operator rather than by a loop.

## The workflow layer, corrected by measurement

An earlier draft of this section said the publish step had "never executed". **That
was wrong**, and the way it was wrong is worth keeping: the first measurement used
`gh api .../runs?workflow_id=staging-preview.yml`, which does not filter by workflow
and returned every run in the repository. Recounting against the real workflow id
(`399223254`) gives a different picture, and this section supersedes the draft.

`Publish the data plugin bundles` across the last 30 `staging-preview` runs:

| conclusion | runs | when |
|---|---|---|
| `failure` | **9** | 2026-11-26T15:20 → 2026-11-26T23:19 |
| `skipped` | **20** | 2026-11-27T12:35 → 2026-11-29T04:51 |
| absent (run cancelled early) | 1 | — |

So the publish DID run — nine times — and every one of them failed. What stopped it
was not the same thing that stops it now.

### What the nine 11-26 failures actually were

From the job log of `45910239668`:

```
opsweave.data-catalog@0.0.65450 already installed; re-checking its deployment
Error: opsweave.data-catalog@0.0.65450 is FAILED with no READY replica;
       a publish will not retry it unattended
```

All nine runs fail the same way. Each log also contains
`INSTANCE_CAPACITY_EXCEEDED`, but that string comes from the `Collect deployment
capacity` diagnostic step that runs **after** the publish, not from the publish
itself — in `45910239668` the `RefuseFailed` error is at log line 474 and the
capacity JSON starts at 540. Classifying the two together would repeat the mistake
this phase keeps making: reading a later diagnostic as the cause.

That message is `apps/opsctl/src/main.rs:781` — the `RefuseFailed` arm of
`next_step`, reached only under `--activate`:

> `/// Failed with no READY replica. A retry is allowed but the caller has to ask`
> `/// for it - an unattended publish that loops on a permanent failure hides it.`

**This is a deliberate refusal, already merged, and it is correct.** The publish tried
to activate `0.0.65450`, found it `FAILED` with no READY replica, and stopped instead
of looping. The capacity deadlock was *detected* on 2026-11-26, not overlooked.

On those runs step 9 (`Hand the image over SSH`) was `skipped` — the deploy step had
succeeded, so the fallback's `if: steps.deploy.outcome == 'failure'` did not match, and
the publish ran normally and failed on its own terms.

### What changed on 11-27

`45999793408` is a `schedule` run at 2026-11-27T12:34 on the same commit `63ef2451`.
GitHub schedule runs use the workflow file from the default branch, so this one
executed the newer `staging-preview.yml` — the one where the fallback gate exists and
a failed host deploy exits non-zero. From that run onward step 9 is `failure`, and
every step after it — the two setups, the install, and the publish — is `skipped`.

**The deploy had been failing before 11-27 too; what changed is that the workflow
finally said so in a way that stopped the chain.** The visible cause moved from
"publish refused a FAILED deployment" to "publish never ran" — a strictly worse
diagnosis, because the second one is invisible.

### The cycle, stated with the corrected facts

```
a publish can only place on a free slot
a slot only frees when E1 has a live successor
a live successor needs a publish that placed
```

`opsctl deploy --activate` refuses to retry a `FAILED` deployment unattended, so this
cycle is **deliberately not self-healing**. That is ADR-030 D5's posture at one layer
down: the platform will not loop on a permanent failure and call it progress.

There IS a recovery path, and it is `create_deployment_inner`'s redeploy branch
(`deployments.rs:365-375`): a plain `deploy` of the same version moves a `FAILED` or
`DEGRADED` row back to `PENDING` with `generation + 1`. It is reachable through
`opsctl deploy` without `--activate`. It still needs a free slot to place.

## The fix in this branch

Four steps in the `deploy` job now carry `always() &&`:

```
Run pnpm/action-setup@v4
Run actions/setup-node@v4
Install workspace dependencies for the plugin web bundles
Publish the data plugin bundles
```

`inputs.verify_only != true` is kept on all four: a certification run must not mutate
the host it is certifying.

The justification is a dependency claim, and it is checkable: **none of these steps
reads anything the image transfer produces.** The publish builds the plugin images on
the host, pushes them to the host's own registry (`127.0.0.1:15001`) and talks to the
kernel already running there. A failed *kernel* deploy does not make the data plugins
unbuildable.

`tests/ci/check-publish-after-failure.mjs` enforces it, wired into `ci-governance` as
both `--selftest` and against the real workflow. Its counterfactual is the measured
defect: restoring the bare `inputs.verify_only != true` condition turns it red, and
deleting the publish step is an error rather than a silent pass.

**What the fix does not do — and this is the part the first draft overstated.** It does
not unlock the cycle. On a full node the publish now runs and fails, and its failure
will most likely be `RefuseFailed` again (the version is `FAILED`) or
`INSTANCE_CAPACITY_EXCEEDED`. What it buys is that the attempt happens and the reason
is printed, instead of a `skipped` step with no annotation. The cycle still needs a
free slot and an operator.

## Verified on the real host

Run **`46230116161`** on `c78baa08` — the first `staging-preview` run after this fix
merged. The deploy job's steps, before and after:

| # | step | run `46226426372` (before) | run `46230116161` (after) |
|---|---|---|---|
| 8 | `Deploy the release and verify health` | success | success |
| 9 | `Hand the image over SSH ...` | failure | failure |
| 10 | `Run pnpm/action-setup@v4` | **skipped** | **success** |
| 11 | `Run actions/setup-node@v4` | **skipped** | **success** |
| 12 | `Install workspace dependencies ...` | **skipped** | **success** |
| 13 | `Publish the data plugin bundles` | **skipped** | **failure — it ran** |

Step 13's failure is the one predicted, from the job log:

```
opsweave.data-catalog@0.0.65450 already installed; re-checking its deployment
Error: opsweave.data-catalog@0.0.65450 is FAILED with no READY replica;
       a publish will not retry it unattended
```

Capacity is unchanged in the same run's artifact: `CAPACITY_BLOCKED`, `freeSlots: 0`,
`instancesTotal: 4`, `instancesReady: 3`, `reclaim.protected: [{data-catalog@0.0.3590,
NO_SUCCeSSOR}]`.

**So the fix does exactly what it claimed and nothing more**: the step that was
invisible now runs and states its reason. The deadlock is intact, which is correct —
it is not this fix's job to break it.

## What this document does not claim

- **It does not claim a reclaim is possible.** With the facts above, no occupant of
  this node is reclaimable under ADR-030, and none should be.
- **It does not claim `always()` on the publish step fixes staging.** It does not: on a
  full node the publish now runs and fails — most likely `RefuseFailed`, since the
  version is `FAILED`, or `INSTANCE_CAPACITY_EXCEEDED` if it gets that far. What it
  fixes is that the attempt happens and prints a reason, instead of a `skipped` step
  with no annotation. An earlier draft called this step "never executed"; that was a
  bad measurement (an unfiltered `workflow_id` in the runs API), and the correction is
  in the section above rather than quietly dropped.
- **It does not propose raising `max_instances_per_node`.** The brief forbids it, and
  at 4 slots for 3 serving plugins plus one residue the limit is not the problem.
- **It does not claim the `DEGRADED` row's container state has been read.** E8 depends
  on `container_id`, which is a staging-database fact this session has no channel to
  read (`~/.ssh/config` has no `opsweave-staging` alias; the CI runner reaches the host
  through repository secrets). Whether E8 would also block the row is **unknown**, and
  is recorded here rather than guessed.

## What would move this

In dependency order. None of the first three is a code change in this repository.

1. **A registry credential that can read `ghcr.io/baicie/opsweave`.** This is the
   `BLOCKED_AUTH` item from `phase10b-fallback-gating.md`. Without it every staging run
   stops at `RELEASE_IDENTITY`, and the publish never proves whether it can place.
2. **One free slot, or a decision about which of the three `ACTIVE` plugins leaves it.**
   That is a product decision about the staging topology, not a reclamation: the four
   rows are either serving or are the residue E1 protects.
3. **A deliberate operator deploy of a new data-catalog version** once a slot exists.
   `opsctl deploy --activate` will refuse while the version is `FAILED`
   (`main.rs:781`); a plain `deploy` of the same version moves the row back to
   `PENDING` (`deployments.rs:369`, `generation + 1`) and is the recovery path. This is
   the only way the successor E1 needs can be created, and nothing does it
   automatically by design.
4. **The workflow change in this branch** (done), which stops the publish step being
   skipped when the transport gate refuses, so that (3)'s prerequisites are at least
   attempted and their failures are visible.

Only (4) is a change to this repository, and it is made. The rest is why TASK-37
remains `BLOCKED_AUTH` even after it.
