#!/usr/bin/env bash
# Scenario D: ONE bounded investigation over TWO real telemetry sources.
#
# A real Zabbix 7.0 server and a real Prometheus 2.55.1 + controlled exporter
# are both registered in one workspace. One Node runtime runs both shipped OCI
# connectors. A deterministic provider asks the Kernel for a Zabbix query and a
# Prometheus query in the same run and cites both attested Evidence rows.
#
# This is still a provider, not a model: realModel is NOT_RUN.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

URL="http://127.0.0.1:18198"
DB_PORT="${TASK90D_DB_PORT:-55437}"
DB_NAME=opsweave_task90d
DB_URL="postgres://postgres:postgres@127.0.0.1:${DB_PORT}/${DB_NAME}"
PLUGIN_HOST="${OPSWEAVE_TASK90D_PLUGIN_HOST:-host.docker.internal}"
ARTIFACT_DIR="${TASK90D_ARTIFACT_DIR:-$(mktemp -d /tmp/task90d-evidence.XXXXXX)}"
PROM_PORT="${TASK90D_PROMETHEUS_PORT:-19092}"
PROM_EXPORTER_PORT="${TASK90D_EXPORTER_PORT:-19093}"
ZABBIX_PORT="${TASK90D_ZABBIX_PORT:-18092}"
PROJECT="task90d-$$"
PG_CONTAINER="task90d-pg-$$"
ZABBIX_PROJECT="task90d-zabbix-$$"
NODE_STATE="$(mktemp -d /tmp/opsweave-task90d-node.XXXXXX)"
OPSCTL_HOME="$(mktemp -d /tmp/opsweave-task90d-home.XXXXXX)"
export HOME="$OPSCTL_HOME"
PIDS=()
mkdir -p "$ARTIFACT_DIR" /tmp/task90d-ui-dist
[ -f /tmp/task90d-ui-dist/index.html ] || printf '<!doctype html><title>TASK-90D</title>\n' > /tmp/task90d-ui-dist/index.html

ok() { printf 'PASS  %s\n' "$*"; }
step() { printf '\n######## %s ########\n' "$*"; }
json() { python3 -c "import json,sys;d=json.load(sys.stdin);print($1)" 2>/dev/null; }
token() { python3 -c 'import json,os;print(json.load(open(os.path.expanduser("~/.opsweave/session.json")))["token"])'; }
psql_db() { docker exec -e PGPASSWORD=postgres "$PG_CONTAINER" psql -U postgres -d "$DB_NAME" -tAc "$1"; }

cleanup() {
  for pid in "${PIDS[@]:-}"; do kill "$pid" 2>/dev/null || true; done
  if [ -n "${NODE_ID:-}" ]; then
    docker ps --filter "label=opsweave.node-id=$NODE_ID" --format '{{.ID}}' | while read -r cid; do
      docker rm -f "$cid" >/dev/null 2>&1 || true
    done
  fi
  docker compose -p "$PROJECT" -f tests/ci/task85/docker-compose.prometheus.yml down -v >/dev/null 2>&1 || true
  docker compose -p "$ZABBIX_PROJECT" -f tests/ci/task70/docker-compose.zabbix.yml down -v >/dev/null 2>&1 || true
  docker rm -f "$PG_CONTAINER" "${REGISTRY_CONTAINER:-}" >/dev/null 2>&1 || true
  rm -rf "$NODE_STATE" "$OPSCTL_HOME"
}
trap cleanup EXIT

api() {
  local method="$1" path="$2" body="${3:-}"
  local args=(-sS -m 30 -o /tmp/task90d-body.json -w '%{http_code}' -X "$method" -H "Authorization: Bearer $TOKEN")
  [ -n "$body" ] && args+=(-H 'content-type: application/json' --data-binary "$body")
  curl "${args[@]}" "$URL$path"
}
gateway() {
  local plugin="$1" method="$2" path="$3" body="${4:-}"
  local args=(-sS -m 30 -o /tmp/task90d-body.json -w '%{http_code}' -X "$method" -H "Authorization: Bearer $TOKEN")
  [ -n "$body" ] && args+=(-H 'content-type: application/json' --data-binary "$body")
  curl "${args[@]}" "$URL/api/v1/gateway/$plugin$path"
}
op_api() {
  local method="$1" path="$2" body="${3:-}"
  local args=(-sS -m 30 -o /tmp/task90d-body.json -w '%{http_code}' -X "$method" -b "$OP_JAR" -H "x-csrf-token: $OP_CSRF")
  [ -n "$body" ] && args+=(-H 'content-type: application/json' --data-binary "$body")
  curl "${args[@]}" "$URL$path"
}
start_kernel() { # $1 secrets, $2 bindings, $3 automation sources
  local secrets="$1" bindings="$2" automation="${3:-}"
  env \
    DATABASE_URL="$DB_URL" OPSWEAVE_BIND=0.0.0.0:18198 OPSWEAVE_PUBLIC_URL="$URL" \
    OPSWEAVE_WEB_DIST=/tmp/task90d-ui-dist OPSWEAVE_DATA_DIR=/tmp/task90d-data \
    OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL=admin@opsweave.local \
    OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD='{{SECRET_k3m8v2xq}}' \
    OPSWEAVE_BOOTSTRAP_ADMIN_NAME='Scenario D Admin' \
    OPSWEAVE_DEV_PUBLISHER_ID=trusted-team OPSWEAVE_DEV_PUBLISHER_PUBLIC_KEY="$(cat keys/publisher.pub)" \
    OPSWEAVE_ALLOW_INSECURE_NODE_TRANSPORT=1 OPSWEAVE_ALLOWED_NODE_DATA_HOSTS=127.0.0.1,localhost \
    OPSWEAVE_EVIDENCE_ADAPTERS="zbx-main:{{SECRET_aa2d4m7t}},prom-main:{{SECRET_bb7k3n5w}}" \
    OPSWEAVE_EVIDENCE_ADAPTER_PLUGINS="zbx-main:opsweave.zabbix-source,prom-main:opsweave.prometheus-source" \
    OPSWEAVE_PLUGIN_SECRETS="$secrets" OPSWEAVE_PLUGIN_CREDENTIAL_BINDINGS="$bindings" \
    OPSWEAVE_AUTOMATION_SOURCES="$automation" OPSWEAVE_ALLOW_INSECURE_SOURCE_ENDPOINTS=1 \
    OPSWEAVE_PLUGIN_DB_HOST="$PLUGIN_HOST" OPSWEAVE_PLUGIN_KERNEL_URL="http://${PLUGIN_HOST}:18198" \
    OPSWEAVE_PLUGIN_SOURCE_ALLOWED_HOSTS="$PLUGIN_HOST" \
    OPSWEAVE_INVESTIGATION_TELEMETRY_QUERIES=1 \
    OPSWEAVE_INVESTIGATION_PROVIDER_BASE_URL="http://127.0.0.1:18199/v1" \
    OPSWEAVE_INVESTIGATION_PROVIDER_MODEL="scenario-d-deterministic" \
    OPSWEAVE_INVESTIGATION_PROVIDER_NAME="Scenario D deterministic provider" \
    OPSWEAVE_INVESTIGATION_PROVIDER_CREDENTIAL_ENV="TASK90D_PROVIDER_CREDENTIAL" \
    TASK90D_PROVIDER_CREDENTIAL="test-provider-no-real-credential" \
    RUST_LOG=info ./target/debug/opsweave-kernel >>"$ARTIFACT_DIR/kernel.log" 2>&1 &
  KERNEL_PID=$!
  PIDS+=("$KERNEL_PID")
  for _ in $(seq 1 120); do curl -fsS "$URL/livez" >/dev/null 2>&1 && break; sleep 1; done
  curl -fsS "$URL/livez" >/dev/null
  ./target/debug/opsctl --url "$URL" login --email admin@opsweave.local --password '{{SECRET_k3m8v2xq}}' >/dev/null
  TOKEN="$(token)"
}
stop_kernel() {
  kill "$KERNEL_PID" 2>/dev/null || true
  for _ in $(seq 1 50); do kill -0 "$KERNEL_PID" 2>/dev/null || break; sleep 0.2; done
  for _ in $(seq 1 50); do curl -fsS "$URL/livez" >/dev/null 2>&1 || break; sleep 0.2; done
}

command -v docker >/dev/null || { echo "docker is required" >&2; exit 2; }
docker info >/dev/null 2>&1 || { echo "docker daemon unavailable; Scenario D did not run" >&2; exit 2; }
for bin in target/debug/opsweave-kernel target/debug/opsweave-node target/debug/opsctl; do
  [ -x "$bin" ] || { echo "missing $bin" >&2; exit 2; }
done
[ -f keys/publisher.pub ] || { echo "missing keys/publisher.pub" >&2; exit 2; }

step "isolated registry, PostgreSQL, real Prometheus and real Zabbix"
REGISTRY_CONTAINER="task90d-registry-$$"
docker run -d --name "$REGISTRY_CONTAINER" -p 5001:5000 registry:2 >/dev/null
for _ in $(seq 1 30); do curl -fsS http://127.0.0.1:5001/v2/ >/dev/null 2>&1 && break; sleep 1; done
curl -fsS http://127.0.0.1:5001/v2/ >/dev/null
docker run -d --name "$PG_CONTAINER" -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB="$DB_NAME" \
  -p "${DB_PORT}:5432" postgres:17 >/dev/null
for _ in $(seq 1 120); do psql_db 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
psql_db 'SELECT 1' >/dev/null
# The Prometheus config names `task85-exporter:19091`. Give this stack the same
# service DNS name (distinct container name) rather than editing the shared,
# already-accepted TASK-85 fixture. Two `docker compose -p` projects can use the
# same service name without collision, but the container_name below is explicit.
TASK85_PROMETHEUS_PORT="$PROM_PORT" TASK85_EXPORTER_PORT="$PROM_EXPORTER_PORT" \
  docker compose -p "$PROJECT" -f tests/ci/task85/docker-compose.prometheus.yml up -d
for _ in $(seq 1 90); do curl -fsS "http://127.0.0.1:${PROM_PORT}/-/ready" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "http://127.0.0.1:${PROM_PORT}/-/ready" >/dev/null
for _ in $(seq 1 60); do
  curl -fsS "http://127.0.0.1:${PROM_PORT}/api/v1/query?query=task85_cpu_utilization" >"$ARTIFACT_DIR/prometheus-cpu.json" 2>/dev/null || true
  python3 - "$ARTIFACT_DIR/prometheus-cpu.json" <<'PY' >/dev/null 2>&1 && break
import json,sys
d=json.load(open(sys.argv[1])); assert d['data']['result']
PY
  sleep 2
done
python3 - "$ARTIFACT_DIR/prometheus-cpu.json" <<'PY'
import json,sys
d=json.load(open(sys.argv[1])); assert d['status']=='success' and d['data']['result']
PY
ok "real Prometheus returned the controlled CPU series"
export TASK70_ZABBIX_DB_PASSWORD="$(python3 -c 'import secrets;print(secrets.token_hex(24))')"
TASK70_ZABBIX_PORT="$ZABBIX_PORT" docker compose -p "$ZABBIX_PROJECT" -f tests/ci/task70/docker-compose.zabbix.yml up -d
for _ in $(seq 1 180); do
  curl -fsS -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","method":"apiinfo.version","params":{},"id":1}' \
    "http://127.0.0.1:${ZABBIX_PORT}/api_jsonrpc.php" 2>/dev/null | grep -q '"result"' && break
  sleep 2
done
curl -fsS -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","method":"apiinfo.version","params":{},"id":1}' \
  "http://127.0.0.1:${ZABBIX_PORT}/api_jsonrpc.php" | grep -q '"result"'
WEB_CID="$(docker compose -p "$ZABBIX_PROJECT" -f tests/ci/task70/docker-compose.zabbix.yml ps -q zabbix-web)"
WEB_IP="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$WEB_CID")"
[ -n "$WEB_IP" ] || { echo "cannot resolve the Zabbix web container" >&2; exit 1; }
ok "real Zabbix 7.0 answers on ${ZABBIX_PORT} (web ${WEB_IP})"

step "provision a real Zabbix metric and a fresh trigger"
ZABBIX_JSON="$ARTIFACT_DIR/zabbix-provision.private.json"
python3 tests/ci/task70/zabbix_provision.py \
  --base-url "http://127.0.0.1:${ZABBIX_PORT}/api_jsonrpc.php" \
  --host-name "task90d-workload-$(date +%s)" --trapper-host "$WEB_IP" --out "$ZABBIX_JSON" \
  >"$ARTIFACT_DIR/zabbix-provision-summary.json"
python3 - "$ZABBIX_JSON" "$ARTIFACT_DIR/zabbix-provision.json" <<'PY'
import json,sys
d=json.load(open(sys.argv[1])); d.pop('apiToken',None); json.dump(d,open(sys.argv[2],'w'),indent=2,sort_keys=True)
PY
read_field() { python3 -c "import json,sys;print(json.load(open(sys.argv[1]))[sys.argv[2]])" "$ZABBIX_JSON" "$1"; }
ZABBIX_TOKEN="$(read_field apiToken)"
ZABBIX_HOST_ID="$(read_field hostId)"
ZABBIX_ITEM_ID="$(read_field itemId)"
ZABBIX_TRIGGER_ID="$(read_field triggerId)"
[ -n "$ZABBIX_TOKEN" ] && [ -n "$ZABBIX_HOST_ID" ] && [ -n "$ZABBIX_ITEM_ID" ] && [ -n "$ZABBIX_TRIGGER_ID" ] \
  || { echo "Zabbix provisioning was incomplete" >&2; exit 1; }
ok "real Zabbix host ${ZABBIX_HOST_ID}, item ${ZABBIX_ITEM_ID}, trigger ${ZABBIX_TRIGGER_ID}"

step "Kernel bootstrap and one workspace"
start_kernel '{}' '{}'
api POST /api/v1/business-workspaces '{"key":"task90d","name":"Scenario D"}' >/dev/null
WORKSPACE_ID="$(json "d['workspaceId']" < /tmp/task90d-body.json)"
ADMIN_ID="$(api GET /api/v1/auth/me >/dev/null; json "d['user']['id']" < /tmp/task90d-body.json)"
api POST "/api/v1/business-workspaces/${WORKSPACE_ID}/members" "{\"userId\":\"${ADMIN_ID}\"}" >/dev/null
[ -n "$WORKSPACE_ID" ] || { echo "workspace bootstrap failed" >&2; exit 1; }
ok "workspace ${WORKSPACE_ID}"

step "Kernel restart with both plugins' workspace-scoped secrets"
SECRETS_JSON="$(python3 - "$WORKSPACE_ID" "$ZABBIX_TOKEN" <<'PY'
import json,sys
print(json.dumps({
  'opsweave.zabbix-source': {sys.argv[1]: {'secretref:zabbix/main': sys.argv[2]}},
  'opsweave.prometheus-source': {sys.argv[1]: {'secretref:prom/main': '{{SECRET_qm4n8r2k}}'}},
}))
PY
)"
BINDINGS_JSON="$(python3 - "$WORKSPACE_ID" "$PLUGIN_HOST" "$ZABBIX_PORT" "$PROM_PORT" <<'PY'
import json,sys
ws,host,zbx,prom=sys.argv[1:5]
print(json.dumps({
  'opsweave.zabbix-source': {ws: {'secretref:zabbix/main': {'endpoint': f'http://{host}:{zbx}/api_jsonrpc.php','tls':'TEST_PLAINTEXT'}}},
  'opsweave.prometheus-source': {ws: {'secretref:prom/main': {'endpoint': f'http://{host}:{prom}','tls':'TEST_PLAINTEXT'}}},
}))
PY
)"
stop_kernel
start_kernel "$SECRETS_JSON" "$BINDINGS_JSON"
ok "Kernel restarted with both workspace-scoped bindings"

step "real Node runtime"
NODE_TOKEN="$(./target/debug/opsctl --url "$URL" node-token --label node-d)"
env \
  OPSWEAVE_KERNEL_URL="$URL" OPSWEAVE_ENROLLMENT_TOKEN="$NODE_TOKEN" OPSWEAVE_NODE_NAME=node-d \
  OPSWEAVE_NODE_LABELS=role=node OPSWEAVE_NODE_DATA_BIND=127.0.0.1:9109 \
  OPSWEAVE_NODE_DATA_ENDPOINT=http://127.0.0.1:9109 OPSWEAVE_NODE_STATE_DIR="$NODE_STATE" \
  OPSWEAVE_DOCKER_HOST=unix:///var/run/docker.sock OPSWEAVE_NODE_WORKER_ENABLED=0 \
  RUST_LOG=info ./target/debug/opsweave-node >"$ARTIFACT_DIR/node.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 90); do
  api GET /api/v1/nodes >/dev/null
  ready="$(python3 -c 'import json;d=json.load(open("/tmp/task90d-body.json"));print(sum(1 for n in d if n.get("status")=="READY" and not n.get("stale")))' 2>/dev/null || echo 0)"
  [ "$ready" = "1" ] && break
  sleep 1
done
[ "${ready:-0}" = "1" ] || { echo "node did not become READY" >&2; exit 1; }
NODE_ID="$(python3 -c 'import json;d=json.load(open("/tmp/task90d-body.json"));print(next(n["id"] for n in d if n.get("status")=="READY" and not n.get("stale")))')"
ok "node READY (${NODE_ID})"

step "build and install both shipped OCI connectors"
OPSWEAVE_REGISTRY=127.0.0.1:5001 OPSWEAVE_MANIFEST_PREFIX=127.0.0.1:5001 scripts/build-zabbix-plugin.sh >"$ARTIFACT_DIR/zabbix-build.log" 2>&1
OPSWEAVE_REGISTRY=127.0.0.1:5001 OPSWEAVE_MANIFEST_PREFIX=127.0.0.1:5001 scripts/build-prometheus-plugin.sh >"$ARTIFACT_DIR/prometheus-build.log" 2>&1
for pair in "opsweave.zabbix-source:zabbix-source" "opsweave.prometheus-source:prometheus-source"; do
  plugin="${pair%%:*}"; name="${pair##*:}"
  api POST "/api/v1/plugin-storage/${plugin}" >/dev/null || true
  ./target/debug/opsctl --url "$URL" install "dist/plugins/${name}-0.0.1.plugin.zip"
  ./target/debug/opsctl --url "$URL" deploy "$plugin" 0.0.1 --replicas 1 --selector role=node --wait
  ./target/debug/opsctl --url "$URL" activate "$plugin" 0.0.1
done
for _ in $(seq 1 120); do
  a="$(gateway opsweave.zabbix-source GET /api/zabbix-source/sources)"
  b="$(gateway opsweave.prometheus-source GET /api/prometheus-source/sources)"
  [ "$a" = "200" ] && [ "$b" = "200" ] && break
  sleep 1
done
[ "${a:-}" = "200" ] && [ "${b:-}" = "200" ] || { echo "one connector is unreachable through the Gateway" >&2; exit 1; }
ok "both OCI connectors reachable through the Gateway and Node proxy"

step "two sources registered in the SAME workspace"
ZBX_SOURCE_BODY="$(python3 - "$WORKSPACE_ID" "$PLUGIN_HOST" "$ZABBIX_PORT" <<'PY'
import json,sys
print(json.dumps({
  'workspaceId': sys.argv[1], 'name': 'zabbix-d',
  'endpoint': f'http://{sys.argv[2]}:{sys.argv[3]}/api_jsonrpc.php',
  'credential': {'kind': 'api-token', 'ref': 'secretref:zabbix/main'},
}))
PY
)"
code="$(gateway opsweave.zabbix-source POST /api/zabbix-source/sources "$ZBX_SOURCE_BODY")"
[ "$code" = "201" ] || { echo "Zabbix source registration failed: $code $(cat /tmp/task90d-body.json)" >&2; exit 1; }
ZBX_SOURCE_ID="$(json "d['sourceId']" < /tmp/task90d-body.json)"
PROM_SOURCE_BODY="$(python3 - "$WORKSPACE_ID" "$PLUGIN_HOST" "$PROM_PORT" <<'PY'
import json,sys
print(json.dumps({
  'workspaceId': sys.argv[1], 'name': 'prometheus-d',
  'endpoint': f'http://{sys.argv[2]}:{sys.argv[3]}',
  'credential': {'kind': 'api-token', 'ref': 'secretref:prom/main'},
  'metricTemplates': [
    {'metricRef': 'cpu_utilization', 'expression': 'task85_cpu_utilization', 'entityLabel': 'instance', 'displayName': 'Controlled CPU', 'unit': '%', 'selectorLabels': {'service': 'checkout'}},
    {'metricRef': 'zero_gauge', 'expression': 'task85_zero', 'entityLabel': 'instance', 'displayName': 'Controlled zero', 'unit': 'count', 'selectorLabels': {'service': 'checkout'}},
  ],
}))
PY
)"
code="$(gateway opsweave.prometheus-source POST /api/prometheus-source/sources "$PROM_SOURCE_BODY")"
[ "$code" = "201" ] || { echo "Prometheus source registration failed: $code $(cat /tmp/task90d-body.json)" >&2; exit 1; }
PROM_SOURCE_ID="$(json "d['sourceId']" < /tmp/task90d-body.json)"
[ "$ZBX_SOURCE_ID" != "$PROM_SOURCE_ID" ] || { echo "the two sources share an id" >&2; exit 1; }
ok "Zabbix ${ZBX_SOURCE_ID} and Prometheus ${PROM_SOURCE_ID} in workspace ${WORKSPACE_ID}"

step "Kernel registry with one bounded binding per source and a metric binding"
PROM_ENTITY="$(curl -fsS "http://127.0.0.1:${PROM_PORT}/api/v1/query?query=task85_cpu_utilization" | \
  python3 -c 'import json,sys;d=json.load(sys.stdin);print(next(iter(d["data"]["result"][0]["metric"].values())) if False else d["data"]["result"][0]["metric"]["instance"])')"
[ -n "$PROM_ENTITY" ] || { echo "Prometheus returned no instance entity" >&2; exit 1; }
AUTOMATION_JSON="$(python3 - "$WORKSPACE_ID" "$ZBX_SOURCE_ID" "$ZABBIX_ITEM_ID" "$ZABBIX_HOST_ID" "$PROM_SOURCE_ID" "$PROM_ENTITY" <<'PY'
import json,sys
ws,zbx,item,host,prom,entity=sys.argv[1:7]
print(json.dumps({
  'opsweave.zabbix-source': {ws: {zbx: {
    'secretRef': 'secretref:zabbix/main', 'state': 'READY',
    'itemIds': [item], 'metricHosts': {item: host}, 'windowSeconds': 1800,
  }}},
  'opsweave.prometheus-source': {ws: {prom: {
    'secretRef': 'secretref:prom/main', 'state': 'READY',
    'itemIds': ['cpu_utilization'], 'metricHosts': {'cpu_utilization': entity},
    'windowSeconds': 1800,
  }}},
}))
PY
)"
stop_kernel
start_kernel "$SECRETS_JSON" "$BINDINGS_JSON" "$AUTOMATION_JSON"
ok "Kernel registry has both sources READY with trusted metric bindings"

step "incident, operator session, and the dual-source provider"
OP_EMAIL="task90d-op-$(date +%s)-$$@example.invalid"
code="$(api POST /api/v1/users "{\"email\":\"${OP_EMAIL}\",\"displayName\":\"Scenario D operator\",\"password\":\"g13b18-operator-password-1\",\"role\":\"operator\"}")"
[ "$code" = "200" ] || { echo "operator account failed: $code $(cat /tmp/task90d-body.json)" >&2; exit 1; }
OP_ID="$(json "d['id']" < /tmp/task90d-body.json)"
code="$(api POST "/api/v1/business-workspaces/${WORKSPACE_ID}/members" "{\"userId\":\"${OP_ID}\"}")"
case "$code" in 200|201) ;; *) echo "operator membership failed: $code" >&2; exit 1;; esac
OP_JAR="$(mktemp)"
OP_LOGIN="$(curl -sS -c "$OP_JAR" -H 'content-type: application/json' \
  -d "{\"email\":\"${OP_EMAIL}\",\"password\":\"g13b18-operator-password-1\"}" "$URL/api/v1/auth/login")"
OP_CSRF="$(printf '%s' "$OP_LOGIN" | json "d['csrfToken']")"
[ -n "$OP_CSRF" ] || { echo "operator login failed" >&2; exit 1; }
# The operator creates the incident: the default operator row rule is
# owner=caller, so an admin-created incident would be invisible to this session.
code="$(op_api POST /api/v1/incidents "{\"title\":\"Scenario D dual-source incident\",\"severity\":\"MAJOR\",\"source\":\"API\",\"startedAt\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"workspaceId\":\"${WORKSPACE_ID}\"}")"
case "$code" in 200|201) ;; *) echo "operator incident creation failed: $code $(cat /tmp/task90d-body.json)" >&2; exit 1;; esac
INCIDENT_ID="$(json "d['id']" < /tmp/task90d-body.json)"
env SCENARIO_D_PROVIDER_PORT=18199 SCENARIO_D_DB_URL="$DB_URL" \
  SCENARIO_D_ZABBIX_SOURCE_ID="$ZBX_SOURCE_ID" SCENARIO_D_ZABBIX_HOST_ID="$ZABBIX_HOST_ID" \
  SCENARIO_D_ZABBIX_ITEM_ID="$ZABBIX_ITEM_ID" SCENARIO_D_PROM_SOURCE_ID="$PROM_SOURCE_ID" \
  SCENARIO_D_PROM_HOST_ID="$PROM_ENTITY" \
  node tests/ci/task90/scenario_d_provider.mjs >"$ARTIFACT_DIR/provider.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 30); do curl -fsS http://127.0.0.1:18199/livez >/dev/null 2>&1 && break; sleep 1; done
curl -fsS http://127.0.0.1:18199/livez >/dev/null
code="$(op_api POST "/api/v1/incidents/${INCIDENT_ID}/investigations" "{\"idempotencyKey\":\"scenario-d-$(date +%s)-$$\",\"providerId\":\"http-openai-compatible-v1\",\"maxSteps\":10,\"maxToolCalls\":10,\"deadlineSeconds\":120}")"
case "$code" in 200|201|202) ;; *) echo "Scenario D run did not start: $code $(cat /tmp/task90d-body.json)" >&2; exit 1;; esac
RUN_ID="$(json "d['runId']" < /tmp/task90d-body.json)"
[ -n "$RUN_ID" ] || { echo "Scenario D run returned no runId: $(cat /tmp/task90d-body.json)" >&2; exit 1; }
for _ in $(seq 1 240); do
  [ "$(json "d['status']" < /tmp/task90d-body.json)" != "RUNNING" ] && break
  sleep 0.5
  op_api GET "/api/v1/incidents/${INCIDENT_ID}/investigations/${RUN_ID}" >/dev/null
done
cp /tmp/task90d-body.json "$ARTIFACT_DIR/scenario-d-run.json"
node tests/ci/task90/assert_scenario_d.mjs "$ARTIFACT_DIR/scenario-d-run.json" >"$ARTIFACT_DIR/scenario-d-verdict.json"
ok "Scenario D lifecycle verified with two sources in one bounded run"

step "result"
python3 - "$ARTIFACT_DIR" "$WORKSPACE_ID" "$INCIDENT_ID" "$ZBX_SOURCE_ID" "$PROM_SOURCE_ID" "$RUN_ID" <<'PY'
import datetime,json,os,sys
out,workspace,incident,zbx,prom,run=sys.argv[1:7]
verdict=json.load(open(os.path.join(out,'scenario-d-verdict.json')))
json.dump({
 'schema':'opsweave.task90d.run-summary/v1',
 'generatedAt':datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00','Z'),
 'scenario':'D',
 'verdict':'DUAL_SOURCE_BOUNDED_INVESTIGATION_VERIFIED',
 'workspaceId':workspace,'incidentId':incident,'investigationRunId':run,
 'zabbixSourceId':zbx,'prometheusSourceId':prom,'realModel':'NOT_RUN',
 'provider':'DETERMINISTIC_HTTP_PROVIDER','zabbixQueryEvidence':verdict['zabbixEvidenceId'],
 'prometheusQueryEvidence':verdict['prometheusEvidenceId'],
}, open(os.path.join(out,'task90d-run-summary.json'),'w'), indent=2, sort_keys=True)
PY
echo "TASK-90 SCENARIO D DUAL-SOURCE: PASS"
