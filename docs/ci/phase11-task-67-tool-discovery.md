# TASK-67: capability discovery for the query tool

Status: **gated declaration and plugin transport implemented; the Kernel Evidence write
is still absent, so the model does not receive an evidence id.**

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
- The tool executor currently does not carry `AppState`, so the call after validation
  stops with `QUERY_TRANSPORT_NOT_WIRED`; this is the remaining wiring point, not a
  claim that the transport works end to end.
- The model prompt now receives exactly the catalogue the deployment can serve.

## Verification

```
cargo test -p opsweave-kernel --bin opsweave-kernel investigations::tests::
52 passed; 0 failed   (fresh PostgreSQL, migrations through 0039)

cargo clippy -p opsweave-kernel --all-targets -- -D warnings
Finished
```

Counterfactual: `query_metrics` is absent from the default catalogue and refused with
`TOOL_NOT_AVAILABLE`; with the flag on a valid spec is validated and then refused with
`QUERY_TRANSPORT_NOT_WIRED` at the missing AppState seam.

## Still not implemented

- Passing `AppState` into the tool executor so `execute_metric_query` is reachable.
- Appending the attested collection to `kernel.incident_evidence`, so the model gets
  an `evidenceRef`; until then the tool reports an unlinked observation rather than
  claiming evidence it does not have.
- QueryResult normalization into series/points/outcome and the truncation metadata.
- An automation/user principal and route resolution for a query.
- Entity-scope authorization beyond the declared shape.

The brief's gateway-boundary tests (cross-workspace, cross-incident, attestation
failure, digest mismatch) cannot be claimed until that transport exists.
