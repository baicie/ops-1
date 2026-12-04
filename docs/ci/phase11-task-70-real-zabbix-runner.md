# TASK-70 real-Zabbix runner

Status: **executed on GitHub Actions Linux against real Zabbix 7.0.32 at
`6f101332`.** The exact-SHA proof bundle is committed under
`artifacts/phase11/task70-real-zabbix-linux-6f101332/`. This is a
`REAL_TELEMETRY_VERIFIED` run, not a real-model run.

## What runs

`.github/workflows/phase11-real-zabbix.yml` builds the same Kernel, Node, `opsctl`,
platform console and ops web used by G13-A.1, then runs
`tests/ci/task70_real_zabbix.sh`.

The wrapper starts a real isolated Zabbix 7.0 stack:

- `postgres:16-alpine` with only the Zabbix schema;
- `zabbix/zabbix-server-pgsql:alpine-7.0-latest`;
- `zabbix/zabbix-web-nginx-pgsql:alpine-7.0-latest` on host port 18090.

`tests/ci/task70/zabbix_provision.py` then uses the real JSON-RPC API to create:

- a non-expiring API token for the plugin's Bearer authentication;
- a host, a numeric trapper item and a `last(...)>=90` trigger;
- a baseline and a controlled saturation sample.

The fault is labelled `CONTROLLED_TRAPPER_TELEMETRY`. It is a real Zabbix
observation and a real Zabbix problem event, but it is not a physical CPU
measurement. The record does not turn the trapper value into a CPU claim.

## The recorded run

Measured values from
`artifacts/phase11/task70-real-zabbix-linux-6f101332/task70-run-summary.json`
(workflow run `47431981219`, attempt 1, head `6f101332`):

```text
upstream                  real-zabbix
zabbix                    VERIFIED (Zabbix 7.0.32)
realTelemetry             REAL_TELEMETRY_VERIFIED
modelAdapter              HTTP_OPENAI_COMPATIBLE_DETERMINISTIC_PROVIDER
realModel                 BLOCKED_AUTH
dynamicQuery              VERIFIED
incidentId                4553665e-97e5-4703-890a-c1f8ace1371e
investigationRunId        bba10116-30c9-4456-b5a1-555384e11bff
queryInvestigationRunId   e8506f0a-a48f-477e-b7f7-85dc889e7f0e
queryEvidenceId           eda26f75-1105-46f9-8a70-36da136a1fe3
ui                        PASS (1440 and 390)
```

The real Zabbix event was id `18`; the provisioned item `50741` returned seven
`history.get` rows, `12, 18, 21, 19, 91, 96, 97`, with the last three above the
trigger threshold. The query investigation ran through the real HTTP provider
and the live `query_metrics` transport, and returned:

```text
get_incident     OK
list_evidence    OK
query_metrics    OK  evidenceRefs=[eda26f75-...]
```

The summary's dynamic-query evidence is not the same claim as a real model.
The provider is deterministic; `REAL_MODEL_READINESS` remains `BLOCKED_AUTH`.

`tests/ci/g13a1_gateway_e2e.sh` is reused rather than copied. It runs the existing
production path:

```
browser -> Kernel Gateway -> Node data endpoint -> OCI Zabbix plugin
        -> real Zabbix JSON-RPC -> history.get -> v2 attestation
        -> Kernel content verification -> Incident Evidence
        -> deterministic InvestigationRun -> human verdict
```

The real Zabbix event id is the Event `nativeId`; the real host id and item id
replace the fixture ids in the Gateway/collect/automation path. Fixture mode
keeps its old defaults, so the existing CI job is unchanged.

## Captured evidence

The wrapper writes `TASK70_ARTIFACT_DIR` and uploads it from Actions:

- `task70-zabbix-provision.json`: API version, host/item/trigger/event ids,
  injected timestamps, fault mode and the real `history.get` rows;
- `task70-zabbix-event.json`: the Kernel Event body;
- `task70-automation-evidence-list.json` and
  `task70-automation-evidence-content`: the attributed Evidence metadata and the
  exact content bytes;
- `task70-investigation-run.json`: the run, hypotheses, invocations, budget,
  evidence gaps, verifications and report snapshot digest;
- `task70-query-investigation-run.json`: the live dynamic-query run, including
  its `query_metrics` invocation and evidence reference;
- `task70-query-evidence-content`: the exact values returned by the plugin for
  the dynamic query, used to prove it was a real sample rather than an empty
  `OK`;
- `screenshots/task70-real-zabbix-1440.png` and
  `screenshots/task70-real-zabbix-390.png`: the real operator view;
- Zabbix Compose status/images/log and Docker version.

The private provisioning file contains the API token and is deleted before the
wrapper exits. It is never copied to the uploaded evidence directory.

The executed `task70-run-summary.json` records `adapter: TEST_FIXTURE` for the
first deterministic investigation and
`modelAdapter: HTTP_OPENAI_COMPATIBLE_DETERMINISTIC_PROVIDER` for the query
investigation. The latter is an HTTP provider, not a real model.

## Labels

- `REAL_TELEMETRY_VERIFIED` requires the real Zabbix event, real `history.get`
  rows, and one attributed `SOURCE_ATTESTED` Evidence row. The runner asserts
  those before emitting a passing summary.
- `dynamicQuery: VERIFIED` requires a successful `query_metrics` invocation,
  its evidence id, and an evidence body whose sample values include the
  controlled saturation. An empty or unrelated `OK` is not accepted.
- `REAL_MODEL_VERIFIED` is **not** claimed. The query investigation adapter is
  `HTTP_OPENAI_COMPATIBLE`, but the provider behind it is a deterministic test
  service; no real model credential is present.
- `END_TO_END_REAL_VERIFIED` is **not** claimed.
- Dynamic acquisition is exercised through a deterministic HTTP provider and
  the real plugin transport; it is **not** a real model decision.
- The live query exposed two schema drift defects that are now fixed: the route
  read a non-existent `i.plugin_id`, and the invocation ledger rejected the new
  `query_metrics` tool name. Migration `0043` and
  `resolve_source_route` are the fixes.

## Running it by hand

Prerequisites: Docker Engine with Compose, Rust build outputs from the checkout,
the two built UI dists under `/tmp/g13a1-ui-dist` and `/tmp/g13a1-ops-dist`, a
publisher key, Playwright Chromium and a local registry on port 5001.

```bash
sudo apt-get install -y postgresql-client
cargo build --locked -p opsweave-kernel -p opsweave-node -p opsweave-opsctl
./target/debug/opsctl keygen --out-dir keys
pnpm install --frozen-lockfile
pnpm --filter @opsweave/ui-tests exec playwright install --with-deps chromium
pnpm --fail-if-no-match --filter @opsweave/platform-console build
pnpm --fail-if-no-match --filter @opsweave/ops-web build
rm -rf /tmp/g13a1-ui-dist /tmp/g13a1-ops-dist
cp -R apps/platform-console/dist /tmp/g13a1-ui-dist
cp -R apps/ops-web/dist /tmp/g13a1-ops-dist
TASK70_ARTIFACT_DIR=/tmp/task70-evidence bash tests/ci/task70_real_zabbix.sh
```

The wrapper refuses to start when a prerequisite is missing. It does not silently
fall back to the JSON-RPC fixture.

### Linux runner note

The first GitHub Actions attempt (`47386362952`, head `d3725e93`) reached a real
Zabbix 7.0 web container but failed provisioning with:

```
history.push kept refusing 50740: ["Client IP is not in item's allowed hosts list."]
```

The cause is that Zabbix evaluates the trapper allow-list against the frontend
process that executes `history.push`, and Linux Docker chooses a different
network than Docker Desktop. Provisioning now creates a throwaway unrestricted
probe item before the real item, pushes one sample, and reads the frontend's own
audit `ip`; the probe host and item are deleted immediately. The observed
address is appended to the isolated test item's allow-list. If the audit address
is unavailable, the fixed candidate list is still used as a fallback.

The committed proof bundle initially recorded the macOS/Docker Desktop run. The
Linux path failed once and then passed after the address-discovery fix. That
earlier Linux run is retained as `d2796d98`; the exact-HEAD rerun below is the
current acceptance record:

```
workflow  phase11-real-zabbix
run       47431981219
attempt   1
head      6f101332
job       real-zabbix  success
artifact  task70-real-zabbix-6f101332c86e0af6438de281b7e2e5d65530c403
```

That artifact records:

```
realTelemetry            REAL_TELEMETRY_VERIFIED
dynamicQuery             VERIFIED
modelAdapter             HTTP_OPENAI_COMPATIBLE_DETERMINISTIC_PROVIDER
realModel                BLOCKED_AUTH
zabbix 7.0.32 event 18
query run e8506f0a-a48f-477e-b7f7-85dc889e7f0e
query evidence eda26f75-1105-46f9-8a70-36da136a1fe3
query samples 12, 18, 21, 19, 91, 96, 97
```

Earlier Linux runs were cancelled by superseding commits and are not evidence.
The committed exact-HEAD Linux bundle is the `6f101332` pass above.

The Linux artifact is committed under
`artifacts/phase11/task70-real-zabbix-linux-6f101332/`; the earlier `d2796d98`,
`8e8791d7` and macOS bundles are retained as separate environment records.

## Known gaps

- No real model credential and no real model call.
- The deterministic provider selects `query_metrics`; that proves transport and
  evidence writing, not model judgement.
- The trapper fault is a controlled telemetry drill, not a physical CPU fault.
- No two-node instance failover in this path.
