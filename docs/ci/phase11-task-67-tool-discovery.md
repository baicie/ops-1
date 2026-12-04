# TASK-67: capability discovery for the query tool

Status: **gated declaration, plugin transport and Kernel Evidence write implemented;
not yet exercised end to end against a real plugin instance.**

## What changed

- `OPSWEAVE_INVESTIGATION_TELEMETRY_QUERIES` (default `false`) controls whether
  `query_metrics` appears in the model's tool catalogue.
- When off, the tool is not advertised and a call is refused with `TOOL_NOT_AVAILABLE`
  by the existing allowlist gate.
- When on, the tool appears with the bounded QuerySpec schema from ADR-034.
- A valid call validates the spec, resolves the caller at call time, checks the role
  and workspace/source workspace, reserves the per-run query budget, resolves a READY
  plugin instance through the existing Node data endpoint, and calls the plugin's
  existing `collect` + `attestation` endpoints with the signed user context.
- The tool executor now carries `AppState`, calls `execute_metric_query`, and writes the
  attested collection through `append_investigation_evidence` (the same user-scoped
  `insert_evidence_as` writer), returning the real `evidenceId`.
- A collection whose outcome is `UNAVAILABLE`/`UNKNOWN`/`TIMEOUT` is not attested and is
  returned without an evidence id.
- The model prompt now receives exactly the catalogue the deployment can serve.

## Verification

```
cargo test -p opsweave-kernel --bin opsweave-kernel investigations::tests::
52 passed; 0 failed   (fresh PostgreSQL, migrations through 0039)

cargo clippy -p opsweave-kernel --all-targets -- -D warnings
Finished
```

Counterfactual: `query_metrics` is absent from the default catalogue and refused with
`TOOL_NOT_AVAILABLE`; with the flag on, a valid spec is validated and the tool attempts
the transport (a test without a READY plugin instance gets a typed failure, not an
empty result).

## Still not implemented

- Real end-to-end Gateway/plugin acceptance (legal query, cross-workspace,
  cross-incident, unauthorized source/entity, oversized response, timeout, partial,
  real 0 vs NO_DATA, attestation failure, digest mismatch, retry, cancellation).
  The code paths exist; none of these has been run through a live Kernel+plugin.
- Entity-scope enforcement: only the source workspace and incident are checked.
- QueryResult normalization into a typed series/point/usage object; the current payload
  relays the plugin's JSON.
- An automation/user principal and route resolution for a query.
- Entity-scope authorization beyond the declared shape.

The brief's gateway-boundary tests (cross-workspace, cross-incident, attestation
failure, digest mismatch) cannot be claimed until that transport exists.
