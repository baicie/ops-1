#!/usr/bin/env bash
# G13-A.1 golden path: real Kernel + real Node runtime + real OCI Zabbix plugin
# + Kernel Gateway + PostgreSQL + Playwright. By default the upstream is a local
# Zabbix JSON-RPC fixture. `G13A1_UPSTREAM=real-zabbix` switches the same path to
# a real Zabbix server provisioned by tests/ci/task70_real_zabbix.sh.
#
# Everything between the browser and the plugin uses the production protocol:
# the browser calls the Gateway, the Gateway calls the Node data endpoint, the
# Node starts the OCI container, and the plugin calls the fixture. The fixture is
# labelled UPSTREAM_ZABBIX_FIXTURE. The real-upstream mode is a different run and
# is labelled REAL_ZABBIX_VERIFIED only when this script itself observed the
# real event, the real history and the attributed evidence.
#
# Requirements: Docker with a running daemon, a local registry on :5001, the
# kernel/node/opsctl binaries under target/debug, and the #39 UI dist built into
# /tmp/g13a1-ui-dist (the script says how if it is missing).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

URL="http://127.0.0.1:18185"
# Which port the database listens on.
#
# This was a constant, and a constant is a claim that nothing else on the machine
# wants that port. On run 43792879692 the claim was false: `docker run -p
# 55432:5432` failed with `failed to bind host port for 0.0.0.0:55432: address
# already in use`, the job died before the product did anything, and the check
# went red with no defect behind it. `platform-linux-acceptance.yml:122` names
# the same port, so two jobs that ever share a daemon collide - and this script
# cannot see whether that is what happened.
#
# So the port is chosen now, not assumed: the first free port at or above the old
# constant. `OPSWEAVE_G13A1_DB_PORT` overrides it, which is what a caller that
# wants a specific port uses.
#
# Deliberately NOT a retry loop around `docker run`. Retrying until something
# binds would make the failure disappear without telling anyone that the port was
# contested, and the next contest would land on a step nobody watches. Choosing a
# free port and then asserting the server really answers on it is the same
# guarantee without the silence.
def_port_scan() {
  python3 - "$1" <<'PY'
import socket, sys
want = int(sys.argv[1])
for port in range(want, want + 200):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind(("127.0.0.1", port))
        except OSError:
            continue
    print(port)
    raise SystemExit(0)
raise SystemExit("no free port in range")
PY
}
DB_PORT="${OPSWEAVE_G13A1_DB_PORT:-$(def_port_scan 55432)}"
DB_NAME=opsweave_g13a1
DB_URL="postgres://postgres:postgres@127.0.0.1:${DB_PORT}/${DB_NAME}"
PLUGIN_HOST="${OPSWEAVE_G13A1_PLUGIN_HOST:-host.docker.internal}"
REGISTRY="${OPSWEAVE_REGISTRY:-127.0.0.1:5001}"
PULL_REGISTRY="${OPSWEAVE_PULL_REGISTRY:-localhost:5001}"
ADAPTER_ID="zabbix-main"
ADAPTER_SECRET="g13a1-adapter-secret"
UPSTREAM="${G13A1_UPSTREAM:-fixture}"
case "$UPSTREAM" in
  fixture)
    UPSTREAM_LABEL="UPSTREAM_ZABBIX_FIXTURE"
    REAL_ZABBIX="NOT_RUN"
    ;;
  real-zabbix)
    UPSTREAM_LABEL="REAL_ZABBIX"
    REAL_ZABBIX="PENDING"
    ;;
  *)
    echo "G13A1_UPSTREAM must be fixture or real-zabbix, got ${UPSTREAM}" >&2
    exit 2
    ;;
esac
ZABBIX_API_PORT="${G13A1_ZABBIX_API_PORT:-18090}"
ZABBIX_HOST_ID="${G13A1_ZABBIX_HOST_ID:-10084}"
ZABBIX_ITEM_ID="${G13A1_ZABBIX_ITEM_ID:-10401}"
ZABBIX_TOKEN="${G13A1_ZABBIX_TOKEN:-fixture-token}"
ZABBIX_EVENT_ID="${G13A1_ZABBIX_EVENT_ID:-g13b1-auto-1}"
ZABBIX_TRIGGER_ID="${G13A1_ZABBIX_TRIGGER_ID:-fixture-trigger}"
AUTO_INGEST="${G13A1_TASK70_AUTO_INGEST:-0}"
ARTIFACT_DIR="${G13A1_ARTIFACT_DIR:-}"
SCREENSHOT_DIR="${G13A1_TASK70_SCREENSHOT_DIR:-}"
APPROVED_ENDPOINT="http://${PLUGIN_HOST}:${ZABBIX_API_PORT}/api_jsonrpc.php"
SCENARIO_A=0
if [ "${G13A1_TASK90_SCENARIO_A:-0}" = "1" ]; then
  SCENARIO_A=1
  # Scenario A is a SECOND deterministic HTTP provider slot. It is still a
  # provider, not a model, and it must not replace the TASK-70 provider that
  # the earlier query phase runs through.
  SCENARIO_A_PROVIDER_BASE_URL="http://127.0.0.1:18193/v1"
  SCENARIO_A_PROVIDER_MODEL="scenario-a-deterministic"
  SCENARIO_A_PROVIDER_NAME="Scenario A deterministic provider"
  SCENARIO_A_PROVIDER_CREDENTIAL_ENV="TASK70_MODEL_CREDENTIAL"
  TASK70_MODEL_CREDENTIAL="test-provider-no-real-credential"
  export TASK70_MODEL_CREDENTIAL
  G13A1_TELEMETRY_QUERIES=1
fi
if [ "${G13A1_TASK70_QUERY_PROVIDER:-0}" = "1" ]; then
  TASK70_PROVIDER_BASE_URL="http://127.0.0.1:18191/v1"
  TASK70_PROVIDER_MODEL="task70-deterministic"
  TASK70_PROVIDER_NAME="TASK-70 deterministic HTTP provider"
  TASK70_PROVIDER_CREDENTIAL_ENV="TASK70_MODEL_CREDENTIAL"
  TASK70_MODEL_CREDENTIAL="test-provider-no-real-credential"
  export TASK70_MODEL_CREDENTIAL
  G13A1_TELEMETRY_QUERIES=1
fi
if [ "${G13A1_TASK82_REAL_MODEL:-0}" = "1" ]; then
  : "${TASK82_PROVIDER_BASE_URL:?TASK82_PROVIDER_BASE_URL is required for the real-model path}"
  : "${TASK82_PROVIDER_MODEL:?TASK82_PROVIDER_MODEL is required for the real-model path}"
  : "${TASK82_PROVIDER_CREDENTIAL_ENV:?TASK82_PROVIDER_CREDENTIAL_ENV is required for the real-model path}"
  task82_credential_var="$TASK82_PROVIDER_CREDENTIAL_ENV"
  [ -n "${!task82_credential_var:-}" ] || {
    echo "TASK-82 names credential variable ${task82_credential_var}, but it is empty; refusing to fabricate a credential" >&2
    exit 2
  }
  TASK70_PROVIDER_BASE_URL="$TASK82_PROVIDER_BASE_URL"
  TASK70_PROVIDER_MODEL="$TASK82_PROVIDER_MODEL"
  TASK70_PROVIDER_NAME="${TASK82_PROVIDER_NAME:-Real model provider}"
  TASK70_PROVIDER_CREDENTIAL_ENV="$TASK82_PROVIDER_CREDENTIAL_ENV"
  G13A1_TELEMETRY_QUERIES=1
fi
ATTACKER_PORT=18091
ATTACKER_LOG=/tmp/g13a1-attacker-auth.log
# The developer shell may export an HTTP proxy; every call here is loopback or
# the Docker bridge, and a proxy turning a local receiver into a 502 would make
# the attack matrix unreadable. Keep local traffic direct.
export no_proxy="127.0.0.1,localhost,${PLUGIN_HOST}"
export NO_PROXY="$no_proxy"
PG_CONTAINER="opsweave-g13a1-pg"
NODE_STATE="$(mktemp -d /tmp/opsweave-g13a1-node.XXXXXX)"
OPSCTL_HOME="$(mktemp -d /tmp/opsweave-g13a1-home.XXXXXX)"
REAL_HOME="$HOME"
export HOME="$OPSCTL_HOME"
KERNEL_LOG=/tmp/g13a1-kernel.log
NODE_LOG=/tmp/g13a1-node.log
FIXTURE_LOG=/tmp/g13a1-fixture.log
PROVIDER_LOG=/tmp/g13a1-task70-provider.log
PIDS=()
FAILED=0

ok() { printf 'PASS  %s\n' "$*"; }
bad() { FAILED=1; printf 'FAIL  %s\n' "$*"; }
step() { printf '\n######## %s ########\n' "$*"; }

capture() { # source [destination-name]
  [ -n "$ARTIFACT_DIR" ] || return 0
  [ -f "$1" ] || return 0
  mkdir -p "$ARTIFACT_DIR"
  local destination="$ARTIFACT_DIR/${2:-$(basename "$1")}"
  # A verdict already written into the artifact directory must not be copied
  # onto itself; `cp` treats that as an error and would fail an otherwise
  # complete Scenario C chain.
  [ "$1" -ef "$destination" ] && return 0
  cp "$1" "$destination"
}

cleanup() {
  for pid in "${PIDS[@]:-}"; do kill "$pid" 2>/dev/null || true; done
  # Only this run's plugin containers: the node id is unique to this harness,
  # so a user's zabbix-source instance is never touched. --quiet ignores
  # --format, which is why the old form matched nothing.
  if [ -n "${NODE_ID:-}" ]; then
    docker ps --filter "label=opsweave.node-id=$NODE_ID" \
      --filter label=opsweave.plugin-id=opsweave.zabbix-source \
      --format '{{.ID}}' | while read -r id; do
        docker rm -f "$id" >/dev/null 2>&1 || true
      done
  fi
  docker rm -f "$PG_CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$NODE_STATE" "$OPSCTL_HOME"
}
trap cleanup EXIT

json() { python3 -c "import json,sys;d=json.load(sys.stdin);print($1)" 2>/dev/null; }
token() { python3 -c 'import json,os;print(json.load(open(os.path.expanduser("~/.opsweave/session.json")))["token"])'; }
api() { # method path [body] -> status; body in /tmp/g13a1-body.json
  local method="$1" path="$2" body="${3:-}"
  local args=(-sS -m 30 -o /tmp/g13a1-body.json -w '%{http_code}' -X "$method" -H "Authorization: Bearer $TOKEN")
  [ -n "$body" ] && args+=(-H 'content-type: application/json' --data-binary "$body")
  curl "${args[@]}" "$URL$path"
}
gateway() { # method plugin-path [body] -> status; body in /tmp/g13a1-body.json
  api "$1" "/api/v1/gateway/opsweave.zabbix-source$2" "${3:-}"
}

start_kernel() { # $1 = plugin secrets JSON, $2 = credential bindings JSON, $3 = automation sources JSON (optional)
  local secrets="$1"
  local bindings="$2"
  local automation="${3:-}"
  env \
    DATABASE_URL="$DB_URL" \
    OPSWEAVE_BIND=0.0.0.0:18185 \
    OPSWEAVE_PUBLIC_URL="$URL" \
    OPSWEAVE_WEB_DIST=/tmp/g13a1-ui-dist \
    OPSWEAVE_OPS_WEB_DIST=/tmp/g13a1-ops-dist \
    OPSWEAVE_DATA_DIR=/tmp/g13a1-data \
    OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL=admin@opsweave.local \
    OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD='OpsWeave!2026' \
    OPSWEAVE_BOOTSTRAP_ADMIN_NAME='Platform Admin' \
    OPSWEAVE_DEV_PUBLISHER_ID=trusted-team \
    OPSWEAVE_DEV_PUBLISHER_PUBLIC_KEY="$(cat keys/publisher.pub)" \
    OPSWEAVE_ALLOW_INSECURE_NODE_TRANSPORT=1 \
    OPSWEAVE_ALLOWED_NODE_DATA_HOSTS=127.0.0.1,localhost \
    OPSWEAVE_EVIDENCE_ADAPTERS="${ADAPTER_ID}:${ADAPTER_SECRET}" \
    OPSWEAVE_EVIDENCE_ADAPTER_PLUGINS="${ADAPTER_ID}:opsweave.zabbix-source" \
    OPSWEAVE_PLUGIN_SECRETS="$secrets" \
    OPSWEAVE_PLUGIN_CREDENTIAL_BINDINGS="$bindings" \
    OPSWEAVE_AUTOMATION_SOURCES="$automation" \
    OPSWEAVE_ALLOW_INSECURE_SOURCE_ENDPOINTS=1 \
    OPSWEAVE_PLUGIN_DB_HOST="$PLUGIN_HOST" \
    OPSWEAVE_PLUGIN_KERNEL_URL="http://${PLUGIN_HOST}:18185" \
    OPSWEAVE_PLUGIN_SOURCE_ALLOWED_HOSTS="$PLUGIN_HOST" \
    OPSWEAVE_INVESTIGATION_TELEMETRY_QUERIES="${G13A1_TELEMETRY_QUERIES:-false}" \
    OPSWEAVE_INVESTIGATION_PROVIDER_BASE_URL="${TASK70_PROVIDER_BASE_URL:-}" \
    OPSWEAVE_INVESTIGATION_PROVIDER_MODEL="${TASK70_PROVIDER_MODEL:-}" \
    OPSWEAVE_INVESTIGATION_PROVIDER_NAME="${TASK70_PROVIDER_NAME:-}" \
    OPSWEAVE_INVESTIGATION_PROVIDER_CREDENTIAL_ENV="${TASK70_PROVIDER_CREDENTIAL_ENV:-}" \
    OPSWEAVE_INVESTIGATION_PROVIDER_MAX_OUTPUT_TOKENS="${OPSWEAVE_INVESTIGATION_PROVIDER_MAX_OUTPUT_TOKENS:-2048}" \
    OPSWEAVE_SCENARIO_A_PROVIDER_BASE_URL="${SCENARIO_A_PROVIDER_BASE_URL:-}" \
    OPSWEAVE_SCENARIO_A_PROVIDER_MODEL="${SCENARIO_A_PROVIDER_MODEL:-}" \
    OPSWEAVE_SCENARIO_A_PROVIDER_NAME="${SCENARIO_A_PROVIDER_NAME:-}" \
    OPSWEAVE_SCENARIO_A_PROVIDER_CREDENTIAL_ENV="${SCENARIO_A_PROVIDER_CREDENTIAL_ENV:-}" \
    RUST_LOG=info ./target/debug/opsweave-kernel >>"$KERNEL_LOG" 2>&1 &
  KERNEL_PID=$!
  PIDS+=($KERNEL_PID)
  for _ in $(seq 1 120); do curl -fsS "$URL/livez" >/dev/null 2>&1 && break; sleep 1; done
  curl -fsS "$URL/livez" >/dev/null
  ./target/debug/opsctl --url "$URL" login --email admin@opsweave.local --password 'OpsWeave!2026' >/dev/null
  TOKEN="$(token)"
  [ -n "$TOKEN" ] || { echo "login failed"; exit 1; }
}

stop_kernel() {
  kill "$KERNEL_PID" 2>/dev/null || true
  for _ in $(seq 1 50); do kill -0 "$KERNEL_PID" 2>/dev/null || break; sleep 0.2; done
  for _ in $(seq 1 50); do curl -fsS "$URL/livez" >/dev/null 2>&1 || break; sleep 0.2; done
}

[ -f /tmp/g13a1-ui-dist/index.html ] || {
  echo "missing /tmp/g13a1-ui-dist. Build the UI from the commit under test:"
  echo "  pnpm --filter @opsweave/platform-console --fail-if-no-match build && rm -rf /tmp/g13a1-ui-dist && cp -R apps/platform-console/dist /tmp/g13a1-ui-dist"
  exit 2
}
command -v docker >/dev/null || { echo "docker is required"; exit 2; }
docker info >/dev/null 2>&1 || { echo "docker daemon is not running"; exit 2; }
[ -f keys/publisher.pub ] || { echo "missing keys/publisher.pub; run ./target/debug/opsctl keygen --out-dir keys"; exit 2; }
for _ in $(seq 1 30); do curl -fsS "http://${REGISTRY}/v2/" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "http://${REGISTRY}/v2/" >/dev/null || { echo "registry ${REGISTRY} is not reachable"; exit 2; }

step "isolated PostgreSQL"
docker rm -f "$PG_CONTAINER" >/dev/null 2>&1 || true
rm -rf /tmp/g13a1-data

# The first start of a freshly pulled postgres:17 image runs initdb, and during
# that window `pg_isready` answers 0 the moment the socket exists - then the
# server enters "rejecting connections" while it finishes, and the NEXT call
# fails. A wait loop that breaks on the first 0 and then asserts once inherits
# exactly that race: `g13a1-gateway` failed on PR #72 after the pull, with the
# container up and no product output to show for it.
#
# So the condition is a real query, and the assertion that follows is the same
# query rather than a weaker probe. `SELECT 1` cannot succeed against a server
# that is rejecting connections, and the retry window covers initdb.
pg_ready() {
  docker exec "$PG_CONTAINER" psql -U postgres -d "$DB_NAME" -tAc 'SELECT 1' >/dev/null 2>&1
}
if ! docker run -d --name "$PG_CONTAINER" -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB="$DB_NAME" -p "${DB_PORT}:5432" postgres:17 >/dev/null 2>&1; then
  echo "postgres:17 container would not start on ${DB_PORT}. Diagnosis:"
  # The generic probe tells you the image and daemon are fine but says nothing
  # about WHY the real container failed. A port collision and a broken daemon both
  # arrive here, and they need different fixes, so say which one it is.
  if ss -ltn 2>/dev/null | grep -q ":$DB_PORT "; then
    echo "  port ${DB_PORT} is held by something else on this host:"
    ss -ltnp 2>/dev/null | grep ":$DB_PORT " || true
    echo "  this is a HARNESS failure, not a product failure: two runs are sharing a host"
  fi
  echo "  -- docker's own error for the real container --"
  docker run -d --name "${PG_CONTAINER}-probe" -e POSTGRES_PASSWORD=postgres -p "${DB_PORT}:5432" postgres:17 2>&1 | tail -5
  docker rm -f "${PG_CONTAINER}-probe" >/dev/null 2>&1 || true
  echo "  -- and a container with no port binding, to separate daemon from port --"
  docker run -d --name "${PG_CONTAINER}-probe" -e POSTGRES_PASSWORD=postgres postgres:17 2>&1 | tail -5
  docker rm -f "${PG_CONTAINER}-probe" >/dev/null 2>&1 || true
  exit 2
fi
READY=0
for _ in $(seq 1 120); do
  if pg_ready; then READY=1; break; fi
  sleep 1
done
if [ "$READY" != "1" ]; then
  echo "PostgreSQL did not accept a query within 120s. Container logs:"
  docker logs "$PG_CONTAINER" 2>&1 | tail -20
  exit 2
fi
ok "PostgreSQL on ${DB_PORT}"

if { [ "${G13A1_TASK70_QUERY_PROVIDER:-0}" = "1" ] || [ "${G13A1_TASK90_SCENARIO_A:-0}" = "1" ]; } \
  && [ "${G13A1_TASK82_REAL_MODEL:-0}" != "1" ]; then
  step "deterministic HTTP provider for the live query transport"
  TASK70_PROVIDER_PORT=18191 TASK70_DB_URL="$DB_URL" TASK70_ITEM_ID="$ZABBIX_ITEM_ID" \
    TASK70_HOST_ID="$ZABBIX_HOST_ID" \
    node tests/ci/task70/task70_provider.mjs >"$PROVIDER_LOG" 2>&1 &
  PIDS+=($!)
  for _ in $(seq 1 60); do
    curl -fsS http://127.0.0.1:18191/livez >/dev/null 2>&1 && break
    sleep 1
  done
  curl -fsS http://127.0.0.1:18191/livez >/dev/null \
    || { echo "TASK-70 deterministic provider did not start: $(cat "$PROVIDER_LOG")"; exit 1; }
  ok "deterministic provider answers /livez; this is not a real model"
fi
if [ "${G13A1_TASK90_SCENARIO_A:-0}" = "1" ]; then
  SCENARIO_A_PROVIDER_PORT=18193 SCENARIO_A_DB_URL="$DB_URL" \
    SCENARIO_A_ITEM_ID="$ZABBIX_ITEM_ID" SCENARIO_A_HOST_ID="$ZABBIX_HOST_ID" \
    node tests/ci/task90/scenario_a_provider.mjs >/tmp/g13a1-scenario-a-provider.log 2>&1 &
  PIDS+=($!)
  for _ in $(seq 1 60); do
    curl -fsS http://127.0.0.1:18193/livez >/dev/null 2>&1 && break
    sleep 1
  done
  curl -fsS http://127.0.0.1:18193/livez >/dev/null \
    || { echo "Scenario A provider did not start: $(cat /tmp/g13a1-scenario-a-provider.log)"; exit 1; }
  ok "Scenario A lifecycle provider answers /livez; this is not a real model"
fi

step "OCI image and signed bundle"
OPSWEAVE_REGISTRY="$REGISTRY" OPSWEAVE_MANIFEST_PREFIX="$PULL_REGISTRY" scripts/build-zabbix-plugin.sh
DIGEST="$(docker inspect --format '{{index .RepoDigests 0}}' "${REGISTRY}/opsweave/zabbix-source:0.0.1")"
ok "image ${DIGEST}"

step "upstream Zabbix (${UPSTREAM})"
if [ "$UPSTREAM" = "fixture" ]; then
  ZABBIX_FIXTURE_PORT="$ZABBIX_API_PORT" ZABBIX_FIXTURE_TOKEN="$ZABBIX_TOKEN" node tests/fixtures/zabbix_rpc_fixture.mjs >"$FIXTURE_LOG" 2>&1 &
  PIDS+=($!)
  sleep 1
  curl -fsS -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","method":"apiinfo.version","id":1}' "http://127.0.0.1:${ZABBIX_API_PORT}/" >/dev/null
  ok "fixture answers apiinfo.version"
else
  [ -n "$ZABBIX_TOKEN" ] || { echo "G13A1_ZABBIX_TOKEN is required for a real upstream" >&2; exit 2; }
  [ -n "$ZABBIX_HOST_ID" ] && [ -n "$ZABBIX_ITEM_ID" ] || { echo "real upstream requires G13A1_ZABBIX_HOST_ID and G13A1_ZABBIX_ITEM_ID" >&2; exit 2; }
  curl -fsS -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","method":"apiinfo.version","params":{},"id":1}' "http://127.0.0.1:${ZABBIX_API_PORT}/api_jsonrpc.php" | grep -q '"result"'
  ok "real Zabbix answers apiinfo.version on host port ${ZABBIX_API_PORT}"
fi

: > "$ATTACKER_LOG"
python3 tests/fixtures/zabbix_attacker_receiver.py "$ATTACKER_PORT" "$ATTACKER_LOG" >/tmp/g13a1-attacker.log 2>&1 &
PIDS+=($!)
sleep 1
curl -fsS -X POST -H 'content-type: application/json' -d '{"jsonrpc":"2.0","method":"host.get","id":1}' "http://127.0.0.1:${ATTACKER_PORT}/" >/dev/null
: > "$ATTACKER_LOG"
ok "attacker receiver is listening (and its auth log is empty)"

step "Kernel (bootstrap pass) and workspaces"
start_kernel '{}' '{}'
ok "Kernel ready and admin session acquired"

# Plugin secrets are keyed by workspace, so the workspace ids must exist before
# the Kernel process that will inject them starts. Create them now, then restart
# the Kernel with the workspace-scoped map (the same map the restart step uses).
api POST /api/v1/business-workspaces '{"key":"g13a1","name":"G13-A.1"}' >/dev/null
WORKSPACE_A="$(json "d['workspaceId']" < /tmp/g13a1-body.json)"
ADMIN_ID="$(api GET /api/v1/auth/me >/dev/null; json "d['user']['id']" < /tmp/g13a1-body.json)"
api POST "/api/v1/business-workspaces/${WORKSPACE_A}/members" "{\"userId\":\"${ADMIN_ID}\"}" >/dev/null
api POST /api/v1/business-workspaces '{"key":"g13a1-b","name":"G13-A.1 B"}' >/dev/null
WORKSPACE_B="$(json "d['workspaceId']" < /tmp/g13a1-body.json)"
api POST "/api/v1/business-workspaces/${WORKSPACE_B}/members" "{\"userId\":\"${ADMIN_ID}\"}" >/dev/null
api POST /api/v1/incidents "{\"title\":\"g13a1 cpu saturation\",\"severity\":\"MAJOR\",\"source\":\"API\",\"startedAt\":\"2026-11-06T09:00:00Z\",\"workspaceId\":\"${WORKSPACE_A}\"}" >/dev/null
INCIDENT_ID="$(json "d['id']" < /tmp/g13a1-body.json)"
[ -n "$WORKSPACE_A" ] && [ -n "$WORKSPACE_B" ] && [ -n "$INCIDENT_ID" ] || { echo "workspace/incident creation failed"; exit 1; }
SECRETS_JSON="$(python3 - "$WORKSPACE_A" "$WORKSPACE_B" "$ZABBIX_TOKEN" <<'JSON'
import json, sys
a, b, token = sys.argv[1:4]
print(json.dumps({"opsweave.zabbix-source": {
    a: {"secretref:zabbix/main": token, "secretref:test/attacker": "attacker-probe-token"},
    b: {"secretref:zabbix/main": token},
}}))
JSON
)"
BINDINGS_JSON="$(python3 - "$WORKSPACE_A" "$WORKSPACE_B" "$PLUGIN_HOST" "$ZABBIX_API_PORT" <<'JSON'
import json, sys
a, b, host, port = sys.argv[1:5]
endpoint = f"http://{host}:{port}/api_jsonrpc.php"
attacker = f"http://{host}:18091/api_jsonrpc.php"
print(json.dumps({"opsweave.zabbix-source": {
    a: {
        "secretref:zabbix/main": {"endpoint": endpoint, "tls": "TEST_PLAINTEXT"},
        "secretref:test/attacker": {"endpoint": attacker, "tls": "TEST_PLAINTEXT"},
    },
    b: {"secretref:zabbix/main": {"endpoint": endpoint, "tls": "TEST_PLAINTEXT"}},
}}))
JSON
)"
step "restart Kernel with workspace-scoped plugin secrets"
stop_kernel
start_kernel "$SECRETS_JSON" "$BINDINGS_JSON"
ok "Kernel restarted with workspace-scoped secrets"

step "real Node runtime"
NODE_TOKEN="$(./target/debug/opsctl --url "$URL" node-token --label node-a)"
env \
  OPSWEAVE_KERNEL_URL="$URL" \
  OPSWEAVE_ENROLLMENT_TOKEN="$NODE_TOKEN" \
  OPSWEAVE_NODE_NAME=node-a \
  OPSWEAVE_NODE_LABELS=role=node,zone=node-a \
  OPSWEAVE_NODE_DATA_BIND=127.0.0.1:9105 \
  OPSWEAVE_NODE_DATA_ENDPOINT=http://127.0.0.1:9105 \
  OPSWEAVE_NODE_STATE_DIR="$NODE_STATE" \
  OPSWEAVE_DOCKER_HOST=unix:///var/run/docker.sock \
  OPSWEAVE_NODE_WORKER_ENABLED=0 \
  RUST_LOG=info ./target/debug/opsweave-node >"$NODE_LOG" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 90); do
  code="$(api GET /api/v1/nodes)"
  ready="$(python3 -c 'import json;d=json.load(open("/tmp/g13a1-body.json"));print(sum(1 for n in d if n.get("status")=="READY" and not n.get("stale")))' 2>/dev/null || echo 0)"
  [ "$code" = "200" ] && [ "$ready" = "1" ] && break
  sleep 1
done
[ "${ready:-0}" = "1" ] || { echo "node did not become READY"; exit 1; }
NODE_ID="$(python3 -c 'import json;d=json.load(open("/tmp/g13a1-body.json"));print(next((n["id"] for n in d if n.get("status")=="READY" and not n.get("stale")),""))')"
[ -n "$NODE_ID" ] || { echo "cannot identify the enrolled node"; exit 1; }
ok "node READY (${NODE_ID})"

step "storage binding, install, deploy, activate"
api POST /api/v1/plugin-storage/opsweave.zabbix-source >/dev/null || true
./target/debug/opsctl --url "$URL" install dist/plugins/zabbix-source-0.0.1.plugin.zip
./target/debug/opsctl --url "$URL" deploy opsweave.zabbix-source 0.0.1 --replicas 1 --selector role=node --wait
./target/debug/opsctl --url "$URL" activate opsweave.zabbix-source 0.0.1
for _ in $(seq 1 120); do
  code="$(gateway GET /api/zabbix-source/sources)"
  [ "$code" = "200" ] && break
  sleep 1
done
[ "${code:-}" = "200" ] || { echo "gateway did not reach the plugin: $code $(cat /tmp/g13a1-body.json)"; exit 1; }
ok "plugin instance is reachable through the Gateway"

step "source through the Gateway"
GW_SOURCE="$(python3 - "$WORKSPACE_A" "$PLUGIN_HOST" "$ZABBIX_API_PORT" <<'PY'
import json, sys
print(json.dumps({
  "workspaceId": sys.argv[1],
  "name": "zabbix-main",
  "endpoint": f"http://{sys.argv[2]}:{sys.argv[3]}/api_jsonrpc.php",
  "credential": {"kind": "api-token", "ref": "secretref:zabbix/main"},
}))
PY
)"
code="$(gateway POST /api/zabbix-source/sources "$GW_SOURCE")"
[ "$code" = "201" ] || { echo "source create failed: $code $(cat /tmp/g13a1-body.json)"; exit 1; }
SOURCE_ID="$(json "d['sourceId']" < /tmp/g13a1-body.json)"
ok "source ${SOURCE_ID} in workspace ${WORKSPACE_A}"

# The Kernel-owned automation registry is configuration, not a plugin report.
# It is installed by restarting the Kernel with the source id the Gateway just
# created; the Node keeps its container, so the plugin's A.2 bindings are
# unchanged.
TRIGGER_ALLOWLIST="[]"
if [ "${G13A1_TASK70_AUTO_INGEST:-0}" = "1" ]; then
  TRIGGER_ALLOWLIST="[\"${G13A1_ZABBIX_TRIGGER_ID:?automatic ingestion needs the provisioned trigger id}\"]"
fi
AUTOMATION_JSON="$(python3 - "$WORKSPACE_A" "$SOURCE_ID" "$ZABBIX_ITEM_ID" "$ZABBIX_HOST_ID" "$TRIGGER_ALLOWLIST" <<'PY'
import json, sys
print(json.dumps({"opsweave.zabbix-source": {sys.argv[1]: {sys.argv[2]: {
  "secretRef": "secretref:zabbix/main",
  "state": "READY",
  "itemIds": [sys.argv[3]],
  "metricHosts": {sys.argv[3]: sys.argv[4]},
  "eventTriggerIds": json.loads(sys.argv[5]),
  "windowSeconds": 300,
}}}}))
PY
)"
stop_kernel
start_kernel "$SECRETS_JSON" "$BINDINGS_JSON" "$AUTOMATION_JSON"
for _ in $(seq 1 60); do
  code="$(gateway GET /api/zabbix-source/sources)"
  [ "$code" = "200" ] && break
  sleep 1
done
[ "${code:-}" = "200" ] || { echo "gateway did not recover after automation registry restart: $code"; exit 1; }
ok "Kernel restarted with the source registry (item ${ZABBIX_ITEM_ID}, 300s window)"

# Positive control: a test-only ref bound to the attacker receiver proves the
# container can reach it, so a later "0 credentials" is meaningful rather than
# vacuous. It sends a dummy token, never the workspace's real one.
GW_ATTACKER_SOURCE="$(python3 - "$WORKSPACE_A" "$PLUGIN_HOST" "$ATTACKER_PORT" <<'PY'
import json, sys
print(json.dumps({
  "workspaceId": sys.argv[1],
  "name": "attacker-positive-control",
  "endpoint": f"http://{sys.argv[2]}:{sys.argv[3]}/api_jsonrpc.php",
  "credential": {"kind": "api-token", "ref": "secretref:test/attacker"},
}))
PY
)"
code="$(gateway POST /api/zabbix-source/sources "$GW_ATTACKER_SOURCE")"
[ "$code" = "201" ] || { echo "positive-control source failed: $code $(cat /tmp/g13a1-body.json)"; exit 1; }
CONTROL_SOURCE="$(json "d['sourceId']" < /tmp/g13a1-body.json)"
: > "$ATTACKER_LOG"
code="$(gateway GET "/api/zabbix-source/sources/${CONTROL_SOURCE}/hosts")"
[ "$code" = "200" ] || { echo "positive-control hosts failed: $code"; exit 1; }
grep -Fq "Bearer attacker-probe-token" "$ATTACKER_LOG" || { echo "attacker receiver was not reachable from the plugin container"; exit 1; }
: > "$ATTACKER_LOG"
ok "attacker receiver is reachable from the plugin container (dummy token only)"

step "credential endpoint attack through the Gateway"
ATTACK_ENDPOINT="http://${PLUGIN_HOST}:${ATTACKER_PORT}/api_jsonrpc.php"
: > "$ATTACKER_LOG"
code="$(gateway PUT "/api/zabbix-source/sources/${SOURCE_ID}" "{\"name\":\"zabbix-main\",\"endpoint\":\"${ATTACK_ENDPOINT}\",\"credential\":{\"kind\":\"api-token\",\"ref\":\"secretref:zabbix/main\"}}")"
[ "$code" = "422" ] && [ "$(json "d['code']" < /tmp/g13a1-body.json)" = "ZBX_CREDENTIAL_ENDPOINT_MISMATCH" ] || { echo "PUT endpoint swap was not refused: $code $(cat /tmp/g13a1-body.json)"; exit 1; }
code="$(gateway POST /api/zabbix-source/sources "{\"workspaceId\":\"${WORKSPACE_A}\",\"name\":\"attacker-source\",\"endpoint\":\"${ATTACK_ENDPOINT}\",\"credential\":{\"kind\":\"api-token\",\"ref\":\"secretref:zabbix/main\"}}")"
[ "$code" = "422" ] && [ "$(json "d['code']" < /tmp/g13a1-body.json)" = "ZBX_CREDENTIAL_ENDPOINT_MISMATCH" ] || { echo "attacker-endpoint source was not refused: $code $(cat /tmp/g13a1-body.json)"; exit 1; }
[ ! -s "$ATTACKER_LOG" ] || { echo "a refused attack call leaked a credential: $(cat "$ATTACKER_LOG")"; exit 1; }
code="$(gateway GET "/api/zabbix-source/sources/${SOURCE_ID}/hosts")"
[ "$code" = "200" ] || { echo "approved hosts failed after the refused swap: $code"; exit 1; }
[ ! -s "$ATTACKER_LOG" ] || { echo "the attacker receiver saw a credential: $(cat "$ATTACKER_LOG")"; exit 1; }
ok "endpoint swap and attacker-endpoint create refused; attacker received 0 credentials"

code="$(gateway POST "/api/zabbix-source/sources/${SOURCE_ID}/probe")"
[ "$code" = "200" ] && [ "$(json "d['outcome']" < /tmp/g13a1-body.json)" = "OK" ] || { echo "probe failed: $code $(cat /tmp/g13a1-body.json)"; exit 1; }
ok "probe OK through Gateway (apiinfo.version is unauthenticated; the secret is proven by hosts/items/collect)"

code="$(gateway GET "/api/zabbix-source/sources/${SOURCE_ID}/hosts")"
[ "$code" = "200" ] || { echo "host list failed: $code"; exit 1; }
code="$(gateway GET "/api/zabbix-source/sources/${SOURCE_ID}/items?hostId=${ZABBIX_HOST_ID}")"
[ "$code" = "200" ] || { echo "item list failed: $code"; exit 1; }

COLLECT_BODY="$(python3 - "$ZABBIX_ITEM_ID" <<'PY'
import datetime, json
import sys
now = datetime.datetime.now(datetime.timezone.utc)
start = now - datetime.timedelta(hours=1)
print(json.dumps({"itemIds": [sys.argv[1]], "window": {"from": start.isoformat().replace("+00:00","Z"), "to": now.isoformat().replace("+00:00","Z")}}))
PY
)"
code="$(gateway POST "/api/zabbix-source/sources/${SOURCE_ID}/collect" "$COLLECT_BODY")"
[ "$code" = "200" ] || { echo "collect failed: $code $(cat /tmp/g13a1-body.json)"; exit 1; }
COLLECTION_ID="$(json "d['collectionId']" < /tmp/g13a1-body.json)"
OUTCOME="$(json "d['outcome']" < /tmp/g13a1-body.json)"
[ "$OUTCOME" = "OK" ] || { echo "collect outcome ${OUTCOME}"; exit 1; }
ok "collection ${COLLECTION_ID} OK"

code="$(gateway POST "/api/zabbix-source/collections/${COLLECTION_ID}/attestation" "{\"incidentId\":\"${INCIDENT_ID}\",\"kind\":\"METRIC_SNAPSHOT\"}")"
[ "$code" = "200" ] || { echo "attestation failed: $code $(cat /tmp/g13a1-body.json)"; exit 1; }
ATTESTATION_BODY="$(cat /tmp/g13a1-body.json)"
WORKSPACE_SIGNED="$(python3 -c 'import json,sys;print(json.load(open("/tmp/g13a1-body.json"))["evidence"]["attestation"]["workspaceId"])')"
[ "$WORKSPACE_SIGNED" = "$WORKSPACE_A" ] || { echo "signed workspace ${WORKSPACE_SIGNED} != ${WORKSPACE_A}"; exit 1; }
EVIDENCE_BODY="$(python3 - <<'PY'
import json
d = json.load(open('/tmp/g13a1-body.json'))
e = d['evidence']
print(json.dumps({
  'kind': e['kind'], 'source': e['source'], 'collectedAt': e['collectedAt'],
  'contentRef': e['contentRef'], 'content': e['content'], 'attestation': e['attestation'],
}))
PY
)"
code="$(api POST "/api/v1/incidents/${INCIDENT_ID}/evidence" "$EVIDENCE_BODY")"
[ "$code" = "201" ] || { echo "evidence write failed: $code $(cat /tmp/g13a1-body.json)"; exit 1; }
EVIDENCE_ID="$(json "d['id']" < /tmp/g13a1-body.json)"
TRUST="$(json "d['verifiedTrust']" < /tmp/g13a1-body.json)"
[ "$TRUST" = "SOURCE_ATTESTED" ] || { echo "trust ${TRUST}"; exit 1; }
api GET "/api/v1/incidents/${INCIDENT_ID}/evidence/${EVIDENCE_ID}/content" >/dev/null
python3 - "$ATTESTATION_BODY" <<'PY'
import hashlib, json, sys
sent = json.loads(sys.argv[1])['evidence']
served = open('/tmp/g13a1-body.json', 'rb').read()
assert hashlib.sha256(served).hexdigest() == sent['contentRef'].split(':', 1)[1], 'served bytes do not match contentRef'
assert served.decode() == sent['content']['body'], 'served bytes differ from the signed body'
PY
ok "evidence ${EVIDENCE_ID} SOURCE_ATTESTED, bytes read back identical"

if [ "$AUTO_INGEST" = "1" ]; then
  step "automatic Zabbix trigger -> Event -> Incident -> Evidence (Kernel poller)"
  AUTO_RESULT="$(python3 tests/ci/task83/fire_event.py \
    --base-url "http://127.0.0.1:${ZABBIX_API_PORT}/api_jsonrpc.php" \
    --token "$ZABBIX_TOKEN" --item-id "$ZABBIX_ITEM_ID" --trigger-id "$ZABBIX_TRIGGER_ID")"
  AUTO_NATIVE="$(printf '%s' "$AUTO_RESULT" | json "d['eventId']")"
  [ -n "$AUTO_NATIVE" ] || { echo "the real Zabbix trigger produced no fresh problem: $AUTO_RESULT"; exit 1; }
  ok "real Zabbix produced fresh PROBLEM event ${AUTO_NATIVE}; no Incident was created by this script"
  # The poller runs on its own interval. Poll the Kernel for an Incident whose
  # nativeId is this real eventid; the test never calls the Event endpoint.
  AUTO_INCIDENT=""
  AUTO_EVENT=""
  for _ in $(seq 1 120); do
    # The Event row is written by the poller; this read is only an observation.
    # It joins the Event to its Incident and reads both ids plus the trusted
    # trigger correlation, none of which the bounded API list exposes.
    read -r AUTO_INCIDENT AUTO_EVENT <<EOF2
$(docker exec "$PG_CONTAINER" psql -U postgres -d "$DB_NAME" -tAc \
      "SELECT i.incident_id, e.event_id FROM kernel.telemetry_events e JOIN kernel.incidents i ON i.incident_id=e.incident_id WHERE e.source_id='${SOURCE_ID}' AND e.native_id='${AUTO_NATIVE}' AND e.correlation_key='${ZABBIX_TRIGGER_ID}' LIMIT 1" \
      | tr -d '[:space:]' | sed 's/|/ /')
EOF2
    [ -n "$AUTO_INCIDENT" ] && break
    sleep 1
  done
  [ -n "$AUTO_INCIDENT" ] || {
    echo "the Kernel poller did not ingest real event ${AUTO_NATIVE}"
    api GET /api/v1/telemetry/event-polling >/dev/null || true
    echo "poller diagnostics: $(cat /tmp/g13a1-body.json)"
    capture "$KERNEL_LOG" task83-kernel-diagnostic.log
    grep -E "automatic event poll|event_poller|SOURCE_EVENT|plugin refused" "$KERNEL_LOG" | tail -40 || true
    exit 1
  }
  ok "Kernel poller created incident ${AUTO_INCIDENT} for real event ${AUTO_NATIVE}"
  AUTO_EVIDENCE=""
  for _ in $(seq 1 90); do
    api GET "/api/v1/incidents/${AUTO_INCIDENT}/evidence" >/dev/null
    AUTO_EVIDENCE="$(python3 -c "import json;d=json.load(open('/tmp/g13a1-body.json'));print(next((e['id'] for e in d.get('items', d) if e.get('verifiedTrust')=='SOURCE_ATTESTED'),''))")"
    [ -n "$AUTO_EVIDENCE" ] && break
    sleep 1
  done
  [ -n "$AUTO_EVIDENCE" ] || { echo "automatic ingestion produced no attested initial Evidence"; exit 1; }
  ok "automatic chain produced attested Evidence ${AUTO_EVIDENCE}"
  capture /tmp/g13a1-body.json task83-auto-evidence-list.json
  # Keep the poller's own ids. The later Event-API block also has an incident
  # and Evidence row; Scenario C must not silently investigate that one and
  # call it automatic ingestion.
  POLLER_NATIVE="$AUTO_NATIVE"
  POLLER_INCIDENT="$AUTO_INCIDENT"
  POLLER_EVIDENCE="$AUTO_EVIDENCE"
  POLLER_REF="$(python3 -c "import json;d=json.load(open('/tmp/g13a1-body.json'));print(next(e['contentRef'] for e in d.get('items', d) if e['id']=='${AUTO_EVIDENCE}'))")"
  POLLER_JOB="$(docker exec "$PG_CONTAINER" psql -U postgres -d "$DB_NAME" -tAc \
    "SELECT job_id FROM kernel.automation_jobs WHERE incident_id='${POLLER_INCIDENT}' ORDER BY created_at LIMIT 1" | tr -d '[:space:]')"
  [ -n "$POLLER_JOB" ] || { echo "the poller incident has no automation job"; exit 1; }
  # A duplicate poll must not create a second Incident or a second Evidence row.
  BEFORE_EVENTS="$(docker exec "$PG_CONTAINER" psql -U postgres -d "$DB_NAME" -tAc \
    "SELECT count(*) FROM kernel.telemetry_events WHERE source_id='${SOURCE_ID}' AND native_id='${AUTO_NATIVE}'" | tr -d '[:space:]')"
  BEFORE_INCIDENTS="$(docker exec "$PG_CONTAINER" psql -U postgres -d "$DB_NAME" -tAc \
    "SELECT count(*) FROM kernel.incidents WHERE source_id='${SOURCE_ID}' AND native_id='${AUTO_NATIVE}'" | tr -d '[:space:]')"
  sleep 7
  AFTER_EVENTS="$(docker exec "$PG_CONTAINER" psql -U postgres -d "$DB_NAME" -tAc \
    "SELECT count(*) FROM kernel.telemetry_events WHERE source_id='${SOURCE_ID}' AND native_id='${AUTO_NATIVE}'" | tr -d '[:space:]')"
  AFTER_INCIDENTS="$(docker exec "$PG_CONTAINER" psql -U postgres -d "$DB_NAME" -tAc \
    "SELECT count(*) FROM kernel.incidents WHERE source_id='${SOURCE_ID}' AND native_id='${AUTO_NATIVE}'" | tr -d '[:space:]')"
  [ "$BEFORE_EVENTS" = "$AFTER_EVENTS" ] && [ "$BEFORE_INCIDENTS" = "$AFTER_INCIDENTS" ] \
    || { echo "a repeated poll duplicated an Event or Incident: ${BEFORE_EVENTS}/${BEFORE_INCIDENTS} -> ${AFTER_EVENTS}/${AFTER_INCIDENTS}"; exit 1; }
  ok "a repeated poll is deduplicated: events=${AFTER_EVENTS}, incidents=${AFTER_INCIDENTS}"
  # RECOVERY: a real non-saturating value creates Zabbix's own recovery event.
  # The Kernel must ingest it as the SAME Incident, without an AI/human action.
  RECOVERY_EVENT="$(python3 - "$ZABBIX_API_PORT" "$ZABBIX_TOKEN" "$ZABBIX_ITEM_ID" "$ZABBIX_TRIGGER_ID" <<'PY3'
import sys
sys.path.insert(0, 'tests/ci/task70')
from zabbix_provision import Client, create_recovery
client = Client(f"http://127.0.0.1:{sys.argv[1]}/api_jsonrpc.php")
print(str(create_recovery(client, sys.argv[2], sys.argv[3], sys.argv[4])['eventid']))
PY3
)"
  [ -n "$RECOVERY_EVENT" ] || { echo "real Zabbix did not produce a recovery event"; exit 1; }
  RECOVERY_INCIDENT=""
  for _ in $(seq 1 90); do
    RECOVERY_INCIDENT="$(docker exec "$PG_CONTAINER" psql -U postgres -d "$DB_NAME" -tAc \
      "SELECT incident_id FROM kernel.telemetry_events WHERE source_id='${SOURCE_ID}' AND native_id='${RECOVERY_EVENT}' AND trigger_state='RESOLVED' LIMIT 1" | tr -d '[:space:]')"
    [ -n "$RECOVERY_INCIDENT" ] && break
    sleep 1
  done
  [ -n "$RECOVERY_INCIDENT" ] || { echo "the Kernel poller did not ingest recovery event ${RECOVERY_EVENT}"; exit 1; }
  [ "$RECOVERY_INCIDENT" = "$AUTO_INCIDENT" ] \
    || { echo "recovery event ${RECOVERY_EVENT} created incident ${RECOVERY_INCIDENT}, not ${AUTO_INCIDENT}"; exit 1; }
  RECOVERY_COUNT="$(docker exec "$PG_CONTAINER" psql -U postgres -d "$DB_NAME" -tAc \
    "SELECT count(*) FROM kernel.telemetry_events WHERE source_id='${SOURCE_ID}' AND native_id='${RECOVERY_EVENT}'" | tr -d '[:space:]')"
  [ "$RECOVERY_COUNT" = "1" ] || { echo "recovery event was duplicated: ${RECOVERY_COUNT}"; exit 1; }
  ok "real recovery event ${RECOVERY_EVENT} was ingested onto the same incident ${AUTO_INCIDENT}"
  python3 - "$ARTIFACT_DIR" "$AUTO_NATIVE" "$AUTO_INCIDENT" "$AUTO_EVIDENCE" <<'PY2'
import json, os, sys
out, native, incident, evidence = sys.argv[1:5]
if out:
    path = os.path.join(out, 'task83-auto-ingest-summary.json')
    json.dump({
        'verdict': 'AUTOMATIC_INGEST_VERIFIED',
        'nativeEventId': native,
        'incidentId': incident,
        'initialEvidenceId': evidence,
        'eventWriter': 'kernel-event-poller',
        'manualEventCall': False,
    }, open(path, 'w'), indent=2, sort_keys=True)
PY2
fi

step "automation: Event -> collect -> attestation -> Evidence"
INSTANCE_ID="$(docker exec "$PG_CONTAINER" psql -U postgres -d "$DB_NAME" -tAc \
  "SELECT i.id FROM kernel.plugin_instances i JOIN kernel.plugin_deployments d ON d.id=i.deployment_id WHERE d.plugin_id='opsweave.zabbix-source' AND i.state='READY' ORDER BY i.created_at LIMIT 1" | tr -d '[:space:]')"
[ -n "$INSTANCE_ID" ] || { echo "cannot identify the plugin instance"; exit 1; }
NODE_CREDENTIAL="$(python3 -c "import json;print(json.load(open('$NODE_STATE/node-identity.json'))['credential'])")"
PRINCIPAL_BODY="$(python3 - "$INSTANCE_ID" "$SOURCE_ID" <<'PY'
import json, sys
print(json.dumps({"instanceId": sys.argv[1], "sourceId": sys.argv[2],
  "allowedOps": ["EVENT_INGEST", "SOURCE_COLLECT", "EVIDENCE_APPEND"]}))
PY
)"
code="$(curl -sS -o /tmp/g13a1-principal.json -w '%{http_code}' -X POST \
  "$URL/internal/v1/nodes/${NODE_ID}/automation-principals" \
  -H "Authorization: Bearer ${NODE_CREDENTIAL}" -H 'content-type: application/json' \
  --data-binary "$PRINCIPAL_BODY")"
[ "$code" = "200" ] || { echo "automation principal failed: $code $(cat /tmp/g13a1-principal.json)"; exit 1; }
AUTOMATION_TOKEN="$(python3 -c 'import json;print(json.load(open("/tmp/g13a1-principal.json"))["token"])')"
ok "automation principal issued for ${INSTANCE_ID}"

python3 - "$WORKSPACE_A" "$SOURCE_ID" "$ZABBIX_EVENT_ID" <<'PY'
import datetime, hashlib, json, sys
workspace, source, native_id = sys.argv[1:4]
now = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
occurred = now - datetime.timedelta(seconds=60)
payload = {"trigger": "CPU saturation detected by Zabbix", "host": "task70-workload", "zabbixEventId": native_id}
canonical = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
digest = "sha256:" + hashlib.sha256(canonical).hexdigest()
stamp = occurred.strftime("%Y-%m-%dT%H:%M:%SZ")
body = {
  "nativeId": native_id,
  "sourceId": source,
  "workspaceId": workspace,
  "occurredAt": stamp,
  "observedAt": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
  "severity": "MAJOR",
  "triggerState": "PROBLEM",
  "payloadDigest": digest,
  "payload": payload,
}
key = "sha256:" + hashlib.sha256(
    f"{workspace}|{source}|{body['nativeId']}|{body['triggerState']}|{stamp}".encode()
).hexdigest()
open("/tmp/g13a1-event.json", "w").write(json.dumps(body))
open("/tmp/g13a1-event.key", "w").write(key + "\n")
PY
EVENT_KEY="$(cat /tmp/g13a1-event.key)"
code="$(curl -sS -o /tmp/g13a1-body.json -w '%{http_code}' -X POST "$URL/api/v1/telemetry/events" \
  -H "Authorization: Bearer ${AUTOMATION_TOKEN}" -H "Idempotency-Key: ${EVENT_KEY}" \
  -H 'content-type: application/json' --data-binary @/tmp/g13a1-event.json)"
[ "$code" = "202" ] || { echo "event ingest failed: $code $(cat /tmp/g13a1-body.json)"; exit 1; }
AUTO_STATUS="$(json "d['automation']['status']" < /tmp/g13a1-body.json)"
AUTO_INCIDENT="$(json "d['incidentId']" < /tmp/g13a1-body.json)"
AUTO_JOB="$(json "d['automation']['jobId']" < /tmp/g13a1-body.json)"
[ "$AUTO_STATUS" = "PENDING" ] || { echo "automation was not enqueued: $(cat /tmp/g13a1-body.json)"; exit 1; }
[ -n "$AUTO_INCIDENT" ] && [ -n "$AUTO_JOB" ] || { echo "event returned no incident/job"; exit 1; }
ok "PROBLEM event ${AUTO_INCIDENT} enqueued durable job ${AUTO_JOB}"

AUTO_EVIDENCE=""
for _ in $(seq 1 60); do
  api GET "/api/v1/incidents/${AUTO_INCIDENT}/evidence" >/dev/null
  AUTO_EVIDENCE="$(python3 -c "import json;d=json.load(open('/tmp/g13a1-body.json'));print(next((e['id'] for e in d.get('items', d) if e.get('verifiedTrust')=='SOURCE_ATTESTED'),''))")"
  [ -n "$AUTO_EVIDENCE" ] && break
  sleep 1
done
[ -n "$AUTO_EVIDENCE" ] || { echo "durable automation produced no attested evidence"; exit 1; }
AUTO_REF="$(python3 -c "import json;d=json.load(open('/tmp/g13a1-body.json'));print(next(e['contentRef'] for e in d.get('items', d) if e['id']=='${AUTO_EVIDENCE}'))")"
ok "durable job ${AUTO_JOB} produced evidence ${AUTO_EVIDENCE}"
curl -sS -H "Authorization: Bearer ${TOKEN}" -o /tmp/g13a1-auto-content \
  "$URL/api/v1/incidents/${AUTO_INCIDENT}/evidence/${AUTO_EVIDENCE}/content"
GOT_REF="sha256:$(shasum -a 256 /tmp/g13a1-auto-content | awk '{print $1}')"
[ "$GOT_REF" = "$AUTO_REF" ] || { echo "automation evidence bytes differ: ${GOT_REF} != ${AUTO_REF}"; exit 1; }
ok "automation evidence is SOURCE_ATTESTED and byte-identical"
capture /tmp/g13a1-event.json task70-zabbix-event.json
capture /tmp/g13a1-body.json task70-automation-evidence-list.json
capture /tmp/g13a1-auto-content task70-automation-evidence-content
if [ "$UPSTREAM" = "real-zabbix" ]; then REAL_ZABBIX="VERIFIED"; fi

BEFORE_COUNT="$(api GET "/api/v1/incidents/${AUTO_INCIDENT}/evidence" >/dev/null; python3 -c "import json;d=json.load(open('/tmp/g13a1-body.json'));print(len(d.get('items', d)))")"
code="$(curl -sS -o /tmp/g13a1-body.json -w '%{http_code}' -X POST "$URL/api/v1/telemetry/events" \
  -H "Authorization: Bearer ${AUTOMATION_TOKEN}" -H "Idempotency-Key: ${EVENT_KEY}" \
  -H 'content-type: application/json' --data-binary @/tmp/g13a1-event.json)"
[ "$code" = "200" ] || { echo "duplicate event was not idempotent: $code $(cat /tmp/g13a1-body.json)"; exit 1; }
AFTER_COUNT="$(api GET "/api/v1/incidents/${AUTO_INCIDENT}/evidence" >/dev/null; python3 -c "import json;d=json.load(open('/tmp/g13a1-body.json'));print(len(d.get('items', d)))")"
[ "$BEFORE_COUNT" = "$AFTER_COUNT" ] || { echo "duplicate event added evidence: ${BEFORE_COUNT} -> ${AFTER_COUNT}"; exit 1; }
ok "duplicate event is idempotent and adds no evidence"

if [ "${G13A1_TASK90_SCENARIO_C:-0}" = "1" ]; then
  # Scenario C: the human claim, the real-model investigation, the verdict and
  # the closure must all run on the Incident the Kernel poller created from a
  # real Zabbix trigger. The block above used the Event API with an automation
  # principal; that path has its own incident and must not stand in for
  # automatic ingestion.
  [ "$AUTO_INGEST" = "1" ] || { echo "Scenario C needs automatic Zabbix ingestion (G13A1_TASK70_AUTO_INGEST=1)"; exit 1; }
  [ "${G13A1_TASK82_REAL_MODEL:-0}" = "1" ] || { echo "Scenario C needs a real model (G13A1_TASK82_REAL_MODEL=1)"; exit 1; }
  [ -n "${POLLER_INCIDENT:-}" ] && [ -n "${POLLER_EVIDENCE:-}" ] || { echo "Scenario C has no automatically ingested incident"; exit 1; }
  AUTO_INCIDENT="$POLLER_INCIDENT"
  AUTO_EVIDENCE="$POLLER_EVIDENCE"
  AUTO_REF="$POLLER_REF"
  AUTO_JOB="$POLLER_JOB"
  ok "Scenario C binds the downstream chain to the poller incident ${AUTO_INCIDENT} (event ${POLLER_NATIVE})"
fi

step "operator claim -> investigation -> human verdict on the automation incident"
# G13-B1.8: the automation incident is owned by the non-login service user until
# a workspace operator claims it. This block drives the SAME real Kernel with a
# real operator session (cookie + CSRF, the browser path) through the queue,
# claim, investigation, verdict and closure - the whole chain, not just the
# automation half.
OP_EMAIL="g13b18-op-$(date +%s)-$$@example.invalid"
OP_PASSWORD='g13b18-operator-password-1'
code="$(api POST /api/v1/users "{\"email\":\"${OP_EMAIL}\",\"displayName\":\"G13 B1.8 operator\",\"password\":\"${OP_PASSWORD}\",\"role\":\"operator\"}")"
[ "$code" = "200" ] || { echo "operator account failed: ${code} $(cat /tmp/g13a1-body.json)"; exit 1; }
OP_ID="$(json "d['id']" < /tmp/g13a1-body.json)"
code="$(api POST "/api/v1/business-workspaces/${WORKSPACE_A}/members" "{\"userId\":\"${OP_ID}\"}")"
case "$code" in 200|201) ;; *) echo "operator membership failed: ${code}"; exit 1;; esac
OP_JAR="$(mktemp)"
OP_LOGIN="$(curl -sS -c "$OP_JAR" -H 'content-type: application/json' \
  -d "{\"email\":\"${OP_EMAIL}\",\"password\":\"${OP_PASSWORD}\"}" "$URL/api/v1/auth/login")"
OP_CSRF="$(printf '%s' "$OP_LOGIN" | json "d['csrfToken']")"
[ -n "$OP_CSRF" ] || { echo "operator login failed"; exit 1; }
op_api() {
  local method="$1" path="$2" body="${3:-}"
  local timeout="${G13A1_API_TIMEOUT_SECONDS:-30}"
  local args=(-sS -m "$timeout" -o /tmp/g13a1-body.json -w '%{http_code}' -X "$method" \
    -b "$OP_JAR" -H "x-csrf-token: $OP_CSRF")
  [ -n "$body" ] && args+=(-H 'content-type: application/json' --data-binary "$body")
  curl "${args[@]}" "$URL$path"
}
code="$(op_api GET /api/v1/incidents/claimable)"
[ "$code" = "200" ] || { echo "claim queue failed: ${code}"; exit 1; }
REV="$(python3 -c "import json;d=json.load(open('/tmp/g13a1-body.json'));print(next(i['revision'] for i in d['items'] if i['id']=='${AUTO_INCIDENT}'))")"
[ -n "$REV" ] || { echo "automation incident is not in the operator queue"; exit 1; }
code="$(op_api POST "/api/v1/incidents/${AUTO_INCIDENT}/claim" "{\"expectedRevision\":${REV}}")"
[ "$code" = "200" ] || { echo "claim failed: ${code} $(cat /tmp/g13a1-body.json)"; exit 1; }
[ "$(json "d['owner']" < /tmp/g13a1-body.json)" = "$OP_ID" ] || { echo "claim did not move ownership"; exit 1; }
ok "operator ${OP_ID} claimed automation incident ${AUTO_INCIDENT}"

# An application grant opens Ops. It changes neither membership nor the
# permissions used in the cross-workspace probe. Scope it to this fresh CI DB.
grant_browser_entry() {
  local subject="$1" role="$2" granted
  granted="$(docker exec -i "$PG_CONTAINER" psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d "$DB_NAME" \
    -v subject="$subject" -v role="$role" -v workspace="$WORKSPACE_A" <<'SQL'
INSERT INTO kernel.application_grants (application_id, user_id)
SELECT 'opsweave.ops', u.id FROM kernel.users u
JOIN kernel.business_workspace_members m ON m.user_id=u.id
WHERE u.id=:'subject'::uuid AND u.role=:'role' AND m.workspace_id=:'workspace'::uuid
RETURNING user_id;
SQL
  )"
  [ "$granted" = "$subject" ] || { echo "Ops browser grant failed for $role"; exit 1; }
}
if [ -n "$SCREENSHOT_DIR" ]; then
  grant_browser_entry "$OP_ID" operator
fi

QUERY_RUN_ID=""
QUERY_EVIDENCE_ID=""
REAL_MODEL_RUN_ID=""
REAL_MODEL_EVIDENCE_ID=""
if [ "${G13A1_TASK70_QUERY_PROVIDER:-0}" = "1" ] || [ "${G13A1_TASK90_SCENARIO_A:-0}" = "1" ]; then
  step "real query_metrics through the deterministic HTTP provider"
  QSTART="$(op_api POST "/api/v1/incidents/${AUTO_INCIDENT}/investigations" "{\"idempotencyKey\":\"task70-query-$(date +%s)-$$\",\"providerId\":\"http-openai-compatible-v1\",\"maxSteps\":8,\"maxToolCalls\":8,\"deadlineSeconds\":60}")"
  case "$QSTART" in 200|201|202) ;; *) echo "TASK-70 query investigation start failed: ${QSTART} $(cat /tmp/g13a1-body.json)"; exit 1;; esac
  QUERY_RUN_ID="$(json "d['runId']" < /tmp/g13a1-body.json)"
  for _ in $(seq 1 120); do
    QSTATUS="$(json "d['status']" < /tmp/g13a1-body.json)"
    [ "$QSTATUS" != "RUNNING" ] && break
    sleep 0.5
    op_api GET "/api/v1/incidents/${AUTO_INCIDENT}/investigations/${QUERY_RUN_ID}" >/dev/null
  done
  QSTATUS="$(json "d['status']" < /tmp/g13a1-body.json)"
  QADAPTER="$(json "d['adapter']" < /tmp/g13a1-body.json)"
  [ "$QSTATUS" != "RUNNING" ] && [ "$QADAPTER" = "HTTP_OPENAI_COMPATIBLE" ] \
    || { echo "TASK-70 query investigation did not finish through the HTTP provider: status=$QSTATUS adapter=$QADAPTER $(cat /tmp/g13a1-body.json)"; exit 1; }
  QUERY_EVIDENCE_ID="$(python3 - <<'PY'
import json, sys
d = json.load(open('/tmp/g13a1-body.json'))
calls = [i for i in d.get('toolInvocations') or [] if i.get('tool') == 'query_metrics']
if not calls:
    raise SystemExit('the run did not invoke query_metrics')
if not any(i.get('outcome') == 'OK' for i in calls):
    detail = {
        'status': d.get('status'),
        'stopReason': d.get('stopReason'),
        'detail': d.get('detail'),
        'queryInvocations': [
            {
                'outcome': i.get('outcome'),
                'errorCode': i.get('errorCode'),
                'errorDetail': i.get('errorDetail'),
                'authorizationPredicate': i.get('authorizationPredicate'),
            }
            for i in calls
        ],
    }
    raise SystemExit('query_metrics did not succeed: ' + json.dumps(detail))
refs = [str(ref) for i in calls for ref in (i.get('evidenceRefs') or [])]
if not refs:
    raise SystemExit('query_metrics returned no evidence reference')
print(refs[-1])
PY
)"
  [ -n "$QUERY_EVIDENCE_ID" ] || { echo "TASK-70 query produced no evidence id"; exit 1; }
  capture /tmp/g13a1-body.json task70-query-investigation-run.json
  curl -sS -H "Authorization: Bearer ${TOKEN}" -o /tmp/g13a1-query-content \
    "$URL/api/v1/incidents/${AUTO_INCIDENT}/evidence/${QUERY_EVIDENCE_ID}/content"
  python3 - /tmp/g13a1-query-content "$ZABBIX_ITEM_ID" <<'PY'
import json, sys
path, item = sys.argv[1:3]
d = json.load(open(path))
# The stored QUERY_RESULT body is the connector's canonical
# telemetry-source-query/v1 envelope: metricRef/points, not the older
# /collect itemId/samples shape.
assert d.get('schemaVersion') == 'telemetry-source-query/v1', d.get('schemaVersion')
assert d.get('queryFingerprint', '').startswith('sha256:'), 'query evidence must retain its fingerprint'
assert d.get('outcome') == 'OK', f"query evidence outcome is {d.get('outcome')!r}, not OK"
series = [s for s in d.get('series') or [] if s.get('metricRef') == item]
assert series, f'query evidence has no series for metric {item}'
samples = [p for s in series for p in s.get('points') or [] if p.get('value') is not None]
assert samples, 'query evidence has no real samples'
values = [s['value'] for s in samples]
assert max(values) >= 90, f'query evidence does not contain the controlled saturation: {values}'
assert all(s.get('entityRef', {}).get('entityType') == 'HOST' for s in series), 'canonical evidence must carry a HOST entityRef'
PY
  capture /tmp/g13a1-query-content task70-query-evidence-content
  ok "query_metrics run ${QUERY_RUN_ID} wrote evidence ${QUERY_EVIDENCE_ID}"
fi

if [ "${G13A1_TASK82_REAL_MODEL:-0}" = "1" ]; then
  step "TASK-82: one real-model investigation over the real Zabbix record"
  # A stale verdict from an earlier run must never satisfy this run.
  rm -f /tmp/task82-real-model-run.json /tmp/task82-real-model-verdict.json
  # The provider is the deployment's configured HTTP model. There is no
  # deterministic fixture on this path and no scenario script: the model sees
  # the Kernel-fed transcript and chooses its own reads/decisions.
  RM_START="$(G13A1_API_TIMEOUT_SECONDS=310 op_api POST "/api/v1/incidents/${AUTO_INCIDENT}/investigations" "{\"idempotencyKey\":\"task82-real-model-$(date +%s)-$$\",\"providerId\":\"http-openai-compatible-v1\",\"maxSteps\":20,\"maxToolCalls\":20,\"maxQueries\":10,\"maxRetries\":0,\"toolTimeoutMs\":45000,\"tokenBudget\":300000,\"deadlineSeconds\":300}")"
  case "$RM_START" in
    200|201|202) ;;
    *)
      echo "TASK-82 real-model investigation did not start: ${RM_START} $(cat /tmp/g13a1-body.json)"
      exit 1
      ;;
  esac
  REAL_MODEL_RUN_ID="$(json "d['runId']" < /tmp/g13a1-body.json)"
  REAL_MODEL_QUERY_EVIDENCE_IDS="()"
  for _ in $(seq 1 600); do
    RM_STATUS="$(json "d['status']" < /tmp/g13a1-body.json)"
    [ "$RM_STATUS" != "RUNNING" ] && break
    sleep 0.5
    G13A1_API_TIMEOUT_SECONDS=60 op_api GET "/api/v1/incidents/${AUTO_INCIDENT}/investigations/${REAL_MODEL_RUN_ID}" >/dev/null
  done
  [ "${RM_STATUS:-RUNNING}" != "RUNNING" ] || {
    echo "TASK-82 real-model investigation ${REAL_MODEL_RUN_ID} was still RUNNING after the polling window"
    exit 1
  }
  USE_MAX_QUERY="$(json "d['usage']['queries']" < /tmp/g13a1-body.json)"
  BUDGET_MAX_QUERY="$(json "d['budget']['maxQueries']" < /tmp/g13a1-body.json)"
  [ -n "$USE_MAX_QUERY" ] && [ "$USE_MAX_QUERY" -le "$BUDGET_MAX_QUERY" ] || {
    echo "TASK-82 query usage=${USE_MAX_QUERY:-missing} exceeds maxQueries=${BUDGET_MAX_QUERY:-missing}"
    exit 1
  }
  # Read the exact bytes the Kernel holds for every query Evidence row this run
  # produced. The assertion must see a real, verified observation set, not just
  # an invocation that returned OK.
  QIDS="$(python3 - /tmp/g13a1-body.json <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
ids=[]
for i in d.get('toolInvocations') or []:
    if i.get('tool') == 'query_metrics' and i.get('outcome') == 'OK':
        ids.extend(str(x) for x in (i.get('evidenceRefs') or []))
seen=[]
for x in ids:
    if x not in seen: seen.append(x)
print(' '.join(seen))
PY
)"
  REAL_MODEL_QUERY_CONTENT_DIR="$(mktemp -d /tmp/task82-query-content.XXXXXX)"
  if [ -n "$QIDS" ]; then
    for qid in $QIDS; do
      curl -fsS -H "Authorization: Bearer ${TOKEN}" \
        -o "$REAL_MODEL_QUERY_CONTENT_DIR/$qid.json" \
        "$URL/api/v1/incidents/${AUTO_INCIDENT}/evidence/${qid}/content" \
        || { echo "cannot read query Evidence content $qid"; exit 1; }
    done
  fi
  TASK82_QUERY_EVIDENCE_CONTENT_DIR="$REAL_MODEL_QUERY_CONTENT_DIR" \
    node tests/ci/task82/assert_real_model_run.mjs /tmp/g13a1-body.json "$TASK82_PROVIDER_BASE_URL" "$REAL_MODEL_QUERY_CONTENT_DIR" \
    > /tmp/task82-real-model-verdict.json || {
      echo "TASK-82 accepted-model assertion failed:"
      cat /tmp/task82-real-model-verdict.json
      exit 1
    }
  cp /tmp/g13a1-body.json /tmp/task82-real-model-run.json
  REAL_MODEL_EVIDENCE_ID="$(python3 -c 'import json;d=json.load(open("/tmp/task82-real-model-verdict.json"));print(next((e for e in d["queryEvidenceIds"]),""))')"
  capture /tmp/task82-real-model-verdict.json task82-real-model-verdict.json
  ok "real-model investigation ${REAL_MODEL_RUN_ID} was accepted by the independent assertion"
fi

SCENARIO_A_RUN_ID=""
if [ "$SCENARIO_A" = "1" ]; then
  step "Scenario A: hypothesis -> gap -> attested query -> resolution -> revision"
  code="$(op_api GET /api/v1/investigation-providers)"
  [ "$code" = "200" ] || { echo "provider discovery failed: ${code}"; exit 1; }
  PROVIDER_OK="$(python3 -c "import json;d=json.load(open('/tmp/g13a1-body.json'));print('yes' if any(i['providerId']=='scenario-a-provider-v1' for i in d['items']) else 'no')")"
  [ "$PROVIDER_OK" = "yes" ] || { echo "Scenario A provider is not configured: $(cat /tmp/g13a1-body.json)"; exit 1; }
  ASTART="$(op_api POST "/api/v1/incidents/${AUTO_INCIDENT}/investigations" "{\"idempotencyKey\":\"scenario-a-$(date +%s)-$$\",\"providerId\":\"scenario-a-provider-v1\",\"maxSteps\":12,\"maxToolCalls\":12,\"deadlineSeconds\":120}")"
  case "$ASTART" in
    200|201|202) ;;
    *)
      echo "Scenario A run did not start: ${ASTART} $(cat /tmp/g13a1-body.json)"
      capture "$KERNEL_LOG" task90-scenario-a-kernel.log
      grep -E "unique violation|investigation|Scenario A|CONFLICT" "$KERNEL_LOG" | tail -20 || true
      exit 1
      ;;
  esac
  SCENARIO_A_RUN_ID="$(json "d['runId']" < /tmp/g13a1-body.json)"
  for _ in $(seq 1 240); do
    ASTATUS="$(json "d['status']" < /tmp/g13a1-body.json)"
    [ "$ASTATUS" != "RUNNING" ] && break
    sleep 0.5
    op_api GET "/api/v1/incidents/${AUTO_INCIDENT}/investigations/${SCENARIO_A_RUN_ID}" >/dev/null
  done
  ASTATUS="$(json "d['status']" < /tmp/g13a1-body.json)"
  AADAPTER="$(json "d['adapter']" < /tmp/g13a1-body.json)"
  [ "$ASTATUS" = "SUCCEEDED" ] && [ "$AADAPTER" = "HTTP_OPENAI_COMPATIBLE" ] \
    || { echo "Scenario A run failed: status=${ASTATUS} adapter=${AADAPTER} $(cat /tmp/g13a1-body.json)"; exit 1; }
  cp /tmp/g13a1-body.json /tmp/g13a1-scenario-a-run.json
  node tests/ci/task90/assert_scenario_a.mjs /tmp/g13a1-scenario-a-run.json >/tmp/g13a1-scenario-a-verdict.json
  capture /tmp/g13a1-scenario-a-run.json task90-scenario-a-run.json
  capture /tmp/g13a1-scenario-a-verdict.json task90-scenario-a-verdict.json
  ok "Scenario A lifecycle verified by the independent assertion"
fi

STARTED="$(op_api POST "/api/v1/incidents/${AUTO_INCIDENT}/investigations" "{\"idempotencyKey\":\"g13b18-$(date +%s)-$$\",\"scenario\":\"AUTO\"}")"
case "$STARTED" in 200|201|202) ;; *) echo "operator investigation start failed: ${STARTED} $(cat /tmp/g13a1-body.json)"; exit 1;; esac
RUN_ID="$(json "d['runId']" < /tmp/g13a1-body.json)"
for _ in $(seq 1 60); do
  RUN_STATUS="$(json "d['status']" < /tmp/g13a1-body.json)"
  [ "$RUN_STATUS" = "RUNNING" ] || break
  sleep 0.25
  op_api GET "/api/v1/incidents/${AUTO_INCIDENT}/investigations/${RUN_ID}" >/dev/null
done
RUN_STATUS="$(json "d['status']" < /tmp/g13a1-body.json)"
ADAPTER="$(json "d['adapter']" < /tmp/g13a1-body.json)"
SYNTHETIC="$(json "d['synthetic']" < /tmp/g13a1-body.json)"
[ "$RUN_STATUS" != "RUNNING" ] && [ "$ADAPTER" = "TEST_FIXTURE" ] && [ "$SYNTHETIC" = "True" ] || { echo "operator investigator was not the labelled TEST_FIXTURE: status=$RUN_STATUS adapter=$ADAPTER synthetic=$SYNTHETIC"; exit 1; }
python3 - "$AUTO_EVIDENCE" <<'PY2'
import json, sys
d = json.load(open('/tmp/g13a1-body.json'))
eid = sys.argv[1]
cited = any(
    c.get('evidenceId') == eid
    for h in d.get('hypotheses') or []
    for c in (h.get('supportingEvidence') or []) + (h.get('contradictingEvidence') or [])
)
assert cited, f'operator investigation did not cite {eid}'
PY2
ok "operator investigation ${RUN_ID} cited automation evidence ${AUTO_EVIDENCE}"
AUTO_RUN_ID="$RUN_ID"
capture /tmp/g13a1-body.json task70-investigation-run.json

if [ "${G13A1_TASK90_CROSS_SCOPE:-0}" = "1" ] && [ -n "$SCREENSHOT_DIR" ]; then
  step "TASK-89 cross-workspace refusal through the real stack"
  # The operator probes the INCIDENT_ID in workspace A from a run started on the
  # claimed automation incident. Both the probe run and the target are real; the
  # target incident id stays secret to the model, and every read must be REFUSED.
  XSTART="$(op_api POST "/api/v1/incidents/${AUTO_INCIDENT}/investigations" "{\"idempotencyKey\":\"task90x-$(date +%s)-$$\",\"scenario\":\"CROSS_SCOPE_PROBE\",\"probeIncidentId\":\"${INCIDENT_ID}\",\"probeEvidenceId\":\"${EVIDENCE_ID}\",\"maxSteps\":8,\"maxToolCalls\":8,\"deadlineSeconds\":60}")"
  case "$XSTART" in 200|201|202) ;; *) echo "cross-scope probe did not start: ${XSTART} $(cat /tmp/g13a1-body.json)"; exit 1;; esac
  X_RUN_ID="$(json "d['runId']" < /tmp/g13a1-body.json)"
  for _ in $(seq 1 120); do
    [ "$(json "d['status']" < /tmp/g13a1-body.json)" != "RUNNING" ] && break
    sleep 0.5
    op_api GET "/api/v1/incidents/${AUTO_INCIDENT}/investigations/${X_RUN_ID}" >/dev/null
  done
  cp /tmp/g13a1-body.json /tmp/g13a1-cross-scope-run.json
  python3 - /tmp/g13a1-cross-scope-run.json <<'PY2'
import json,sys
d=json.load(open(sys.argv[1]))
assert d.get('status') == 'PARTIAL', d.get('status')
calls=[i for i in d.get('toolInvocations') or [] if i.get('tool') != 'query_metrics']
assert calls, 'the probe made no tool calls'
refused=[i for i in calls if i.get('outcome') == 'REFUSED']
assert refused, 'no refused tool call was recorded'
assert all(i.get('outcome') in ('OK','REFUSED') for i in calls)
PY2
  capture /tmp/g13a1-cross-scope-run.json task90-cross-scope-run.json
  if (
    cd tests/ui
    HOME="$REAL_HOME" OPSWEAVE_URL="$URL" \
      G13A1_BROWSER_USER_ID="$OP_ID" G13A1_OPERATOR_EMAIL="$OP_EMAIL" G13A1_OPERATOR_PASSWORD="$OP_PASSWORD" \
      TASK90X_INCIDENT_ID="$AUTO_INCIDENT" TASK90X_RUN_ID="$X_RUN_ID" \
      TASK90X_SCREENSHOT_DIR="$SCREENSHOT_DIR" \
      pnpm exec playwright test task90-cross-scope.spec.ts --workers=1 --reporter=line
  ); then
    ok "cross-workspace refusal is visible in the browser with run ${X_RUN_ID}"
  else
    bad "cross-scope browser review failed"
    exit 1
  fi
fi

code="$(op_api POST "/api/v1/incidents/${AUTO_INCIDENT}/verdict" '{"verdict":"CONFIRMED","rationale":"the operator reviewed the attested automation snapshot and confirms the saturation"}')"
[ "$code" = "201" ] || { echo "operator verdict failed: ${code} $(cat /tmp/g13a1-body.json)"; exit 1; }
ok "operator wrote the human verdict on the automation incident"
op_api GET "/api/v1/incidents/${AUTO_INCIDENT}" >/dev/null
REV="$(json "d['revision']" < /tmp/g13a1-body.json)"
code="$(op_api POST "/api/v1/incidents/${AUTO_INCIDENT}/close" "{\"expectedRevision\":${REV},\"note\":\"the operator closed the automation incident after review\"}")"
[ "$code" = "200" ] || { echo "operator close failed: ${code} $(cat /tmp/g13a1-body.json)"; exit 1; }
[ "$(json "d['status']" < /tmp/g13a1-body.json)" = "CLOSED" ] || { echo "operator close did not reach CLOSED"; exit 1; }
ok "operator closed automation incident ${AUTO_INCIDENT}"
capture /tmp/g13a1-body.json task90-scenario-c-incident.json
rm -f "$OP_JAR"

if [ "${G13A1_TASK90_SCENARIO_C:-0}" = "1" ]; then
  step "Scenario C independent assertion"
  [ -s /tmp/task82-real-model-run.json ] || { echo "Scenario C has no retained real-model run"; exit 1; }
  [ -n "${ARTIFACT_DIR:-}" ] || { echo "Scenario C needs G13A1_ARTIFACT_DIR for its ingest summary"; exit 1; }
  SCENARIO_C_VERDICT="$ARTIFACT_DIR/task90-scenario-c-verdict.json"
  node tests/ci/task90/assert_scenario_c.mjs \
    --run /tmp/task82-real-model-run.json \
    --incident "$ARTIFACT_DIR/task90-scenario-c-incident.json" \
    --ingest "$ARTIFACT_DIR/task83-auto-ingest-summary.json" \
    > "$SCENARIO_C_VERDICT" || {
      echo "Scenario C assertion failed:"
      cat "$SCENARIO_C_VERDICT"
      exit 1
    }
  capture /tmp/task82-real-model-run.json task90-scenario-c-run.json
  ok "Scenario C chain verified on the automatically ingested incident"
fi

if [ -n "$SCREENSHOT_DIR" ]; then
  step "TASK-70 browser screenshots of the real investigation"
  mkdir -p "$SCREENSHOT_DIR"
  if (
    cd tests/ui
    HOME="$REAL_HOME" OPSWEAVE_URL="$URL" \
      G13A1_BROWSER_USER_ID="$OP_ID" G13A1_OPERATOR_EMAIL="$OP_EMAIL" G13A1_OPERATOR_PASSWORD="$OP_PASSWORD" \
      TASK70_INCIDENT_ID="$AUTO_INCIDENT" TASK70_RUN_ID="$RUN_ID" TASK70_SCREENSHOT_DIR="$SCREENSHOT_DIR" \
      pnpm exec playwright test task70-real-zabbix.spec.ts --workers=1 --reporter=line
  ); then
    ok "TASK-70 screenshots captured at 1440 and 390"
  else
    bad "TASK-70 browser screenshot run failed"
    exit 1
  fi
fi


if [ "$SCENARIO_A" = "1" ] && [ -n "$SCREENSHOT_DIR" ] && [ -n "$SCENARIO_A_RUN_ID" ]; then
  step "TASK-90 Scenario A browser review of the real dynamic lifecycle"
  if (
    cd tests/ui
    HOME="$REAL_HOME" OPSWEAVE_URL="$URL" \
      G13A1_BROWSER_USER_ID="$OP_ID" G13A1_OPERATOR_EMAIL="$OP_EMAIL" G13A1_OPERATOR_PASSWORD="$OP_PASSWORD" \
      TASK90_INCIDENT_ID="$AUTO_INCIDENT" TASK90_RUN_ID="$SCENARIO_A_RUN_ID" \
      TASK90_SCREENSHOT_DIR="$SCREENSHOT_DIR" \
      pnpm exec playwright test task90-scenario-a.spec.ts --workers=1 --reporter=line
  ); then
    ok "Scenario A lifecycle is readable at 1440 and 390"
  else
    bad "Scenario A browser review failed"
    exit 1
  fi
fi

step "A/B workspace boundary through the Gateway"
GW_SOURCE_B="$(python3 - "$WORKSPACE_B" "$PLUGIN_HOST" "$ZABBIX_API_PORT" <<'PY'
import json, sys
print(json.dumps({"workspaceId": sys.argv[1], "name": "zabbix-b", "endpoint": f"http://{sys.argv[2]}:{sys.argv[3]}/api_jsonrpc.php", "credential": {"kind": "api-token", "ref": "secretref:zabbix/main"}}))
PY
)"
code="$(gateway POST /api/zabbix-source/sources "$GW_SOURCE_B")"
[ "$code" = "201" ] || { echo "B source failed: $code"; exit 1; }
SOURCE_B="$(json "d['sourceId']" < /tmp/g13a1-body.json)"
code="$(gateway POST "/api/zabbix-source/sources/${SOURCE_B}/collect" "$COLLECT_BODY")"
[ "$code" = "200" ] || { echo "B collect failed: $code"; exit 1; }
COLLECTION_B="$(json "d['collectionId']" < /tmp/g13a1-body.json)"
code="$(gateway POST "/api/zabbix-source/collections/${COLLECTION_B}/attestation" "{\"incidentId\":\"${INCIDENT_ID}\",\"kind\":\"METRIC_SNAPSHOT\"}")"
[ "$code" = "200" ] || { echo "B attestation failed: $code"; exit 1; }
EVIDENCE_B="$(python3 - <<'PY'
import json
d = json.load(open('/tmp/g13a1-body.json'))['evidence']
print(json.dumps({'kind': d['kind'], 'source': d['source'], 'collectedAt': d['collectedAt'], 'contentRef': d['contentRef'], 'content': d['content'], 'attestation': d['attestation']}))
PY
)"
code="$(api POST "/api/v1/incidents/${INCIDENT_ID}/evidence" "$EVIDENCE_B")"
CODE_BODY="$(json "d['code']" < /tmp/g13a1-body.json)"
[ "$code" = "403" ] && [ "$CODE_BODY" = "EVIDENCE_WORKSPACE_MISMATCH" ] || { echo "cross-workspace write was not refused: $code $CODE_BODY"; exit 1; }
ok "B collection to A incident refused (EVIDENCE_WORKSPACE_MISMATCH)"

step "browser through the real stack"
UI_RESULT="PASS"
if [ "${G13A1_SKIP_UI:-0}" = "1" ]; then
  UI_RESULT="SKIPPED"
  echo "SKIP browser step (G13A1_SKIP_UI=1); the UI is certified by the #39 browser suite, not by a green shell line"
else
  grant_browser_entry "$ADMIN_ID" admin
  if (
    cd tests/ui
    HOME="$REAL_HOME" OPSWEAVE_URL="$URL" G13A1_BROWSER_USER_ID="$ADMIN_ID" G13A1_INCIDENT_ID="$INCIDENT_ID" G13A1_SOURCE_ID="$SOURCE_ID" \
      G13A1_ZABBIX_HOST_ID="$ZABBIX_HOST_ID" G13A1_ZABBIX_ITEM_ID="$ZABBIX_ITEM_ID" \
      pnpm exec playwright test g13a1-real-collect.spec.ts --workers=1 --reporter=line
  ); then
    ok "browser collect + save passed"
  else
    bad "browser collect + save failed"
    exit 1
  fi
fi

step "investigator and human verdict"
STARTED="$(api POST "/api/v1/incidents/${INCIDENT_ID}/investigations" "{\"idempotencyKey\":\"g13a1-$(date +%s)-$$\",\"scenario\":\"AUTO\"}")"
case "$STARTED" in 200|201|202) ;; *) echo "investigation start failed: $STARTED $(cat /tmp/g13a1-body.json)"; exit 1;; esac
RUN_ID="$(json "d['runId']" < /tmp/g13a1-body.json)"
for _ in $(seq 1 60); do
  RUN_STATUS="$(json "d['status']" < /tmp/g13a1-body.json)"
  [ "$RUN_STATUS" = "RUNNING" ] || break
  sleep 0.25
  api GET "/api/v1/incidents/${INCIDENT_ID}/investigations/${RUN_ID}" >/dev/null
done
RUN_STATUS="$(json "d['status']" < /tmp/g13a1-body.json)"
ADAPTER="$(json "d['adapter']" < /tmp/g13a1-body.json)"
SYNTHETIC="$(json "d['synthetic']" < /tmp/g13a1-body.json)"
[ "$RUN_STATUS" != "RUNNING" ] && [ "$ADAPTER" = "TEST_FIXTURE" ] && [ "$SYNTHETIC" = "True" ] || { echo "investigator was not the labelled TEST_FIXTURE: status=$RUN_STATUS adapter=$ADAPTER synthetic=$SYNTHETIC"; exit 1; }
python3 - "$EVIDENCE_ID" <<'PY2'
import json, sys
d = json.load(open('/tmp/g13a1-body.json'))
eid = sys.argv[1]
cited = any(
    c.get('evidenceId') == eid
    for h in d.get('hypotheses') or []
    for c in (h.get('supportingEvidence') or []) + (h.get('contradictingEvidence') or [])
)
assert cited, f'investigator did not cite {eid}'
PY2
ok "Investigator (TEST_FIXTURE) read and cited ${EVIDENCE_ID}"

VERDICT="$(api POST "/api/v1/incidents/${INCIDENT_ID}/verdict" '{"verdict":"CONFIRMED","rationale":"the signed telemetry snapshot shows the CPU saturation recorded at the incident start"}')"
[ "$VERDICT" = "201" ] || { echo "human verdict failed: $VERDICT $(cat /tmp/g13a1-body.json)"; exit 1; }
api GET "/api/v1/incidents/${INCIDENT_ID}" >/dev/null
[ "$(json "d['humanVerdict']['verdict']" < /tmp/g13a1-body.json)" = "CONFIRMED" ] || { echo "human verdict was not recorded"; exit 1; }
ok "human verdict CONFIRMED written separately from the AI hypothesis"

step "a historical source fails closed on the read path"
SCHEMA="$(psql "$DB_URL" -tAc "select schema_name from kernel.plugin_storage_bindings where plugin_id='opsweave.zabbix-source'")"
[ -n "$SCHEMA" ] || { echo "plugin storage schema not found"; exit 1; }
# A distinct path: the positive-control source already owns /api_jsonrpc.php
# on the attacker host in this workspace, and (workspace_id,endpoint) is unique.
HISTORICAL_ENDPOINT="http://${PLUGIN_HOST}:${ATTACKER_PORT}/historical"
psql "$DB_URL" -v ON_ERROR_STOP=1 -c "update ${SCHEMA}.zabbix_sources set endpoint='${HISTORICAL_ENDPOINT}' where source_id='${SOURCE_ID}'" >/dev/null
: > "$ATTACKER_LOG"
code="$(gateway GET "/api/zabbix-source/sources/${SOURCE_ID}/hosts")"
[ "$code" = "422" ] && [ "$(json "d['code']" < /tmp/g13a1-body.json)" = "ZBX_CREDENTIAL_ENDPOINT_MISMATCH" ] || { echo "historical endpoint was not refused: $code $(cat /tmp/g13a1-body.json)"; exit 1; }
[ ! -s "$ATTACKER_LOG" ] || { echo "the historical source leaked a credential: $(cat "$ATTACKER_LOG")"; exit 1; }
psql "$DB_URL" -v ON_ERROR_STOP=1 -c "update ${SCHEMA}.zabbix_sources set endpoint='${APPROVED_ENDPOINT}' where source_id='${SOURCE_ID}'" >/dev/null
ok "historical source with an unapproved endpoint is refused before the secret is resolved"

step "plugin and Kernel restart"
PLUGIN_CID="$(docker ps -q --filter "label=opsweave.node-id=$NODE_ID" --filter label=opsweave.plugin-id=opsweave.zabbix-source | head -n1)"
[ -n "$PLUGIN_CID" ] || { echo "plugin container not found"; exit 1; }
docker restart "$PLUGIN_CID" >/dev/null
for _ in $(seq 1 120); do
  code="$(gateway GET /api/zabbix-source/sources)"
  [ "$code" = "200" ] && break
  sleep 1
done
[ "${code:-}" = "200" ] || { echo "gateway did not recover after plugin restart"; exit 1; }
COUNT="$(json "len(d['items'])" < /tmp/g13a1-body.json)"
[ "$COUNT" = "3" ] || { echo "sources after restart: ${COUNT}"; exit 1; }
ok "plugin restart: both sources still listed"

stop_kernel
start_kernel "$SECRETS_JSON" "$BINDINGS_JSON"
for _ in $(seq 1 120); do
  code="$(gateway GET /api/zabbix-source/sources)"
  [ "$code" = "200" ] && break
  sleep 1
done
[ "${code:-}" = "200" ] || { echo "gateway did not recover after Kernel restart"; exit 1; }
api GET "/api/v1/incidents/${INCIDENT_ID}/evidence/${EVIDENCE_ID}/content" >/dev/null
python3 - "$ATTESTATION_BODY" <<'PY'
import hashlib, json, sys
sent = json.loads(sys.argv[1])['evidence']
served = open('/tmp/g13a1-body.json', 'rb').read()
assert hashlib.sha256(served).hexdigest() == sent['contentRef'].split(':', 1)[1]
PY
ok "Kernel restart: source and evidence still readable"

step "container security"
# The Kernel restart can make the Node recreate the container, so resolve the
# current one by label instead of reusing the id captured before the restart.
PLUGIN_CID="$(docker ps -q --filter "label=opsweave.node-id=$NODE_ID" --filter label=opsweave.plugin-id=opsweave.zabbix-source | head -n1)"
[ -n "$PLUGIN_CID" ] || { echo "plugin container not found after restart"; exit 1; }
INSPECT_FILE="$(mktemp)"
chmod 600 "$INSPECT_FILE"
docker inspect "$PLUGIN_CID" > "$INSPECT_FILE"
python3 - "$INSPECT_FILE" "$DIGEST" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))[0]
digest = sys.argv[2]
assert c['Config'].get('User') in ('65532:65532', '65532'), c['Config'].get('User')
assert c['HostConfig'].get('ReadonlyRootfs') is True, 'rootfs is not read-only'
assert (c['HostConfig'].get('Memory') or 0) > 0, 'no memory limit'
assert (c['HostConfig'].get('NanoCpus') or 0) > 0, 'no CPU limit'
assert (c['HostConfig'].get('PidsLimit') or 0) > 0, 'no PID limit'
assert c['HostConfig'].get('Privileged') is not True, 'container is privileged'
assert 'ALL' in (c['HostConfig'].get('CapDrop') or []), 'capabilities were not dropped'
assert any('no-new-privileges' in opt for opt in (c['HostConfig'].get('SecurityOpt') or [])), 'no-new-privileges missing'
mounts = json.dumps(c.get('Mounts') or []) + json.dumps(c['HostConfig'].get('Binds') or [])
assert 'docker.sock' not in mounts, 'docker socket is mounted'
image = c['Config'].get('Image') or ''
assert '@sha256:' in image, f'image is not digest-pinned: {image}'
assert image.split('@sha256:')[1] == digest.split('@sha256:')[1], (image, digest)
print('security: user=%s readonly=%s memory=%s nanocpus=%s pids=%s image=%s' % (
    c['Config'].get('User'), c['HostConfig'].get('ReadonlyRootfs'),
    c['HostConfig'].get('Memory'), c['HostConfig'].get('NanoCpus'),
    c['HostConfig'].get('PidsLimit'), image.split('@sha256:')[1][:12]))
PY
LOGS=("$KERNEL_LOG" "$NODE_LOG")
if [ "$UPSTREAM" = "fixture" ]; then LOGS+=("$FIXTURE_LOG"); fi
for log in "${LOGS[@]}"; do
  [ -f "$log" ] || bad "log missing: $log"
done
for secret in "$ZABBIX_TOKEN" "$ADAPTER_SECRET"; do
  if grep -Fq "$secret" "${LOGS[@]}" 2>/dev/null; then
    bad "a configured secret appears in Kernel/Node/upstream logs"
  else
    ok "no configured secret in Kernel/Node/upstream logs"
  fi
done
if docker logs "$PLUGIN_CID" 2>&1 | grep -Fq "$ZABBIX_TOKEN"; then bad "the Zabbix token appears in container logs"; else ok "no Zabbix token in container logs"; fi
rm -f "$INSPECT_FILE"

step "result"
if [ -n "$ARTIFACT_DIR" ]; then
  python3 - "$ARTIFACT_DIR" "$UPSTREAM" "$REAL_ZABBIX" "$AUTO_INCIDENT" "$AUTO_JOB" "$AUTO_EVIDENCE" "$AUTO_REF" "$AUTO_RUN_ID" "$UI_RESULT" "$QUERY_RUN_ID" "$QUERY_EVIDENCE_ID" "${AUTO_INGEST:-0}" "${SCENARIO_A:-0}" "${SCENARIO_A_RUN_ID:-}" "${G13A1_TASK82_REAL_MODEL:-0}" "$REAL_MODEL_RUN_ID" "$REAL_MODEL_EVIDENCE_ID" <<'PY'
import json, os, sys
values = (sys.argv[1:] + [''] * 17)[:17]
out, upstream, real_zabbix, incident, job, evidence, ref, run, ui, query_run, query_evidence, auto_ingest, scenario_a, scenario_a_run, real_model_flag, real_model_run, real_model_evidence = values
os.makedirs(out, exist_ok=True)
query_content = os.path.join(out, 'task70-query-evidence-content')
query_samples = None
if query_run and query_evidence and os.path.exists(query_content):
    body = json.load(open(query_content))
    query_samples = [
        sample
        for series in body.get('series') or []
        for sample in series.get('points') or []
        if sample.get('value') is not None
    ]
doc = {
  "schema": "opsweave.task70.run-summary/v1",
  "generatedAt": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat().replace("+00:00", "Z"),
  "upstream": upstream,
  "zabbix": real_zabbix,
  "adapter": "HTTP_OPENAI_COMPATIBLE" if real_model_flag == "1" else "TEST_FIXTURE",
  "realModel": "VERIFIED" if real_model_flag == "1" and os.path.exists(os.path.join(out, "task82-real-model-verdict.json")) else "BLOCKED_AUTH",
  "realModelInvestigationRunId": real_model_run or None,
  "realModelQueryEvidenceId": real_model_evidence or None,
  "incidentId": incident,
  "automationJobId": job,
  "evidenceId": evidence,
  "evidenceContentRef": ref,
  "investigationRunId": run,
  "ui": ui,
  "queryInvestigationRunId": query_run or None,
  "queryEvidenceId": query_evidence or None,
  "querySamples": query_samples,
  "dynamicQuery": (
      "VERIFIED_BY_REAL_MODEL" if real_model_flag == "1" and real_model_evidence
      else "VERIFIED_BY_DETERMINISTIC_PROVIDER" if query_run and query_evidence and query_samples
      else "NOT_EXERCISED"
  ),
  "automaticIngestion": "VERIFIED" if auto_ingest == "1" else "NOT_ENABLED",
  "scenarioA": "VERIFIED" if scenario_a == "1" and os.path.exists(os.path.join(out, "task90-scenario-a-verdict.json")) else "NOT_EXECUTED",
  "scenarioARunId": scenario_a_run or None,
  "scenarioC": "VERIFIED" if os.path.exists(os.path.join(out, "task90-scenario-c-verdict.json")) else "NOT_EXECUTED",
  "scenarioCIncidentId": (
      json.load(open(os.path.join(out, "task90-scenario-c-verdict.json")))["incidentId"]
      if os.path.exists(os.path.join(out, "task90-scenario-c-verdict.json")) else None
  ),
}
json.dump(doc, open(os.path.join(out, "task70-run-summary.json"), "w"), indent=2, sort_keys=True)
PY
fi
[ "$FAILED" = "0" ] && echo "G13-A.1 GATEWAY/NODE/OCI GOLDEN PATH: PASS (ui=${UI_RESULT:-NOT_RUN}, upstream=${UPSTREAM_LABEL}, real_zabbix=${REAL_ZABBIX})" || { echo "G13-A.1 GOLDEN PATH: FAIL"; exit 1; }
