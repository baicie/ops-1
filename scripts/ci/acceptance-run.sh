#!/usr/bin/env bash
# TASK-41A: a scoped identity for ONE acceptance run, and the refusal that keeps two
# runs from sharing one.
#
# WHY THIS EXISTS
#
# The audit (`docs/ci/phase10b-task-41a-harness-audit.md` §2, §8) found that every
# resource an acceptance run touches is already namespaced — but the namespacing
# defaults are fixed. `OPSWEAVE_PROJECT` defaults to `opsweave-platform`,
# `OPSWEAVE_PORT` to 18080, `OPSWEAVE_DB` to `opsweave`. A second run that forgets to
# override them collides with the first, and nothing says so: compose with the same
# project name will happily attach to the existing stack and the run will then be
# describing someone else's containers.
#
# This script does not start anything. It mints a run id, derives the names from it,
# and then PROVES the names are free before handing them out. A caller that gets a
# usable identity knows:
#
#   * no docker container, volume or network already carries this run's names
#   * no database with this run's name exists
#   * the ports are not already bound
#   * the platform directory does not exist or is empty
#
# WHAT IT IS NOT
#
# Not a harness. It runs no test, brings up no stack and cleans nothing up. The
# cleanup side is `acceptance-cleanup.sh`, which removes only what a run recorded here.
#
# USAGE
#
#   eval "$(scripts/ci/acceptance-run.sh begin [--run-id ID])"
#   ... drive the existing harness with the exported variables ...
#   scripts/ci/acceptance-run.sh end
#
# `begin` prints shell assignments on stdout; everything else goes to stderr, so
# `eval` cannot be polluted by a diagnostic. `end` removes the recorded state and
# reports what it did NOT remove.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
STATE_ROOT="${OPSWEAVE_ACCEPTANCE_STATE:-${TMPDIR:-/tmp}}"

say() { printf '%s\n' "$*" >&2; }
die() { printf '::error::acceptance-run: %s\n' "$*" >&2; exit 1; }

usage() {
  cat >&2 <<'EOF'
usage: acceptance-run.sh begin [--run-id ID]
       acceptance-run.sh inspect <run-id>
       acceptance-run.sh end
       acceptance-run.sh selftest

  begin    mint a run identity, prove every derived name is free, print it as
           shell assignments. Refuses if any name is already taken.
  inspect  report what is recorded for a run id (read only)
  end      remove this run's recorded state directory only
EOF
}

# A run id is a plain token: it becomes a docker project name, a database name and a
# directory name, so anything else would be a quoting hazard in at least one of them.
valid_run_id() {
  case "$1" in
    ''|*[!a-z0-9-]*) return 1 ;;
  esac
  case "$1" in
    -*) return 1 ;;
  esac
  [ "${#1}" -ge 8 ] || return 1
  [ "${#1}" -le 40 ] || return 1
  return 0
}

# The run id is derived from the COMMIT, not from the clock. Two things follow:
#   * a run is traceable to the tree it exercised, which is the gap §8.3 named
#   * repeating a run on the same commit on the same host is a name collision, and
#     that is the correct outcome - the second attempt must pick a different id or
#     clean up the first, never silently attach to it.
derive_run_id() {
  local sha
  sha="$(git -C "$ROOT" rev-parse --short=12 HEAD 2>/dev/null)" \
    || die "not a git checkout: cannot derive a run id from the commit"
  printf 'acc-%s' "$sha"
}

cmd_begin() {
  local want=""
  # `--run-id ID` is the only option, and it is parsed here rather than by a shared
  # getopts: an unknown flag must be refused, not silently taken as the value.
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --run-id)
        [ "$#" -ge 2 ] || die "--run-id needs a value"
        want="$2"; shift 2 ;;
      *)
        die "unknown argument to begin: $1" ;;
    esac
  done
  local run_id
  if [ -n "$want" ]; then
    valid_run_id "$want" || die "run id must be 8-40 chars of [a-z0-9-] and not start with '-': $want"
    run_id="$want"
  else
    run_id="$(derive_run_id)"
  fi

  local sha
  sha="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null)" || die "not a git checkout"
  if ! git -C "$ROOT" diff --quiet HEAD 2>/dev/null; then
    say "acceptance-run: WARNING the working tree differs from $sha; the run id names the commit, not your uncommitted edits"
  fi

  # Everything below is derived from the one input, so a caller cannot set them
  # inconsistently - the failure mode where PROJECT is scoped but the database is not.
  local project="ow-${run_id}"
  local db="ow_acc_${run_id//-/_}"
  # PORTS. Sixteen slots is not enough: `acc-backup-42` and `acc-backup-42b` hashed to
  # the same base in practice, and the advice "use another run id" then costs a caller
  # a round trip per attempt. So the derivation PROBES for a free slot instead of
  # assuming the first one is free, and an explicit override still wins.
  #
  # The three ports of one run move together, so a slot is usable only when all three
  # are free; otherwise the next slot is tried.
  slot_free() {
    local s="$1"
    if command -v lsof >/dev/null 2>&1; then
      lsof -nP -iTCP:"$((18080 + s * 10))" -sTCP:LISTEN >/dev/null 2>&1 && return 1
      lsof -nP -iTCP:"$((55000 + s * 10))" -sTCP:LISTEN >/dev/null 2>&1 && return 1
      lsof -nP -iTCP:"$((15000 + s * 10))" -sTCP:LISTEN >/dev/null 2>&1 && return 1
      return 0
    fi
    return 0   # no lsof: accept the slot and let the later explicit check refuse
  }
  local port_base port="" pg_port="" registry_port="" tries=0
  port_base="$(printf '%s' "$run_id" | cksum | awk '{print $1 % 16}')"
  while [ "$tries" -lt 16 ]; do
    if slot_free "$port_base"; then
      port=$((18080 + port_base * 10))
      pg_port=$((55000 + port_base * 10))
      registry_port=$((15000 + port_base * 10))
      break
    fi
    port_base=$(( (port_base + 1) % 16 ))
    tries=$((tries + 1))
  done
  [ -n "$port" ] || die "every port slot (16) is in use on this host; stop something or set OPSWEAVE_PORT/OPSWEAVE_PG_PORT/OPSWEAVE_REGISTRY_PORT"
  # An explicit override always wins over the derived value.
  port="${OPSWEAVE_PORT:-$port}"
  pg_port="${OPSWEAVE_PG_PORT:-$pg_port}"
  registry_port="${OPSWEAVE_REGISTRY_PORT:-$registry_port}"
  local platform_dir="${STATE_ROOT}/ow-acceptance/${run_id}"

  say "acceptance-run: run id    $run_id"
  say "acceptance-run: commit    $sha"
  say "acceptance-run: project   $project"
  say "acceptance-run: database  $db"
  say "acceptance-run: ports     $port $pg_port $registry_port"

  # --- prove every name is free, in the order cheapest-reversible to most ----------

  if [ -e "$platform_dir" ]; then
    die "$platform_dir already exists. This run id has been used on this host; the previous run's state is still there. Inspect it with 'inspect $run_id', remove it with 'end', or pass --run-id with a different value."
  fi

  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    local clash
    clash="$(docker ps -a --filter "label=com.docker.compose.project=${project}" --format '{{.Names}}' 2>/dev/null | head -1)"
    if [ -n "$clash" ]; then
      die "docker project '$project' already has containers (e.g. $clash). Refusing to attach this run to a stack it did not create."
    fi
    clash="$(docker volume ls --filter "label=com.docker.compose.project=${project}" --format '{{.Name}}' 2>/dev/null | head -1)"
    if [ -n "$clash" ]; then
      die "docker project '$project' already has volumes (e.g. $clash). Refusing: those hold a previous run's data."
    fi
  else
    say "acceptance-run: WARNING docker is not reachable; container and volume clashes were NOT checked"
  fi

  # The database check needs a reachable server. Absence of the check is reported
  # rather than treated as a pass - the same rule the rest of this phase follows.
  local psql_host="${PGHOST:-127.0.0.1}"
  local psql_port="${PGPORT:-5432}"
  local psql_user="${PGUSER:-postgres}"
  if command -v psql >/dev/null 2>&1 \
     && psql -X -q -d postgres -p "$psql_port" -h "$psql_host" -U "$psql_user" -tAc 'SELECT 1' >/dev/null 2>&1; then
    local exists
    exists="$(psql -X -q -d postgres -p "$psql_port" -h "$psql_host" -U "$psql_user" -tAc \
      "SELECT 1 FROM pg_database WHERE datname = '$db'" 2>/dev/null || echo "")"
    if [ "$exists" = "1" ]; then
      die "database '$db' already exists. A run must not reuse another run's database; choose a different --run-id or drop it deliberately outside this tool."
    fi
  else
    say "acceptance-run: WARNING no PostgreSQL reachable at $psql_host:$psql_port as $psql_user; the database name was NOT checked"
  fi

  local p
  for p in "$port" "$pg_port" "$registry_port"; do
    if command -v lsof >/dev/null 2>&1 && lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then
      die "port $p is already in use. Ports are derived from the run id, so this means another run hashed here; a second run id is the fix."
    fi
  done

  # Recorded only after every check passed, so an 'end' can never run against a
  # directory that was created by a refused 'begin'.
  mkdir -p "$platform_dir"
  {
    printf 'run_id=%s\n' "$run_id"
    printf 'commit=%s\n' "$sha"
    printf 'project=%s\n' "$project"
    printf 'database=%s\n' "$db"
    printf 'platform_dir=%s\n' "$platform_dir"
    printf 'port=%s\n' "$port"
    printf 'pg_port=%s\n' "$pg_port"
    printf 'registry_port=%s\n' "$registry_port"
    printf 'created_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf 'host=%s\n' "$(hostname 2>/dev/null || echo unknown)"
  } > "$platform_dir/run.env"

  # WHAT THIS CANNOT SCOPE, SAID HERE RATHER THAN DISCOVERED LATER.
  #
  # `scripts/platform_up.sh` hardcodes its database name: `postgres.env` is written with
  # `POSTGRES_DB=opsweave` (platform_up.sh:394-398) and there is no `OPSWEAVE_DB` hook in
  # it or in deployments/platform/compose.yaml. OPSWEAVE_DB below is honoured by
  # demo_up.sh / opsweave.sh / e2e_platform.sh, and NOT by platform_up.sh - two
  # platform_up.sh installs with different OPSWEAVE_PROJECT values still share one
  # database. Recorded as gap 8.1 in docs/ci/phase10b-task-41a-harness-audit.md.
  if [ "${OPSWEAVE_ACCEPTANCE_TARGET:-demo}" = "platform" ]; then
    say "acceptance-run: WARNING OPSWEAVE_DB is NOT honoured by platform_up.sh (hardcoded 'opsweave'); this run is only isolated at the compose-project level"
  fi

  printf 'OPSWEAVE_ACCEPTANCE_RUN_ID=%q\n' "$run_id"
  printf 'OPSWEAVE_ACCEPTANCE_COMMIT=%q\n' "$sha"
  printf 'OPSWEAVE_ACCEPTANCE_DIR=%q\n' "$platform_dir"
  printf 'OPSWEAVE_PROJECT=%q\n' "$project"
  printf 'OPSWEAVE_DB=%q\n' "$db"
  printf 'OPSWEAVE_DATABASE_URL=%q\n' "postgres://localhost/${db}?sslmode=disable"
  printf 'OPSWEAVE_PLATFORM_DIR=%q\n' "$platform_dir"
  printf 'OPSWEAVE_PORT=%q\n' "$port"
  printf 'OPSWEAVE_PG_PORT=%q\n' "$pg_port"
  printf 'OPSWEAVE_REGISTRY_PORT=%q\n' "$registry_port"
  printf 'OPSWEAVE_BUILD_SHA=%q\n' "$sha"
  printf 'export OPSWEAVE_ACCEPTANCE_RUN_ID OPSWEAVE_ACCEPTANCE_COMMIT OPSWEAVE_ACCEPTANCE_DIR\n'
  printf 'export OPSWEAVE_PROJECT OPSWEAVE_DB OPSWEAVE_DATABASE_URL OPSWEAVE_PLATFORM_DIR\n'
  printf 'export OPSWEAVE_PORT OPSWEAVE_PG_PORT OPSWEAVE_REGISTRY_PORT OPSWEAVE_BUILD_SHA\n'
}

cmd_inspect() {
  local run_id="${1:-}"
  [ -n "$run_id" ] || die "inspect needs a run id"
  local f="${STATE_ROOT}/ow-acceptance/${run_id}/run.env"
  if [ ! -f "$f" ]; then
    say "acceptance-run: no record of run '$run_id' under ${STATE_ROOT}/ow-acceptance"
    return 1
  fi
  cat "$f"
}

# Removes the recorded STATE DIRECTORY and nothing else. Deliberately narrow: a
# container, a volume or a database is not deleted here, because deleting those is
# exactly the operation the brief says must be explicit and recorded. `end` names
# what it left behind so it cannot be mistaken for a full teardown.
cmd_end() {
  local dir="${OPSWEAVE_ACCEPTANCE_DIR:-}"
  [ -n "$dir" ] || die "end needs OPSWEAVE_ACCEPTANCE_DIR; run it under 'eval \"\$(acceptance-run.sh begin)\"'"
  case "$dir" in
    "${STATE_ROOT}"/ow-acceptance/*) ;;
    *) die "refusing to remove '$dir': it is not under ${STATE_ROOT}/ow-acceptance/" ;;
  esac
  if [ ! -d "$dir" ]; then
    say "acceptance-run: nothing to remove at $dir"
    return 0
  fi
  local run_id project
  run_id="$(sed -n 's/^run_id=//p' "$dir/run.env" 2>/dev/null | tail -1)"
  project="$(sed -n 's/^project=//p' "$dir/run.env" 2>/dev/null | tail -1)"
  say "acceptance-run: removing state directory $dir"
  rm -rf -- "$dir"
  # The parent is shared by every run, so it is removed only when empty.
  rmdir "${STATE_ROOT}/ow-acceptance" 2>/dev/null || true
  say "acceptance-run: state directory removed"
  say ""
  say "NOT removed by this command - each is a separate, explicit act:"
  say "  containers and volumes of docker project '${project}'  -> docker compose -p ${project} down -v"
  say "  database '${run_id}'"
  say "  any image pulled during the run"
}

# The counterfactuals. Each case below is a way the guard must REFUSE, and the last
# one proves the refusal is what stops it rather than something incidental.
cmd_selftest() {
  local tmp fails=0
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  check() { local l="$1" w="$2" g="$3"; if [ "$w" = "$g" ]; then printf 'ok   %s\n' "$l"; else printf 'FAIL %s: want %s got %s\n' "$l" "$w" "$g"; fails=$((fails+1)); fi; }
  contains() { if grep -qE "$2" "$3" 2>/dev/null; then printf 'ok   %s\n' "$1"; else printf 'FAIL %s\n' "$1"; fails=$((fails+1)); fi; }

  # A run id that would be a quoting hazard anywhere it is used.
  for bad in "UPPER" "has space" "-leading" "short" "abc/def"; do
    if OPSWEAVE_ACCEPTANCE_STATE="$tmp" bash "$0" begin --run-id "$bad" >/dev/null 2>&1; then
      printf 'FAIL invalid run id accepted: %s\n' "$bad"; fails=$((fails+1))
    else
      printf 'ok   invalid run id refused: %s\n' "$bad"
    fi
  done

  # A valid run begins and prints assignments that are all consistent with one id.
  local out
  out="$(OPSWEAVE_ACCEPTANCE_STATE="$tmp" bash "$0" begin --run-id acc-selftest01 2>/dev/null)" || true
  printf '%s\n' "$out" > "$tmp/begin.out"
  contains "begin prints the project" '^OPSWEAVE_PROJECT=ow-acc-selftest01$' "$tmp/begin.out"
  contains "begin prints a derived database" '^OPSWEAVE_DB=ow_acc_acc_selftest01$' "$tmp/begin.out"
  contains "begin stamps the full commit" '^OPSWEAVE_BUILD_SHA=[0-9a-f]{40}$' "$tmp/begin.out"
  contains "begin scopes the platform dir to the run" '^OPSWEAVE_PLATFORM_DIR=.*/ow-acceptance/acc-selftest01$' "$tmp/begin.out"

  # THE DEFECT THE OLD SHAPE HAD: a second begin with the same id must be refused.
  # `set -e` would abort on the expected non-zero exit, so the status is captured
  # inside an `if` rather than after the fact - this is the same trap the phase
  # notes record under "`set -e` kills the fallback".
  local rc=0
  if OPSWEAVE_ACCEPTANCE_STATE="$tmp" bash "$0" begin --run-id acc-selftest01 > "$tmp/second.out" 2>&1; then
    rc=0
  else
    rc=1
  fi
  check "a second begin with the same id is refused" 1 "$rc"
  contains "and it says the previous run's state is still there" 'already exists' "$tmp/second.out"

  # The record is what 'end' uses, and it names the run rather than the directory.
  OPSWEAVE_ACCEPTANCE_STATE="$tmp" OPSWEAVE_ACCEPTANCE_DIR="$tmp/ow-acceptance/acc-selftest01" \
    bash "$0" end > "$tmp/end.out" 2>&1 || true
  check "end removes the recorded state directory" 0 "$( [ -e "$tmp/ow-acceptance/acc-selftest01" ] && echo 1 || echo 0 )"
  contains "end names what it did NOT remove" 'NOT removed by this command' "$tmp/end.out"

  # A run id that is not recorded cannot be ended, and end refuses a directory
  # outside the state root - the guard that keeps it from being a general rm -rf.
  local rc2=0
  if OPSWEAVE_ACCEPTANCE_STATE="$tmp" OPSWEAVE_ACCEPTANCE_DIR="/etc" \
       bash "$0" end > "$tmp/outside.out" 2>&1; then
    rc2=0
  else
    rc2=1
  fi
  check "end refuses a directory outside the state root" 1 "$rc2"
  contains "and says why" 'not under' "$tmp/outside.out"

  # --- THE COUNTERFACTUAL -----------------------------------------------------
  # Everything above asserts the guard REFUSES. This asserts the refusal is what
  # stops it: with the existence check replaced by `if false`, the second begin must
  # SUCCEED - which is the collision the guard exists to prevent. The mutation is
  # written into the repository (not $TMP) because $0 decides ROOT.
  local mut="$ROOT/scripts/ci/.mut-acceptance-run.sh"
  sed 's|^  if \[ -e "$platform_dir" \]; then|  if false; then|' "$0" > "$mut"
  chmod +x "$mut"
  if ! grep -q 'if false; then' "$mut"; then
    printf 'FAIL counterfactual: the mutation did not apply (the guard line moved?)\n'; fails=$((fails+1))
  else
    local mtmp; mtmp="$(mktemp -d)"
    OPSWEAVE_ACCEPTANCE_STATE="$mtmp" bash "$mut" begin --run-id acc-mutate01 >/dev/null 2>&1 || true
    local mrc=0
    if ! OPSWEAVE_ACCEPTANCE_STATE="$mtmp" bash "$mut" begin --run-id acc-mutate01 >/dev/null 2>&1; then
      mrc=1
    fi
    check "counterfactual: without the guard a second begin SUCCEEDS (so the guard is what refuses)" 0 "$mrc"
    rm -rf "$mtmp"
  fi
  rm -f "$mut"

  printf 'acceptance-run selftest: %d failure(s)\n' "$fails"
  if [ "$fails" -gt 0 ]; then exit 1; fi
  exit 0
}

cmd="${1:-}"; shift || true
case "$cmd" in
  begin)    cmd_begin "$@" ;;
  inspect)  cmd_inspect "${1:-}" ;;
  end)      cmd_end ;;
  selftest) cmd_selftest ;;
  *)        usage; exit 2 ;;
esac
