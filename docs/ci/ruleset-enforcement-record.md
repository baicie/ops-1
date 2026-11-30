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
| F | a whole green PR can merge | **partially** — no open PR existed to merge; `main`'s own commit carries all ten green |
| A | a missing `ci-gate` blocks a merge | **not done** |
| B | a FAILED `ci-gate` blocks a merge | **not done** |
| C | a delegated failure becomes a gate failure | **not done** |
| D | a newer attempt pending blocks a merge | **not done** |
| E | a branch behind `main` is refused (`strict`) | **not done** |

A–F require merging failing product code to test the gate, which the brief forbids
without a separate authorisation. They are recorded as not done rather than assumed
from the settings.

**What can be said without them:** the rule now exists, `ci-gate` is in it, and `strict`
is on. What cannot be said is that a red gate has been *observed* to block a merge.

## Rollback

`docs/ci/ruleset-rollback-pre-migration.json` — the four original rules, verified
identical to the pre-write live state. Restoring is one `PUT` with that file, and the
preflight still reports `20 ok, 0 failed, 0 not evaluated`.

`docs/ci/ruleset-live-snapshot.json` was refreshed from the post-write API response so
the committed snapshot describes what is actually enforced.
