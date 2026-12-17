# TASK-68: RCA report snapshot

Status: **deterministic report generation and persistence implemented; no live run has
produced one yet.**

## What changed

- `build_report_snapshot(view)` projects a finished InvestigationRun into
  `opsweave.investigation-report/v1`: run/incident ids, status and stop reason,
  adapter/synthetic marker, times, hypotheses with their ids/stance/confidence/
  reasoning/gap codes and supporting/contradicting evidence ids, evidence gaps,
  verifications, limitations. `isHumanVerdict` is always `false`.
- The snapshot is persisted once in `kernel.investigation_report_snapshots` with a
  `sha256` over the exact JSON bytes. `ON CONFLICT (run_id) DO NOTHING` makes a retry
  idempotent; a second start returns the first snapshot.
- `GET .../investigations/{runId}` already exposes `reportSnapshot`; no second report
  authority or endpoint was added.

## Verification

Real PostgreSQL 17.10, fresh database, migrations through 0040:

```
OPSWEAVE_TEST_DATABASE_URL=postgres://localhost/opsweave_task62_test \
OPSWEAVE_REQUIRE_TEST_DATABASE=1 \
cargo test -p opsweave-kernel --bin opsweave-kernel \
  investigations::tests::a_report_snapshot_is_deterministic
1 passed
```

The test proves: the same run produces byte-identical snapshots and the same digest;
`isHumanVerdict` is false; a second persist is a no-op; exactly one row exists; the
stored digest equals the generated digest.

`cargo clippy -p opsweave-kernel --all-targets -- -D warnings` passes.

## Not claimed

- No run has been started after this change, so no live snapshot exists.
- The report is a projection, not an independent RCA engine: it does not rank
  hypotheses, compute confidence, or generate a causal chain. Those remain TASK-68's
  larger goal.
- Evidence gaps and verifications are embedded as stored JSON; no report-specific
  rendering/export exists.
