# TASK-67: capability discovery for the query tool

Status: **gated declaration implemented; the transport is still absent and refuses
explicitly.**

## What changed

- `OPSWEAVE_INVESTIGATION_TELEMETRY_QUERIES` (default `false`) controls whether
  `query_metrics` appears in the model's tool catalogue.
- When off, the tool is not advertised and a call is refused with `TOOL_NOT_AVAILABLE`
  by the existing allowlist gate.
- When on, the tool appears with the bounded QuerySpec schema from ADR-034, and a call
  is refused with `QUERY_TRANSPORT_NOT_WIRED` before any authorization or network
  call. It never returns an empty result that could be read as `NO_DATA`.
- The model prompt now receives exactly the catalogue the deployment can serve.

## Verification

```
cargo test -p opsweave-kernel --bin opsweave-kernel investigations::tests::
52 passed; 0 failed   (fresh PostgreSQL, migrations through 0039)

cargo clippy -p opsweave-kernel --all-targets -- -D warnings
Finished
```

Counterfactual: `query_metrics` is absent from the default catalogue and refused with
`TOOL_NOT_AVAILABLE`; with the flag on it is present and refused with
`QUERY_TRANSPORT_NOT_WIRED`.

## Still not implemented

- The transport that would call the Zabbix plugin's collect/attestation path, normalize
  the QueryResult, and write Evidence.
- An automation/user principal and route resolution for a query.
- Entity-scope authorization beyond the declared shape.

The brief's gateway-boundary tests (cross-workspace, cross-incident, attestation
failure, digest mismatch) cannot be claimed until that transport exists.
