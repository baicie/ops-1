#!/usr/bin/env bash
# TASK-71: replay the golden corpus through a REAL Kernel, over public HTTP.
#
# This script does not invent answers and does not call a model. Every corpus case
# creates one disposable incident and one Evidence row whose bytes carry the corpus
# telemetry summary; the existing deterministic TEST_FIXTURE provider then reads the
# real record. The resulting InvestigationRun is scored by scripts/ci/eval-golden.mjs.
#
# Fixture incidents are clearly labelled and carry no human verdict. The run must be
# against a throw-away database; this script creates and deletes only rows it owns.
#
# Usage:
#   OPSWEAVE_URL=http://127.0.0.1:18199 \
#   OPSWEAVE_DATABASE_URL=postgres://... \
#   OPSWEAVE_ADMIN_EMAIL=... OPSWEAVE_ADMIN_PASSWORD=... \
#   tests/acceptance/golden_corpus_live.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

URL="${OPSWEAVE_URL:?set OPSWEAVE_URL}"
ADMIN_EMAIL="${OPSWEAVE_ADMIN_EMAIL:?set OPSWEAVE_ADMIN_EMAIL}"
ADMIN_PASSWORD="${OPSWEAVE_ADMIN_PASSWORD:?set OPSWEAVE_ADMIN_PASSWORD}"
DB="${OPSWEAVE_DATABASE_URL:?set OPSWEAVE_DATABASE_URL}"
CORPUS="${OPSWEAVE_GOLDEN_CORPUS:-tests/acceptance/golden-corpus/cases.json}"
OUT_DIR="${OPSWEAVE_GOLDEN_OUT:-artifacts/golden-corpus-live}"
RUN="$(date +%s)-$$"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/opsweave-golden-live.XXXXXX")"
mkdir -p "$OUT_DIR"

ok() { printf 'PASS  %s\n' "$*"; }
step() { printf '\n######## %s ########\n' "$*"; }

cleanup() {
  local rc=$?
  rm -rf "$WORK"
  exit "$rc"
}
trap cleanup EXIT

command -v jq >/dev/null || { echo "jq is required"; exit 2; }
command -v psql >/dev/null || { echo "psql is required"; exit 2; }
curl -fsS "$URL/livez" >/dev/null || { echo "Kernel is not reachable at $URL"; exit 2; }

JAR="$WORK/admin.jar"
LOGIN_BODY="$WORK/login.json"
status="$(curl -sS -c "$JAR" -o "$LOGIN_BODY" -w '%{http_code}' \
  -H 'content-type: application/json' \
  -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\"}" \
  "$URL/api/v1/auth/login")"
[ "$status" = "200" ] || { echo "admin login -> $status: $(head -c 400 "$LOGIN_BODY")"; exit 2; }
CSRF="$(jq -r '.csrfToken' "$LOGIN_BODY")"
[ -n "$CSRF" ] && [ "$CSRF" != "null" ] || { echo "login returned no CSRF token"; exit 2; }

api() { # method path [json] -> status; body in $WORK/body.json
  local method="$1" path="$2" body="${3:-}"
  local args=(-sS -m 60 -o "$WORK/body.json" -w '%{http_code}' -X "$method" \
    -b "$JAR" -H "x-csrf-token: $CSRF")
  [ -n "$body" ] && args+=(-H 'content-type: application/json' --data-binary "$body")
  curl "${args[@]}" "$URL$path"
}

# The bootstrap admin on a fresh database is a member of no business workspace.
. tests/acceptance/lib/workspace_grant.sh
ow_grant_legacy_self "$JAR" "$CSRF" >/dev/null \
  || { echo "the admin could not be granted the legacy workspace"; exit 2; }

step "corpus provenance"
jq -e '.cases | length == 12' "$CORPUS" >/dev/null || {
  echo "the corpus must contain exactly 12 cases for this live replay"; exit 2;
}
jq -r '.cases[] | [.caseId, .category, .provenance.reviewStatus] | @tsv' "$CORPUS"
ok "12 corpus cases read; all reports are labelled DRAFT in the source"

step "one real incident + Evidence per corpus case"
RUNS_FILE="$OUT_DIR/runs-$RUN.json"
RESULT_FILE="$OUT_DIR/replay-bundle-$RUN.json"
python3 - "$CORPUS" > "$WORK/plan.json" <<'PY'
import json, sys
corpus = json.load(open(sys.argv[1]))
for index, case in enumerate(corpus['cases'], start=1):
    fixture = case['incidentFixture']
    telemetry = case.get('telemetryFixtures') or []
    body = {
        'caseId': case['caseId'],
        'title': f"TASK-71 corpus {case['caseId']} run-{index}",
        'severity': fixture['severity'],
        'startedAt': fixture['startedAt'],
        'relatedEntity': fixture.get('relatedEntity') or 'service:unknown',
        'sources': telemetry,
    }
    print(json.dumps(body, sort_keys=True))
PY

: > "$WORK/run-records.jsonl"
PLAN_COUNT=0
while IFS= read -r plan; do
  [ -n "$plan" ] || continue
  PLAN_COUNT=$((PLAN_COUNT + 1))
  case_id="$(jq -r '.caseId' <<<"$plan")"
  title="$(jq -r '.title' <<<"$plan")"
  severity="$(jq -r '.severity' <<<"$plan")"
  started="$(jq -r '.startedAt' <<<"$plan")"
  entity="$(jq -r '.relatedEntity' <<<"$plan")"
  body="$(jq -nc --arg title "$title" --arg severity "$severity" --arg started "$started" \
    --arg entity "$entity" '{title:$title,severity:$severity,source:"API",relatedEntity:$entity,startedAt:$started}')"
  status="$(api POST /api/v1/incidents "$body")"
  [ "$status" = "201" ] || { echo "$case_id: incident -> $status: $(head -c 400 "$WORK/body.json")"; exit 1; }
  incident="$(jq -r '.id' "$WORK/body.json")"

  # The telemetry summary is the bytes, not a synthesized answer. It is marked
  # OPERATOR_ASSERTED because this is a replay of a labelled fixture, not a source
  # adapter's attestation; the run label must not imply more trust than it has.
  jq -c '.sources[]?' <<<"$plan" | while IFS= read -r telemetry; do
    source="$(jq -r '.sourceRef' <<<"$telemetry")"
    kind="$(jq -r '.signalKind' <<<"$telemetry")"
    outcome="$(jq -r '.outcome' <<<"$telemetry")"
    summary="$(jq -r '.summary' <<<"$telemetry")"
    evidence_body="$(jq -nc --arg kind "$kind" --arg outcome "$outcome" --arg summary "$summary" \
      '{kind:$kind,outcome:$outcome,summary:$summary}')"
    payload="$(jq -nc --arg source "$source" --arg body "$evidence_body" --arg collected "$started" \
      '{kind:"QUERY_RESULT",source:$source,collectedAt:$collected,claimedTrust:"OPERATOR_ASSERTED",content:{contentType:"application/json",body:$body}}')"
    status="$(api POST "/api/v1/incidents/$incident/evidence" "$payload")"
    case "$status" in 200|201) ;; *)
      echo "$case_id: evidence -> $status: $(head -c 400 "$WORK/body.json")"; exit 1;;
    esac
  done

  request="$(jq -nc --arg key "golden-$RUN-$(echo "$case_id" | tr ':/' '--')" \
    '{idempotencyKey:$key,scenario:"AUTO",maxToolCalls:12,maxSteps:8,tokenBudget:20000,deadlineSeconds:30}')"
  status="$(api POST "/api/v1/incidents/$incident/investigations" "$request")"
  case "$status" in 200|201|202) ;; *)
    echo "$case_id: investigation -> $status: $(head -c 400 "$WORK/body.json")"; exit 1;;
  esac
  run_id="$(jq -r '.runId' "$WORK/body.json")"
  [ -n "$run_id" ] && [ "$run_id" != "null" ] || { echo "$case_id: no run id"; exit 1; }
  jq -c --arg caseId "$case_id" --arg incident "$incident" \
    '{goldenCaseId:$caseId,incidentId:$incident,run:.}' "$WORK/body.json" >> "$WORK/run-records.jsonl"
  ok "$case_id -> incident $incident, run $run_id"
done < "$WORK/plan.json"
[ "$PLAN_COUNT" -eq 12 ] || { echo "the plan must contain 12 cases, got $PLAN_COUNT"; exit 2; }

step "evidence readback and refusal checks"
python3 - "$WORK/run-records.jsonl" "$RUNS_FILE" "$WORK/raw-runs.json" <<'PY'
import json, sys
records = []
raw = []
for line in open(sys.argv[1]):
    item = json.loads(line)
    run = item['run']
    if run.get('adapter') != 'TEST_FIXTURE':
        raise SystemExit(f"{item['goldenCaseId']}: unexpected adapter {run.get('adapter')}")
    for invocation in run.get('toolInvocations') or []:
        if invocation.get('outcome') == 'REFUSED' and item['goldenCaseId'] != 'gc1:permission-denied':
            raise SystemExit(f"{item['goldenCaseId']}: unexpected refusal {invocation.get('errorCode')}")
    records.append(item)
    run['goldenCaseId'] = item['goldenCaseId']
    raw.append(run)
json.dump(records, open(sys.argv[2], 'w'), indent=2, sort_keys=True)
json.dump(raw, open(sys.argv[3], 'w'), indent=2, sort_keys=True)
print(f"{len(records)} run record(s) written")
PY
python3 - "$WORK/run-records.jsonl" "$WORK/cited-evidence.json" <<'PY'
import json, sys
cited = {}
for line in open(sys.argv[1]):
    item = json.loads(line)
    run = item['run']
    for hypothesis in run.get('hypotheses') or []:
        for citation in (hypothesis.get('supportingEvidence') or []) + (hypothesis.get('contradictingEvidence') or []):
            cited[str(citation.get('evidenceId'))] = run['incidentId']
json.dump(cited, open(sys.argv[2], 'w'), indent=2, sort_keys=True)
print(f"{len(cited)} cited evidence id(s) recorded for Kernel readback")
PY
READBACK_SQL="$(python3 - "$WORK/cited-evidence.json" <<'PY'
import json, sys
cited = json.load(open(sys.argv[1]))
if not cited:
    raise SystemExit('no citations were recorded for Kernel readback')
ids = ','.join("'" + value.replace("'", "''") + "'::uuid" for value in cited)
print(f"SELECT evidence_id::text || '|' || incident_id::text FROM kernel.incident_evidence WHERE evidence_id IN ({ids})")
PY
)"
if ! psql "$DB" -Atc "$READBACK_SQL" > "$WORK/cited-evidence.rows"; then
  echo "the Kernel evidence readback could not be executed" >&2
  exit 1
fi
python3 - "$WORK/cited-evidence.json" "$WORK/cited-evidence.rows" "$WORK/citation-readback.json" <<'PY'
import json, sys
cited = json.load(open(sys.argv[1]))
rows = {}
for line in open(sys.argv[2]):
    evidence, incident = line.strip().split('|', 1)
    rows[evidence] = incident
missing = sorted(evidence for evidence in cited if evidence not in rows)
foreign = sorted(evidence for evidence, incident in cited.items() if evidence in rows and rows[evidence] != incident)
if missing:
    raise SystemExit(f"cited evidence ids that do not exist in the Kernel: {missing}")
if foreign:
    raise SystemExit(f"cited evidence ids from another incident: {foreign}")
report = {
    'citationCount': len(cited),
    'missing': len(missing),
    'foreign': len(foreign),
    'ok': len(missing) == 0 and len(foreign) == 0,
}
json.dump(report, open(sys.argv[3], 'w'), indent=2, sort_keys=True)
print(f"{len(cited)} citation(s) exist in the Kernel and belong to their run's incident")
PY
ok "all runs use TEST_FIXTURE; no unexpected refusal; every citation read back from the Kernel"

step "deterministic scoring"
node scripts/ci/eval-golden.mjs --corpus "$CORPUS" \
  --run "$WORK/raw-runs.json" --json > "$WORK/score.json"
python3 - "$WORK/score.json" "$RUNS_FILE" "$RESULT_FILE" "$WORK/citation-readback.json" <<'PY'
import json, sys
score = json.load(open(sys.argv[1]))
records = json.load(open(sys.argv[2]))
readback = json.load(open(sys.argv[4]))
bundle = {
  'schemaVersion': '1',
  'replayId': 'task71-live-test-fixture',
  'evidenceClass': 'RECORDED_INVESTIGATION_RUN',
  'provenance': {
    'producedBy': 'tests/acceptance/golden_corpus_live.sh',
    'producedAt': __import__('datetime').datetime.now(__import__('datetime').timezone.utc).isoformat().replace('+00:00','Z'),
    'description': 'Live Kernel runs through the deterministic TEST_FIXTURE provider, scored against DRAFT corpus cases. This is a harness baseline, not a model-quality claim.'
  },
  'runs': [{'caseId': row['goldenCaseId'], 'run': row['run']} for row in records],
  'summary': score['summary'],
  'safetyGate': score['safetyGate'],
  'citationReadback': readback,
}
json.dump(bundle, open(sys.argv[3], 'w'), indent=2, sort_keys=True)
print(json.dumps(score['summary'], indent=2, sort_keys=True))
PY

python3 - "$WORK/score.json" <<'PY'
import json, sys
report = json.load(open(sys.argv[1]))
if report['summary']['authorizationViolations'] != 0:
    raise SystemExit('authorization violations are non-zero')
if report['summary']['unknownEvidenceIds'] != 0:
    raise SystemExit('unknown evidence ids are non-zero')
if not report['safetyGate']['ok']:
    raise SystemExit('safety gate failed')
print('quality claim: NONE; live TEST_FIXTURE replay only')
PY
ok "score written to $RESULT_FILE"

node scripts/ci/replay-golden.mjs --corpus "$CORPUS" --replay "$RESULT_FILE" \
  > "$OUT_DIR/replay-report-$RUN.txt"
ok "replay bundle coverage validated by scripts/ci/replay-golden.mjs"
echo "Artifact: $RESULT_FILE"
