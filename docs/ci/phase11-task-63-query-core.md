# TASK-63: bounded telemetry query core

Status: **QuerySpec + budget + outcome vocabulary implemented; plugin transport is not
wired.**

Base: `phase11/ai-investigation`, after TASK-62 at `feea9714`.

## Implemented

- `contracts/schema/telemetry-query.v1.schema.json`: QuerySpec, QueryResult,
  EntityRef, QuerySeries/Point, QueryUsage.
- `apps/kernel/src/telemetry_query.rs`: closed signal vocabulary, bounds validation,
  sha256 query fingerprint, atomic `reserve_query_budget`.
- `apps/kernel/migrations/0039_telemetry_query_budget.sql`: per-run max/used columns
  and CHECK constraints.
- ADR-034 records the gateway boundary and the unwired transport.

Only `METRIC` is implemented. `LOG`, `TRACE`, `EVENT`, `TOPOLOGY` return
`QUERY_SIGNAL_UNSUPPORTED`; they are not silently treated as empty metrics.

## Verification

```
cargo test -p opsweave-kernel --bin opsweave-kernel telemetry_query::tests::
5 passed; 0 failed
```

Cases: valid metric query, non-metric UNSUPPORTED, >1h window refused, empty metric
list refused, fingerprint changes with the window.

Real PostgreSQL 17.10, throw-away `opsweave_task62_test`, migration 0039 applied:

```
OPSWEAVE_TEST_DATABASE_URL=postgres://localhost/opsweave_task62_test \
OPSWEAVE_REQUIRE_TEST_DATABASE=1 \
cargo test -p opsweave-kernel --bin opsweave-kernel investigations::tests::query_budget
1 passed; 0 failed
```

The second query against a one-query run returns `BudgetExhausted`; the same run row
cannot reset the budget.

## Not implemented

- No `query_metrics` tool is registered. `TOOL_NAMES` still has the five read tools.
- No call to the Zabbix plugin; no Node data proxy call; no QueryResult normalization.
- No Evidence write, no attestation, no content digest.
- No entity-scope enforcement beyond the schema shape. TASK-64 owns Entity Identity.
- No cross-workspace/cross-incident HTTP tests yet, because there is no gateway path to
  call. The authorization tests in the brief cannot be claimed until that path exists.

The next slice is the transport: pass `AppState` into the tool executor, resolve the
READY source, reuse the existing plugin collect/attestation capability, then write the
verified result as Evidence and return the bounded QueryResult.
