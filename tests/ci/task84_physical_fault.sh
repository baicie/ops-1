#!/usr/bin/env bash
# TASK-84 entry point. It is intentionally a wrapper around the Python
# orchestrator: Docker/Compose setup is shell-visible, and the meaningful
# assertions remain in the Node evidence verifier.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
COMPOSE_FILE="$ROOT/tests/ci/task84/docker-compose.physical-fault.yml"
ARTIFACT_DIR="${TASK84_ARTIFACT_DIR:-$(mktemp -d "${RUNNER_TEMP:-/tmp}/opsweave-task84.XXXXXX")}"
PROJECT="${TASK84_COMPOSE_PROJECT:-task84-$(date -u +%s)-$$}"

mkdir -p "$ARTIFACT_DIR"
printf 'TASK-84 evidence: %s\n' "$ARTIFACT_DIR"

for binary in docker python3 node; do
  if ! command -v "$binary" >/dev/null 2>&1; then
    printf 'TASK-84 NOT_RUN: %s is not installed\n' "$binary"
    exit 2
  fi
done

export TASK84_ARTIFACT_DIR="$ARTIFACT_DIR"
export TASK84_COMPOSE_PROJECT="$PROJECT"
export TASK84_WORKLOAD_PORT="${TASK84_WORKLOAD_PORT:-18084}"
export TASK84_ZABBIX_PORT="${TASK84_ZABBIX_PORT:-18094}"
export PYTHONDONTWRITEBYTECODE=1

exec python3 "$ROOT/tests/ci/task84/physical_fault.py" \
  --artifact-dir "$ARTIFACT_DIR" \
  --compose-file "$COMPOSE_FILE" \
  --project "$PROJECT" \
  --workload-port "$TASK84_WORKLOAD_PORT" \
  --zabbix-port "$TASK84_ZABBIX_PORT" \
  --baseline-seconds "${TASK84_BASELINE_SECONDS:-10}" \
  --fault-seconds "${TASK84_FAULT_SECONDS:-12}" \
  --recovery-seconds "${TASK84_RECOVERY_SECONDS:-10}" \
  --burners "${TASK84_BURNERS:-4}"
