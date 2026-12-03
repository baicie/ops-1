#!/usr/bin/env bash
# TASK-41B: a FRESHLY INSTALLED platform must serve a real business request.
#
# The install acceptance and the plugin lifecycle acceptance used to meet only
# by description:
#
#   platform-linux-acceptance.yml   install -> four services healthy -> a node
#                                   READY -> the node can create a container.
#                                   No plugin was ever installed.
#   plugin-lifecycle.yml            deploy -> activate -> route -> rollback,
#                                   against Kernel and Node HOST PROCESSES.
#
# Neither run answers the release question: does the artifact produced by
# `platform_up.sh install` actually serve business traffic through a plugin
# container it scheduled itself? This script asserts that join on the installed
# stack, using the product's own APIs and the real data-plugin bundles.
#
# It is host-side by design. On native Linux the Kernel is reachable at
# 127.0.0.1 because the install uses host networking. A Docker Desktop host
# falls back to the installer's container context; this acceptance refuses
# rather than pretending a proxy is the product.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT" || exit 2

PASS=0
FAIL=0
ok() { printf 'ok   %s\n' "$*"; PASS=$((PASS + 1)); }
bad() { printf 'FAIL %s\n' "$*"; FAIL=$((FAIL + 1)); }
say() { printf '\n== %s\n' "$*"; }

for command in docker curl python3; do
  command -v "$command" >/dev/null 2>&1 || { echo "missing $command" >&2; exit 2; }
done
: "${OPSWEAVE_PROJECT:?set OPSWEAVE_PROJECT}"
: "${OPSWEAVE_PLATFORM_DIR:?set OPSWEAVE_PLATFORM_DIR}"
: "${OPSWEAVE_PORT:?set OPSWEAVE_PORT}"
: "${OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL:?set OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL}"
: "${OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD:?set OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD}"
: "${OPSWEAVE_EXPECTED_SHA:?set OPSWEAVE_EXPECTED_SHA}"

BUNDLE_DIR="${OPSWEAVE_ACCEPT_BUNDLE_DIR:-/tmp/p001b2/bundles}"
VERSION="${OPSWEAVE_ACCEPT_PLUGIN_VERSION:-0.0.3}"
EVIDENCE_DIR="${OPSWEAVE_EVIDENCE_DIR:-${OPSWEAVE_ACCEPTANCE_DIR:-/tmp/p001b2}/evidence}"
FIXTURE="${OPSWEAVE_DATA_FIXTURE:-}"
SECRET_SENTINEL="${OPSWEAVE_TEST_SECRET_VALUE:-}"
RUN_ID="${OPSWEAVE_ACCEPTANCE_RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)}"
URL="http://127.0.0.1:${OPSWEAVE_PORT}"
LEGACY_WORKSPACE="00000000-0000-4000-8000-000000000001"
CATALOG=opsweave.data-catalog
INTEGRATION=opsweave.data-integration

mkdir -p "$EVIDENCE_DIR"
exec > >(tee -a "$EVIDENCE_DIR/business-acceptance.log") 2>&1

if ! curl -sS -m 10 -o /dev/null "$URL/livez"; then
  echo "::error::the installed Kernel is not reachable from the host at $URL" >&2
  echo "This acceptance is host-side by design; an install that only answers" >&2
  echo "through the container context must use the installer's own checks." >&2
  exit 2
fi

KERNEL_CID="$(docker ps -q --filter "label=com.docker.compose.project=$OPSWEAVE_PROJECT" \
  --filter 'label=com.docker.compose.service=kernel' 2>/dev/null | head -1)"
[ -n "$KERNEL_CID" ] || { echo "no kernel container for $OPSWEAVE_PROJECT" >&2; exit 2; }

json() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)" 2>/dev/null; }
TOKEN=""
api() { curl -sS -H "Authorization: Bearer $TOKEN" "$@"; }
api_out() {
  local out="$1"; shift
  curl -sS -o "$out" -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "$@"
}

# ---------------------------------------------------------------------------
say "1. the installed artifact reports the exact commit under test"
# ---------------------------------------------------------------------------
[ "$(curl -sS -o /dev/null -w '%{http_code}' "$URL/livez")" = 200 ] \
  && ok "livez 200" || bad "livez is not 200"
[ "$(curl -sS -o /dev/null -w '%{http_code}' "$URL/readyz")" = 200 ] \
  && ok "readyz 200" || bad "readyz is not 200"
[ "$(curl -sS -o /dev/null -w '%{http_code}' "$URL/app")" = 200 ] \
  && ok "/app 200 (full-product Runtime artifact)" || bad "/app is not 200 on the Runtime artifact"

VERSION_JSON="$(curl -sS "$URL/api/v1/version")"
SERVED_SHA="$(printf '%s' "$VERSION_JSON" | json "d.get('commitSha','')")"
[ "$SERVED_SHA" = "$OPSWEAVE_EXPECTED_SHA" ] \
  && ok "served commit is the expected $SERVED_SHA" \
  || bad "served commit '$SERVED_SHA' is not the expected '$OPSWEAVE_EXPECTED_SHA'"

# ---------------------------------------------------------------------------
say "2. bootstrap administrator signs in, and the CLI session is usable"
# ---------------------------------------------------------------------------
JAR="$(mktemp "${TMPDIR:-/tmp}/opsweave-install-jar.XXXXXX")"
B_JAR=""
cleanup() { rm -f "$JAR" "${B_JAR:-}" 2>/dev/null || true; }
trap cleanup EXIT

LOGIN="$(curl -sS -c "$JAR" -X POST -H 'content-type: application/json' \
  -d "{\"email\":\"$OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL\",\"password\":\"$OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD\"}" \
  "$URL/api/v1/auth/login")"
CSRF="$(printf '%s' "$LOGIN" | json "d.get('csrfToken','')")"
[ -n "$CSRF" ] && ok "bootstrap login returned a CSRF token" || bad "login returned no CSRF token"

opsctl() {
  docker exec -i "$KERNEL_CID" /usr/local/bin/opsctl --url "http://127.0.0.1:${OPSWEAVE_PORT}" "$@"
}
if opsctl login --email "$OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL" \
    --password "$OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD" >/dev/null 2>&1; then
  ok "opsctl signed in inside the Kernel container"
else
  bad "opsctl could not sign in"
fi
TOKEN="$(docker exec "$KERNEL_CID" sh -c 'cat "$HOME/.opsweave/session.json"' 2>/dev/null \
  | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("token",""))
except Exception: print("")' 2>/dev/null)"
[ -n "$TOKEN" ] && ok "admin bearer session read from the installed CLI state" \
  || bad "could not read the installed CLI session"

ADMIN_ID="$(api "$URL/api/v1/auth/me" | json "(d.get('user') or d).get('id','')")"
[ -n "$ADMIN_ID" ] && ok "admin user id $ADMIN_ID" || bad "cannot read the admin user id"
GRANT_CODE="$(curl -sS -o "$EVIDENCE_DIR/admin-grant.json" -w '%{http_code}' \
  -H "Authorization: Bearer $TOKEN" -H "x-csrf-token: $CSRF" \
  -H 'content-type: application/json' -X POST \
  -d "{\"userId\":\"$ADMIN_ID\"}" \
  "$URL/api/v1/business-workspaces/$LEGACY_WORKSPACE/members")"
case "$GRANT_CODE" in
  200|201|409) ok "admin is a member of the legacy workspace (HTTP $GRANT_CODE)" ;;
  *) bad "legacy-workspace grant returned HTTP $GRANT_CODE" ;;
esac

# A fresh platform trusts ZERO publishers by design. The bundles are signed by
# the key this run generated, so the administrator must add exactly that public
# key before the product will install anything. This is the product's own
# Governance action, through the public API - not a bypass of signature checks.
if [ -f keys/publisher.pub ]; then
  PUBLISHER_KEY="$(tr -d '\n' < keys/publisher.pub)"
  PUB_CODE="$(curl -sS -o "$EVIDENCE_DIR/publisher.json" -w '%{http_code}' \
    -H "Authorization: Bearer $TOKEN" -H "x-csrf-token: $CSRF" \
    -H 'content-type: application/json' -X POST \
    -d "{\"publisherId\":\"trusted-team\",\"publicKeyHex\":\"$PUBLISHER_KEY\",\"note\":\"TASK-41B acceptance signer\"}" \
    "$URL/api/v1/publishers")"
  case "$PUB_CODE" in
    200|201) ok "the acceptance publisher is trusted (HTTP $PUB_CODE)" ;;
    *) bad "publisher trust returned HTTP $PUB_CODE: $(head -c 200 "$EVIDENCE_DIR/publisher.json")" ;;
  esac
else
  bad "keys/publisher.pub is missing; the bundles cannot be trusted"
fi

# ---------------------------------------------------------------------------
say "3. install, deploy and activate the two real data plugins"
# ---------------------------------------------------------------------------
install_bundle() {
  local file="$1"
  local remote="/tmp/opsweave-accept/$(basename "$file")"
  [ -f "$file" ] || { bad "missing bundle $file"; return 1; }
  docker exec "$KERNEL_CID" mkdir -p /tmp/opsweave-accept >/dev/null 2>&1 || true
  docker cp "$file" "$KERNEL_CID:$remote" >/dev/null 2>&1
  if opsctl install "$remote" >/dev/null 2>&1; then
    ok "installed $(basename "$file")"
  else
    bad "did not install $(basename "$file")"
    return 1
  fi
}

deploy_and_activate() {
  local plugin="$1" version="$2" out
  if out="$(opsctl deploy "$plugin" "$version" --replicas 1 --selector role=node --wait 2>&1)"; then
    ok "$plugin $version deployment reached READY"
  elif printf '%s' "$out" | grep -q 'VERSION_ALREADY_ACTIVE\|already active'; then
    ok "$plugin $version is already deployed"
  else
    printf '%s\n' "$out" | tail -20
    bad "$plugin $version deployment failed"
    return 1
  fi
  if out="$(opsctl activate "$plugin" "$version" 2>&1)"; then
    ok "$plugin $version activated"
  elif printf '%s' "$out" | grep -qi 'already active\|already activated'; then
    ok "$plugin $version was already active"
  else
    printf '%s\n' "$out" | tail -20
    bad "$plugin $version activation failed"
    return 1
  fi
}

install_bundle "$BUNDLE_DIR/data-catalog-$VERSION.plugin.zip"
install_bundle "$BUNDLE_DIR/data-integration-$VERSION.plugin.zip"
deploy_and_activate "$CATALOG" "$VERSION"

# The integration plugin consumes data.catalog.v1. Its workload token is minted
# when the INSTANCE starts, from the ACTIVE grant, and is expanded with the
# concrete workspace ids then. Deploying it before the grant exists gives it an
# empty token set, and every ingestion run then answers CAPABILITY_UNAVAILABLE -
# seen on run 47034793041. Create the grant first, then start the consumer.
GRANT_CODE="$(curl -sS -o "$EVIDENCE_DIR/capability-grant.json" -w '%{http_code}' \
  -H "Authorization: Bearer $TOKEN" -H "x-csrf-token: $CSRF" \
  -H 'content-type: application/json' -X POST \
  -d '{"name":"data.catalog.v1","major":1,"consumerPluginId":"opsweave.data-integration","scope":["dataset:read","dataset:write","workspace:*"]}' \
  "$URL/api/v1/capability-grants")"
case "$GRANT_CODE" in
  200|201|409) ok "integration is granted data.catalog.v1 before it starts" ;;
  *) bad "capability grant returned HTTP $GRANT_CODE" ;;
esac

deploy_and_activate "$INTEGRATION" "$VERSION"

plugin_state() {
  api "$URL/api/v1/plugins/$1" | python3 -c 'import json,sys
try: d=json.load(sys.stdin)
except Exception: print("{}"); raise SystemExit
print(json.dumps({"state":d.get("state"),"activeVersion":d.get("activeVersion"),
  "activeRevision":d.get("activeRevision"),"deployments":d.get("deployments")},
  separators=(",",":")))'
}
CATALOG_STATE="$(plugin_state "$CATALOG")"
INTEGRATION_STATE="$(plugin_state "$INTEGRATION")"
printf '%s' "$CATALOG_STATE" | python3 -c 'import json,sys
d=json.load(sys.stdin)
assert d["activeVersion"]=="'"$VERSION"'", d
assert d["state"] in ("INSTALLED","ACTIVE"), d
assert d["activeRevision"] and d["activeRevision"].get("generation",0) >= 1, d
assert d["activeRevision"].get("status") == "ACTIVE", d
assert any(x.get("status") in ("READY","ACTIVE") and x.get("version")=="'"$VERSION"'" for x in d["deployments"] or []), d' \
  && ok "catalog: ACTIVE $VERSION, READY deployment, revision recorded" \
  || bad "catalog state is not an active READY revision: $CATALOG_STATE"
printf '%s' "$INTEGRATION_STATE" | python3 -c 'import json,sys
d=json.load(sys.stdin)
assert d["activeVersion"]=="'"$VERSION"'", d
assert d["state"] in ("INSTALLED","ACTIVE"), d
assert d["activeRevision"] and d["activeRevision"].get("generation",0) >= 1, d
assert d["activeRevision"].get("status") == "ACTIVE", d
assert any(x.get("status") in ("READY","ACTIVE") and x.get("version")=="'"$VERSION"'" for x in d["deployments"] or []), d' \
  && ok "integration: ACTIVE $VERSION, READY deployment, revision recorded" \
  || bad "integration state is not an active READY revision: $INTEGRATION_STATE"

RUNTIME_EVIDENCE="$EVIDENCE_DIR/runtime.json"
python3 - "$URL" "$TOKEN" "$CATALOG" "$INTEGRATION" "$VERSION" "$RUNTIME_EVIDENCE" <<'PY'
import json, subprocess, sys, urllib.request
url, token, catalog, integration, version, out = sys.argv[1:7]
def get(path):
    req = urllib.request.Request(url + path)
    req.add_header("Authorization", "Bearer " + token)
    with urllib.request.urlopen(req, timeout=20) as response:
        return json.load(response)
evidence = {"plugins": {}}
for plugin in (catalog, integration):
    detail = get(f"/api/v1/plugins/{plugin}")
    deployment = next((d for d in detail.get("deployments", []) if d.get("version") == version), None)
    if not deployment:
        raise SystemExit(f"{plugin}: no deployment for {version}")
    instances = deployment.get("instances") or []
    evidence["plugins"][plugin] = {
        "activeVersion": detail.get("activeVersion"),
        "activeRevision": detail.get("activeRevision"),
        "deploymentId": deployment.get("id"),
        "generation": deployment.get("generation"),
        "status": deployment.get("status"),
        "instances": instances,
    }
    if deployment.get("status") not in ("READY", "ACTIVE") or not instances:
        raise SystemExit(f"{plugin}: deployment is not serving with an instance")
    if not any(i.get("state") == "READY" for i in instances):
        raise SystemExit(f"{plugin}: no instance is READY")
json.dump(evidence, open(out, "w"), indent=2, sort_keys=True)
facts = {}
for plugin, item in evidence["plugins"].items():
    cid = item["instances"][0].get("containerId")
    if not cid:
        raise SystemExit(f"{plugin}: instance has no container id")
    inspect = json.loads(subprocess.check_output(["docker", "inspect", cid], text=True))[0]
    labels = inspect.get("Config", {}).get("Labels", {})
    expected = {
        "opsweave.deployment-id": item["deploymentId"],
        "opsweave.plugin-id": plugin,
        "opsweave.version": item["activeVersion"],
    }
    for key, value in expected.items():
        if labels.get(key) != value:
            raise SystemExit(f"{plugin}: label {key}={labels.get(key)!r}, expected {value!r}")
    facts[plugin] = {
        "containerId": cid,
        "image": inspect.get("Config", {}).get("Image"),
        "labels": {k: v for k, v in labels.items() if k.startswith("opsweave.")},
    }
json.dump(facts, open(out.replace("runtime.json", "runtime-containers.json"), "w"), indent=2, sort_keys=True)
print("container identity matches deployment, plugin and version")
PY
[ -s "$RUNTIME_EVIDENCE" ] && ok "runtime evidence written" || bad "runtime evidence was not written"
[ -s "$EVIDENCE_DIR/runtime-containers.json" ] \
  && ok "container labels match the active deployment identity" \
  || bad "container identity evidence is missing"

# ---------------------------------------------------------------------------
say "4. a real Gateway business request, then the data-foundation golden path"
# ---------------------------------------------------------------------------
GATEWAY_CODE="$(api_out "$EVIDENCE_DIR/gateway-datasets.json" \
  "$URL/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets")"
[ "$GATEWAY_CODE" = 200 ] && ok "Gateway dataset read returned 200" \
  || bad "Gateway dataset read returned $GATEWAY_CODE"
if [ -n "$FIXTURE" ]; then
  if OPSWEAVE_URL="$URL" OPSWEAVE_TOKEN="$TOKEN" OPSWEAVE_DATA_FIXTURE="$FIXTURE" \
       bash tests/acceptance/data_foundation.sh >"$EVIDENCE_DIR/data-foundation.log" 2>&1; then
    ok "data-foundation golden path ran (dataset, schema, source, job, quality, lineage)"
  else
    bad "data-foundation golden path failed (see $EVIDENCE_DIR/data-foundation.log)"
  fi
else
  bad "OPSWEAVE_DATA_FIXTURE is unset; the business path cannot run"
fi

if [ -n "$FIXTURE" ]; then
  if OPSWEAVE_URL="$URL" OPSWEAVE_TOKEN="$TOKEN" OPSWEAVE_DATA_FIXTURE="$FIXTURE" \
       bash tests/acceptance/data_authz.sh >"$EVIDENCE_DIR/data-authz.log" 2>&1; then
    ok "data authorization golden path passed (read-only user is refused writes)"
  else
    bad "data authorization golden path failed (see $EVIDENCE_DIR/data-authz.log)"
  fi
fi

# ---------------------------------------------------------------------------
say "5. cross-workspace RBAC: B cannot read A's dataset, source or job"
# ---------------------------------------------------------------------------
WORKSPACE_B_CODE="$(curl -sS -o "$EVIDENCE_DIR/workspace-b.json" -w '%{http_code}' \
  -H "Authorization: Bearer $TOKEN" -H "x-csrf-token: $CSRF" \
  -H 'content-type: application/json' -X POST \
  -d "{\"key\":\"golden-b-$RUN_ID\",\"name\":\"Golden Path B $RUN_ID\"}" \
  "$URL/api/v1/business-workspaces")"
WORKSPACE_B_ID="$(json "d.get('workspaceId','')" < "$EVIDENCE_DIR/workspace-b.json")"
if [ "$WORKSPACE_B_CODE" = 201 ] && [ -n "$WORKSPACE_B_ID" ]; then
  ok "workspace B created ($WORKSPACE_B_ID)"
else
  bad "workspace B creation returned $WORKSPACE_B_CODE"
fi

B_EMAIL="golden-b-$RUN_ID@example.invalid"
B_PASSWORD="Golden-B-${RUN_ID}-pass"
B_CODE="$(curl -sS -o "$EVIDENCE_DIR/workspace-b-user.json" -w '%{http_code}' \
  -H "Authorization: Bearer $TOKEN" -H "x-csrf-token: $CSRF" \
  -H 'content-type: application/json' -X POST \
  -d "{\"email\":\"$B_EMAIL\",\"displayName\":\"Golden B viewer\",\"password\":\"$B_PASSWORD\",\"role\":\"viewer\"}" \
  "$URL/api/v1/users")"
case "$B_CODE" in 200|201|409) ok "workspace B viewer created" ;; *) bad "workspace B viewer creation returned $B_CODE" ;; esac
B_ID="$(api "$URL/api/v1/users" | python3 -c 'import json,sys
try: rows=json.load(sys.stdin)
except Exception: print(""); raise SystemExit
print(next((u.get("id","") for u in rows if u.get("email")=="'"$B_EMAIL"'"), ""))' 2>/dev/null)"
if [ -n "$B_ID" ] && [ -n "$WORKSPACE_B_ID" ]; then
  G_CODE="$(curl -sS -o "$EVIDENCE_DIR/workspace-b-grant.json" -w '%{http_code}' \
    -H "Authorization: Bearer $TOKEN" -H "x-csrf-token: $CSRF" \
    -H 'content-type: application/json' -X POST \
    -d "{\"userId\":\"$B_ID\"}" \
    "$URL/api/v1/business-workspaces/$WORKSPACE_B_ID/members")"
  case "$G_CODE" in 200|201|409) ok "workspace B membership granted" ;; *) bad "workspace B grant returned $G_CODE" ;; esac
else
  bad "workspace B user/workspace id is missing"
fi

B_JAR="$(mktemp "${TMPDIR:-/tmp}/opsweave-b-jar.XXXXXX")"
B_LOGIN="$(curl -sS -c "$B_JAR" -X POST -H 'content-type: application/json' \
  -d "{\"email\":\"$B_EMAIL\",\"password\":\"$B_PASSWORD\"}" "$URL/api/v1/auth/login")"
B_CSRF="$(printf '%s' "$B_LOGIN" | json "d.get('csrfToken','')")"
DATASET_ID="$(api "$URL/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets" \
  | python3 -c 'import json,sys
d=json.load(sys.stdin); items=d.get("items",d) if isinstance(d,dict) else d
print(next((x.get("datasetId","") for x in items if x.get("name")=="acceptance-hosts"), ""))' 2>/dev/null)"
SOURCE_ID="$(api "$URL/api/v1/gateway/opsweave.data-integration/api/data-integration/sources" \
  | python3 -c 'import json,sys
d=json.load(sys.stdin); items=d.get("items",d) if isinstance(d,dict) else d
print(next((x.get("sourceId","") for x in items if x.get("name")=="acceptance-http"), ""))' 2>/dev/null)"
if [ -n "$DATASET_ID" ]; then
  B_CAT_CODE="$(curl -sS -o "$EVIDENCE_DIR/workspace-b-dataset.json" -w '%{http_code}' \
    -b "$B_JAR" "$URL/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets/$DATASET_ID")"
  case "$B_CAT_CODE" in 403|404) ok "workspace B cannot read workspace A's dataset ($B_CAT_CODE)" ;; *) bad "workspace B dataset read returned $B_CAT_CODE" ;; esac
else
  bad "could not read workspace A's dataset id"
fi
if [ -n "$SOURCE_ID" ]; then
  B_INT_CODE="$(curl -sS -o "$EVIDENCE_DIR/workspace-b-source.json" -w '%{http_code}' \
    -b "$B_JAR" "$URL/api/v1/gateway/opsweave.data-integration/api/data-integration/sources/$SOURCE_ID")"
  case "$B_INT_CODE" in 403|404) ok "workspace B cannot read workspace A's source ($B_INT_CODE)" ;; *) bad "workspace B source read returned $B_INT_CODE" ;; esac
  B_JOB_CODE="$(curl -sS -o "$EVIDENCE_DIR/workspace-b-job.json" -w '%{http_code}' \
    -b "$B_JAR" -H "x-csrf-token: $B_CSRF" -H 'content-type: application/json' -X POST \
    "$URL/api/v1/gateway/opsweave.data-integration/api/data-integration/sources/$SOURCE_ID/ingestion-specs" \
    -d '{"sourceRevision":1,"schemaRevision":1,"targetDatasetId":"00000000-0000-4000-8000-000000000000","mappings":[]}')"
  case "$B_JOB_CODE" in 400|403|404) ok "workspace B cannot create a job for A's source ($B_JOB_CODE)" ;; *) bad "workspace B source write returned $B_JOB_CODE" ;; esac
else
  bad "could not read workspace A's source id"
fi

# ---------------------------------------------------------------------------
say "6. secret sentinel and business digest"
# ---------------------------------------------------------------------------
if [ -n "$SECRET_SENTINEL" ]; then
  if grep -R -a -l -- "$SECRET_SENTINEL" "$EVIDENCE_DIR" >/dev/null 2>&1; then
    bad "the test secret value leaked into the evidence"
  else
    ok "the test secret value is absent from the evidence"
  fi
  if docker logs --tail 500 "$KERNEL_CID" 2>&1 | grep -q -- "$SECRET_SENTINEL"; then
    bad "the test secret value leaked into the Kernel log"
  else
    ok "the test secret value is absent from the Kernel log"
  fi
fi

python3 - "$URL" "$TOKEN" "$EVIDENCE_DIR/business-digest.json" <<'PY' \
  && ok "business data digest recorded" || bad "business data digest could not be computed"
import hashlib, json, sys, urllib.request
url, token, out = sys.argv[1:4]
def get(path):
    req = urllib.request.Request(url + path)
    req.add_header("Authorization", "Bearer " + token)
    with urllib.request.urlopen(req, timeout=20) as response:
        return json.load(response)
datasets = get("/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets")
items = datasets.get("items", datasets) if isinstance(datasets, dict) else datasets
dataset = next((d for d in items if d.get("name") == "acceptance-hosts"), None)
if not dataset:
    raise SystemExit("acceptance-hosts dataset is missing")
did = dataset.get("datasetId")
records = get(f"/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets/{did}/records?limit=100")
lineage = get(f"/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets/{did}/lineage")
payload = {"dataset": dataset, "records": records, "lineage": lineage}
raw = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
digest = "sha256:" + hashlib.sha256(raw).hexdigest()
json.dump({
    "datasetId": did,
    "datasetName": dataset.get("name"),
    "recordCount": len(records.get("items", records) if isinstance(records, dict) else records),
    "businessDataDigest": digest,
}, open(out, "w"), indent=2, sort_keys=True)
print(digest)
PY

python3 - "$EVIDENCE_DIR" "$OPSWEAVE_EXPECTED_SHA" "$SERVED_SHA" "$RUN_ID" "$OPSWEAVE_PROJECT" "$PASS" "$FAIL" <<'PY'
import json, os, sys
evidence_dir, expected, served, run_id, project, passed, failed = sys.argv[1:8]
json.dump({
    "task": "TASK-41B",
    "exactSha": served,
    "expectedSha": expected,
    "runId": run_id,
    "environmentId": project,
    "stepVerdicts": {"passed": int(passed), "failed": int(failed),
                     "verdict": "PASS" if int(failed) == 0 else "FAIL"},
    "artifacts": sorted(os.listdir(evidence_dir)),
}, open(os.path.join(evidence_dir, "business-acceptance.json"), "w"), indent=2, sort_keys=True)
PY

printf '\nfresh-install business acceptance: %d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ] || exit 1
exit 0
