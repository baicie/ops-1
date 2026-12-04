# TASK-51/56/57: the three authorisations this repository cannot grant itself

Baseline `main` = `be67243e`, 2026-11-30. Everything below was read from the live
GitHub API or measured on this machine. Nothing had been written when this was first
drafted; the one exception since then is TASK-51, whose write was authorised and made
later the same day and is recorded in its own section.

This document exists because three release blockers were **not code defects**. The code
side of each is finished. One of the three — the ruleset write — has since been
authorised and executed; the other two remain open and are stated here as specific,
reviewable requests rather than categories.

---

# TASK-51 — the ruleset write — **EXECUTED 2026-11-30**

> **This section is a record, not a pending request.** The authorisation was given and
> the single `PUT` was made on 2026-11-30. Readback: five rules, 10 contexts,
> `strict=true`, `bypass_actors=0`; the four original protections compared
> rule-for-rule and unchanged. Proofs **A** (a missing `ci-gate` blocks the merge) and
> **F** (a whole green PR merges) were then observed on PR #286. Proofs **B–E** were
> **not** run — each needs a deliberately red PR, which the brief forbids.
>
> Full record: `docs/ci/ruleset-enforcement-record.md`.
> The text below is kept as written before the write, so the request and its outcome
> can be compared. Where it says "will be verified by", read "was verified by" for
> A, F, G and H only.

## What was true before the write (read live, 2026-11-30)

```
$ gh api repos/baicie/ops-1/rulesets
  id=26958761 name=main-protection enforcement=active

$ gh api repos/baicie/ops-1/rulesets/26958761 --jq '.rules[].type'
  deletion
  non_fast_forward
  required_linear_history
  pull_request

$ gh api repos/baicie/ops-1/rulesets/26958761 --jq '.bypass_actors | length'
  0

$ gh api repos/baicie/ops-1/branches/main/protection
  404 Branch not protected
```

**`required_status_checks` is absent.** `ci-gate` computes a real verdict on every pull
request and nothing consults it. The other four protections are enforced; the gate is
not one of them.

## The isolation this has been tested under

Nine pull requests in this phase merged with `ci-gate` green and no rule requiring it:

```
#276 #277 #278 #279 #280 #281 #282 #283 #284
```

Each was merged by a human after reading the checks. The ruleset would have made that
reading unnecessary; it would not have changed any of the nine outcomes.

## The exact change requested

One `PUT` to `repos/baicie/ops-1/rulesets/26958761`, replacing the `rules` array with
the committed `docs/ci/ruleset-candidate-ten.json`:

| property | before | after |
|---|---|---|
| `deletion` | present | **present** |
| `non_fast_forward` | present | **present** |
| `required_linear_history` | present | **present** |
| `pull_request` | present | **present** |
| `required_status_checks` | **absent** | **added, 10 contexts, strict** |
| `bypass_actors` | 0 | **0** |
| `enforcement` | active | active |

The ten contexts:

```
contracts            linux-runtime        platform-image-build   platform-only
quality-faults       rust                 spec-coverage          web
web-unit             ci-gate
```

`strict_required_status_checks_policy: true` — a branch behind `main` cannot merge.

Every context has a producer, checked against the live workflows:
`check-required-contexts.mjs` reports **0 problems across 10 contexts**.

## Why `PUT` and not `PATCH`

`PUT /rulesets/{id}` replaces the **whole** rules array. A payload carrying only
`required_status_checks` would silently delete the other four protections. That is why
the candidate file is the complete array, and why
`check-ruleset-payload.mjs` fails a payload that drops one:

```
ruleset payloads: 0 error(s) across 5 file(s)
```

## The readback this will be verified by

Nothing here may be accepted on an API 200. The four proofs the brief requires, in the
order they can be run:

| # | proof | how |
|---|---|---|
| A | a missing `ci-gate` blocks a merge | a test PR whose `ci-gate` never reports: the merge button must not activate |
| B | a FAILED `ci-gate` blocks a merge | the same PR with a red gate |
| C | a delegated suite failure becomes a gate failure | a red `data-foundation` and a green gate must be impossible |
| D | a newer attempt pending blocks a merge | re-run a suite; the merge must wait (TASK-47's contract, now enforced by GitHub) |
| E | a branch behind `main` is refused | `strict` policy |
| F | a test PR that is whole and green **can** merge | the negative control — without it A–E prove nothing |
| G | the four original protections are unchanged | `gh api` readback, rule for rule |
| H | no bypass actor was added | `gh api` readback, count 0 |

A–F each need a **deliberately failing PR**, which is why they are listed as an
authorisation request and not performed: merging failing product code to test the gate
is explicitly forbidden.

## The rollback

`docs/ci/ruleset-rollback-pre-migration.json` — the current four rules, byte-identical
to the live state:

```
ruleset preflight: 22 ok, 0 failed, 0 not evaluated
  ok   the rollback payload carries all four protections
  ok   the rollback payload matches the LIVE state, rule for rule
```

Restoring it is one `PUT` with that file.

## What authorisation would look like

A reply naming the specific action is enough — this is a repository setting change, not
a code change:

> "Authorised: PUT ruleset 26958761 with docs/ci/ruleset-candidate-ten.json"

The write happens once, followed immediately by the A–H readback above.

---

# TASK-56 — the registry credential

## Update 2026-12-04 — run `47266593180`

The nightly still fails on both blockers at once. Read from the run's
`staging-deploy` artifact:

```
ghcr.io/baicie/opsweave: denied: denied
freeSlotsTotal=0  instancesTotal=4
```

No credential was provisioned, no capacity was changed, and no deployment was
attempted. The state remains **BLOCKED_AUTH**.

## What is true right now

Measured on the staging host, run `46230116161`:

```
ERROR cannot obtain ghcr.io/baicie/opsweave:4236ceca...:
  denied: denied. The credential is accepted but not permitted to read
  ghcr.io/baicie/opsweave; a pull cannot fix a permission.
  Nothing on this host was changed.
host failure phase: RELEASE_IDENTITY (fallback allowed: false)
```

The credential on the host is **accepted** — provenance is not the problem. It is **not
permitted to read the package**.

The registry state machine (`scripts/lib/registry-auth.sh`, TASK-36A) already classifies
this as `ACCESS_DENIED` and the fallback gate (TASK-36B) already refuses to transfer
an image whose identity cannot be established. **Both work.** Neither can make the
credential permitted.

## Why no amount of further code changes this

TASK-36A's classification was verified against the real host. The remaining failure is
a permission on a GitHub package, and it is only changable in GitHub's package
settings or by issuing a token with `read:packages` for that package.

**Repeatedly refining the classification would hide the missing permission behind
better wording.** That is what this document exists to stop.

## The exact request

| item | value |
|---|---|
| registry | `ghcr.io` |
| package | `baicie/opsweave` |
| permission needed | read (`read:packages`, scoped to this package) |
| where it is used | the staging host's docker login, and `scripts/lib/registry-auth.sh`'s explicit-credential path |

Provisioning requirements, in the order they matter:

1. **A machine identity, not a personal token.** A fine-grained PAT or a GitHub App
   token scoped to `packages:read` for this package only.
2. **Stored on the host, not in the repository.** `/srv/opsweave-staging/ghcr.token`,
   root-owned, mode 0600 — the path `registry-auth.sh` already looks for.
3. **Never in a log, an argument echo, or an artifact.** `registry-auth.sh` reads it
   from a file and passes it to `docker login --password-stdin`; it never appears in
   `argv` and is never printed.
4. **Rotatable and revocable.** A documented expiry and a one-command replacement on
   the host.

## What must not be done

- **Do not paste a token into this conversation, a PR, an issue or a log.** The user
  provisions it on the host through their own secret path; this document only names
  what is needed.
- **Do not reuse a broad admin credential.** The host already has
  `OPSWEAVE_BOOTSTRAP_ADMIN_*` for its own kernel login; that is a different identity
  and must not become the registry credential too.
- **Do not disable manifest verification to make the pull succeed.** The digest check
  is the only thing that proves the image is the one this release built.

## The acceptance, once provisioned

| # | check |
|---|---|
| 1 | the host can read the exact OCI manifest for the target tag |
| 2 | the expected digest equals the observed digest |
| 3 | the pulled image is the immutable one, by digest |
| 4 | the credential appears in no log line, argument echo or artifact |
| 5 | with the permission removed, the failure is `ACCESS_DENIED`, not a timeout |
| 6 | the SSH fallback does **not** run on that failure |

Checks 5 and 6 already pass and are asserted by `tests/scripts/registry-auth.test.sh`
and the fallback gate; they are listed so a provisioning change cannot regress them
unnoticed.

---

# TASK-57 — the staging capacity decision

## Update 2026-12-04 — run `47266593180`

The capacity shape is unchanged from the table below: four instances, zero free
slots, three `ACTIVE` and one `DEGRADED` deployment protected by ADR-030 E1. No
node was added and no demo plugin was stopped. The state remains
**BLOCKED_AUTH**; Option C (staging stays at 4/4 and the release is not accepted
there) is the only outcome actually observed.

## What is true right now

From the `staging-deploy` artifact of run `46226426372`:

| # | deployment | status | holds a slot | why it is there |
|---|---|---|---|---|
| 1 | `dev.opsweave.hello@0.0.1` | `ACTIVE` | yes | serving |
| 2 | `opsweave.data-catalog@0.0.2` | `ACTIVE` | yes | serving |
| 3 | `opsweave.data-integration@0.0.2` | `ACTIVE` | yes | serving |
| 4 | `opsweave.data-catalog@0.0.3590` | `DEGRADED` | yes | residue, protected by ADR-030 E1 |

`freeSlots: 0`, `instancesTotal: 4`, `instancesReady: 3`.

The reclaim rule examined exactly one candidate and refused it:

```
1 candidate(s) examined and none released — opsweave.data-catalog@0.0.3590: NO_SUCCeSSOR
```

**Three of the four are serving and must not be reclaimed. The fourth is protected
because it has no live successor, and it has none because five publish attempts after
it failed on capacity.** The cycle is closed and it is deliberate: `opsctl deploy
--activate` refuses to retry a `FAILED` deployment unattended
(`apps/opsctl/src/main.rs:781`), which is the correct behaviour.

## The three options, with what each actually costs

### Option A — add a node or a slot

Requires the new node to satisfy the same selector, CPU and memory, and to respect
`maxInstancesPerNode: 1`. **Raising the limit on the existing node is not this option**
— the brief forbids it, and it would not add a real resource.

| | |
|---|---|
| cost | a second staging host, or a larger host |
| risk | low — nothing existing changes |
| reversible | yes, by removing the node |
| needs | the host exists and is reachable by the same SSH key |

### Option B — stop a non-essential demo plugin

`dev.opsweave.hello@0.0.1` is a demo plugin. **Whether it can stop is a product
question, and this document does not answer it.**

If it can:

| | |
|---|---|
| cost | the demo plugin stops serving; its artifact and its deployment row remain |
| reversible | yes — the version is still installed, so `opsctl deploy` restores it |
| needs | confirmation that nothing depends on it |

The check that must precede it, in order:

1. `GET /api/v1/plugins/dev.opsweave.hello/deployments` — is its revision `ACTIVE`?
2. Is any route pointing at it? (`gateway.rs:349` reads the activation revision.)
3. Is there a stored business object that names it?

If all three say no, `opsctl uninstall` (not a database edit, not `docker rm`) frees
the slot.

### Option C — a maintenance window

If neither A nor B is acceptable, the honest answer is that staging stays at 4/4 and
this release is not accepted on it. That is a valid outcome and is recorded rather than
worked around.

## Recommended

**Option A**, if a host is available; **Option B** only with explicit confirmation
that the demo plugin may stop. Both are one-time actions with a rollback.

## The recovery sequence, once a slot exists

Each step is a check that can stop the sequence:

1. read-only status: `capacity.json` and `opsctl capacity --json`
2. verify every `ACTIVE` revision is the one expected
3. verify the physical containers match the instance rows
4. preflight the new capacity — `freeSlots` must actually increase
5. release the authorised slot, or add the node
6. **confirm `freeSlots` really increased** (not assumed)
7. `opsctl deploy opsweave.data-catalog <version> --replicas 1 --wait` — not
   `--activate`, because the version currently `FAILED` must be allowed to place
   first
8. confirm the new deployment's `generation`
9. wait for its instance to be `READY`
10. verify the OCI digest and the bundle signature
11. `opsctl` activate, then read the effective version back
12. one business request through the gateway — not `/healthz`
13. confirm the old version's reclaim conditions
14. confirm the other three deployments are untouched
15. the rollback path: the previous version is still installed

If `generation`, the active revision, or the container state changes unexpectedly at
any step, the corresponding write stops.

---

# What is not in this document

- **No code change in this document itself.** The code side of each item is finished
  and tested; what these three needed was a permission or a decision.
- **No claim that all three are done.** TASK-51 is **EXECUTED** (2026-11-30, see the
  header). TASK-56 and TASK-57 remain `BLOCKED_AUTH` and stay so until the specific
  authorisation above is given.
- **No cost estimate for Option A.** A host's price is the owner's to supply; this
  document only says what it must satisfy.
