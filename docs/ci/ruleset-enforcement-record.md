# The ruleset write: what was done, and what it proves

Executed 2026-11-30 on `main` = `239439f7`, with explicit authorisation. One `PUT`,
followed by readback. Every value below is from the GitHub API after the write.

## The write

```
PUT /repos/baicie/ops-1/rulesets/26958761
payload: docs/ci/ruleset-candidate-ten.json, with `_comment` and `_profile` stripped
HTTP 200
```

The payload was re-read and diffed against the live state **immediately before** the
write, not against a stored snapshot:

| | before | after |
|---|---|---|
| `deletion` | present | present |
| `non_fast_forward` | present | present |
| `required_linear_history` | present | present |
| `pull_request` | present | present |
| `required_status_checks` | **absent** | **added** |
| `bypass_actors` | 0 | **0** |
| `enforcement` | active | active |
| rules removed | — | **none** |

## Proof G — the four original protections are unchanged

Read back after the write and compared rule for rule:

```
deletion                   UNCHANGED
non_fast_forward           UNCHANGED
required_linear_history    UNCHANGED
pull_request               UNCHANGED
```

## Proof H — no bypass actor was added

```
$ gh api repos/baicie/ops-1/rulesets/26958761 --jq '.bypass_actors | length'
0
```

## What is now enforced

```
strict_required_status_checks_policy: true
required contexts (10):
  ci-gate  contracts  linux-runtime  platform-image-build  platform-only
  quality-faults  rust  spec-coverage  web  web-unit
```

## The deadlock this could have caused, and why it does not

A required context that no workflow produces on a pull request blocks **every** merge
for ever — the failure mode `phase10a-required-checks-audit.md` named
(`9 of 9 … are expected`).

Two of the ten are not produced by `ci.yml`. Checked, not assumed:

| context | producer | triggers on |
|---|---|---|
| `linux-runtime` | `platform-linux-acceptance.yml` job `linux-runtime` | `pull_request`, **no paths filter** |
| `quality-faults` | `reliability.yml` | `pull_request`, no filter |

And confirmed on a **real pull request**, not only by reading the workflow: PR #285's
head commit carries all ten, and all ten are `success`:

```
ci-gate: success          contracts: success
linux-runtime: success    platform-image-build: success
platform-only: success    quality-faults: success
rust: success             spec-coverage: success
web: success              web-unit: success
```

None is `skipped`. That matters: a skipped check does not satisfy a required context,
and the repository's impact table returns an **empty** suite set for a docs-only
change — so if these had been path-filtered, a documentation PR would have been
blocked by a check that never ran.

## A limitation worth stating

Every entry has `integration_id: null`, which means GitHub matches the context **by
name**, not by the App that produced it. The brief calls this the first of two
complementary layers; the second — binding the Actions App identity — was not done.

The consequence: a context named `rust` produced by anything other than
`ci.yml`'s `rust` job would satisfy the rule. `check-gate-contract.mjs` and
`main-verification` mitigate that from the CI side, but the ruleset alone does not.

## What is still not proven

The brief's readback proofs A–F each need a **deliberately failing pull request**:

| # | proof | state |
|---|---|---|
| G | the four original protections unchanged | **done** |
| H | no bypass actor added | **done** |
| A | a missing `ci-gate` blocks a merge | **observed** — see below |
| F | a whole green PR can merge | **observed** — see below |
| B | a FAILED `ci-gate` blocks a merge | **not done** |
| C | a delegated failure becomes a gate failure | **not done** |
| D | a newer attempt pending blocks a merge | **not done** |
| E | a branch behind `main` is refused (`strict`) | **not done** |

## A and F, observed on the first PR the rule governed

PR #286 was opened after the write, so it was the first pull request the new rule
applied to. Its merge state was polled every 30 s from the moment it existed:

```
03:01:40  mergeState=BLOCKED    ci-gate:0/running      <- the check does not exist yet
03:02:15  mergeState=BLOCKED    ci-gate:0/running
03:02:49  mergeState=BLOCKED    ci-gate:0/running
03:03:24  mergeState=BLOCKED    ci-gate:0/running
03:03:58  mergeState=BLOCKED    ci-gate:0/running
03:04:33  mergeState=BLOCKED    ci-gate:0/running
03:05:12  mergeState=BLOCKED    ci-gate:1/SUCCESS
03:05:46  mergeState=BLOCKED    ci-gate:1/SUCCESS
03:06:21  mergeState=BLOCKED    ci-gate:1/SUCCESS
03:07:00  mergeState=BLOCKED    ci-gate:0/SUCCESS      <- ledger re-read; transient
03:07:34  mergeState=BLOCKED    ci-gate:1/SUCCESS
03:08:09  mergeState=BLOCKED    ci-gate:1/SUCCESS
03:08:44  mergeState=BLOCKED    ci-gate:1/SUCCESS
03:09:20  mergeState=BLOCKED    ci-gate:1/SUCCESS
03:09:54  mergeState=CLEAN      ci-gate:1/SUCCESS
```

**Proof A.** For the first four and a half minutes `ci-gate` did not exist and the PR
was `BLOCKED`. Before the write, a PR in that state showed `CLEAN` or `UNSTABLE` and
could be merged by anyone with push access — nine PRs this phase did exactly that.

**Proof F.** When all ten contexts reported `success`, the state became `CLEAN` and the
merge succeeded. The rule blocks a missing check and does not block a whole one.

The 03:07:00 line is a transient re-read (`ci-gate:0` then back to `1`), recorded
rather than smoothed out: it shows the poller reading a moment when the ledger had not
yet re-materialised the check.

All ten final states on the merged commit:

```
ci-gate SUCCESS          contracts SUCCESS
linux-runtime SUCCESS    platform-image-build SUCCESS
platform-only SUCCESS    quality-faults SUCCESS
rust SUCCESS             spec-coverage SUCCESS
web SUCCESS              web-unit SUCCESS
```

None is `skipped`.

## What is still not proven

**Proofs B–E** each need a pull request that is deliberately **red or incomplete**: a
failed `ci-gate`, a delegated suite failure, a pending newer attempt, and a branch
behind `main`. The brief forbids merging failing product code to test the gate without
a separate authorisation, so these are recorded as not done rather than inferred.

What is now established: the rule exists, `ci-gate` is in it, `strict` is on, a missing
check was **observed** to block, and a whole one was **observed** to allow the merge.
What is still only inferred is the behaviour on a **red** check — the rule cannot
distinguish red from absent before one has been seen.

## Rollback

`docs/ci/ruleset-rollback-pre-migration.json` — the four original rules, verified
identical to the pre-write live state. Restoring is one `PUT` with that file, and the
preflight still reports `20 ok, 0 failed, 0 not evaluated`.

`docs/ci/ruleset-live-snapshot.json` was refreshed from the post-write API response so
the committed snapshot describes what is actually enforced.
