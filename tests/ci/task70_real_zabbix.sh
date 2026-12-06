#!/usr/bin/env bash
# TASK-70: run the existing G13-A.1 Gateway/Node/OCI golden path against a REAL
# Zabbix 7.0 server instead of the JSON-RPC fixture.
#
# This is intentionally a wrapper, not a fork of g13a1_gateway_e2e.sh. The
# Kernel/Node/plugin/Gateway/browser assertions stay one implementation, so a
# passing fixture run and a passing real run cannot drift into two different
# products. The wrapper owns only:
#
#   1. an isolated Zabbix PostgreSQL/server/web stack;
#   2. a real API token, host, numeric trapper item and trigger;
#   3. a controlled telemetry fault and its Zabbix problem event;
#   4. a mode switch that makes g13a1 consume the real ids; and
#   5. the per-run evidence directory.
#
# The trapper value is explicitly labelled CONTROLLED_TRAPPER_TELEMETRY. It is a
# real Zabbix observation, but it is not a physical CPU measurement. This script
# does not claim a real model: the investigation remains TEST_FIXTURE unless a
# separate authorised credential is supplied.
#
# Requirements are checked below: Docker + Compose, built Kernel/Node/opsctl,
# the two UI dists, the publisher public key, and Playwright/Chromium.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

COMPOSE_FILE="$ROOT/tests/ci/task70/docker-compose.zabbix.yml"
PROVISION="$ROOT/tests/ci/task70/zabbix_provision.py"
PROJECT="${TASK70_COMPOSE_PROJECT:-opsweave-task70-$$}"
ZABBIX_PORT="${TASK70_ZABBIX_PORT:-18090}"
ARTIFACT_DIR="${TASK70_ARTIFACT_DIR:-$(mktemp -d "${RUNNER_TEMP:-/tmp}/opsweave-task70.XXXXXX")}"
STARTED_REGISTRY=0
REGISTRY_CONTAINER=""
RC=0

ok() { printf 'PASS  %s\n' "$*"; }
step() { printf '\n######## %s ########\n' "$*"; }

die() { printf 'TASK-70 cannot run: %s\n' "$*" >&2; exit 2; }

cleanup() {
  local rc=$?
  if command -v docker >/dev/null 2>&1; then
    docker compose -p "$PROJECT" -f "$COMPOSE_FILE" logs --no-color >"$ARTIFACT_DIR/task70-zabbix-compose.log" 2>&1 || true
    docker compose -p "$PROJECT" -f "$COMPOSE_FILE" ps >"$ARTIFACT_DIR/task70-zabbix-compose-ps.txt" 2>&1 || true
    docker compose -p "$PROJECT" -f "$COMPOSE_FILE" down -v --remove-orphans >/dev/null 2>&1 || true
    if [ "$STARTED_REGISTRY" = "1" ] && [ -n "$REGISTRY_CONTAINER" ]; then
      docker rm -f "$REGISTRY_CONTAINER" >/dev/null 2>&1 || true
    fi
  fi
  exit "$rc"
}
trap cleanup EXIT

mkdir -p "$ARTIFACT_DIR"
ok "evidence directory: $ARTIFACT_DIR"

step "preflight"
command -v docker >/dev/null || die "docker is required"
docker info >/dev/null 2>&1 || die "docker daemon is not running"
docker compose version >/dev/null
for bin in target/debug/opsweave-kernel target/debug/opsweave-node target/debug/opsctl; do
  [ -x "$bin" ] || die "missing $bin; run: cargo build --locked -p opsweave-kernel -p opsweave-node -p opsweave-opsctl"
done
[ -f keys/publisher.pub ] || die "missing keys/publisher.pub; run: ./target/debug/opsctl keygen --out-dir keys"
[ -f /tmp/g13a1-ui-dist/index.html ] || die "missing /tmp/g13a1-ui-dist; build platform-console and copy its dist there"
[ -f /tmp/g13a1-ops-dist/index.html ] || die "missing /tmp/g13a1-ops-dist; build ops-web and copy its dist there"
command -v python3 >/dev/null || die "python3 is required"
if ! curl -fsS http://127.0.0.1:5001/v2/ >/dev/null 2>&1; then
  REGISTRY_CONTAINER="opsweave-task70-registry-$$"
  docker run -d --name "$REGISTRY_CONTAINER" -p 5001:5000 registry:2 >/dev/null
  STARTED_REGISTRY=1
  for _ in $(seq 1 60); do
    curl -fsS http://127.0.0.1:5001/v2/ >/dev/null 2>&1 && break
    sleep 1
  done
  curl -fsS http://127.0.0.1:5001/v2/ >/dev/null || die "local registry did not start"
fi
ok "binaries, UI dists, publisher key, Docker and local registry are present"

step "real Zabbix 7.0 stack"
export TASK70_ZABBIX_DB_PASSWORD="${TASK70_ZABBIX_DB_PASSWORD:-$(python3 -c 'import secrets;print(secrets.token_hex(24))')}"
export TASK70_ZABBIX_PORT="$ZABBIX_PORT"
docker compose -p "$PROJECT" -f "$COMPOSE_FILE" up -d
for _ in $(seq 1 180); do
  if curl -fsS -X POST -H 'content-type: application/json' \
      -d '{"jsonrpc":"2.0","method":"apiinfo.version","params":{},"id":1}' \
      "http://127.0.0.1:${ZABBIX_PORT}/api_jsonrpc.php" 2>/dev/null | grep -q '"result"'; then
    break
  fi
  sleep 2
done
curl -fsS -X POST -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","method":"apiinfo.version","params":{},"id":1}' \
  "http://127.0.0.1:${ZABBIX_PORT}/api_jsonrpc.php" | grep -q '"result"' \
  || die "real Zabbix web API did not start; see $ARTIFACT_DIR/task70-zabbix-compose.log on cleanup"

WEB_CID="$(docker compose -p "$PROJECT" -f "$COMPOSE_FILE" ps -q zabbix-web)"
[ -n "$WEB_CID" ] || die "the zabbix-web container is missing"
WEB_IP="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$WEB_CID")"
[ -n "$WEB_IP" ] || die "cannot resolve the zabbix-web container address"
ok "real Zabbix API answers on ${ZABBIX_PORT}; web container ${WEB_IP}"

HOST_NAME="task70-workload-$(date +%s)-$$"
ZABBIX_JSON="$ARTIFACT_DIR/task70-zabbix-provision.private.json"
python3 "$PROVISION" \
  --base-url "http://127.0.0.1:${ZABBIX_PORT}/api_jsonrpc.php" \
  --host-name "$HOST_NAME" \
  --trapper-host "$WEB_IP" \
  --out "$ZABBIX_JSON" \
  >"$ARTIFACT_DIR/task70-zabbix-provision-summary.json"

python3 - "$ZABBIX_JSON" "$ARTIFACT_DIR/task70-zabbix-provision.json" <<'PY'
import json, sys
src, dst = sys.argv[1:3]
d = json.load(open(src))
d.pop("apiToken", None)
json.dump(d, open(dst, "w"), indent=2, sort_keys=True)
PY

read_field() {
  python3 - "$ZABBIX_JSON" "$1" <<'PY'
import json, sys
print(json.load(open(sys.argv[1]))[sys.argv[2]])
PY
}
ZABBIX_TOKEN="$(read_field apiToken)"
ZABBIX_HOST_ID="$(read_field hostId)"
ZABBIX_ITEM_ID="$(read_field itemId)"
ZABBIX_EVENT_ID="$(read_field eventId)"
ZABBIX_TRIGGER_ID="$(read_field triggerId)"
[ -n "$ZABBIX_TOKEN" ] && [ -n "$ZABBIX_HOST_ID" ] && [ -n "$ZABBIX_ITEM_ID" ] && [ -n "$ZABBIX_EVENT_ID" ] \
  && [ -n "$ZABBIX_TRIGGER_ID" ] \
  || die "Zabbix provisioning produced an incomplete identity"
ok "real Zabbix event ${ZABBIX_EVENT_ID} on host ${ZABBIX_HOST_ID}, item ${ZABBIX_ITEM_ID}"

PLUGIN_HOST="${OPSWEAVE_G13A1_PLUGIN_HOST:-}"
if [ -z "$PLUGIN_HOST" ]; then
  if [ "$(uname -s)" = "Darwin" ]; then
    PLUGIN_HOST="host.docker.internal"
  else
    PLUGIN_HOST="$(docker network inspect bridge -f '{{range .IPAM.Config}}{{.Gateway}}{{end}}' 2>/dev/null || true)"
  fi
fi
[ -n "$PLUGIN_HOST" ] || die "cannot determine the Docker bridge gateway; set OPSWEAVE_G13A1_PLUGIN_HOST"

docker version >"$ARTIFACT_DIR/task70-docker-version.txt" 2>&1 || true
docker compose -p "$PROJECT" -f "$COMPOSE_FILE" images >"$ARTIFACT_DIR/task70-zabbix-images.txt" 2>&1 || true

step "existing G13-A.1 path with the real upstream"
set +e
env \
  OPSWEAVE_G13A1_PLUGIN_HOST="$PLUGIN_HOST" \
  G13A1_UPSTREAM=real-zabbix \
  G13A1_ZABBIX_API_PORT="$ZABBIX_PORT" \
  G13A1_ZABBIX_TOKEN="$ZABBIX_TOKEN" \
  G13A1_ZABBIX_HOST_ID="$ZABBIX_HOST_ID" \
  G13A1_ZABBIX_ITEM_ID="$ZABBIX_ITEM_ID" \
  G13A1_ZABBIX_EVENT_ID="$ZABBIX_EVENT_ID" \
  G13A1_ARTIFACT_DIR="$ARTIFACT_DIR" \
  G13A1_TASK70_SCREENSHOT_DIR="$ARTIFACT_DIR/screenshots" \
  G13A1_TASK70_QUERY_PROVIDER=1 \
  G13A1_TASK70_AUTO_INGEST="${TASK70_AUTO_INGEST:-1}" \
  G13A1_TASK90_SCENARIO_A="${TASK90_SCENARIO_A:-1}" \
  G13A1_ZABBIX_TRIGGER_ID="$ZABBIX_TRIGGER_ID" \
  bash tests/ci/g13a1_gateway_e2e.sh
RC=$?
if [ "${TASK90_SCENARIO_A:-1}" = "1" ]; then
  SCENARIO_A_RUN="$(python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print(d.get("scenarioARunId") or "")' "$ARTIFACT_DIR/task70-run-summary.json" 2>/dev/null || true)"
  if [ -n "$SCENARIO_A_RUN" ]; then
    TASK90_INCIDENT_ID="$(python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print(d.get("incidentId") or "")' "$ARTIFACT_DIR/task70-run-summary.json" 2>/dev/null || true)"
    mkdir -p "$ARTIFACT_DIR/screenshots"
    ( cd tests/ui && HOME="${REAL_HOME:-$HOME}" OPSWEAVE_URL="http://127.0.0.1:18185" \
        TASK90_INCIDENT_ID="$TASK90_INCIDENT_ID" TASK90_RUN_ID="$SCENARIO_A_RUN" \
        TASK90_SCREENSHOT_DIR="$ARTIFACT_DIR/screenshots" \
        pnpm exec playwright test task90-scenario-a.spec.ts --workers=1 --reporter=line ) \
      || { echo "TASK-90 Scenario A browser review failed" >&2; RC=1; }
  fi
fi
set -e

if [ "$RC" -eq 0 ]; then
  python3 - "$ARTIFACT_DIR" <<'PY'
import json, os, sys
out = sys.argv[1]
summary = os.path.join(out, "task70-run-summary.json")
d = json.load(open(summary)) if os.path.exists(summary) else {}
d["browserScreenshots"] = sorted(
    name for name in os.listdir(os.path.join(out, "screenshots"))
) if os.path.isdir(os.path.join(out, "screenshots")) else []
d["realTelemetry"] = (
    "REAL_TELEMETRY_VERIFIED"
    if d.get("dynamicQuery") == "VERIFIED"
    else "REAL_ZABBIX_COLLECTION_VERIFIED"
)
d["realModel"] = "BLOCKED_AUTH"
d["modelAdapter"] = "HTTP_OPENAI_COMPATIBLE_DETERMINISTIC_PROVIDER"
d["faultMode"] = "CONTROLLED_TRAPPER_TELEMETRY"
json.dump(d, open(summary, "w"), indent=2, sort_keys=True)
PY
  ok "TASK-70 real-Zabbix path completed"
else
  printf 'FAIL  TASK-70 real-Zabbix path exited %s\n' "$RC" >&2
fi

rm -f "$ZABBIX_JSON"
exit "$RC"
