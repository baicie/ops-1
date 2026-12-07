# TASK-67: capability discovery for the query tool

Status: **implemented and exercised end to end against a real Zabbix Source
plugin instance.** The live run is `TASK-70`; it covers the legal query path,
not the full attack matrix listed below.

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
62 passed; 0 failed   (fresh PostgreSQL, migrations through 0043)

cargo clippy -p opsweave-kernel --all-targets -- -D warnings
Finished
```

Counterfactual: `query_metrics` is absent from the default catalogue and refused with
`TOOL_NOT_AVAILABLE`; with the flag on, a valid spec is validated and the tool attempts
the transport (a test without a READY plugin instance gets a typed failure, not an
empty result).

Live acceptance (`2026-12-04T16:59Z`, evidence directory
`artifacts/phase11/task70-real-zabbix-3b2f49b0/`):

```
run 8f102217-0588-4173-869b-83325982be9a  adapter HTTP_OPENAI_COMPATIBLE
  get_incident    OK  evidence 480d7212-836f-4218-ac7e-b3e95d382459
  list_evidence   OK  evidence 480d7212-836f-4218-ac7e-b3e95d382459
  query_metrics   OK  evidence 4f57aab7-b284-4dfb-b4e4-bbf1256c3901
  status SUCCEEDED  stopReason FINAL_ANSWER  toolCalls 3
```

The provider was a deterministic HTTP service, **not** a model. The plugin and
Zabbix were real. The first live attempt found two Kernel defects that no unit
test had covered: the route query selected nonexistent `plugin_instances`
columns, and the invocation ledger's closed tool vocabulary did not include
`query_metrics`. Both were fixed (`telemetry_query.rs`, migration 0043) and the
full path passed afterwards. The defects and fixes are part of the evidence, not
hidden by the final green run.

## Still not implemented

- The gateway-boundary attack matrix beyond the legal query: cross-workspace,
  cross-incident, unauthorized source/entity, oversized response, timeout,
  partial, real 0 vs NO_DATA, attestation failure, digest mismatch, retry and
  cancellation. The code paths exist; those cases still need live runs.
- Entity-scope enforcement: only the source workspace and incident are checked.
- QueryResult normalization into a typed series/point/usage object; the current payload
  relays the plugin's JSON.
- An automation/user principal and route resolution for a query.
- Entity-scope authorization beyond the declared shape.

The legal `query_metrics` path is now live-verified. The refusal/attack half of
the brief's gateway-boundary tests is still not claimed.
