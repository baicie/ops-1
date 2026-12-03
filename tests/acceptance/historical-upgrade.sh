#!/usr/bin/env bash
# TASK-41C: a real historical platform version, upgraded with real business state.
#
# This is deliberately NOT another platform test harness. It drives the installed
# platform through its public HTTP API, the same API the console and opsctl use.
# The workflow around it owns the two images (historical and candidate), the
# isolated Compose project and the fixture server.
#
# Commands
#   bootstrap   create two workspaces, three users, their memberships and two
#               incidents; grant the admin the legacy workspace so the data
#               foundation fixture can create rows.
#   prepare     create the plugin storage bindings (the product's secret binding),
#               then snapshot the state the upgrade must preserve.
#   snapshot    write a JSON snapshot to --out.
#   verify      compare a before/after pair; fail on a lost workspace, user,
#               node, package, dataset, record, permission or audit trail.
#   rbac        cross-workspace / read-only checks through the public API.
#   business    run the existing ingestion spec again and verify the data really
#               moved (not just that the HTTP call returned 200).
#
# The credentials are test-only values in the isolated acceptance environment.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

URL="${OPSWEAVE_URL:?set OPSWEAVE_URL}"
ADMIN_EMAIL="${OPSWEAVE_ADMIN_EMAIL:?set OPSWEAVE_ADMIN_EMAIL}"
ADMIN_PASSWORD="${OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD:?set OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD}"
TEST_USER_PASSWORD="${OPSWEAVE_TEST_USER_PASSWORD:-d5-password-1}"
PROJECT="${OPSWEAVE_PROJECT:?set OPSWEAVE_PROJECT (the isolated compose project)}"
EVIDENCE_DIR="${OPSWEAVE_EVIDENCE_DIR:?set OPSWEAVE_EVIDENCE_DIR}"
RUN_ID="${OPSWEAVE_UPGRADE_RUN_ID:-${OPSWEAVE_ACCEPTANCE_RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-$$}}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$EVIDENCE_DIR"

need() { command -v "$1" >/dev/null 2>&1 || { echo "missing $1" >&2; exit 2; }; }
need curl
need python3
need docker

log() { printf '%s\n' "$*"; }
ok() { printf 'PASS  %s\n' "$*"; }
bad() { printf 'FAIL  %s\n' "$*" >&2; exit 1; }

# The token is the session cookie value. opsctl login writes the same value to
# ~/.opsweave/session.json, which is what the existing data-foundation suite
# reads; obtaining it from the login response keeps this script independent of
# opsctl's on-disk format.
login_token() {
  local email="$1" password="$2"
  local headers="$WORK/login.headers"
  local body="$WORK/login.body"
  curl -sS -D "$headers" -o "$body" -H 'content-type: application/json' \
    -d "$(python3 - "$email" "$password" <<'PY'
import json, sys
print(json.dumps({"email": sys.argv[1], "password": sys.argv[2]}))
PY
)" "$URL/api/v1/auth/login" >/dev/null
  python3 - "$headers" "$body" "$email" <<'PY'
import re, sys
headers = open(sys.argv[1], "r", errors="replace").read().splitlines()
body = open(sys.argv[2], "r", errors="replace").read()
token = None
for line in headers:
    if line.lower().startswith("set-cookie:"):
        match = re.search(r"opsweave_session=([^;]+)", line)
        if match:
            token = match.group(1)
            break
if not token:
    raise SystemExit(f"login for {sys.argv[3]} set no opsweave_session cookie: {body[:400]}")
print(token)
PY
}

ADMIN_TOKEN="$(login_token "$ADMIN_EMAIL" "$ADMIN_PASSWORD")" || bad "admin login failed"
TOKEN="$ADMIN_TOKEN"

api() {
  local method="$1" path="$2" body="${3:-}"
  local args=(-sS -m 30 -X "$method" -H "Authorization: Bearer $TOKEN")
  [ -n "$body" ] && args+=(-H 'content-type: application/json' -d "$body")
  curl "${args[@]}" "$URL$path"
}

api_status() {
  local method="$1" path="$2" body="${3:-}" out="$WORK/status.body"
  local args=(-sS -m 30 -o "$out" -w '%{http_code}' -X "$method" -H "Authorization: Bearer $TOKEN")
  [ -n "$body" ] && args+=(-H 'content-type: application/json' -d "$body")
  curl "${args[@]}" "$URL$path"
}

py_field() { # file expression
  python3 - "$1" "$2" <<'PY'
import json, sys
value = json.load(open(sys.argv[1]))
for key in sys.argv[2].split("."):
    value = value[int(key)] if isinstance(value, list) else value.get(key)
print("" if value is None else value)
PY
}

ensure_user() { # email display role -> id
  local email="$1" display="$2" role="$3" body status
  body="$(python3 - "$email" "$display" "$role" "$TEST_USER_PASSWORD" <<'PY'
import json, sys
print(json.dumps({"email": sys.argv[1], "displayName": sys.argv[2], "password": sys.argv[4], "role": sys.argv[3]}))
PY
)"
  status="$(api_status POST /api/v1/users "$body")"
  case "$status" in
    200|201) py_field "$WORK/status.body" id ;;
    409)
      api GET /api/v1/users > "$WORK/users.json"
      python3 - "$WORK/users.json" "$email" <<'PY'
import json, sys
for user in json.load(open(sys.argv[1])):
    if user.get("email") == sys.argv[2]:
        print(user["id"]); raise SystemExit
raise SystemExit(f"user {sys.argv[2]} exists but is not in /api/v1/users")
PY
      ;;
    *) bad "create user $email -> $status: $(head -c 400 "$WORK/status.body")" ;;
  esac
}

ensure_workspace() { # key name -> id
  local key="$1" name="$2" body status
  body="$(python3 - "$key" "$name" <<'PY'
import json, sys
print(json.dumps({"key": sys.argv[1], "name": sys.argv[2]}))
PY
)"
  status="$(api_status POST /api/v1/business-workspaces "$body")"
  case "$status" in
    201) py_field "$WORK/status.body" workspaceId ;;
    200|409)
      api GET /api/v1/business-workspaces > "$WORK/workspaces.json"
      python3 - "$WORK/workspaces.json" "$key" <<'PY'
import json, sys
for workspace in json.load(open(sys.argv[1])):
    if workspace.get("key") == sys.argv[2]:
        print(workspace.get("workspaceId") or workspace.get("id")); raise SystemExit
raise SystemExit(f"workspace {sys.argv[2]} exists but is not in /api/v1/business-workspaces")
PY
      ;;
    *) bad "create workspace $key -> $status: $(head -c 400 "$WORK/status.body")" ;;
  esac
}

grant() { # workspace user label
  local workspace="$1" user="$2" label="$3" status
  status="$(api_status POST "/api/v1/business-workspaces/$workspace/members" "{\"userId\":\"$user\"}")"
  case "$status" in
    200|201) ok "granted $label to workspace $workspace" ;;
    *) bad "grant $label -> $status: $(head -c 400 "$WORK/status.body")" ;;
  esac
}

create_incident() { # token workspace title -> id
  local token="$1" workspace="$2" title="$3"
  local body
  body="$(python3 - "$title" "$workspace" <<'PY'
import json, sys
print(json.dumps({
    "title": sys.argv[1],
    "severity": "MAJOR",
    "relatedEntity": "host:historical-upgrade",
    "startedAt": "2026-11-01T00:00:00Z",
    "workspaceId": sys.argv[2],
}))
PY
)"
  curl -sS -m 30 -X POST -H "Authorization: Bearer $token" -H 'content-type: application/json' \
    -d "$body" "$URL/api/v1/incidents"
}

cmd_bootstrap() {
  local entities="$EVIDENCE_DIR/entities.json"
  api GET /api/v1/auth/me > "$WORK/me.json"
  local admin_id; admin_id="$(py_field "$WORK/me.json" user.id)"
  [ -n "$admin_id" ] || bad "admin id missing from /api/v1/auth/me"

  # The data-foundation fixture creates its dataset in the legacy workspace.
  # A fresh bootstrap admin is a member of nothing; granting it through the
  # public API is the audited fixture step the existing suites document.
  local legacy="00000000-0000-4000-8000-000000000001"
  local status
  status="$(api_status POST "/api/v1/business-workspaces/$legacy/members" "{\"userId\":\"$admin_id\"}")"
  case "$status" in 200|201|409) ;; *) bad "grant admin legacy workspace -> $status: $(head -c 400 "$WORK/status.body")" ;; esac

  local ws_a ws_b op_a op_b viewer
  ws_a="$(ensure_workspace "hu-ws-a-$RUN_ID" "Historical upgrade workspace A")"
  ws_b="$(ensure_workspace "hu-ws-b-$RUN_ID" "Historical upgrade workspace B")"
  op_a="$(ensure_user "operator-a-$RUN_ID@example.invalid" "HU operator A" operator)"
  op_b="$(ensure_user "hu-op-b-$RUN_ID@example.invalid" "HU operator B" operator)"
  viewer="$(ensure_user "hu-viewer-$RUN_ID@example.invalid" "HU viewer" viewer)"
  [ -n "$ws_a" ] && [ -n "$ws_b" ] && [ -n "$op_a" ] && [ -n "$op_b" ] && [ -n "$viewer" ] \
    || bad "workspace or user creation returned an empty id"

  grant "$ws_a" "$op_a" "operator A"
  grant "$ws_a" "$viewer" "viewer"
  grant "$ws_b" "$op_b" "operator B"
  # The legacy workspace is where data_foundation.sh stores the dataset and
  # source. A and the viewer may read it; B must not.
  grant "$legacy" "$op_a" "operator A (legacy dataset)"
  grant "$legacy" "$viewer" "viewer (legacy dataset)"

  local op_a_token op_b_token
  op_a_token="$(login_token "operator-a-$RUN_ID@example.invalid" "$TEST_USER_PASSWORD")"
  op_b_token="$(login_token "hu-op-b-$RUN_ID@example.invalid" "$TEST_USER_PASSWORD")"
  create_incident "$op_a_token" "$ws_a" "historical upgrade A" > "$WORK/incident-a.json"
  create_incident "$op_b_token" "$ws_b" "historical upgrade B" > "$WORK/incident-b.json"
  local inc_a inc_b
  inc_a="$(py_field "$WORK/incident-a.json" id)"
  inc_b="$(py_field "$WORK/incident-b.json" id)"
  [ -n "$inc_a" ] && [ -n "$inc_b" ] || bad "incident creation returned no id"

  python3 - "$entities" "$ws_a" "$ws_b" "$op_a" "$op_b" "$viewer" "$admin_id" "$inc_a" "$inc_b" "$RUN_ID" <<'PY'
import json, sys
path, ws_a, ws_b, op_a, op_b, viewer, admin, inc_a, inc_b, run = sys.argv[1:]
json.dump({
    "runId": run,
    "workspaceIds": {"a": ws_a, "b": ws_b, "legacy": "00000000-0000-4000-8000-000000000001"},
    "userIds": {"admin": admin, "operatorA": op_a, "operatorB": op_b, "viewer": viewer},
    "incidentIds": {"a": inc_a, "b": inc_b},
}, open(path, "w"), indent=1, sort_keys=True)
PY
  ok "business fixtures created (2 workspaces, 3 users, 2 incidents)"
}

cmd_grant_admin() {
  # data_foundation.sh writes its dataset into the legacy workspace. A fresh
  # bootstrap admin is a member of nothing, so this audited fixture step has to
  # happen before the dataset is created, not after.
  api GET /api/v1/auth/me > "$WORK/me.json"
  local admin_id; admin_id="$(py_field "$WORK/me.json" user.id)"
  [ -n "$admin_id" ] || bad "admin id missing from /api/v1/auth/me"
  local status
  status="$(api_status POST "/api/v1/business-workspaces/00000000-0000-4000-8000-000000000001/members" \
    "{\"userId\":\"$admin_id\"}")"
  case "$status" in
    200|201) ok "granted the bootstrap admin the legacy workspace" ;;
    409) ok "the bootstrap admin already holds the legacy workspace" ;;
    *) bad "grant admin legacy workspace -> $status: $(head -c 400 "$WORK/status.body")" ;;
  esac
}

cmd_snapshot() {
  local out="$1" entities="$EVIDENCE_DIR/entities.json"
  [ -f "$entities" ] || bad "no entities.json; run bootstrap first"

  api GET /api/v1/version > "$WORK/version.json"
  api GET /api/v1/nodes > "$WORK/nodes.json"
  api GET /api/v1/plugins > "$WORK/plugins.json"
  api GET /api/v1/business-workspaces > "$WORK/workspaces.json"
  api GET /api/v1/users > "$WORK/users.json"
  api GET /api/v1/audit > "$WORK/audit.json"

  local plugin
  for plugin in opsweave.data-catalog opsweave.data-integration; do
    api GET "/api/v1/plugins/$plugin" > "$WORK/detail-$plugin.json"
    if [ "$(api_status GET "/api/v1/plugin-storage/$plugin")" = "200" ]; then
      cp "$WORK/status.body" "$WORK/storage-$plugin.json"
    else
      printf '{}\n' > "$WORK/storage-$plugin.json"
    fi
  done

  api GET /api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets > "$WORK/datasets.json"
  mkdir -p "$WORK/records"
  python3 - "$WORK/datasets.json" "$WORK/records" <<'PY'
import json, os, sys
payload = json.load(open(sys.argv[1]))
items = payload.get("items", payload if isinstance(payload, list) else [])
for dataset in items:
    (open(os.path.join(sys.argv[2], dataset["datasetId"] + ".json"), "w")).write("{}")
print("\n".join(d["datasetId"] for d in items))
PY
  local dataset_id
  while read -r dataset_id; do
    [ -n "$dataset_id" ] || continue
    api GET "/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets/$dataset_id/records?limit=1000" \
      > "$WORK/records/$dataset_id.json"
  done < <(python3 - "$WORK/datasets.json" <<'PY'
import json, sys
payload = json.load(open(sys.argv[1]))
items = payload.get("items", payload if isinstance(payload, list) else [])
for dataset in items:
    print(dataset["datasetId"])
PY
)

  local schema_version pg_cid
  pg_cid="$(docker ps -q --filter "label=com.docker.compose.project=$PROJECT" \
    --filter 'label=com.docker.compose.service=postgres' | head -1)"
  [ -n "$pg_cid" ] || bad "no postgres container for compose project $PROJECT"
  schema_version="$(docker exec "$pg_cid" psql -U opsweave -d opsweave \
    -tAc "SELECT max(version) FROM _sqlx_migrations" 2>/dev/null | tr -d '[:space:]')"
  [ -n "$schema_version" ] || schema_version="UNKNOWN"
  printf '%s\n' "$schema_version" > "$WORK/schema.txt"

  python3 - "$out" "$WORK" "$entities" "${OPSWEAVE_EXPECTED_OLD_SHA:-}" <<'PY'
import glob, hashlib, json, os, sys

out, work, entities_path, old_sha = sys.argv[1:]

def load(name, default=None):
    path = os.path.join(work, name)
    if not os.path.exists(path):
        return default
    raw = open(path, "r", errors="replace").read().strip()
    if not raw:
        return default
    return json.loads(raw)

def digest(value):
    raw = json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    return "sha256:" + hashlib.sha256(raw).hexdigest()

version = load("version.json", {})
nodes = load("nodes.json", [])
plugins = load("plugins.json", [])
workspaces = load("workspaces.json", [])
users = load("users.json", [])
audit = load("audit.json", {})
datasets_payload = load("datasets.json", {})
datasets = datasets_payload.get("items", datasets_payload if isinstance(datasets_payload, list) else [])
entities = json.load(open(entities_path))

details = {}
storages = {}
for plugin in ("opsweave.data-catalog", "opsweave.data-integration"):
    details[plugin] = load(f"detail-{plugin}.json", {})
    storages[plugin] = load(f"storage-{plugin}.json", {})

records = {}
record_ids = {}
for dataset in datasets:
    dataset_id = dataset["datasetId"]
    payload = load(os.path.join("records", dataset_id + ".json"), {"items": []})
    items = payload.get("items", []) if isinstance(payload, dict) else payload
    records[dataset_id] = items
    record_ids[dataset_id] = sorted(str(item.get("recordId")) for item in items)

audit_events = audit.get("events", []) if isinstance(audit, dict) else audit

packages = {}
deployments = []
for plugin_id, detail in details.items():
    for pkg in detail.get("packageVersions", []):
        packages.setdefault(plugin_id, {})[pkg["version"]] = {
            "bundleDigest": pkg.get("bundleDigest"),
            "artifactDigest": pkg.get("artifactDigest"),
            "imageRef": pkg.get("imageRef"),
        }
    active = detail.get("activeRevision") or {}
    for dep in detail.get("deployments", []):
        deployments.append({
            "pluginId": plugin_id,
            "deploymentId": dep.get("id"),
            "version": dep.get("version"),
            "generation": dep.get("generation"),
            "status": dep.get("status"),
            "readyInstances": dep.get("readyInstances"),
            "totalInstances": dep.get("totalInstances"),
            "instances": [
                {
                    "id": inst.get("id"),
                    "state": inst.get("state"),
                    "imageDigest": inst.get("imageDigest"),
                }
                for inst in dep.get("instances", [])
            ],
            "activeRevisionId": active.get("id") if active.get("version") == dep.get("version") else None,
            "activeRevisionGeneration": active.get("generation") if active.get("version") == dep.get("version") else None,
        })

state = {
    "runId": entities["runId"],
    "capturedAt": __import__("datetime").datetime.utcnow().isoformat(timespec="seconds") + "Z",
    "sourceCommit": version.get("commitSha") or old_sha or "",
    "applicationVersion": version.get("version"),
    "schemaVersion": open(os.path.join(work, "schema.txt")).read().strip(),
    "workspaceIds": entities["workspaceIds"],
    "userIds": entities["userIds"],
    "incidentIds": entities["incidentIds"],
    "nodeIds": sorted(node.get("id") for node in nodes),
    "nodeGenerations": {node.get("id"): node.get("generation") for node in nodes},
    "nodeStatuses": {node.get("id"): node.get("status") for node in nodes},
    "packageDigests": packages,
    "deployments": deployments,
    "datasetIds": sorted(dataset["datasetId"] for dataset in datasets),
    "datasetNames": sorted(dataset.get("name") for dataset in datasets),
    "datasetDigests": {dataset_id: digest(records.get(dataset_id, [])) for dataset_id in records},
    "recordIds": record_ids,
    "businessDataDigest": digest(records),
    "auditEventCount": len(audit_events),
    "auditDigest": digest(audit_events),
    "storageBindings": {
        plugin: {
            "state": storage.get("state"),
            "schemaName": storage.get("schemaName"),
            "roleName": storage.get("roleName"),
            "hasCredentialField": any(
                key in storage for key in ("credential", "credentialRef", "credential_ref", "password")
            ),
        }
        for plugin, storage in storages.items()
    },
    "workspaceKeys": sorted((w.get("key") or w.get("workspaceKey") or "") for w in workspaces),
    "workspaceIdsObserved": sorted(
        (w.get("workspaceId") or w.get("id")) for w in workspaces if (w.get("workspaceId") or w.get("id"))
    ),
    "userEmails": sorted(u.get("email") for u in users),
    "userIdsObserved": sorted(u.get("id") for u in users if u.get("id")),
}
json.dump(state, open(out, "w"), indent=1, sort_keys=True)
print(f"snapshot: {out}")
print(f"  commit={state['sourceCommit']} version={state['applicationVersion']} schema={state['schemaVersion']}")
print(f"  workspaces={len(state['workspaceIds'])} users={len(state['userIds'])} datasets={len(state['datasetIds'])}")
print(f"  business={state['businessDataDigest']} auditEvents={state['auditEventCount']}")
PY
}

cmd_prepare() {
  local out="$EVIDENCE_DIR/before.json"
  local plugin status
  for plugin in opsweave.data-catalog opsweave.data-integration; do
    status="$(api_status POST "/api/v1/plugin-storage/$plugin" "")"
    case "$status" in
      200|201) ok "storage binding for $plugin" ;;
      *) bad "storage binding for $plugin -> $status: $(head -c 400 "$WORK/status.body")" ;;
    esac
  done
  cmd_snapshot "$out"
}

cmd_verify() {
  local before="$1" after="$2" expected_sha="$3" expected_schema="$4"
  python3 - "$before" "$after" "$expected_sha" "$expected_schema" <<'PY'
import json, sys

before, after, expected_sha, expected_schema = sys.argv[1:]
b = json.load(open(before))
a = json.load(open(after))
failures = []

def check(condition, message):
    if condition:
        print("PASS  " + message)
    else:
        print("FAIL  " + message)
        failures.append(message)

check(a["sourceCommit"] == expected_sha, f"served commit is {expected_sha} (got {a['sourceCommit']})")
check(a["schemaVersion"] == expected_schema, f"schema version is {expected_schema} (got {a['schemaVersion']})")
check(b["sourceCommit"] and b["sourceCommit"] != expected_sha, f"historical snapshot ran a different commit ({b['sourceCommit']})")
check(b["schemaVersion"] != a["schemaVersion"], f"schema changed across the upgrade ({b['schemaVersion']} -> {a['schemaVersion']})")

for label, workspace_id in b["workspaceIds"].items():
    check(workspace_id in a.get("workspaceIdsObserved", []),
          f"workspace {label} identity survived ({workspace_id})")
for label, user_id in b["userIds"].items():
    check(user_id in a.get("userIdsObserved", []),
          f"user {label} identity survived ({user_id})")
for node_id in b["nodeIds"]:
    check(node_id in a["nodeIds"], f"node {node_id} survived the upgrade")
    check(a["nodeStatuses"].get(node_id) == "READY", f"node {node_id} is READY after the upgrade")

for plugin_id, versions in b["packageDigests"].items():
    for version, digest in versions.items():
        observed = a["packageDigests"].get(plugin_id, {}).get(version)
        check(observed == digest, f"{plugin_id}@{version} package digest survived ({digest.get('artifactDigest')})")

for plugin_id in ("opsweave.data-catalog", "opsweave.data-integration"):
    before_active = next((d for d in b["deployments"] if d["pluginId"] == plugin_id and d["activeRevisionId"]), None)
    after_active = next((d for d in a["deployments"] if d["pluginId"] == plugin_id and d["activeRevisionId"]), None)
    check(before_active is not None, f"{plugin_id} had an active revision before the upgrade")
    check(after_active is not None, f"{plugin_id} has an active revision after the upgrade")
    if before_active and after_active:
        check(after_active["version"] == before_active["version"], f"{plugin_id} active version is unchanged")
        check(after_active["activeRevisionGeneration"] >= before_active["activeRevisionGeneration"],
              f"{plugin_id} active revision did not go backwards")
        check(after_active["status"] in ("ACTIVE", "READY"), f"{plugin_id} deployment is serving ({after_active['status']})")

for dataset_id in b["datasetIds"]:
    check(dataset_id in a["datasetIds"], f"dataset {dataset_id} survived the upgrade")
    old_ids = set(b["recordIds"].get(dataset_id, []))
    new_ids = set(a["recordIds"].get(dataset_id, []))
    check(old_ids <= new_ids, f"dataset {dataset_id} kept all {len(old_ids)} pre-upgrade records")
    check(a["datasetDigests"].get(dataset_id) != "", f"dataset {dataset_id} still has a digest")
    check(a["businessDataDigest"] != "", "business data digest is available after the upgrade")

check(a["auditEventCount"] >= b["auditEventCount"], "audit ledger did not lose events")
for plugin_id, binding in b["storageBindings"].items():
    check(binding.get("state") == "READY", f"{plugin_id} storage binding was READY before the upgrade")
    check(not binding.get("hasCredentialField"), f"{plugin_id} storage binding did not expose a credential")
    check(a["storageBindings"].get(plugin_id, {}).get("roleName") == binding.get("roleName"),
          f"{plugin_id} storage role identity survived")

if failures:
    print(f"\n{len(failures)} failure(s)")
    raise SystemExit(1)
print("\nupgrade verification: PASS")
PY
}

cmd_rbac() {
  local before="$EVIDENCE_DIR/before.json" after="$EVIDENCE_DIR/after.json"
  [ -f "$before" ] && [ -f "$after" ] || bad "rbac needs before.json and after.json"
  local entities="$EVIDENCE_DIR/entities.json"
  local op_a_token op_b_token viewer_token dataset_id
  op_a_token="$(login_token "operator-a-$RUN_ID@example.invalid" "$TEST_USER_PASSWORD")"
  op_b_token="$(login_token "hu-op-b-$RUN_ID@example.invalid" "$TEST_USER_PASSWORD")"
  viewer_token="$(login_token "hu-viewer-$RUN_ID@example.invalid" "$TEST_USER_PASSWORD")"
  dataset_id="$(python3 - "$before" <<'PY'
import json, sys
print(json.load(open(sys.argv[1]))["datasetIds"][0])
PY
)"
  # Operator A holds two workspaces (the acceptance workspace and legacy, where
  # the data-foundation dataset lives). The plugin refuses an unnamed workspace
  # when the caller holds several; name it instead of guessing.
  local legacy="00000000-0000-4000-8000-000000000001"
  local ws_b
  ws_b="$(python3 - "$before" <<'PY'
import json, sys
print(json.load(open(sys.argv[1]))["workspaceIds"]["b"])
PY
)"

  # The dataset list is readable in the legacy workspace. The IDs are stable
  # across the upgrade; the point is the authorization predicate, not the id.
  local a_code b_code viewer_code
  a_code="$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $op_a_token" \
    "$URL/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets/$dataset_id?workspaceId=$legacy")"
  b_code="$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $op_b_token" \
    "$URL/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets/$dataset_id?workspaceId=$ws_b")"
  if [ "$a_code" = "200" ]; then ok "workspace A operator reads its dataset"; else bad "workspace A read returned $a_code"; fi
  if [ "$b_code" != "200" ]; then ok "workspace B operator cannot read workspace A's dataset ($b_code)"; else bad "cross-workspace dataset read succeeded"; fi

  local body
  body="$(curl -sS -H "Authorization: Bearer $op_b_token" \
    "$URL/api/v1/gateway/opsweave.data-integration/api/data-integration/sources?workspaceId=$ws_b")"
  python3 - "$body" <<'PY' || bad "workspace B sees workspace A's source in the list"
import json, sys
payload = json.loads(sys.argv[1])
items = payload if isinstance(payload, list) else payload.get("items", [])
if items:
    raise SystemExit(1)
PY
  ok "workspace B operator sees no workspace A source"

  viewer_code="$(curl -sS -o "$WORK/viewer-write.json" -w '%{http_code}' -X POST \
    -H "Authorization: Bearer $viewer_token" -H 'content-type: application/json' \
    -d '{"name":"forbidden-dataset","description":"viewer must not write","fields":[{"name":"id","type":"string","nullable":false,"ordinal":0}]}' \
    "$URL/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets?workspaceId=$legacy")"
  if [ "$viewer_code" = "403" ]; then ok "read-only user is refused a dataset write"; else bad "viewer write returned $viewer_code"; fi

  # The source credential is a reference, never a value, and the storage
  # binding response has no credential field at all.
  local source_body
  source_body="$(curl -sS -H "Authorization: Bearer $op_a_token" \
    "$URL/api/v1/gateway/opsweave.data-integration/api/data-integration/sources" || true)"
  if printf '%s' "$source_body" | grep -q 'd5-password-1'; then
    bad "a test secret appears in the source response"
  fi
  ok "no test secret appears in the source response"

  TOKEN="$ADMIN_TOKEN"
  local storage
  storage="$(api GET /api/v1/plugin-storage/opsweave.data-catalog)"
  if printf '%s' "$storage" | grep -qE 'credential|password'; then
    bad "storage binding response exposes a credential"
  fi
  ok "storage binding response does not expose a credential"

  python3 - "$EVIDENCE_DIR/rbac.json" "$a_code" "$b_code" "$viewer_code" <<'PY'
import json, sys
json.dump({
    "workspaceAReadStatus": int(sys.argv[2]),
    "workspaceBReadStatus": int(sys.argv[3]),
    "viewerWriteStatus": int(sys.argv[4]),
    "secretInResponse": False,
}, open(sys.argv[1], "w"), indent=1, sort_keys=True)
PY
}

cmd_business() {
  local before="$EVIDENCE_DIR/before.json" after="$EVIDENCE_DIR/after.json"
  local spec_id run_id dataset_id
  spec_id="${OPSWEAVE_INGESTION_SPEC_ID:?set OPSWEAVE_INGESTION_SPEC_ID from the pre-upgrade data-foundation output}"
  dataset_id="$(python3 - "$before" <<'PY'
import json, sys
print(json.load(open(sys.argv[1]))["datasetIds"][0])
PY
)"
  TOKEN="$ADMIN_TOKEN"
  local idem="hu-post-${RUN_ID}"
  local body status
  body="$(curl -sS -m 60 -X POST -H "Authorization: Bearer $TOKEN" -H "Idempotency-Key: $idem" \
    "$URL/api/v1/gateway/opsweave.data-integration/api/data-integration/ingestion-specs/$spec_id/runs")"
  status="$(printf '%s' "$body" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("status",""))' 2>/dev/null || true)"
  run_id="$(printf '%s' "$body" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("runId",""))' 2>/dev/null || true)"
  [ "$status" = "SUCCEEDED" ] || bad "post-upgrade ingestion status is '$status': $(printf '%s' "$body" | head -c 500)"
  [ -n "$run_id" ] || bad "post-upgrade ingestion returned no runId"
  curl -fsS -H "Authorization: Bearer $TOKEN" \
    "$URL/api/v1/gateway/opsweave.data-integration/api/data-integration/ingestion-runs/$run_id/quality" \
    > "$EVIDENCE_DIR/post-upgrade-quality.json"
  curl -fsS -H "Authorization: Bearer $TOKEN" \
    "$URL/api/v1/gateway/opsweave.data-integration/api/data-integration/ingestion-runs/$run_id/lineage" \
    > "$EVIDENCE_DIR/post-upgrade-lineage.json"
  api GET "/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets/$dataset_id/records?limit=1000" \
    > "$WORK/post-records.json"
  python3 - "$before" "$after" "$WORK/post-records.json" "$EVIDENCE_DIR/business.json" "$run_id" <<'PY'
import json, sys
before, after, records_path, out, run_id = sys.argv[1:]
b = json.load(open(before))
payload = json.load(open(records_path))
items = payload.get("items", []) if isinstance(payload, dict) else payload
old_ids = set(b["recordIds"].get(b["datasetIds"][0], []))
new_ids = {str(item.get("recordId")) for item in items}
if not old_ids <= new_ids:
    raise SystemExit("post-upgrade records lost pre-upgrade record ids")
json.dump({
    "runId": run_id,
    "recordsBefore": len(old_ids),
    "recordsAfter": len(new_ids),
    "preUpgradeRecordIdsPreserved": True,
}, open(out, "w"), indent=1, sort_keys=True)
print(f"PASS  post-upgrade ingestion {run_id}: {len(old_ids)} pre-upgrade records preserved, {len(new_ids)} total")
PY
}

cmd_wait_ready() {
  # The restored Kernel starts with ACTIVE activation rows, but the Node still
  # has to adopt or recreate the plugin containers. Reading the Gateway before
  # that happens returns an empty/error body, which is not evidence that the
  # data was lost. Wait for the product to say it is serving again.
  local deadline="${OPSWEAVE_PLUGIN_READY_TIMEOUT:-180}" start plugin detail result
  start="$(date +%s)"
  for plugin in opsweave.data-catalog opsweave.data-integration; do
    while :; do
      detail="$(api GET "/api/v1/plugins/$plugin" 2>/dev/null || true)"
      if printf '%s' "$detail" | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    raise SystemExit(1)
active = d.get("activeRevision") or {}
version = active.get("version")
for dep in d.get("deployments", []):
    if dep.get("version") == version and dep.get("status") in ("ACTIVE", "READY") and dep.get("readyInstances", 0) > 0:
        raise SystemExit(0)
raise SystemExit(1)
' 2>/dev/null; then
        ok "$plugin is serving the active revision"
        break
      fi
      if [ "$(( $(date +%s) - start ))" -ge "$deadline" ]; then
        printf '%s\n' "$detail" > "$EVIDENCE_DIR/plugin-not-ready-$plugin.json"
        bad "$plugin did not become serving within ${deadline}s"
      fi
      sleep 2
    done
  done
  ok "both data plugins are serving the restored active revisions"
}

usage() {
  sed -n '1,28p' "$0" | sed 's/^# \{0,1\}//'
}

cmd="${1:-}"
case "$cmd" in
  bootstrap) shift; cmd_bootstrap "$@" ;;
  grant-admin) shift; cmd_grant_admin "$@" ;;
  prepare) shift; cmd_prepare "$@" ;;
  snapshot) shift; cmd_snapshot "$@" ;;
  verify) shift; cmd_verify "$@" ;;
  rbac) shift; cmd_rbac "$@" ;;
  business) shift; cmd_business "$@" ;;
  wait-ready) shift; cmd_wait_ready "$@" ;;
  *) usage; exit 1 ;;
esac
