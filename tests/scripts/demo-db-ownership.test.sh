#!/usr/bin/env bash
# TASK-41A counterfactuals for `demo_claim_or_create_db`.
#
# THE DEFECT
#
# `scripts/demo_up.sh` reset the demo database with:
#
#     dropdb --if-exists --force "$DB" 2>/dev/null || true
#     createdb "$DB"
#
# `--force` disconnects every client first, and `|| true` swallowed every failure. The
# database name comes from `OPSWEAVE_DB`, so on a shared host this dropped whatever was
# there. On a CI runner it is correct - the job owns the database and the runner is
# disposable - and that is exactly why the defect was invisible: the only place it ran
# was the place where it was right.
#
# STUBS, NOT A DATABASE. psql/createdb are replaced by a script that answers from a tiny
# state directory, so the suite runs with no server. What is pinned here is the SCRIPT's
# decision - drop, create, or refuse - which does not need one.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fails=0
check() { local l="$1" w="$2" g="$3"; if [ "$w" = "$g" ]; then printf 'ok   %s\n' "$l"; else printf 'FAIL %s: want %s got %s\n' "$l" "$w" "$g"; fails=$((fails+1)); fi; }
mkdir -p "$TMP/bin" "$TMP/db"

# State files the stubs read and write:
#   $STUB_STATE/db/<name>/exists     the database is present
#   $STUB_STATE/db/<name>/comment    its COMMENT ON DATABASE value
#   $STUB_STATE/calls                every psql/createdb/dropdb invocation
cat > "$TMP/bin/psql" <<'STUB'
#!/bin/sh
printf 'psql %s\n' "$*" >> "$STUB_STATE/calls"
# ORDER MATTERS: the shobj_description query ALSO contains "datname = '...'", so it
# must be tested first. With the order reversed the existence probe answered the
# comment query and every marker looked like "1".
case "$*" in
  *"shobj_description"*)
    name=$(printf '%s' "$*" | sed -n "s/.*datname = '\([^']*\)'.*/\1/p")
    [ -f "$STUB_STATE/db/$name/comment" ] && cat "$STUB_STATE/db/$name/comment"
    exit 0 ;;
  *"FROM pg_database WHERE datname"*)
    name=$(printf '%s' "$*" | sed -n "s/.*datname = '\([^']*\)'.*/\1/p")
    [ -f "$STUB_STATE/db/$name/exists" ] && echo 1 || echo ""
    exit 0 ;;
  *"COMMENT ON DATABASE"*)
    name=$(printf '%s' "$*" | sed -n 's/.*COMMENT ON DATABASE "\([^"]*\)".*/\1/p')
    mkdir -p "$STUB_STATE/db/$name"
    printf '%s' "$*" | sed -n "s/.* IS '\(.*\)'.*/\1/p" > "$STUB_STATE/db/$name/comment"
    exit 0 ;;
  *) exit 0 ;;
esac
STUB
cat > "$TMP/bin/createdb" <<'STUB'
#!/bin/sh
printf 'createdb %s\n' "$*" >> "$STUB_STATE/calls"
mkdir -p "$STUB_STATE/db/$1"
: > "$STUB_STATE/db/$1/exists"
exit 0
STUB
cat > "$TMP/bin/dropdb" <<'STUB'
#!/bin/sh
printf 'dropdb %s\n' "$*" >> "$STUB_STATE/calls"
exit 0
STUB
chmod +x "$TMP/bin"/*
export PATH="$TMP/bin:$PATH"
export STUB_STATE="$TMP"
export PGHOST=stub PGUSER=stub

# Load only the helper, with ROOT set the way every caller sets it.
probe() {
  ( set +e
    ROOT="$ROOT"
    . "$ROOT/scripts/demo_common.sh" >/dev/null 2>&1
    demo_claim_or_create_db "$1" > "$TMP/probe.out" 2>&1
    echo $? )
}
reset_state() { rm -rf "$TMP/db" "$TMP/calls"; mkdir -p "$TMP/db"; }

# --- A. a database this checkout created is reusable -------------------------
reset_state; mkdir -p "$TMP/db/opsweave"
: > "$TMP/db/opsweave/exists"
printf 'OpsWeave demo database, created by %s' "$ROOT" > "$TMP/db/opsweave/comment"
check "A: a database carrying this checkout's marker is accepted" 0 "$(probe opsweave)"

# --- B. a database with no marker is refused --------------------------------
# This is the case that used to be destroyed.
reset_state; mkdir -p "$TMP/db/opsweave"
: > "$TMP/db/opsweave/exists"
check "B: a database with no marker is refused" 1 "$(probe opsweave)"
grep -q "does not carry this checkout's marker" "$TMP/probe.out" \
  && printf 'ok   B: and the refusal names the reason\n' \
  || { printf 'FAIL B: refusal did not name the reason\n'; fails=$((fails+1)); }

# --- C. a database marked by a DIFFERENT checkout is refused ----------------
reset_state; mkdir -p "$TMP/db/opsweave"
: > "$TMP/db/opsweave/exists"
printf 'OpsWeave demo database, created by /somewhere/else' > "$TMP/db/opsweave/comment"
check "C: another checkout's database is refused" 1 "$(probe opsweave)"

# --- D. a missing database is created AND marked ----------------------------
reset_state
check "D: a missing database is created" 0 "$(probe opsweave)"
check "D: createdb ran exactly once" 1 "$(grep -c '^createdb ' "$TMP/calls")"
check "D: the new database carries a marker" 1 "$(grep -c 'COMMENT ON DATABASE' "$TMP/calls")"
# A second probe must now accept it, which is what proves the marker round-trips
# through the stub the same way it would through a real server.
check "D: the marker it wrote is the marker it accepts" 0 "$(probe opsweave)"

# --- E. nothing in this helper ever drops a database ------------------------
reset_state; mkdir -p "$TMP/db/opsweave"
: > "$TMP/db/opsweave/exists"
probe opsweave >/dev/null
probe fresh_db >/dev/null
# `grep -c` prints 0 AND exits 1 when there is no match, so `|| echo 0` appends a
# second line. Count with awk instead of teaching the assertion about exit codes.
check "E: dropdb was never invoked" 0 "$(awk '/^dropdb /{n++} END{print n+0}' "$TMP/calls" 2>/dev/null)"

# --- F. THE COUNTERFACTUAL --------------------------------------------------
# Re-add the old `dropdb --force … || true; createdb` and case B must stop refusing:
# the foreign database is dropped and a fresh one created in its place. This asserts
# the marker check is what protects it, not something incidental.
mut="$TMP/demo_common_mutated.sh"
sed 's|^demo_claim_or_create_db() {|demo_claim_or_create_db() {\n  dropdb --if-exists --force "$1" 2>/dev/null; createdb "$1"; return 0\n}\ndemo_claim_or_create_db_unused() {|' \
  "$ROOT/scripts/demo_common.sh" > "$mut"
reset_state; mkdir -p "$TMP/db/opsweave"
: > "$TMP/db/opsweave/exists"
( set +e
  ROOT="$ROOT"
  . "$mut" >/dev/null 2>&1
  demo_claim_or_create_db opsweave > "$TMP/mut.out" 2>&1
  echo $? ) > "$TMP/mut.rc"
check "F: with the old drop-then-create the foreign database is NOT refused" 0 "$(cat "$TMP/mut.rc")"
check "F: and dropdb DID run (the destructive path is real)" 1 "$(awk '/^dropdb /{n++} END{print n+0}' "$TMP/calls" 2>/dev/null)"

printf 'demo-db-ownership selftest: %d failure(s)\n' "$fails"
if [ "$fails" -gt 0 ]; then exit 1; fi
exit 0
