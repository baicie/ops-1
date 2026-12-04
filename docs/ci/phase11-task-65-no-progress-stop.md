# TASK-65: bounded no-progress stop

Status: **implemented and exercised over HTTP against a real Kernel/PostgreSQL.**

## What changed

The investigator could ask the same read with the same result until another budget ran
out. The harness now records an observation fingerprint over:

- the tool name;
- canonicalised arguments;
- the result digest; and
- the returned Evidence ids.

A repeated observation is no progress when it returns no new payload, no new Evidence,
and no newly unavailable result. The run terminates as:

```text
status:      STOPPED
stopReason:  NO_PROGRESS
```

The second real invocation is still recorded as `OK` with its payload digest; the kernel
does not relabel a successful read as a refusal. New Evidence starts a new evidence
epoch, so an earlier read may be meaningful again after new facts arrive.

The budget/deadline fixture scenarios use distinct calls. The dedicated
`REPEAT_TOOL_LOOP` scenario drives the no-progress path, so the existing
`TOOL_CALL_BUDGET`, `TOKEN_BUDGET`, `DEADLINE`, and `CANCELLED` acceptance cases still
measure their own limits.

## Verification actually run

```text
OPSWEAVE_TEST_DATABASE_URL=postgres://localhost/opsweave_task68_test \
OPSWEAVE_REQUIRE_TEST_DATABASE=1 \
cargo test -p opsweave-kernel --bin opsweave-kernel investigations::tests::
61 passed; 0 failed

bash tests/ci/g12_acceptance_ci.sh
all five HTTP acceptance suites passed
121 Chromium tests passed; 2 explicit skips
acceptance steps skipped by configuration: 1 (S8, as documented)
```

The focused HTTP run of `tests/acceptance/g12_ai_investigator.sh` on the TASK-68 build
passed `219/219` assertions, including `S5.11`:

```text
status STOPPED
stopReason NO_PROGRESS
usage.toolCalls 2
both invocations outcome OK
database status|stop_reason = STOPPED|NO_PROGRESS
```

## Not claimed

- No real model was called.
- No `REAL_MODEL_VERIFIED` or `REAL_TELEMETRY_VERIFIED` claim follows from this stop
  condition.
- The fixture scenario is a deterministic harness path, not evidence of provider
  behaviour under a real model.
