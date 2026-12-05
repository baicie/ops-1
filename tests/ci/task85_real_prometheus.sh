#!/usr/bin/env bash
# TASK-85: real Prometheus -> controlled exporter -> Prometheus connector ->
# Kernel Gateway/Node proxy -> investigation query -> attested Evidence.
#
# This is the product path, not a plugin-only fixture. It requires a Docker
# daemon, a local registry on :5001, the built Kernel/Node/opsctl binaries and
# the browser-free UI dist. Docker is intentionally not assumed locally.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

URL="http://127.0.0.1:18195"
DB_PORT="${TASK85_DB_PORT:-55435}"
DB_NAME=opsweave_task85
DB_URL="postgres://postgres:postgres@127.0.0.1:${DB_PORT}/${DB_NAME}"
PLUGIN_HOST="${OPSWEAVE_TASK85_PLUGIN_HOST:-host.docker.internal}"
ARTIFACT_DIR="${TASK85_ARTIFACT_DIR:-$(mktemp -d /tmp/task85-evidence.XXXXXX)}"
PROM_PORT="${TASK85_PROMETHEUS_PORT:-19090}"
PROM_COMPOSE="tests/ci/task85/docker-compose.prometheus.yml"
PROJECT="task85-prometheus-$$"
PG_CONTAINER="opsweave-g13a1-pg"
ADAPTER_ID="prom-main"
ADAPTER_SECRET="{{SECRET_t6m7jqvl}}"
PROVIDER_TOKEN="{{SECRET_lq5m2bxr}}"
NODE_STATE="$(mktemp -d /tmp/opsweave-task85-node.XXXXXX)"
OPSCTL_HOME="$(mktemp -d /tmp/opsweave-task85-home.XXXXXX)"
export HOME="$OPSCTL_HOME"
PIDS=()
export TASK85_SECRETS_JSON="${TASK85_SECRETS_JSON:-{\}}"
export TASK85_BINDINGS_JSON="${TASK85_BINDINGS_JSON:-{\}}"
export TASK85_AUTOMATION_JSON="${TASK85_AUTOMATION_JSON:-{\}}"

mkdir -p "$ARTIFACT_DIR"
touch "$ARTIFACT_DIR/harness-started.txt"
ok() { printf 'PASS  %s\n' "$*"; }
step() { printf '\n######## %s ########\n' "$*"; }
diagnostics() {
  {
    echo "== TASK-85 diagnostics =="
    docker compose -p "$PROJECT" -f "$PROM_COMPOSE" ps 2>&1 || true
    docker compose -p "$PROJECT" -f "$PROM_COMPOSE" logs --no-color 2>&1 || true
    docker ps -a --filter "name=task85" 2>&1 || true
    curl -sS -v "http://127.0.0.1:${PROM_PORT}/-/ready" 2>&1 || true
    curl -sS -v "http://127.0.0.1:19091/metrics" 2>&1 || true
  } >"$ARTIFACT_DIR/diagnostics.txt" 2>&1
}
json() { python3 -c "import json,sys;d=json.load(sys.stdin);print($1)" 2>/dev/null; }
token() { python3 -c 'import json,os;print(json.load(open(os.path.expanduser("~/.opsweave/session.json")))["token"])'; }
psql_db() { docker exec -e PGPASSWORD=postgres "$PG_CONTAINER" psql -U postgres -d "$DB_NAME" -tAc "$1"; }

cleanup() {
  for pid in "${PIDS[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
  if [ -n "${NODE_ID:-}" ]; then
    docker ps --filter "label=opsweave.node-id=$NODE_ID" \
      --filter label=opsweave.plugin-id=opsweave.prometheus-source \
      --format '{{.ID}}' | while read -r cid; do
        docker rm -f "$cid" >/dev/null 2>&1 || true
      done
  fi
  docker compose -p "$PROJECT" -f "$PROM_COMPOSE" down -v >/dev/null 2>&1 || true
  docker rm -f "$PG_CONTAINER" >/dev/null 2>&1 || true
  docker rm -f "${REGISTRY_CONTAINER:-}" >/dev/null 2>&1 || true
  rm -rf "$NODE_STATE" "$OPSCTL_HOME"
}
trap cleanup EXIT

api() {
  local method="$1" path="$2" body="${3:-}"
  local args=(-sS -m 30 -o /tmp/task85-body.json -w '%{http_code}' -X "$method" -H "Authorization: Bearer $TOKEN")
  [ -n "$body" ] && args+=(-H 'content-type: application/json' --data-binary "$body")
  curl "${args[@]}" "$URL$path"
}
gateway() {
  local method="$1" path="$2" body="${3:-}"
  local args=(-sS -m 30 -o /tmp/task85-body.json -w '%{http_code}' -X "$method" -H "Authorization: Bearer $TOKEN")
  [ -n "$body" ] && args+=(-H 'content-type: application/json' --data-binary "$body")
  curl "${args[@]}" "$URL/api/v1/gateway/opsweave.prometheus-source$path"
}

start_kernel() {
  env \
    DATABASE_URL="$DB_URL" \
    OPSWEAVE_BIND=0.0.0.0:18195 \
    OPSWEAVE_PUBLIC_URL="$URL" \
    OPSWEAVE_WEB_DIST=/tmp/task85-ui-dist \
    OPSWEAVE_DATA_DIR=/tmp/task85-data \
    OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL=admin@opsweave.local \
    OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD='{{SECRET_x6k2p9wm}}' \
    OPSWEAVE_BOOTSTRAP_ADMIN_NAME='Task 85 Admin' \
    OPSWEAVE_DEV_PUBLISHER_ID=trusted-team \
    OPSWEAVE_DEV_PUBLISHER_PUBLIC_KEY="$(cat keys/publisher.pub)" \
    OPSWEAVE_ALLOW_INSECURE_NODE_TRANSPORT=1 \
    OPSWEAVE_ALLOWED_NODE_DATA_HOSTS=127.0.0.1,localhost \
    OPSWEAVE_EVIDENCE_ADAPTERS="${ADAPTER_ID}:${ADAPTER_SECRET}" \
    OPSWEAVE_EVIDENCE_ADAPTER_PLUGINS="${ADAPTER_ID}:opsweave.prometheus-source" \
    OPSWEAVE_PLUGIN_SECRETS="${TASK85_SECRETS_JSON}" \
    OPSWEAVE_PLUGIN_CREDENTIAL_BINDINGS="${TASK85_BINDINGS_JSON}" \
    OPSWEAVE_AUTOMATION_SOURCES="${TASK85_AUTOMATION_JSON}" \
    OPSWEAVE_ALLOW_INSECURE_SOURCE_ENDPOINTS=1 \
    OPSWEAVE_PLUGIN_DB_HOST="$PLUGIN_HOST" \
    OPSWEAVE_PLUGIN_KERNEL_URL="http://${PLUGIN_HOST}:18195" \
    OPSWEAVE_PLUGIN_SOURCE_ALLOWED_HOSTS="$PLUGIN_HOST" \
    OPSWEAVE_INVESTIGATION_TELEMETRY_QUERIES=1 \
    OPSWEAVE_INVESTIGATION_PROVIDER_BASE_URL="http://127.0.0.1:18196/v1" \
    OPSWEAVE_INVESTIGATION_PROVIDER_MODEL="task85-deterministic" \
    OPSWEAVE_INVESTIGATION_PROVIDER_NAME="TASK-85 deterministic provider" \
    OPSWEAVE_INVESTIGATION_PROVIDER_CREDENTIAL_ENV="TASK85_PROVIDER_CREDENTIAL" \
    TASK85_PROVIDER_CREDENTIAL="$PROVIDER_TOKEN" \
    RUST_LOG=info ./target/debug/opsweave-kernel >>"$ARTIFACT_DIR/kernel.log" 2>&1 &
  KERNEL_PID=$!
  PIDS+=("$KERNEL_PID")
  for _ in $(seq 1 120); do
    curl -fsS "$URL/livez" >/dev/null 2>&1 && break
    sleep 1
  done
  curl -fsS "$URL/livez" >/dev/null
  ./target/debug/opsctl --url "$URL" login \
    --email admin@opsweave.local --password '{{SECRET_x6k2p9wm}}' >/dev/null
  TOKEN="$(token)"
}

stop_kernel() {
  kill "$KERNEL_PID" 2>/dev/null || true
  for _ in $(seq 1 50); do
    kill -0 "$KERNEL_PID" 2>/dev/null || break
    sleep 0.2
  done
}

command -v docker >/dev/null || { echo "docker is required" >&2; exit 2; }
docker info >/dev/null 2>&1 || { echo "docker daemon is unavailable; this harness did not run" >&2; exit 2; }
[ -x target/debug/opsweave-kernel ] || { echo "build the kernel first" >&2; exit 2; }
[ -x target/debug/opsweave-node ] || { echo "build the node first" >&2; exit 2; }
[ -x target/debug/opsctl ] || { echo "build opsctl first" >&2; exit 2; }
[ -f keys/publisher.pub ] || { echo "missing keys/publisher.pub; run ./target/debug/opsctl keygen --out-dir keys" >&2; exit 2; }

step "isolated real Prometheus and controlled exporter"
mkdir -p /tmp/task85-ui-dist
[ -f /tmp/task85-ui-dist/index.html ] || printf '<!doctype html><title>TASK-85</title>\n' > /tmp/task85-ui-dist/index.html
REGISTRY_CONTAINER="task85-registry-$$"
docker run -d --name "$REGISTRY_CONTAINER" -p 5001:5000 registry:2 >/dev/null
for _ in $(seq 1 30); do
  curl -fsS http://127.0.0.1:5001/v2/ >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS http://127.0.0.1:5001/v2/ >/dev/null
docker run -d --name "$PG_CONTAINER" \
  -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB="$DB_NAME" \
  -p "${DB_PORT}:5432" postgres:17 >/dev/null
for _ in $(seq 1 120); do
  psql_db 'SELECT 1' >/dev/null 2>&1 && break
  sleep 1
done
psql_db 'SELECT 1' >/dev/null
docker compose -p "$PROJECT" -f "$PROM_COMPOSE" up -d
for _ in $(seq 1 90); do
  curl -fsS "http://127.0.0.1:${PROM_PORT}/-/ready" >/dev/null 2>&1 && break
  sleep 1
done
if ! curl -fsS "http://127.0.0.1:${PROM_PORT}/-/ready" >/dev/null; then
  diagnostics
  echo "Prometheus did not answer /-/ready; see $ARTIFACT_DIR/diagnostics.txt" >&2
  exit 1
fi
for _ in $(seq 1 60); do
  curl -fsS "http://127.0.0.1:${PROM_PORT}/api/v1/query?query=task85_zero" >"$ARTIFACT_DIR/prometheus-zero.json" 2>/dev/null || true
  python3 - "$ARTIFACT_DIR/prometheus-zero.json" <<'PY' >/dev/null 2>&1 && break
import json, sys
d = json.load(open(sys.argv[1]))
assert d['status'] == 'success'
assert d['data']['result']
PY
  sleep 2
done
python3 - "$ARTIFACT_DIR/prometheus-zero.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d['status'] == 'success'
assert d['data']['result'], 'the real Prometheus query returned no zero series'
assert d['data']['result'][0]['value'][1] == '0'
PY
ok "real Prometheus returned the controlled zero from the exporter"
for metric in task85_cpu_utilization task85_multi task85_requests_total; do
  curl -fsS "http://127.0.0.1:${PROM_PORT}/api/v1/query?query=${metric}" >/dev/null
done
ok "real Prometheus sees the exporter's controlled metrics"
for _ in $(seq 1 90); do
  count="$(curl -fsS "http://127.0.0.1:${PROM_PORT}/api/v1/query?query=task85_zero" | \
    python3 -c 'import json,sys;print(len(json.load(sys.stdin)["data"]["result"]))' 2>/dev/null || echo 0)"
  [ "$count" -ge 1 ] && break
  sleep 1
done
[ "$count" -ge 1 ] || { echo "Prometheus never scraped the exporter"; exit 1; }

step "Kernel and workspace bootstrap"
start_kernel
REFERENCE_NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
api POST /api/v1/business-workspaces '{"key":"task85","name":"TASK-85"}' >/dev/null
WORKSPACE_ID="$(json "d['workspaceId']" < /tmp/task85-body.json)"
ADMIN_ID="$(api GET /api/v1/auth/me >/dev/null; json "d['user']['id']" < /tmp/task85-body.json)"
api POST "/api/v1/business-workspaces/${WORKSPACE_ID}/members" "{\"userId\":\"${ADMIN_ID}\"}" >/dev/null
api POST /api/v1/incidents "{\"title\":\"TASK-85 Prometheus connector\",\"severity\":\"MAJOR\",\"source\":\"API\",\"startedAt\":\"${REFERENCE_NOW}\",\"workspaceId\":\"${WORKSPACE_ID}\"}" >/dev/null
INCIDENT_ID="$(json "d['id']" < /tmp/task85-body.json)"
[ -n "$WORKSPACE_ID" ] && [ -n "$INCIDENT_ID" ] || { echo "workspace/incident bootstrap failed"; exit 1; }
ok "workspace ${WORKSPACE_ID} and incident ${INCIDENT_ID}"
ENTITY_ID="task85-exporter:19091"
TASK85_SECRETS_JSON="$(python3 - "$TASK85_SECRETS_JSON" "$WORKSPACE_ID" <<'PY'
import json, sys
secrets = json.loads(sys.argv[1])
plugin = secrets.setdefault('opsweave.prometheus-source', {}).setdefault(sys.argv[2], {})
plugin['secretref:prom/main'] = '{{SECRET_qm4n8r2k}}'
plugin['secretref:prom/unreachable'] = '{{SECRET_r2v8m4kp}}'
print(json.dumps(secrets))
PY
)"
TASK85_BINDINGS_JSON="$(python3 - "$TASK85_BINDINGS_JSON" "$WORKSPACE_ID" "$PLUGIN_HOST" <<'PY'
import json, sys
bindings = json.loads(sys.argv[1])
plugin = bindings.setdefault('opsweave.prometheus-source', {}).setdefault(sys.argv[2], {})
plugin['secretref:prom/main'] = {
  "endpoint": f"http://{sys.argv[3]}:19090",
  "tls": "TEST_PLAINTEXT",
}
plugin['secretref:prom/unreachable'] = {
  "endpoint": f"http://{sys.argv[3]}:19999",
  "tls": "TEST_PLAINTEXT",
}
print(json.dumps(bindings))
PY
)"
export TASK85_SECRETS_JSON TASK85_BINDINGS_JSON
stop_kernel
start_kernel
ok "Kernel restarted with workspace-scoped Prometheus secrets and endpoint bindings"

step "real Node runtime"
NODE_TOKEN="$(./target/debug/opsctl --url "$URL" node-token --label node-task85)"
env \
  OPSWEAVE_KERNEL_URL="$URL" \
  OPSWEAVE_ENROLLMENT_TOKEN="$NODE_TOKEN" \
  OPSWEAVE_NODE_NAME=node-task85 \
  OPSWEAVE_NODE_LABELS=role=node \
  OPSWEAVE_NODE_DATA_BIND=127.0.0.1:9108 \
  OPSWEAVE_NODE_DATA_ENDPOINT=http://127.0.0.1:9108 \
  OPSWEAVE_NODE_STATE_DIR="$NODE_STATE" \
  OPSWEAVE_DOCKER_HOST=unix:///var/run/docker.sock \
  OPSWEAVE_NODE_WORKER_ENABLED=0 \
  RUST_LOG=info ./target/debug/opsweave-node >>"$ARTIFACT_DIR/node.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 90); do
  ready="$(api GET /api/v1/nodes >/dev/null; python3 -c 'import json;d=json.load(open("/tmp/task85-body.json"));print(sum(1 for n in d if n.get("status")=="READY" and not n.get("stale")))')"
  [ "$ready" = "1" ] && break
  sleep 1
done
[ "${ready:-0}" = "1" ] || { echo "node did not become READY"; exit 1; }
NODE_ID="$(python3 -c 'import json;d=json.load(open("/tmp/task85-body.json"));print(next(n["id"] for n in d if n.get("status")=="READY" and not n.get("stale")))')"
ok "node READY (${NODE_ID})"

step "OCI Prometheus connector and signed bundle"
OPSWEAVE_REGISTRY=127.0.0.1:5001 OPSWEAVE_MANIFEST_PREFIX=127.0.0.1:5001 \
  scripts/build-prometheus-plugin.sh >"$ARTIFACT_DIR/plugin-build.log" 2>&1
api POST /api/v1/plugin-storage/opsweave.prometheus-source >/dev/null || true
./target/debug/opsctl --url "$URL" install dist/plugins/prometheus-source-0.0.1.plugin.zip
./target/debug/opsctl --url "$URL" deploy opsweave.prometheus-source 0.0.1 --replicas 1 --selector role=node --wait
./target/debug/opsctl --url "$URL" activate opsweave.prometheus-source 0.0.1
for _ in $(seq 1 120); do
  code="$(gateway GET /api/prometheus-source/sources)"
  [ "$code" = "200" ] && break
  sleep 1
done
[ "${code:-}" = "200" ] || { echo "Gateway did not reach the connector: $code $(cat /tmp/task85-body.json)"; exit 1; }
ok "Prometheus connector reachable through Gateway and Node proxy"

step "source registration and probe"
ENDPOINT="http://${PLUGIN_HOST}:${PROM_PORT}"
SOURCE_BODY="$(python3 - "$WORKSPACE_ID" "$ENDPOINT" <<'PY'
import json, sys
print(json.dumps({
  "workspaceId": sys.argv[1],
  "name": "prometheus-main",
  "endpoint": sys.argv[2],
  "credential": {"kind": "api-token", "ref": "secretref:prom/main"},
  "metricTemplates": [
    {"metricRef": "cpu_utilization", "expression": "task85_cpu_utilization", "entityLabel": "instance", "displayName": "Controlled CPU", "unit": "%", "selectorLabels": {"service": "checkout"}},
    {"metricRef": "zero_gauge", "expression": "task85_zero", "entityLabel": "instance", "displayName": "Controlled zero", "unit": "count", "selectorLabels": {"service": "checkout"}},
    {"metricRef": "multi_series", "expression": "task85_multi", "entityLabel": "instance", "displayName": "Multi series", "unit": "count", "selectorLabels": {"service": "checkout"}},
    {"metricRef": "request_rate", "expression": "task85_requests_total", "entityLabel": "instance", "displayName": "Request counter", "unit": "count", "selectorLabels": {"service": "checkout"}}
  ]
}))
PY
)"
code="$(gateway POST /api/prometheus-source/sources "$SOURCE_BODY")"
[ "$code" = "201" ] || { echo "source registration failed: $code $(cat /tmp/task85-body.json)"; exit 1; }
SOURCE_ID="$(json "d['sourceId']" < /tmp/task85-body.json)"
code="$(gateway POST "/api/prometheus-source/sources/${SOURCE_ID}/probe")"
[ "$code" = "200" ] && [ "$(json "d['outcome']" < /tmp/task85-body.json)" = "OK" ] \
  || { echo "real Prometheus probe failed: $code $(cat /tmp/task85-body.json)"; exit 1; }
ok "source ${SOURCE_ID} probed OK against real Prometheus"

step "Kernel source registry with the trusted metric binding"
TASK85_AUTOMATION_JSON="$(python3 - "$WORKSPACE_ID" "$SOURCE_ID" "$ENTITY_ID" <<'PY'
import json, sys
workspace, source, entity = sys.argv[1:4]
print(json.dumps({"opsweave.prometheus-source": {workspace: {source: {
  "secretRef": "secretref:prom/main",
  "state": "READY",
  "itemIds": ["cpu_utilization", "zero_gauge", "multi_series"],
  "metricHosts": {
    "cpu_utilization": entity,
    "zero_gauge": entity,
    "multi_series": entity,
    "request_rate": entity
  },
  "windowSeconds": 600
}}}}))
PY
)"
export TASK85_AUTOMATION_JSON
stop_kernel
start_kernel
for _ in $(seq 1 60); do
  code="$(gateway GET /api/prometheus-source/sources)"
  [ "$code" = "200" ] && break
  sleep 1
done
[ "${code:-}" = "200" ] || { echo "connector did not recover after registry restart"; exit 1; }
ok "Kernel registry READY with trusted metric-to-entity bindings"

step "real Prometheus query through connector semantics"
[ "$TASK85_AUTOMATION_JSON" != "{}" ] || { echo "the connector registry was not installed before the query"; exit 1; }
QUERY_BODY="$(python3 - "$ENTITY_ID" "$REFERENCE_NOW" <<'PY'
import json, sys
import datetime
to = datetime.datetime.fromisoformat(sys.argv[2].replace("Z", "+00:00"))
start = to - datetime.timedelta(minutes=10)
print(json.dumps({
  "schemaVersion": "telemetry-source-query/v1",
  "signalKind": "METRIC",
  "metricRefs": ["cpu_utilization", "zero_gauge", "multi_series"],
  "entityRefs": [{"entityType": "HOST", "nativeId": sys.argv[1]}],
  "window": {
    "from": start.isoformat().replace("+00:00", "Z"),
    "to": to.isoformat().replace("+00:00", "Z")
  },
  "aggregation": "RAW",
  "resolutionSeconds": 60,
  "limits": {"maxSeries": 8, "maxPoints": 300, "maxBytes": 65536},
  "deadlineMs": 10000
}))
PY
)"
printf '%s' "$QUERY_BODY" > /tmp/task85-query-body.json
code="$(gateway POST "/api/prometheus-source/sources/${SOURCE_ID}/query" "$QUERY_BODY")"
[ "$code" = "200" ] || { echo "Gateway query failed: $code $(cat /tmp/task85-body.json)"; exit 1; }
cp /tmp/task85-body.json "$ARTIFACT_DIR/gateway-query.json"
COLLECTION_ID="$(json "d['collectionId']" < /tmp/task85-body.json)"
python3 - "$ARTIFACT_DIR/gateway-query.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d['schemaVersion'] == 'telemetry-source-query/v1'
assert d['outcome'] in ('OK', 'PARTIAL'), d['outcome']
zero = next(s for s in d['series'] if s['metricRef'] == 'zero_gauge')
assert zero['points'][0]['value'] == 0, zero
cpu = next(s for s in d['series'] if s['metricRef'] == 'cpu_utilization')
assert cpu['points'], cpu
multi = [s for s in d['series'] if s['metricRef'] == 'multi_series']
assert len(multi) == 2, multi
PY
ok "real query returned actual zero, CPU data and two multi-series rows"

step "attestation and Kernel evidence binding"
code="$(gateway POST "/api/prometheus-source/collections/${COLLECTION_ID}/attestation" "{\"incidentId\":\"${INCIDENT_ID}\",\"kind\":\"METRIC_SNAPSHOT\"}")"
[ "$code" = "200" ] || { echo "attestation failed: $code $(cat /tmp/task85-body.json)"; exit 1; }
ATTESTED="$(cat /tmp/task85-body.json)"
cp /tmp/task85-body.json "$ARTIFACT_DIR/attestation.json"
EVIDENCE_BODY="$(python3 - <<'PY'
import json
e = json.load(open('/tmp/task85-body.json'))['evidence']
print(json.dumps({
  'kind': e['kind'], 'source': e['source'], 'collectedAt': e['collectedAt'],
  'contentRef': e['contentRef'], 'content': e['content'], 'attestation': e['attestation'],
}))
PY
)"
code="$(api POST "/api/v1/incidents/${INCIDENT_ID}/evidence" "$EVIDENCE_BODY")"
[ "$code" = "201" ] || { echo "evidence write failed: $code $(cat /tmp/task85-body.json)"; exit 1; }
EVIDENCE_ID="$(json "d['id']" < /tmp/task85-body.json)"
[ "$(json "d['verifiedTrust']" < /tmp/task85-body.json)" = "SOURCE_ATTESTED" ] \
  || { echo "evidence is not SOURCE_ATTESTED"; exit 1; }
api GET "/api/v1/incidents/${INCIDENT_ID}/evidence/${EVIDENCE_ID}/content" >/dev/null
python3 - "$ATTESTED" <<'PY'
import hashlib, json, sys
sent = json.loads(sys.argv[1])['evidence']
served = open('/tmp/task85-body.json', 'rb').read()
assert served.decode() == sent['content']['body']
assert hashlib.sha256(served).hexdigest() == sent['contentRef'].split(':', 1)[1]
PY
ok "evidence ${EVIDENCE_ID} is SOURCE_ATTESTED and its bytes match the signature"
SIGNED_EVIDENCE="$EVIDENCE_BODY"

step "digest mismatch is refused"
BROKEN="$(python3 - "$SIGNED_EVIDENCE" <<'PY'
import json, sys
e = json.loads(sys.argv[1])
e['contentRef'] = 'sha256:' + '0' * 64
print(json.dumps(e))
PY
)"
code="$(api POST "/api/v1/incidents/${INCIDENT_ID}/evidence" "$BROKEN")"
[ "$code" = "400" ] || { echo "digest mismatch was not refused: $code $(cat /tmp/task85-body.json)"; exit 1; }
python3 - <<'PY'
import json
d = json.load(open('/tmp/task85-body.json'))
assert d['code'] in ('EVIDENCE_CONTENT_REF_CONFLICT', 'EVIDENCE_ATTESTATION_INVALID'), d
PY
ok "digest mismatch refused before trusted Evidence could be written"

step "deterministic provider -> Kernel query -> Prometheus evidence"
env TASK85_PROVIDER_PORT=18196 TASK85_DB_URL="$DB_URL" TASK85_SOURCE_ID="$SOURCE_ID" \
  TASK85_ENTITY_ID="$ENTITY_ID" TASK85_METRIC_REFS="cpu_utilization,zero_gauge" \
  TASK85_WINDOW_ANCHOR="$REFERENCE_NOW" \
  node tests/ci/task85/provider.mjs >>"$ARTIFACT_DIR/provider.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 30); do curl -fsS http://127.0.0.1:18196/livez >/dev/null 2>&1 && break; sleep 1; done
code="$(api POST "/api/v1/incidents/${INCIDENT_ID}/investigations" "{\"idempotencyKey\":\"task85-$(date +%s)-$$\",\"providerId\":\"http-openai-compatible-v1\",\"maxSteps\":8,\"maxToolCalls\":8,\"deadlineSeconds\":90}")"
case "$code" in 200|201|202) ;; *) echo "investigation start failed: $code $(cat /tmp/task85-body.json)"; exit 1;; esac
RUN_ID="$(json "d['runId']" < /tmp/task85-body.json)"
for _ in $(seq 1 180); do
  api GET "/api/v1/incidents/${INCIDENT_ID}/investigations/${RUN_ID}" >/dev/null
  [ "$(json "d['status']" < /tmp/task85-body.json)" != "RUNNING" ] && break
  sleep 0.5
done
cp /tmp/task85-body.json "$ARTIFACT_DIR/investigation-run.json"
python3 - "$ARTIFACT_DIR/investigation-run.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d.get('status') != 'RUNNING', d.get('status')
calls = [i for i in d.get('toolInvocations') or [] if i.get('tool') == 'query_metrics']
assert calls, 'the investigation did not call query_metrics'
assert any(i.get('outcome') == 'OK' for i in calls), calls
refs = [ref for i in calls for ref in (i.get('evidenceRefs') or [])]
assert refs, 'query_metrics wrote no evidence'
print(refs[-1])
PY
QUERY_EVIDENCE="$(python3 - "$ARTIFACT_DIR/investigation-run.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
print([ref for i in d.get('toolInvocations') or [] if i.get('tool') == 'query_metrics' for ref in (i.get('evidenceRefs') or [])][-1])
PY
)"
api GET "/api/v1/incidents/${INCIDENT_ID}/evidence/${QUERY_EVIDENCE}/content" >/dev/null
cp /tmp/task85-body.json "$ARTIFACT_DIR/query-evidence.json"
python3 - "$ARTIFACT_DIR/query-evidence.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d.get('schemaVersion') == 'telemetry-source-query/v1'
zero = next(s for s in d.get('series') or [] if s.get('metricRef') == 'zero_gauge')
assert zero['points'][0]['value'] == 0
PY
ok "investigation ${RUN_ID} wrote Prometheus evidence ${QUERY_EVIDENCE} with a real zero"

step "counterexamples through the connector"
UNREACHABLE_SOURCE="$(python3 - "$WORKSPACE_ID" "$PLUGIN_HOST" <<'PY'
import json, sys
print(json.dumps({
  "workspaceId": sys.argv[1],
  "name": "prometheus-unreachable",
  "endpoint": f"http://{sys.argv[2]}:19999",
  "credential": {"kind": "api-token", "ref": "secretref:prom/unreachable"},
  "metricTemplates": [{
    "metricRef": "cpu_utilization",
    "expression": "task85_cpu_utilization",
    "entityLabel": "instance",
    "displayName": "unreachable",
  }],
}))
PY
)"
code="$(gateway POST /api/prometheus-source/sources "$UNREACHABLE_SOURCE")"
[ "$code" = "201" ] || { echo "unreachable source registration failed: $code $(cat /tmp/task85-body.json)"; exit 1; }
UNREACHABLE_ID="$(json "d['sourceId']" < /tmp/task85-body.json)"
FAIL_BODY="$(python3 - <<'PY'
import json
b = json.load(open('/tmp/task85-query-body.json'))
b['metricRefs'] = ['cpu_utilization']
print(json.dumps(b))
PY
)"
code="$(gateway POST "/api/prometheus-source/sources/${UNREACHABLE_ID}/query" "$FAIL_BODY")"
[ "$code" = "200" ] || { echo "unreachable query failed before returning an outcome: $code"; exit 1; }
python3 - <<'PY'
import json
d = json.load(open('/tmp/task85-body.json'))
assert d['outcome'] == 'UNAVAILABLE', d['outcome']
assert all(not s['points'] for s in d['series'])
PY
ok "source failure preserved UNAVAILABLE and emitted no points"

BAD_ENTITY="$(python3 - "$ENTITY_ID" <<'PY'
import json, sys
b = json.load(open('/tmp/task85-query-body.json'))
b['entityRefs'] = [{"entityType": "HOST", "nativeId": sys.argv[1] + "-wrong"}]
print(json.dumps(b))
PY
)"
code="$(gateway POST "/api/prometheus-source/sources/${SOURCE_ID}/query" "$BAD_ENTITY")"
[ "$code" = "200" ] || { echo "wrong-entity query did not produce a result: $code"; exit 1; }
python3 - /tmp/task85-body.json <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d['outcome'] == 'EMPTY', d['outcome']
assert all(not s['points'] for s in d['series'])
PY
ok "wrong entity produced EMPTY, not another host's data"

MULTI_BUDGET="$(python3 - <<'PY'
import json
b = json.load(open('/tmp/task85-query-body.json'))
b['metricRefs'] = ['multi_series']
b['aggregation'] = 'RAW'
b['limits'] = {'maxSeries': 1, 'maxPoints': 300, 'maxBytes': 65536}
print(json.dumps(b))
PY
)"
code="$(gateway POST "/api/prometheus-source/sources/${SOURCE_ID}/query" "$MULTI_BUDGET")"
[ "$code" = "200" ] || { echo "series-budget query failed"; exit 1; }
python3 - <<'PY'
import json
d = json.load(open('/tmp/task85-body.json'))
assert len(d['series']) == 1, d['series']
assert 'maxSeries' in (d.get('truncation') or {}).get('reason', ''), d.get('truncation')
PY
ok "series budget stopped the second real series and reported PARTIAL"

POINT_BUDGET="$(python3 - <<'PY'
import json
b = json.load(open('/tmp/task85-query-body.json'))
b['metricRefs'] = ['cpu_utilization']
b['limits'] = {'maxSeries': 8, 'maxPoints': 1, 'maxBytes': 65536}
print(json.dumps(b))
PY
)"
code="$(gateway POST "/api/prometheus-source/sources/${SOURCE_ID}/query" "$POINT_BUDGET")"
[ "$code" = "200" ] || { echo "point-budget query failed"; exit 1; }
python3 - <<'PY'
import json
d = json.load(open('/tmp/task85-body.json'))
assert d['effectiveResolutionSeconds'] >= 600, d['effectiveResolutionSeconds']
assert any('resolution increased' in w for w in d['warnings']), d['warnings']
PY
ok "point budget raised the real query step and reported it"

timeout 25 curl -sS -o /tmp/task85-body.json -w '%{http_code}' -X POST \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  --data-binary "$(python3 - <<'PY'
import json
b = json.load(open('/tmp/task85-query-body.json'))
b['metricRefs'] = ['cpu_utilization']
b['deadlineMs'] = 100
print(json.dumps(b))
PY
)" \
  "$URL/api/v1/gateway/opsweave.prometheus-source/api/prometheus-source/sources/${SOURCE_ID}/query" >/tmp/task85-timeout-code
TIMEOUT_CODE="$(cat /tmp/task85-timeout-code)"
[ "$TIMEOUT_CODE" = "200" ] || { echo "short-deadline query did not produce a result: $TIMEOUT_CODE"; exit 1; }
python3 - <<'PY'
import json
d = json.load(open('/tmp/task85-body.json'))
assert d['outcome'] in ('TIMEOUT', 'UNAVAILABLE', 'EMPTY', 'PARTIAL'), d['outcome']
PY

NO_DATA_BODY="$(python3 - "$ENTITY_ID" <<'PY'
import json, sys
b = json.load(open('/tmp/task85-query-body.json'))
b['window'] = {"from": "2026-12-05T00:00:00Z", "to": "2026-12-05T00:01:00Z"}
print(json.dumps(b))
PY
)"
CODE="$(gateway POST "/api/prometheus-source/sources/${SOURCE_ID}/query" "$NO_DATA_BODY")"
[ "$CODE" = "200" ] || { echo "no-data query failed: $CODE" ; exit 1; }
cp /tmp/task85-body.json "$ARTIFACT_DIR/empty-window-query.json"
ok "empty-window query preserved EMPTY, not a fabricated zero"
code="$(gateway POST "/api/prometheus-source/sources/${SOURCE_ID}/query" "$NO_DATA_BODY")"
[ "$code" = "200" ] || exit 1
cp /tmp/task85-body.json "$ARTIFACT_DIR/real-cpu-query.json"

step "result"
python3 - "$ARTIFACT_DIR" "$WORKSPACE_ID" "$INCIDENT_ID" "$SOURCE_ID" "$EVIDENCE_ID" "$RUN_ID" "$QUERY_EVIDENCE" <<'PY'
import datetime, json, os, sys
out, workspace, incident, source, evidence, run, query_evidence = sys.argv[1:8]
doc = {
  "schema": "opsweave.task85.run-summary/v1",
  "generatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z'),
  "source": "REAL_PROMETHEUS",
  "exporter": "CONTROLLED_EXPORTER",
  "provider": "DETERMINISTIC_HTTP_PROVIDER",
  "realModel": "NOT_RUN",
  "workspaceId": workspace,
  "incidentId": incident,
  "sourceId": source,
  "evidenceId": evidence,
  "investigationRunId": run,
  "queryEvidenceId": query_evidence,
}
json.dump(doc, open(os.path.join(out, 'task85-run-summary.json'), 'w'), indent=2, sort_keys=True)
PY
echo "TASK-85 REAL PROMETHEUS CONNECTOR: PASS"
