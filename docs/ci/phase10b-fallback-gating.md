# TASK-36B: the fallback, gated on a phase the host actually reports

Verified on `main` at `34c8ed84`, run `46219220213`, 2026-11-29.

## The defect, and the four attempts it took

The SSH-transfer fallback ran whenever the deploy step failed, and then decided for
itself whether the failure was transport-shaped by asking whether the host held the
image. That inference is invalid — "the host has the image" and "the registry has
the image" are different facts — and the deploy script's own comments had already
named it as wrong.

Measured, run 46143147549 (before any of this existed):

```
ERROR cannot obtain …: denied: denied. The credential is accepted but not
      permitted to read ghcr.io/baicie/opsweave
(deploy step fails)
(fallback runs anyway, spends its full 900 s, exits 124)
```

The registry answered a **permission** question and the workflow responded by
transferring an image whose identity could never be established.

## What it took, and what each attempt got wrong

Every one of these passed its own tests. Four were overturned by the next real run.

| change | unit tests | what the real host said |
|---|---|---|
| #254 the state machine | green | the module was never shipped to the host; the script died at `source` |
| #256 ship the module | green | the state machine is unreachable — `prewarm_image` dies before `check_image_available` |
| #257 classify the pull | green | the fallback still ran for 900 s (this defect) |
| #260 gate the fallback | green | the phase was `HOST_PREPARATION`, inherited from a preflight check that had **passed** |
| #261 assert the phase | green | **verified** — see below |

The last one is the only entry whose verification is a real run rather than a
counterfactual, and that is the point of writing the table down.

## The final shape

`die` writes `last-failure.json` beside the deployment state:

```json
{ "phase": "RELEASE_IDENTITY", "fallback_allowed": false, "sha": "…", "reason": "…" }
```

| phase | fallback allowed |
|---|---|
| `IMAGE_TRANSPORT` | **true** — bytes are what is missing |
| `PLUGIN_PUBLISH` | false |
| `RELEASE_IDENTITY` | false |
| `COMPOSE_UPDATE` | false |
| `HEALTH_VERIFICATION` | false |
| `HOST_PREPARATION` | false |
| `UNKNOWN` (including no record) | false |

`set_failure_phase` records that a phase was set **for this failure**, and
`assert_phase_was_set` refuses to use one that was not: the worst case is
`UNKNOWN`, which is honest and not fallback-allowed, rather than a confident wrong
answer inherited from an earlier check.

## The verified run

Run `46219220213` on `34c8ed84`:

```
host failure phase: RELEASE_IDENTITY (fallback allowed: false)
##[error]Not transferring the image: the host failed in phase RELEASE_IDENTITY,
which a transfer cannot fix. A copy of an image does not establish its identity,
and it does not repair a release that failed after the image arrived.
```

| what | before (#260, run 46152094215) | after (#261, run 46219220213) |
|---|---|---|
| phase recorded | `HOST_PREPARATION` (inherited) | `RELEASE_IDENTITY` (correct) |
| `no set_failure_phase` warning | — | **absent**, so the assertion did not fire |
| fallback step duration | 900 s, exit 124 | **0 s**, exited before any transfer |
| deploy job duration | **16.7 min** (`12:21:08 → 12:37:51`) | **1.5 min** (`03:12:51 → 03:14:22`) |

Both durations are the job's own `started_at`/`completed_at`, not estimates. The
pre-#260 figure went uncorrected in an earlier draft of this document as "~17 min",
which was close enough to be misleading; the exact number is above.

The one place the string `transfer did not finish` still appears in that log is the
step's **own source code** echoed in the runner's header, followed by `exit "$code"`
above it. No transfer was attempted. Worth stating because a grep for it returns a
hit, and reading the hit as an execution would be wrong.

## What the timeout path still does, and what it cannot

The four things the brief requires on a transfer timeout are implemented: the local
transfer is killed by `timeout`, the remote is audited for what it actually holds,
the phase is kept as `IMAGE_TRANSPORT`, and nothing claims a deploy.

**None of that was exercised by this run**, because the failure was
`RELEASE_IDENTITY` and the transfer never started. The timeout path is covered by a
code-level assertion and by a simulated exit code, not by an observed timeout. That
is the honest state: the gate is verified end to end, the timeout branch is not.

## What is still blocked

The staging failure itself — a docker login on the host that is accepted but not
permitted to read `ghcr.io/baicie/opsweave`, with no `ghcr.token` file to replace it
— needs **authorisation to provision a credential**. Until then `staging-preview`
will keep failing at `RELEASE_IDENTITY`, and it will now say so in one line instead
of retrying for fifteen minutes.
