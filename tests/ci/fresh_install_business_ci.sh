#!/usr/bin/env bash
# Orchestrate the TASK-41B / TASK-44 acceptance against one installed platform.
#
# The expensive half (image build, install, node enrolment) has already run in
# the workflow. This script adds the HTTP fixture, the signed bundles, the
# API-level business path and the real-browser path. It starts no second stack.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT" || exit 2

: "${OPSWEAVE_PROJECT:?set OPSWEAVE_PROJECT}"
: "${OPSWEAVE_PORT:?set OPSWEAVE_PORT}"
: "${OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL:?set OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL}"
: "${OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD:?set OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD}"

EVIDENCE_DIR="${OPSWEAVE_EVIDENCE_DIR:-/tmp/p001b2/evidence}"
BUNDLE_DIR="${OPSWEAVE_ACCEPT_BUNDLE_DIR:-/tmp/p001b2/bundles}"
RUN_ID="${OPSWEAVE_ACCEPTANCE_RUN_ID:-${GITHUB_RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)}}"
EXPECTED_SHA="${OPSWEAVE_EXPECTED_SHA:-${GITHUB_SHA:-$(git rev-parse HEAD)}}"
FIXTURE_PORT="${OPSWEAVE_FIXTURE_PORT:-18090}"
BRIDGE_IP="${OPSWEAVE_BRIDGE_IP:-$(docker network inspect bridge \
  --format '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true)}"
[ -n "$BRIDGE_IP" ] || BRIDGE_IP=172.17.0.1
FIXTURE="http://${BRIDGE_IP}:${FIXTURE_PORT}/data-hosts.json"
FIXTURE_PID=""

mkdir -p "$EVIDENCE_DIR"
cleanup() {
  if [ -n "$FIXTURE_PID" ]; then kill "$FIXTURE_PID" 2>/dev/null || true; fi
}
trap cleanup EXIT

if ! curl -fsS -m 2 "http://127.0.0.1:${FIXTURE_PORT}/data-hosts.json" >/dev/null 2>&1; then
  python3 -m http.server "$FIXTURE_PORT" --bind 0.0.0.0 --directory tests/fixtures \
    >"$EVIDENCE_DIR/fixture.log" 2>&1 &
  FIXTURE_PID=$!
  for _ in $(seq 1 30); do
    curl -fsS -m 1 "http://127.0.0.1:${FIXTURE_PORT}/data-hosts.json" >/dev/null 2>&1 && break
    sleep 0.5
  done
fi
curl -fsS "http://127.0.0.1:${FIXTURE_PORT}/data-hosts.json" >/dev/null \
  || { echo "::error::the HTTP fixture did not start on port $FIXTURE_PORT" >&2; exit 1; }
echo "fixture: $FIXTURE (served on 0.0.0.0:${FIXTURE_PORT}, container-reachable)"

export OPSWEAVE_ACCEPTANCE_RUN_ID="$RUN_ID"
export OPSWEAVE_EVIDENCE_DIR="$EVIDENCE_DIR"
export OPSWEAVE_ACCEPT_BUNDLE_DIR="$BUNDLE_DIR"
export OPSWEAVE_EXPECTED_SHA="$EXPECTED_SHA"
export OPSWEAVE_DATA_FIXTURE="$FIXTURE"
export OPSWEAVE_TEST_SECRET_VALUE="acceptance-secret-${RUN_ID}"

bash tests/acceptance/fresh-install-business.sh
api_rc=$?
[ "$api_rc" -eq 0 ] || echo "::warning::the API-level business acceptance failed with $api_rc; the browser half still runs so one run reports both."

export OPSWEAVE_URL="http://127.0.0.1:${OPSWEAVE_PORT}"
export OPSWEAVE_ADMIN_EMAIL="$OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL"
export OPSWEAVE_ADMIN_PASSWORD="$OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD"
export OPSWEAVE_UI_FIXTURE="$FIXTURE"

browser_rc=0
pnpm --filter @opsweave/ui-tests exec playwright test golden-path.spec.ts --reporter=list \
  || browser_rc=$?

# The existing business-flow spec is the real browser path for dataset, schema,
# source, job, quality and lineage. It is run against the same installed stack,
# not a second fixture: "covered by another workflow" is not the same claim as
# "walked end to end on this artifact".
business_rc=0
pnpm --filter @opsweave/ui-tests exec playwright test data-foundation-flows.spec.ts --reporter=list \
  || business_rc=$?

python3 - "$EVIDENCE_DIR" "$EXPECTED_SHA" "$RUN_ID" "$OPSWEAVE_PROJECT" \
  "$api_rc" "$browser_rc" "$business_rc" "$FIXTURE" <<'PY'
import json, os, subprocess, sys
evidence_dir, sha, run_id, project, api_rc, browser_rc, business_rc, fixture = sys.argv[1:9]
try:
    browser = subprocess.check_output(["pnpm", "--filter", "@opsweave/ui-tests", "exec", "playwright", "--version"], text=True).strip()
except Exception:
    browser = "unknown"
steps = {
    "apiBusinessGoldPath": "PASS" if int(api_rc) == 0 else "FAIL",
    "browserGoldenPath": "PASS" if int(browser_rc) == 0 else "FAIL",
    "browserBusinessFlow": "PASS" if int(business_rc) == 0 else "FAIL",
}
json.dump({
    "task": "TASK-41B/TASK-44",
    "exactSha": sha,
    "runId": run_id,
    "environmentId": project,
    "browserVersion": browser,
    "fixture": fixture,
    "stepVerdicts": steps,
    "overall": "PASS" if all(v == "PASS" for v in steps.values()) else "FAIL",
    "screenshots": sorted(
        os.path.join(dp, f)
        for dp, _, files in os.walk(os.path.join(os.getcwd(), "artifacts/phase10/golden-path"))
        for f in files if f.endswith(".png")
    ),
}, open(os.path.join(evidence_dir, "golden-path.json"), "w"), indent=2, sort_keys=True)
PY

if [ "$api_rc" -ne 0 ] || [ "$browser_rc" -ne 0 ] || [ "$business_rc" -ne 0 ]; then
  echo "fresh-install browser acceptance: api=$api_rc browser=$browser_rc business=$business_rc"
  exit 1
fi
echo "fresh-install browser acceptance: PASS"
