#!/usr/bin/env bash
# TASK-43A counterfactuals for `scripts/restore.sh`.
#
# THE DEFECT
#
# The previous version was `createdb "$TARGET" 2>/dev/null || true` followed by
# `pg_restore --clean --if-exists`. Reproduced on an isolated database holding a
# table `victim`, restoring a dump from a database holding a table `other`:
#
#     restored into database restore_cf_38762 — run a verification query ...
#     tables after: other, victim
#
# It reported success, and the result was a MIX of the dump and whatever was already
# there. Each case below is a way that must not happen again.
#
# STUBS, NOT A DATABASE. This suite runs in CI, where no PostgreSQL is reachable, so
# psql/createdb/pg_restore are replaced by a script driven by the case's intent. The
# real behaviour was exercised separately against an isolated PostgreSQL; what is
# pinned here is that the SCRIPT refuses, which does not need a server.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/scripts/restore.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fails=0
check() { local l="$1" w="$2" g="$3"; if [ "$w" = "$g" ]; then printf 'ok   %s\n' "$l"; else printf 'FAIL %s: want %s got %s\n' "$l" "$w" "$g"; fails=$((fails+1)); fi; }
contains() { if grep -qE "$2" "$3" 2>/dev/null; then printf 'ok   %s\n' "$1"; else printf 'FAIL %s\n' "$1"; fails=$((fails+1)); fi; }

# --- stubs -------------------------------------------------------------------
# Behaviour is selected by files the case creates:
#   $TMP/db_exists        the existence probe answers "yes"
#   $TMP/createdb_fails   createdb exits non-zero
#   $TMP/restore_fails    pg_restore exits non-zero
#   $TMP/zero_tables      the verify query answers 0
mkdir -p "$TMP/bin"
cat > "$TMP/bin/psql" <<'STUB'
#!/bin/sh
case "$*" in
  *"FROM pg_database WHERE datname"*) [ -f "$STUBDIR/db_exists" ] && echo 1 || echo "" ; exit 0 ;;
  *"FROM information_schema.tables"*) [ -f "$STUBDIR/zero_tables" ] && echo 0 || echo 3 ; exit 0 ;;
  *"ALTER DATABASE"*) exit 0 ;;
  *) exit 0 ;;
esac
STUB
cat > "$TMP/bin/createdb" <<'STUB'
#!/bin/sh
[ -f "$STUBDIR/createdb_fails" ] && exit 1
exit 0
STUB
cat > "$TMP/bin/pg_restore" <<'STUB'
#!/bin/sh
case "$*" in *"--list"*) [ -f "$STUBDIR/bad_dump" ] && exit 1; exit 0 ;; esac
[ -f "$STUBDIR/restore_fails" ] && exit 1
exit 0
STUB
chmod +x "$TMP/bin"/*
export STUBDIR="$TMP"
export PATH="$TMP/bin:$PATH"
export PGHOST=stub PGUSER=stub

# A minimal valid-looking dump file (the stub decides whether it reads).
DUMP="$TMP/kernel.dump"; printf 'x' > "$DUMP"

run() { bash "$SCRIPT" "$@" > "$TMP/out" 2>&1; echo $?; }
reset() { rm -f "$TMP"/db_exists "$TMP"/createdb_fails "$TMP"/restore_fails "$TMP"/zero_tables "$TMP"/bad_dump; }

# --- A. the target already exists -------------------------------------------
reset; touch "$TMP/db_exists"
check "A: an existing target is refused" 1 "$(run "$DUMP" "" "existing_db")"
contains "A: and the refusal says the target must be new" "already exists.*must be new" "$TMP/out"
# THE GUARD LIVES INSIDE PREPARE_TARGET, so that stage's banner IS printed - the
# refusal is the first thing in it. Asserting "never reached PREPARE_TARGET" was my
# own mistake and the test caught it. What matters is that no database was created
# and no restore ran.
check "A: no database was created" 0 "$(grep -c 'created database' "$TMP/out")"
check "A: pg_restore never ran" 0 "$(grep -c 'pg_restore did not complete\|restore-database:' "$TMP/out")"
# Positive control, so the two assertions above are not vacuous: a normal run prints
# both of the strings they forbid.
reset
bash "$SCRIPT" "$DUMP" "" "stage_control" > "$TMP/ctl.out" 2>&1
check "A: control - a normal run DOES print both" 2 \
  "$(( $(grep -c 'created database' "$TMP/ctl.out") + $(grep -c 'restore-database:' "$TMP/ctl.out") ))"

# --- B. the probe runs at all -----------------------------------------------
# Without the guard the script proceeded; this pins that the guard is on the path.
reset
check "B: with no existing target the restore proceeds" 0 "$(run "$DUMP" "" "fresh_db")"
contains "B: and it reaches ACCEPTED" "restore: ACCEPTED" "$TMP/out"

# --- C. createdb fails ------------------------------------------------------
reset; touch "$TMP/createdb_fails"
check "C: a failed create stops the restore" 1 "$(run "$DUMP" "" "cannot_create")"
contains "C: and the stage is PREPARE_TARGET" "\[PREPARE_TARGET\]" "$TMP/out"

# --- D. corrupt dump --------------------------------------------------------
reset; touch "$TMP/bad_dump"
check "D: an unreadable dump is refused" 1 "$(run "$DUMP" "" "bad_dump_db")"
contains "D: at VALIDATE, before any database is created" "\[VALIDATE\]" "$TMP/out"

# --- E. package archive with a path escape ----------------------------------
reset
python3 - "$TMP/evil.tgz" <<'PY'
import io, sys, tarfile
with tarfile.open(sys.argv[1], 'w:gz') as t:
    i = tarfile.TarInfo('../../escape.txt'); b = b'x'; i.size = len(b)
    t.addfile(i, io.BytesIO(b))
PY
check "E: an archive with a '..' entry is refused" 1 "$(run "$DUMP" "$TMP/evil.tgz" "evil_pkg")"
contains "E: and the reason names the path" "absolute path or a '\.\.' entry" "$TMP/out"

# --- F. package archive too large -------------------------------------------
reset
python3 - "$TMP/ok.tgz" <<'PY'
import io, sys, tarfile
with tarfile.open(sys.argv[1], 'w:gz') as t:
    i = tarfile.TarInfo('packages/x'); b = b'x'; i.size = len(b)
    t.addfile(i, io.BytesIO(b))
PY
OPSWEAVE_RESTORE_MAX_BYTES=10
check "F: an oversized archive is refused" 1 "$(OPSWEAVE_RESTORE_MAX_BYTES=10 bash "$SCRIPT" "$DUMP" "$TMP/ok.tgz" "big_pkg" >"$TMP/out" 2>&1; echo $?)"
contains "F: and the size and the limit are both named" "over the 10 limit" "$TMP/out"

# --- G. data directory already holds another task's data --------------------
reset
mkdir -p "$TMP/otherdata"; printf 'someone else' > "$TMP/otherdata/file"
check "G: a non-empty data directory is refused" 1 \
  "$(OPSWEAVE_RESTORE_DATA_DIR="$TMP/otherdata" bash "$SCRIPT" "$DUMP" "$TMP/ok.tgz" "data_busy" >"$TMP/out" 2>&1; echo $?)"
contains "G: at RESTORE_ARTIFACTS, not before" "\[RESTORE_ARTIFACTS\]" "$TMP/out"

# --- H. the restore itself fails --------------------------------------------
reset; touch "$TMP/restore_fails"
check "H: a failed pg_restore stops the restore" 1 "$(run "$DUMP" "" "restore_fails_db")"
contains "H: and the stage is RESTORE_DATABASE" "\[RESTORE_DATABASE\]" "$TMP/out"
contains "H: the target is marked INCOMPLETE rather than deleted" "INCOMPLETE" "$TMP/out"

# --- I. an empty restored database is not a success -------------------------
reset; touch "$TMP/zero_tables"
check "I: zero tables is a failure, not a pass" 1 "$(run "$DUMP" "" "empty_db")"
contains "I: and the verify stage says so" "no tables" "$TMP/out"

# --- J. the counterfactual that matters -------------------------------------
# Re-add `|| true` to createdb and the existing-target guard stops working. This
# asserts the guard is what refuses, not something else that happens to run first.
reset; touch "$TMP/db_exists"
cp "$SCRIPT" "$TMP/restore-mutated.sh"
python3 - "$TMP/restore-mutated.sh" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1]); s = p.read_text()
s = s.replace('''if psql -X -q -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$TARGET'" 2>/dev/null | grep -q 1; then
  die "database '$TARGET' already exists. A restore target must be new: choose another name, or drop it deliberately first. This script will not overwrite it."
fi''', '# guard removed by the counterfactual')
s = s.replace('createdb "$TARGET" || die "could not create database \'$TARGET\'"', 'createdb "$TARGET" 2>/dev/null || true')
p.write_text(s)
PY
chmod +x "$TMP/restore-mutated.sh"
bash "$TMP/restore-mutated.sh" "$DUMP" "" "existing_db" > "$TMP/mutated.out" 2>&1; rc=$?
check "J: with the guard removed the restore PROCEEDS (proving the guard is what stops it)" 0 "$rc"

printf 'restore-safety selftest: %d failure(s)\n' "$fails"
if [ "$fails" -gt 0 ]; then exit 1; fi
exit 0
