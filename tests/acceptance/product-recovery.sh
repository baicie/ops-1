#!/usr/bin/env bash
# TASK-42: a complete product recovery, not a database-only restore.
#
# The environment is two independent platform installs on one Linux host:
#   source  install -> plugins -> business data -> consistent backup
#   target  fresh install -> guards -> restore -> plugin re-plan -> new business
# An external local registry keeps the image references stable; the backup
# records their immutable digests and the restore refuses before mutation if one
# is missing.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

PASS=0
FAIL=0
ok()  { printf 'ok   %s\n' "$*"; PASS=$((PASS + 1)); }
bad() { printf 'FAIL %s\n' "$*"; FAIL=$((FAIL + 1)); }
say() { printf '\n== %s\n' "$*"; }

for command in docker curl python3 git gzip tar; do
  command -v "$command" >/dev/null 2>&1 || { echo "missing $command" >&2; exit 2; }
done
docker info >/dev/null 2>&1 || { echo "docker is not reachable" >&2; exit 2; }
[ -x target/debug/opsctl ] || { echo "build target/debug/opsctl first" >&2; exit 2; }
[ -f keys/publisher.key ] || ./target/debug/opsctl keygen --out-dir keys >/dev/null

ADMIN_EMAIL="${OPSWEAVE_DR_ADMIN_EMAIL:-dr-admin@example.invalid}"
ADMIN_PASSWORD="${OPSWEAVE_DR_ADMIN_PASSWORD:?set OPSWEAVE_DR_ADMIN_PASSWORD (>=12 chars)}"
VIEWER_EMAIL="${OPSWEAVE_DR_VIEWER_EMAIL:-dr-viewer@example.invalid}"
VIEWER_PASSWORD="${OPSWEAVE_DR_VIEWER_PASSWORD:-viewer-${ADMIN_PASSWORD}}"
SECRET_VALUE="${OPSWEAVE_DR_SECRET_VALUE:-dr-secret-$(date -u +%s)}"
EXTERNAL_REGISTRY_PORT="${OPSWEAVE_DR_REGISTRY_PORT:-15090}"
FIXTURE_PORT="${OPSWEAVE_DR_FIXTURE_PORT:-18090}"
IMAGE="${OPSWEAVE_IMAGE:?set OPSWEAVE_IMAGE to the platform image}"
BUILD_SHA="${OPSWEAVE_BUILD_SHA:-$(git rev-parse HEAD)}"
RUN_ID="$(date -u +%Y%m%d%H%M%S)-$$"
WORK="${OPSWEAVE_DR_WORK:-$(mktemp -d)}"
mkdir -p "$WORK"

SOURCE_PROJECT="ow-dr-source-$RUN_ID"
TARGET_PROJECT="ow-dr-target-$RUN_ID"
FAIL_PROJECT="ow-dr-fail-$RUN_ID"
SOURCE_DIR="$WORK/source"
TARGET_DIR="$WORK/target"
FAIL_DIR="$WORK/fail"
SOURCE_PORT=18080
TARGET_PORT=18081
FAIL_PORT=18082
SOURCE_PG_PORT=55432
TARGET_PG_PORT=55433
FAIL_PG_PORT=55434
SOURCE_REGISTRY_PORT=15001
TARGET_REGISTRY_PORT=15002
FAIL_REGISTRY_PORT=15003
BRIDGE_IP="$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || echo 172.17.0.1)"
[ -n "$BRIDGE_IP" ] || BRIDGE_IP=172.17.0.1
FIXTURE_URL="http://$BRIDGE_IP:$FIXTURE_PORT/data-hosts.json"
PLUGIN_SECRETS="$(python3 - "$SECRET_VALUE" <<'PY'
import json, sys
print(json.dumps({
    "opsweave.data-integration": {
        "00000000-0000-4000-8000-000000000001": {
            "secret://local/http-json/acceptance": sys.argv[1]
        }
    }
}, separators=(",", ":")))
PY
)"

FIXTURE_PID=""
CAPTURE_PID=""
REGISTRY_CONTAINER="ow-dr-registry-$RUN_ID"
KEEP="${OPSWEAVE_DR_KEEP:-0}"
EVIDENCE="$WORK/evidence.json"

compose_files() {
  local dir="$1"
  printf '%s\n' "$ROOT/deployments/platform/compose.yaml"
  if [ -s "$dir/gateway.env" ] && grep -q '^OPSWEAVE_PLUGIN_GATEWAY_IP=.' "$dir/gateway.env"; then
    printf '%s\n' "$ROOT/deployments/platform/compose.bridge-gateway.yaml"
  fi
}

teardown_env() {
  local project="$1" dir="$2" args=()
  while IFS= read -r file; do args+=(-f "$file"); done < <(compose_files "$dir")
  docker compose -p "$project" "${args[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
}

cleanup() {
  local rc=$?
  [ -n "$FIXTURE_PID" ] && kill "$FIXTURE_PID" 2>/dev/null || true
  [ -n "$CAPTURE_PID" ] && kill "$CAPTURE_PID" 2>/dev/null || true
  if [ "$KEEP" != "1" ]; then
    teardown_env "$SOURCE_PROJECT" "$SOURCE_DIR"
    teardown_env "$TARGET_PROJECT" "$TARGET_DIR"
    teardown_env "$FAIL_PROJECT" "$FAIL_DIR"
    docker rm -f "$REGISTRY_CONTAINER" >/dev/null 2>&1 || true
    rm -rf "$WORK"
  else
    printf 'kept work directory: %s\n' "$WORK"
  fi
  exit "$rc"
}
trap cleanup EXIT INT TERM

install_env() {
  local project="$1" dir="$2" port="$3" pg_port="$4" registry_port="$5" node_port="$6" node_name="$7"
  OPSWEAVE_IMAGE="$IMAGE" \
  OPSWEAVE_PROJECT="$project" \
  OPSWEAVE_PLATFORM_DIR="$dir" \
  OPSWEAVE_PORT="$port" \
  OPSWEAVE_PG_PORT="$pg_port" \
  OPSWEAVE_REGISTRY_PORT="$registry_port" \
  OPSWEAVE_NODE_DATA_PORT="$node_port" \
  OPSWEAVE_NODE_NAME="$node_name" \
  OPSWEAVE_HOST=127.0.0.1 \
  OPSWEAVE_BUILD_SHA="$BUILD_SHA" \
  OPSWEAVE_FULL_PRODUCT=1 \
  OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL="$ADMIN_EMAIL" \
  OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD="$ADMIN_PASSWORD" \
  OPSWEAVE_PLUGIN_SECRETS="$PLUGIN_SECRETS" \
    ./scripts/platform_up.sh install
}

stop_env() {
  local project="$1" dir="$2" port="$3" pg_port="$4" registry_port="$5"
  OPSWEAVE_IMAGE="$IMAGE" \
  OPSWEAVE_PROJECT="$project" \
  OPSWEAVE_PLATFORM_DIR="$dir" \
  OPSWEAVE_PORT="$port" \
  OPSWEAVE_PG_PORT="$pg_port" \
  OPSWEAVE_REGISTRY_PORT="$registry_port" \
    ./scripts/platform_up.sh stop
}

login() {
  local base="$1" jar="$2"
  curl -sS -c "$jar" -X POST -H 'content-type: application/json' \
    -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}" \
    "$base/api/v1/auth/login" > "$WORK/login.json"
  python3 - "$WORK/login.json" <<'PY'
import json, sys
body = json.load(open(sys.argv[1]))
if not body.get("csrfToken"):
    raise SystemExit("login returned no csrfToken")
print(body["csrfToken"])
PY
}

api_status() {
  local base="$1" jar="$2" csrf="$3" method="$4" path="$5" body="${6:-}"
  local args=(-sS -o "$WORK/api-body.json" -w '%{http_code}' -b "$jar" -X "$method")
  if [ -n "$csrf" ]; then args+=(-H "x-csrf-token: $csrf"); fi
  if [ -n "$body" ]; then
    args+=(-H 'content-type: application/json' -d "$body")
  fi
  curl "${args[@]}" "$base$path"
}

create_workspace() {
  local base="$1" jar="$2" csrf="$3" key="$4" name="$5"
  local body
  body="$(python3 - "$key" "$name" <<'PY'
import json, sys
print(json.dumps({"key": sys.argv[1], "name": sys.argv[2]}))
PY
)"
  local code
  code="$(api_status "$base" "$jar" "$csrf" POST /api/v1/business-workspaces "$body")"
  case "$code" in 200|201) ;; *) bad "create workspace $key returned $code"; return 1 ;; esac
  python3 - "$WORK/api-body.json" <<'PY'
import json, sys
print(json.load(open(sys.argv[1]))["workspaceId"])
PY
}

user_id_by_email() {
  local base="$1" jar="$2" email="$3"
  curl -sS -b "$jar" "$base/api/v1/users" > "$WORK/users.json"
  python3 - "$WORK/users.json" "$email" <<'PY'
import json, sys
for user in json.load(open(sys.argv[1])):
    if user.get("email") == sys.argv[2]:
        print(user["id"])
        break
PY
}

grant_workspace() {
  local base="$1" jar="$2" csrf="$3" workspace="$4" user="$5" code
  code="$(api_status "$base" "$jar" "$csrf" POST "/api/v1/business-workspaces/$workspace/members" "{\"userId\":\"$user\"}")"
  case "$code" in 200|201) ok "granted workspace $workspace" ;; *) bad "grant workspace $workspace returned $code: $(cat "$WORK/api-body.json" 2>/dev/null)" ;; esac
}

install_publisher() {
  local base="$1" jar="$2" csrf="$3" body
  body="$(python3 - "$(tr -d '\n' < keys/publisher.pub)" <<'PY'
import json, sys
print(json.dumps({"publisherId": "trusted-team", "publicKeyHex": sys.argv[1]}))
PY
)"
  local code
  code="$(api_status "$base" "$jar" "$csrf" POST /api/v1/publishers "$body")"
  case "$code" in 200|201) ok "publisher trusted-team installed" ;; *) bad "publisher registration returned $code: $(cat "$WORK/api-body.json" 2>/dev/null)" ;; esac
}

wait_plugins_ready() {
  local base="$1" jar="$2" label="$3"
  for _ in $(seq 1 120); do
    curl -sS -b "$jar" "$base/api/v1/plugins" > "$WORK/plugins.json" 2>/dev/null || true
    if python3 - "$WORK/plugins.json" <<'PY' 2>/dev/null
import json, sys
plugins = json.load(open(sys.argv[1]))
wanted = {"opsweave.data-catalog", "opsweave.data-integration"}
ready = [p for p in plugins if p.get("id") in wanted and p.get("activeVersion") and p.get("readyInstances", 0) >= 1]
raise SystemExit(0 if len(ready) == len(wanted) else 1)
PY
    then
      ok "$label: both data plugins have an active version and a READY instance"
      return 0
    fi
    sleep 3
  done
  bad "$label: data plugins did not become READY"
  plugin_diagnostics "$base" "$jar" "$label"
  return 1
}

plugin_diagnostics() {
  local base="$1" jar="$2" label="$3" dir="$WORK/diagnostics"
  mkdir -p "$dir"
  curl -sS -b "$jar" "$base/api/v1/plugins" > "$dir/$label-plugins.json" 2>/dev/null || true
  python3 - "$dir/$label-plugins.json" <<'PY' 2>/dev/null | while IFS= read -r id; do
import json, sys
try:
    plugins = json.load(open(sys.argv[1]))
except Exception:
    raise SystemExit
for plugin in plugins:
    if not plugin.get("isSystem"):
        print(plugin["id"])
PY
    curl -sS -b "$jar" "$base/api/v1/plugins/$id" > "$dir/$label-plugin-$id.json" 2>/dev/null || true
    curl -sS -b "$jar" "$base/api/v1/plugins/$id/deployments" > "$dir/$label-deployments-$id.json" 2>/dev/null || true
  done
  for f in "$dir/$label-deployments-"*.json; do
    [ -f "$f" ] || continue
    python3 - "$f" <<'PY' 2>/dev/null | while IFS= read -r instance; do
import json, sys
try:
    deployments = json.load(open(sys.argv[1]))
except Exception:
    raise SystemExit
for deployment in deployments if isinstance(deployments, list) else []:
    for instance in deployment.get("instances", []):
        if instance.get("id"):
            print(instance["id"])
PY
      curl -sS -b "$jar" "$base/api/v1/instances/$instance" > "$dir/$label-instance-$instance.json" 2>/dev/null || true
    done
  done
  docker ps -a --filter label=opsweave.managed=true \
    --format '{{.Names}} {{.Status}} {{.Image}} {{.Labels}}' > "$dir/$label-plugin-containers.txt" 2>&1 || true
  local cid plugin name
  for cid in $(docker ps -aq --filter label=opsweave.managed=true 2>/dev/null || true); do
    plugin="$(docker inspect -f '{{index .Config.Labels "opsweave.plugin-id"}}' "$cid" 2>/dev/null || true)"
    name="$(docker inspect -f '{{.Name}}' "$cid" 2>/dev/null | sed 's|^/||' || true)"
    [ -n "$name" ] || continue
    docker logs --tail 300 "$cid" > "$dir/$label-plugin-$plugin-$name.log" 2>&1 || true
    docker inspect -f '{{.State.Status}} image={{.Config.Image}} entrypoint={{.Config.Entrypoint}} cmd={{.Config.Cmd}} exit={{.State.ExitCode}}' \
      "$cid" > "$dir/$label-plugin-$plugin-$name.state.txt" 2>&1 || true
  done
  printf '%s\n' "diagnostics written under $dir"
  for f in "$dir/$label-plugin-"*.json; do
    [ -f "$f" ] || continue
    python3 - "$f" <<'PY' 2>/dev/null || true
import json, sys
try:
    data = json.load(open(sys.argv[1]))
except Exception:
    raise SystemExit
for deployment in data if isinstance(data, list) else []:
    print(deployment.get("pluginId") or deployment.get("id"), deployment.get("status"), deployment.get("statusReason"))
    for instance in deployment.get("instances", []):
        print("  instance", instance.get("id"), instance.get("state"), instance.get("lastError"), instance.get("imageDigest"))
PY
  done
}

# A plugin container can exit and be reaped before the deployment reaches its
# timeout. Keep the last stdout/stderr of every OpsWeave-managed container while
# the deployment is in flight, so the reason survives the reap.
start_plugin_log_capture() {
  mkdir -p "$WORK/diagnostics"
  (
    while :; do
      for cid in $(docker ps -aq --filter label=opsweave.managed=true 2>/dev/null || true); do
        name="$(docker inspect -f '{{.Name}}' "$cid" 2>/dev/null | sed 's|^/||' || true)"
        [ -n "$name" ] || continue
        docker logs "$cid" > "$WORK/diagnostics/live-$name.log" 2>&1 || true
        docker inspect -f '{{.State.Status}} image={{.Config.Image}} entrypoint={{.Config.Entrypoint}} cmd={{.Config.Cmd}} exit={{.State.ExitCode}}' \
          "$cid" > "$WORK/diagnostics/live-$name.state.txt" 2>&1 || true
      done
      sleep 1
    done
  ) &
  CAPTURE_PID=$!
}

facts() {
  local base="$1" out="$2"
  python3 tests/ci/product_recovery_facts.py \
    --base "$base" \
    --admin-email "$ADMIN_EMAIL" \
    --admin-password "$ADMIN_PASSWORD" \
    --viewer-email "$VIEWER_EMAIL" \
    --viewer-password "$VIEWER_PASSWORD" \
    --out "$out" > "$WORK/facts-digest.txt"
}

reregister_target_node() {
  local base="$1" jar="$2" csrf="$3" token
  token="$(curl -sS -b "$jar" -H "x-csrf-token: $csrf" -H 'content-type: application/json' \
    -d "{\"label\":\"target-node\",\"ttlMinutes\":60}" \
    "$base/api/v1/nodes/enrollment-tokens" \
    | python3 -c 'import json,sys
try: d=json.load(sys.stdin)
except Exception: d={}
print(d.get("token") or d.get("enrollmentToken") or "")')"
  [ -n "$token" ] || { bad "could not mint a fresh target node token"; return 1; }
  sed -i.bak "s|^OPSWEAVE_ENROLLMENT_TOKEN=.*|OPSWEAVE_ENROLLMENT_TOKEN=$token|" "$TARGET_DIR/node.env"
  rm -f "$TARGET_DIR/node.env.bak"
  chmod 600 "$TARGET_DIR/node.env"
  # The restored DB has no row for the target node's pre-restore identity. A
  # fresh identity is the supported recovery path; do not copy the source
  # node's state (ADR-031 D5).
  local cid
  cid="$(docker ps -aq --filter "label=com.docker.compose.project=$TARGET_PROJECT" \
    --filter 'label=com.docker.compose.service=node' | head -1)"
  [ -n "$cid" ] && docker rm -f "$cid" >/dev/null 2>&1 || true
  sudo find "$TARGET_DIR/node" -mindepth 1 -delete 2>/dev/null || {
    bad "could not clear the target node state directory"; return 1;
  }
  OPSWEAVE_IMAGE="$IMAGE" OPSWEAVE_PROJECT="$TARGET_PROJECT" OPSWEAVE_PLATFORM_DIR="$TARGET_DIR" \
    OPSWEAVE_PORT="$TARGET_PORT" OPSWEAVE_PG_PORT="$TARGET_PG_PORT" OPSWEAVE_REGISTRY_PORT="$TARGET_REGISTRY_PORT" \
    OPSWEAVE_NODE_DATA_PORT=9102 \
    ./scripts/platform_up.sh start > "$WORK/target-node-start.log" 2>&1 \
    || { tail -80 "$WORK/target-node-start.log"; bad "target node restart failed"; return 1; }
  for _ in $(seq 1 60); do
    if curl -sS -b "$jar" "$base/api/v1/nodes" \
      | grep -q '"name":"target-node".*"status":"READY"'; then
      ok "target node re-registered with a new identity"
      return 0
    fi
    sleep 2
  done
  bad "target node did not become READY after re-registration"
  return 1
}

restore_cmd() {
  local project="$1" dir="$2" port="$3" pg_port="$4" registry_port="$5" archive="$6" kind="$7"
  shift 7
  env \
    OPSWEAVE_IMAGE="$IMAGE" \
    OPSWEAVE_PROJECT="$project" \
    OPSWEAVE_PLATFORM_DIR="$dir" \
    OPSWEAVE_PORT="$port" \
    OPSWEAVE_PG_PORT="$pg_port" \
    OPSWEAVE_REGISTRY_PORT="$registry_port" \
    OPSWEAVE_RESTORE_FORCE=1 \
    OPSWEAVE_FULL_PRODUCT=1 \
    OPSWEAVE_RESTORE_CONFIRM_PROJECT="$project" \
    OPSWEAVE_RESTORE_TARGET_KIND="$kind" \
    OPSWEAVE_RESTORE_REQUIRE_SOURCE_STOPPED="${OPSWEAVE_DR_REQUIRE_SOURCE_STOPPED:-1}" \
    "$@" \
    ./scripts/platform_up.sh restore "$archive"
}

say "1. external registry and fixture"
docker rm -f "$REGISTRY_CONTAINER" >/dev/null 2>&1 || true
docker run -d --name "$REGISTRY_CONTAINER" --label opsweave.dr.registry=1 \
  -p "127.0.0.1:$EXTERNAL_REGISTRY_PORT:5000" registry:2 >/dev/null
for _ in $(seq 1 30); do
  curl -fsS -m 2 "http://127.0.0.1:$EXTERNAL_REGISTRY_PORT/v2/" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS -m 2 "http://127.0.0.1:$EXTERNAL_REGISTRY_PORT/v2/" >/dev/null
( cd tests/fixtures && exec python3 -m http.server "$FIXTURE_PORT" --bind 0.0.0.0 >/tmp/opsweave-dr-fixture.log 2>&1 ) &
FIXTURE_PID=$!
for _ in $(seq 1 30); do
  curl -fsS -m 2 "http://127.0.0.1:$FIXTURE_PORT/data-hosts.json" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS -m 2 "http://127.0.0.1:$FIXTURE_PORT/data-hosts.json" >/dev/null
ok "external registry :$EXTERNAL_REGISTRY_PORT and fixture :$FIXTURE_PORT are up"

say "2. build the data-plugin images and signed bundles"
OPSWEAVE_REGISTRY="127.0.0.1:$EXTERNAL_REGISTRY_PORT" scripts/build-data-plugins.sh > "$WORK/build-plugins.log" 2>&1 \
  || { tail -80 "$WORK/build-plugins.log"; bad "data plugin build failed"; exit 1; }
test -f dist/plugins/data-catalog-0.0.1.plugin.zip
test -f dist/plugins/data-integration-0.0.1.plugin.zip
ok "data plugin bundles built"

say "3. install the source environment"
install_env "$SOURCE_PROJECT" "$SOURCE_DIR" "$SOURCE_PORT" "$SOURCE_PG_PORT" "$SOURCE_REGISTRY_PORT" 9101 platform-node > "$WORK/source-install.log" 2>&1 \
  || { tail -100 "$WORK/source-install.log"; bad "source install failed"; exit 1; }
ok "source install completed"
SOURCE_BASE="http://127.0.0.1:$SOURCE_PORT"
SOURCE_JAR="$WORK/source.jar"
SOURCE_CSRF="$(login "$SOURCE_BASE" "$SOURCE_JAR")"
ok "source administrator signed in"

say "4. seed identity, workspace, publisher and plugins"
install_publisher "$SOURCE_BASE" "$SOURCE_JAR" "$SOURCE_CSRF"
ADMIN_ID="$(curl -sS -b "$SOURCE_JAR" "$SOURCE_BASE/api/v1/auth/me" | python3 -c 'import json,sys; print((json.load(sys.stdin).get("user") or {}).get("id",""))')"
[ -n "$ADMIN_ID" ] || { bad "could not read the administrator id"; exit 1; }
LEGACY_WORKSPACE=00000000-0000-4000-8000-000000000001
grant_workspace "$SOURCE_BASE" "$SOURCE_JAR" "$SOURCE_CSRF" "$LEGACY_WORKSPACE" "$ADMIN_ID"
WS_A="$(create_workspace "$SOURCE_BASE" "$SOURCE_JAR" "$SOURCE_CSRF" "dr-ws-a" "DR Workspace A")" || exit 1
WS_B="$(create_workspace "$SOURCE_BASE" "$SOURCE_JAR" "$SOURCE_CSRF" "dr-ws-b" "DR Workspace B")" || exit 1
VIEWER_BODY="$(python3 - "$VIEWER_EMAIL" "$VIEWER_PASSWORD" <<'PY'
import json, sys
print(json.dumps({"email": sys.argv[1], "password": sys.argv[2], "displayName": "DR Viewer", "role": "viewer"}))
PY
)"
VIEWER_CODE="$(api_status "$SOURCE_BASE" "$SOURCE_JAR" "$SOURCE_CSRF" POST /api/v1/users "$VIEWER_BODY")"
case "$VIEWER_CODE" in 200|201) ok "viewer account created" ;; *) bad "viewer creation returned $VIEWER_CODE"; exit 1 ;; esac
VIEWER_ID="$(user_id_by_email "$SOURCE_BASE" "$SOURCE_JAR" "$VIEWER_EMAIL")"
[ -n "$VIEWER_ID" ] || { bad "could not read the viewer id"; exit 1; }
grant_workspace "$SOURCE_BASE" "$SOURCE_JAR" "$SOURCE_CSRF" "$LEGACY_WORKSPACE" "$VIEWER_ID"
grant_workspace "$SOURCE_BASE" "$SOURCE_JAR" "$SOURCE_CSRF" "$WS_A" "$VIEWER_ID"
ok "workspace B is intentionally not granted to the viewer"

OPS_HOME="$WORK/ops-home"
mkdir -p "$OPS_HOME"
HOME="$OPS_HOME" ./target/debug/opsctl --url "$SOURCE_BASE" login \
  --email "$ADMIN_EMAIL" --password "$ADMIN_PASSWORD" >/dev/null
start_plugin_log_capture
OPSWEAVE_URL="$SOURCE_BASE" OPSWEAVE_PORT="$SOURCE_PORT" \
  OPSWEAVE_DATA_CATALOG_SELECTOR=role=node OPSWEAVE_DATA_INTEGRATION_SELECTOR=role=node \
  HOME="$OPS_HOME" ./scripts/demo_data_up.sh > "$WORK/demo-data.log" 2>&1 \
  || { tail -80 "$WORK/demo-data.log"; plugin_diagnostics "$SOURCE_BASE" "$SOURCE_JAR" "source"; bad "plugin install/deploy/activate failed"; exit 1; }
[ -n "$CAPTURE_PID" ] && kill "$CAPTURE_PID" 2>/dev/null || true
CAPTURE_PID=""
wait_plugins_ready "$SOURCE_BASE" "$SOURCE_JAR" "source" || exit 1

say "5. create real business data through the product APIs"
DATA_HOME="$WORK/data-home"
mkdir -p "$DATA_HOME"
HOME="$DATA_HOME" ./target/debug/opsctl --url "$SOURCE_BASE" login \
  --email "$ADMIN_EMAIL" --password "$ADMIN_PASSWORD" >/dev/null
HOME="$DATA_HOME" OPSWEAVE_URL="$SOURCE_BASE" OPSWEAVE_DATA_FIXTURE="$FIXTURE_URL" \
  bash tests/acceptance/data_foundation.sh > "$WORK/data-foundation.log" 2>&1 \
  || { tail -100 "$WORK/data-foundation.log"; bad "business data creation failed"; exit 1; }
ok "dataset, source, ingestion job, run and quality evidence exist"

facts "$SOURCE_BASE" "$WORK/source-facts.json"
SOURCE_DIGEST="$(cat "$WORK/facts-digest.txt")"
ok "source business digest $SOURCE_DIGEST"

say "6. consistent backup"
BACKUP="$WORK/backup.tar.gz"
OPSWEAVE_IMAGE="$IMAGE" OPSWEAVE_PROJECT="$SOURCE_PROJECT" OPSWEAVE_PLATFORM_DIR="$SOURCE_DIR" \
  OPSWEAVE_PORT="$SOURCE_PORT" OPSWEAVE_PG_PORT="$SOURCE_PG_PORT" OPSWEAVE_REGISTRY_PORT="$SOURCE_REGISTRY_PORT" \
  OPSWEAVE_BACKUP_QUIESCE=1 \
  ./scripts/platform_up.sh backup "$BACKUP" > "$WORK/backup.log" 2>&1 \
  || { tail -100 "$WORK/backup.log"; bad "backup failed"; exit 1; }
tar -xOf "$BACKUP" MANIFEST > "$WORK/MANIFEST"
MANIFEST_SCHEMA="$(sed -n 's/^schema_version=//p' "$WORK/MANIFEST")"
MANIFEST_CREATED="$(sed -n 's/^created_at=//p' "$WORK/MANIFEST")"
[ "$(sed -n 's/^format=//p' "$WORK/MANIFEST")" = "2" ] || { bad "backup is not format 2"; exit 1; }
[ -n "$MANIFEST_SCHEMA" ] || { bad "backup manifest has no schema version"; exit 1; }
ok "format 2 backup, schema $MANIFEST_SCHEMA, $MANIFEST_CREATED"

say "7. install a fresh isolated target while the source is still running"
install_env "$TARGET_PROJECT" "$TARGET_DIR" "$TARGET_PORT" "$TARGET_PG_PORT" "$TARGET_REGISTRY_PORT" 9102 target-node > "$WORK/target-install.log" 2>&1 \
  || { tail -100 "$WORK/target-install.log"; bad "target install failed"; exit 1; }
ok "target install completed"
TARGET_BASE="http://127.0.0.1:$TARGET_PORT"
TARGET_JAR="$WORK/target.jar"
TARGET_CSRF="$(login "$TARGET_BASE" "$TARGET_JAR")"
ok "target administrator signed in"

say "8. the restore refuses the wrong target before mutating it"
set +e
OPSWEAVE_IMAGE="$IMAGE" OPSWEAVE_PROJECT="$TARGET_PROJECT" OPSWEAVE_PLATFORM_DIR="$TARGET_DIR" \
  OPSWEAVE_PORT="$TARGET_PORT" OPSWEAVE_PG_PORT="$TARGET_PG_PORT" OPSWEAVE_REGISTRY_PORT="$TARGET_REGISTRY_PORT" \
  OPSWEAVE_RESTORE_FORCE=1 OPSWEAVE_RESTORE_CONFIRM_PROJECT=not-this-project \
  OPSWEAVE_RESTORE_TARGET_KIND=isolated \
  ./scripts/platform_up.sh restore "$BACKUP" > "$WORK/wrong-target.log" 2>&1
rc=$?
set -e
[ "$rc" = 2 ] && ok "wrong project confirmation is refused" || bad "wrong project confirmation returned $rc"
grep -q 'OPSWEAVE_RESTORE_CONFIRM_PROJECT' "$WORK/wrong-target.log" && ok "the refusal names the confirmation" || bad "wrong-target refusal has no reason"

set +e
OPSWEAVE_IMAGE="$IMAGE" OPSWEAVE_PROJECT="$TARGET_PROJECT" OPSWEAVE_PLATFORM_DIR="$TARGET_DIR" \
  OPSWEAVE_PORT="$TARGET_PORT" OPSWEAVE_PG_PORT="$TARGET_PG_PORT" OPSWEAVE_REGISTRY_PORT="$TARGET_REGISTRY_PORT" \
  OPSWEAVE_RESTORE_FORCE=1 OPSWEAVE_RESTORE_CONFIRM_PROJECT="$TARGET_PROJECT" \
  OPSWEAVE_RESTORE_TARGET_KIND=isolated OPSWEAVE_RESTORE_REQUIRE_SOURCE_STOPPED=1 \
  ./scripts/platform_up.sh restore "$BACKUP" > "$WORK/source-running.log" 2>&1
rc=$?
set -e
[ "$rc" = 2 ] && ok "a still-running source is refused" || bad "source-running restore returned $rc"
grep -q 'SOURCE_ENVIRONMENT_STILL_RUNNING' "$WORK/source-running.log" && ok "the refusal names the running source" || bad "source-running refusal has no reason"

say "9. corrupt dump, missing key, missing registry and schema-too-new are refused"
head -c 100 "$BACKUP" > "$WORK/truncated.tar.gz"
set +e
restore_cmd "$TARGET_PROJECT" "$TARGET_DIR" "$TARGET_PORT" "$TARGET_PG_PORT" "$TARGET_REGISTRY_PORT" \
  "$WORK/truncated.tar.gz" isolated > "$WORK/truncated.log" 2>&1
rc=$?
set -e
[ "$rc" = 1 ] && ok "a truncated archive is refused" || bad "truncated archive returned $rc"

cp "$TARGET_DIR/kernel.env" "$WORK/kernel.env.keep"
sed -i.bak '/^OPSWEAVE_PLUGIN_SECRETS=/d' "$TARGET_DIR/kernel.env"
set +e
restore_cmd "$TARGET_PROJECT" "$TARGET_DIR" "$TARGET_PORT" "$TARGET_PG_PORT" "$TARGET_REGISTRY_PORT" \
  "$BACKUP" isolated > "$WORK/missing-key.log" 2>&1
rc=$?
set -e
cp "$WORK/kernel.env.keep" "$TARGET_DIR/kernel.env"
[ "$rc" = 2 ] && ok "a missing required Kernel key is refused" || bad "missing-key restore returned $rc"
grep -q 'ENCRYPTION_KEY_MISSING' "$WORK/missing-key.log" && ok "the refusal names the missing key" || bad "missing-key refusal has no reason"

python3 - "$BACKUP" "$WORK/missing-registry.tar.gz" <<'PY'
import hashlib, json, os, shutil, sys, tarfile, tempfile
src, dst = sys.argv[1], sys.argv[2]
tmp = tempfile.mkdtemp()
with tarfile.open(src, "r:gz") as archive:
    archive.extractall(tmp)
registry_path = os.path.join(tmp, "REGISTRY.json")
registry = {"artifacts": [{
    "pluginId": "opsweave.data-catalog",
    "version": "0.0.1",
    "imageRef": "127.0.0.1:15090/opsweave/does-not-exist@sha256:" + "f" * 64,
    "immutable": True,
}]}
with open(registry_path, "w") as handle:
    json.dump(registry, handle, separators=(",", ":"))
def sha(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()
manifest_path = os.path.join(tmp, "MANIFEST")
lines = open(manifest_path).read().splitlines()
out = []
for line in lines:
    if line.startswith("registry_artifact_references="):
        line = f"registry_artifact_references=REGISTRY.json;sha256={sha(registry_path)};count=1"
    out.append(line)
open(manifest_path, "w").write("\n".join(out) + "\n")
with tarfile.open(dst, "w:gz") as archive:
    for name in ("opsweave.sql.gz", "MANIFEST", "kernel-data.sha256", "ARTIFACTS.json", "REGISTRY.json", "kernel-data"):
        archive.add(os.path.join(tmp, name), arcname=name)
shutil.rmtree(tmp)
PY
set +e
restore_cmd "$TARGET_PROJECT" "$TARGET_DIR" "$TARGET_PORT" "$TARGET_PG_PORT" "$TARGET_REGISTRY_PORT" \
  "$WORK/missing-registry.tar.gz" isolated > "$WORK/missing-registry.log" 2>&1
rc=$?
set -e
[ "$rc" = 2 ] && ok "a missing Registry artifact is refused" || bad "missing-registry restore returned $rc"
grep -q 'REGISTRY_ARTIFACT_MISSING' "$WORK/missing-registry.log" && ok "the refusal names the missing artifact" || bad "missing-registry refusal has no reason"

say "10. an interrupted restore is marked INCOMPLETE"
install_env "$FAIL_PROJECT" "$FAIL_DIR" "$FAIL_PORT" "$FAIL_PG_PORT" "$FAIL_REGISTRY_PORT" 9103 fail-node > "$WORK/fail-install.log" 2>&1 \
  || { tail -80 "$WORK/fail-install.log"; bad "failure-target install failed"; exit 1; }
set +e
OPSWEAVE_DR_REQUIRE_SOURCE_STOPPED=0 restore_cmd "$FAIL_PROJECT" "$FAIL_DIR" "$FAIL_PORT" "$FAIL_PG_PORT" "$FAIL_REGISTRY_PORT" \
  "$BACKUP" isolated OPSWEAVE_RESTORE_TESTING=1 OPSWEAVE_RESTORE_TEST_FAIL_STAGE=RESTORE_DATABASE \
  > "$WORK/interrupted.log" 2>&1
rc=$?
set -e
[ "$rc" = 4 ] && ok "injected interruption exits 4" || bad "interrupted restore returned $rc"
[ -f "$FAIL_DIR/RESTORE_INCOMPLETE" ] && ok "the interrupted target keeps an INCOMPLETE marker" || bad "interrupted target has no marker"
grep -q 'stage=RESTORE_DATABASE' "$FAIL_DIR/RESTORE_INCOMPLETE" 2>/dev/null && ok "the marker names the stage" || bad "marker does not name the stage"

say "11. stop the source, then restore into the fresh target"
stop_env "$SOURCE_PROJECT" "$SOURCE_DIR" "$SOURCE_PORT" "$SOURCE_PG_PORT" "$SOURCE_REGISTRY_PORT" > "$WORK/stop-source.log" 2>&1 || true
if [ -n "$(docker ps -q --filter "label=com.docker.compose.project=$SOURCE_PROJECT" 2>/dev/null || true)" ]; then
  bad "source still has running containers after stop"
else
  ok "source has no running containers"
fi
RESTORE_STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
set +e
restore_cmd "$TARGET_PROJECT" "$TARGET_DIR" "$TARGET_PORT" "$TARGET_PG_PORT" "$TARGET_REGISTRY_PORT" \
  "$BACKUP" isolated > "$WORK/restore.log" 2>&1
rc=$?
set -e
[ "$rc" = 0 ] && ok "target restore completed" || { tail -120 "$WORK/restore.log"; bad "target restore returned $rc"; exit 1; }
TARGET_CSRF="$(login "$TARGET_BASE" "$TARGET_JAR")"
ok "target administrator signed in against the restored database"

say "12. the restored environment re-plans its plugins and serves the same business state"
start_plugin_log_capture
reregister_target_node "$TARGET_BASE" "$TARGET_JAR" "$TARGET_CSRF" || exit 1

# A plugin that cannot reach its database exits before the deployment timeout.
# Probe the restored DSN from the same bridge a plugin container uses, so a
# role/password/endpoint failure is named instead of appearing as "exited".
TARGET_DSN="$(docker compose -p "$TARGET_PROJECT" exec -T postgres \
  psql -U opsweave -d opsweave -tAc \
  "SELECT credential_ref FROM kernel.plugin_storage_bindings WHERE plugin_id='opsweave.data-catalog' AND state='READY'" \
  2>/dev/null | head -1)"
if [ -n "$TARGET_DSN" ]; then
  if docker run --rm --network bridge postgres:17 \
      psql "$TARGET_DSN" -tAc 'SELECT 1' > "$WORK/diagnostics/target-plugin-dsn-probe.txt" 2>&1; then
    ok "restored plugin DSN authenticates from a bridge container"
  else
    bad "restored plugin DSN does not authenticate from a bridge container"
    sed -n '1,10p' "$WORK/diagnostics/target-plugin-dsn-probe.txt" || true
  fi
else
  bad "restored plugin storage binding is missing"
fi
wait_plugins_ready "$TARGET_BASE" "$TARGET_JAR" "target" || exit 1
[ -n "$CAPTURE_PID" ] && kill "$CAPTURE_PID" 2>/dev/null || true
CAPTURE_PID=""
facts "$TARGET_BASE" "$WORK/restored-facts.json"
RESTORED_DIGEST="$(cat "$WORK/facts-digest.txt")"
[ "$RESTORED_DIGEST" = "$SOURCE_DIGEST" ] \
  && ok "business digest is unchanged across restore ($RESTORED_DIGEST)" \
  || { bad "business digest changed: $SOURCE_DIGEST -> $RESTORED_DIGEST"; diff -u "$WORK/source-facts.json" "$WORK/restored-facts.json" | head -80 || true; }

python3 - "$WORK/restored-facts.json" <<'PY' || bad "viewer permission evidence is not restored"
import json, sys
facts = json.load(open(sys.argv[1]))
viewer = facts.get("viewer", {})
assert viewer.get("workspacesStatus") == 200, viewer
assert viewer.get("datasetsStatus") == 200, viewer
assert viewer.get("writeStatus") == 403, viewer
PY
ok "viewer can read and cannot write after restore"

INT_CID="$(docker ps -q --filter label=opsweave.plugin-id=opsweave.data-integration | head -1)"
[ -n "$INT_CID" ] || bad "no data-integration container after restore"
if [ -n "$INT_CID" ]; then
  if docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$INT_CID" | grep -q "OPSWEAVE_PLUGIN_SECRETS=.*$SECRET_VALUE"; then
    ok "the plugin received its test secret through the protected Kernel environment"
  else
    bad "the data-integration container does not carry the restored test secret"
  fi
  if docker logs "$INT_CID" 2>&1 | grep -q "$SECRET_VALUE"; then
    bad "the test secret appears in the plugin log"
  else
    ok "the test secret does not appear in the plugin log"
  fi
fi

say "13. execute a new business task after recovery"
SOURCE_ID="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["sources"][0]["sourceId"])' "$WORK/restored-facts.json")"
SPEC_ID="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["runs"][0]["specId"])' "$WORK/restored-facts.json")"
DATASET_ID="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["datasets"][0]["id"])' "$WORK/restored-facts.json")"
[ -n "$SOURCE_ID" ] && [ -n "$SPEC_ID" ] && [ -n "$DATASET_ID" ] || { bad "restored facts missing source/spec/dataset"; exit 1; }
IDEM="dr-post-restore-$RUN_ID"
RUN_CODE="$(curl -sS -o "$WORK/new-run.json" -w '%{http_code}' -b "$TARGET_JAR" \
  -H "x-csrf-token: $TARGET_CSRF" -H "Idempotency-Key: $IDEM" -X POST \
  "$TARGET_BASE/api/v1/gateway/opsweave.data-integration/api/data-integration/ingestion-specs/$SPEC_ID/runs")"
case "$RUN_CODE" in 200|202) ok "new ingestion run accepted" ;; *) bad "new ingestion run returned $RUN_CODE: $(cat "$WORK/new-run.json")"; exit 1 ;; esac
NEW_RUN_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["runId"])' "$WORK/new-run.json")"
for _ in $(seq 1 60); do
  curl -sS -b "$TARGET_JAR" \
    "$TARGET_BASE/api/v1/gateway/opsweave.data-integration/api/data-integration/ingestion-runs/$NEW_RUN_ID" > "$WORK/new-run-status.json"
  STATUS="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("status",""))' "$WORK/new-run-status.json")"
  case "$STATUS" in SUCCEEDED|FAILED|PARTIAL|UNKNOWN) break ;; esac
  sleep 1
done
[ "$STATUS" = "SUCCEEDED" ] && ok "new business run SUCCEEDED ($NEW_RUN_ID)" || bad "new business run ended $STATUS"
RECORDS_AFTER="$(curl -sS -b "$TARGET_JAR" \
  "$TARGET_BASE/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets/$DATASET_ID/records?limit=100" \
  | python3 -c 'import json,sys; print(len(json.load(sys.stdin).get("items",[])))')"
[ "$RECORDS_AFTER" -ge 2 ] && ok "dataset still serves records after restore ($RECORDS_AFTER)" || bad "dataset record count is $RECORDS_AFTER"
curl -sS -b "$TARGET_JAR" \
  "$TARGET_BASE/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets/$DATASET_ID" \
  | grep -q "$DATASET_ID" && ok "schema/dataset readback succeeded" || bad "dataset readback failed"
curl -sS -b "$TARGET_JAR" \
  "$TARGET_BASE/api/v1/gateway/opsweave.data-integration/api/data-integration/ingestion-runs/$NEW_RUN_ID/quality" \
  | grep -q '"total"' && ok "quality readback succeeded" || bad "quality readback failed"
curl -sS -b "$TARGET_JAR" \
  "$TARGET_BASE/api/v1/gateway/opsweave.data-integration/api/data-integration/ingestion-runs/$NEW_RUN_ID/lineage" \
  | grep -q "$DATASET_ID" && ok "lineage readback succeeded" || bad "lineage readback failed"

facts "$TARGET_BASE" "$WORK/after-facts.json"
AFTER_DIGEST="$(cat "$WORK/facts-digest.txt")"
[ "$AFTER_DIGEST" != "$RESTORED_DIGEST" ] && ok "business state advanced with the new run" || bad "new run did not change the business digest"
FIRST_BUSINESS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

say "14. RPO/RTO and evidence"
python3 - "$WORK/source-facts.json" "$WORK/MANIFEST" "$RESTORE_STARTED" "$FIRST_BUSINESS" "$EVIDENCE" \
  "$BUILD_SHA" "$SOURCE_PROJECT" "$TARGET_PROJECT" "$NEW_RUN_ID" "$SOURCE_DIGEST" "$RESTORED_DIGEST" "$AFTER_DIGEST" \
  "$IMAGE" "$WORK" <<'PY'
import json, sys
from datetime import datetime

facts_path, manifest_path, restore_started, first_business, out = sys.argv[1:6]
sha, source_project, target_project, new_run, source_digest, restored_digest, after_digest, image, work = sys.argv[6:15]
facts = json.load(open(facts_path))
manifest = {}
for line in open(manifest_path):
    if "=" in line:
        key, value = line.rstrip("\n").split("=", 1)
        manifest[key] = value

def parse(value):
    value = (value or "").replace("Z", "+00:00")
    return datetime.fromisoformat(value)

last = facts.get("lastBusinessTransactionAt") or manifest.get("created_at")
created = manifest.get("created_at")
rpo_seconds = max(0, int((parse(created) - parse(last)).total_seconds())) if last and created else None
rto_seconds = max(0, int((parse(first_business) - parse(restore_started)).total_seconds()))
evidence = {
    "task": "TASK-42",
    "exactSha": sha,
    "image": image,
    "sourceProject": source_project,
    "targetProject": target_project,
    "backup": {key: manifest.get(key) for key in (
        "backup_id", "created_at", "source_commit", "application_version", "schema_version",
        "database_bytes", "database_sha256", "kernel_files", "consistency_mode",
        "registry_included", "encryption_key_requirement", "node_identity_requirement",
        "recovery_compatibility")},
    "businessDataDigest": {
        "source": source_digest,
        "restoredBeforeNewWrites": restored_digest,
        "afterNewRun": after_digest,
    },
    "newRunId": new_run,
    "rpoSeconds": rpo_seconds,
    "rtoSeconds": rto_seconds,
    "workDir": work,
}
json.dump(evidence, open(out, "w"), indent=2, sort_keys=True)
print(json.dumps({"rpoSeconds": rpo_seconds, "rtoSeconds": rto_seconds}, indent=2))
PY
ok "evidence written to $EVIDENCE"

printf '\nproduct recovery: %d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
