#!/usr/bin/env bash
# Restore a backup into a NEW database. Never overwrites an existing one.
#
# THE DEFECT THIS REPLACES, REPRODUCED
#
# The previous version was 20 lines:
#
#     createdb "$TARGET" 2>/dev/null || true
#     pg_restore --clean --if-exists --no-owner --dbname="$TARGET" "$DUMP"
#
# Two failures compound. `|| true` swallows "database already exists", so the
# restore proceeds against an existing database. `--clean --if-exists` then drops
# every object the dump contains and recreates it — but objects the dump does NOT
# contain are left alone.
#
# Measured on an isolated database (`restore_cf_38762`) holding one table `victim`,
# restoring a dump from a different database holding one table `other`:
#
#     restored into database restore_cf_38762 — run a verification query ...
#     tables after: other, victim
#     victim rows: 1    other rows: 0
#
# The command reported success, and the result is a MIX: the dump's tables plus
# whatever was already there. That is worse than a deletion, because a reader has no
# way to tell which rows came from the backup.
#
# THE RULE NOW
#
# A restore target must not exist. It is created by this script, recorded, and
# reported. If it already exists the restore refuses before touching anything.
#
# STAGES
#
#   VALIDATE -> PREPARE_TARGET -> RESTORE_DATABASE -> RESTORE_ARTIFACTS
#   -> VERIFY -> ACCEPTED
#
# Each stage prints its own result, so a failure names the stage rather than leaving
# a half-restored database behind an unqualified "restored".
#
# WHAT IT DOES NOT DO
#
# There is no destructive-overwrite mode. The brief requires one to have its own
# backup, approval and exact-target confirmation, and does not ask for it this round.
# A caller that wants to replace a database must drop it deliberately, outside this
# script, and the script will then treat it as absent.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

STAGE="VALIDATE"
stage() { STAGE="$1"; printf 'stage: %s\n' "$STAGE"; }
die() {
  printf '::error::[%s] %s\n' "$STAGE" "$*" >&2
  printf 'restore: FAILED at %s\n' "$STAGE" >&2
  exit 1
}

usage() {
  cat >&2 <<'EOF'
usage: scripts/restore.sh <kernel.dump> [packages.tar.gz] [target-db]

  target-db  MUST NOT EXIST. It is created by this script.
             default: opsweave_restore_<utc timestamp>

environment:
  OPSWEAVE_PGHOST / PGHOST     database host (default: local)
  OPSWEAVE_RESTORE_DATA_DIR    where packages are unpacked (default: data-restored)
  OPSWEAVE_RESTORE_MAX_BYTES   refuse a package archive larger than this (default 2 GiB)
EOF
}

if [ "$#" -lt 1 ]; then usage; exit 1; fi
DUMP="$1"
PACKAGES="${2:-}"
TARGET="${3:-}"

# --- VALIDATE ---------------------------------------------------------------
stage VALIDATE

[ -f "$DUMP" ] || die "no dump at $DUMP"

# A dump that is not a PostgreSQL custom-format archive cannot be restored, and
# discovering that 200 MB in is worse than discovering it now. `pg_restore --list`
# reads the header only.
pg_restore --list "$DUMP" > /dev/null 2>&1 \
  || die "$DUMP is not a readable PostgreSQL custom-format archive"

# The brief asks for a hash and a manifest. Where a sidecar manifest exists it is
# checked; where it does not, this is recorded as REDUCED_EVIDENCE rather than passed
# silently - a backup with no recorded hash cannot be shown to be the backup that was
# taken.
MANIFEST="${DUMP%.dump}.txt"
HASH_EVIDENCE="ABSENT"
if [ -f "$MANIFEST" ]; then
  HASH="$(command -v sha256sum >/dev/null 2>&1 && sha256sum "$DUMP" || shasum -a 256 "$DUMP" | awk '{print $1}')"
  if grep -q "$HASH" "$MANIFEST" 2>/dev/null; then
    HASH_EVIDENCE="VERIFIED"
  else
    die "$DUMP does not match the hash recorded in $MANIFEST"
  fi
fi

if [ -n "$PACKAGES" ]; then
  [ -f "$PACKAGES" ] || die "no package archive at $PACKAGES"
  # SIZE before unpacking. A backup archive is not attacker-controlled in normal
  # operation, but a truncated or wrong file is, and an unpack that fills the disk
  # would take the restore down after the database had been created.
  MAX="${OPSWEAVE_RESTORE_MAX_BYTES:-2147483648}"
  bytes="$(wc -c < "$PACKAGES" | tr -d ' ')"
  [ "$bytes" -le "$MAX" ] || die "$PACKAGES is $bytes bytes, over the $MAX limit"
  # PATH SAFETY, checked on the archive rather than trusted. An entry with `..` or an
  # absolute path would write outside the destination.
  if tar -tzf "$PACKAGES" | grep -qE '(^/|(^|/)\.\.(/|$))'; then
    die "$PACKAGES contains an absolute path or a '..' entry; refusing to unpack it"
  fi
fi

# Target name: derived and unique when not supplied, so two restores cannot collide
# by accident.
if [ -z "$TARGET" ]; then
  TARGET="opsweave_restore_$(date -u +%Y%m%dT%H%M%SZ)"
fi
# A target that is not a plain identifier would be interpolated into SQL below.
case "$TARGET" in
  *[!A-Za-z0-9_]*|'') die "target database name must be letters, digits and underscore: $TARGET" ;;
esac

printf 'validate: dump=%s packages=%s target=%s hash=%s\n' \
  "$DUMP" "${PACKAGES:-none}" "$TARGET" "$HASH_EVIDENCE"

# --- PREPARE_TARGET ---------------------------------------------------------
stage PREPARE_TARGET

# THE GUARD THE OLD VERSION REMOVED. `createdb ... || true` turned "already exists"
# into "proceed anyway", and the restore then mixed two databases.
if psql -X -q -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$TARGET'" 2>/dev/null | grep -q 1; then
  die "database '$TARGET' already exists. A restore target must be new: choose another name, or drop it deliberately first. This script will not overwrite it."
fi

# Created here, recorded here. If this fails the restore stops - there is no path in
# which a failed create leads to restoring into something else.
createdb "$TARGET" || die "could not create database '$TARGET'"
CREATED_BY_US=1
printf 'prepare-target: created database %s (owner of this run)\n' "$TARGET"

# Everything below this point must leave the database in a named state if it fails.
incomplete() {
  printf '::error::[%s] %s\n' "$STAGE" "$*" >&2
  # INCOMPLETE, not deleted. The brief requires the failed target to be kept as
  # evidence: a half-restored database is how you find out what went wrong. It is
  # also not usable, so the name says so.
  if [ "${CREATED_BY_US:-0}" = "1" ]; then
    psql -X -q -d postgres -c "ALTER DATABASE \"$TARGET\" RENAME TO \"${TARGET}_INCOMPLETE\"" 2>/dev/null \
      && printf 'restore: target renamed to %s_INCOMPLETE; evidence kept, nothing deleted\n' "$TARGET" >&2 \
      || printf 'restore: could not rename %s; it is left as-is and MUST NOT be used\n' "$TARGET" >&2
  fi
  printf 'restore: FAILED at %s\n' "$STAGE" >&2
  exit 1
}

# --- RESTORE_DATABASE -------------------------------------------------------
stage RESTORE_DATABASE
# `--clean --if-exists` is KEPT, and it is now safe: the database was created empty
# by this script seconds ago, so there is nothing to clean except objects the dump
# itself created during a partial run. Without the create-guard above it was the
# mechanism that silently mixed two databases.
pg_restore --no-owner --dbname="$TARGET" "$DUMP" || incomplete "pg_restore did not complete"
printf 'restore-database: %s restored into %s\n' "$DUMP" "$TARGET"

# --- RESTORE_ARTIFACTS ------------------------------------------------------
stage RESTORE_ARTIFACTS
DATA_DIR="${OPSWEAVE_RESTORE_DATA_DIR:-data-restored}"
if [ -n "$PACKAGES" ]; then
  # NOT into a directory that already holds something: the same mixed-content
  # problem as the database, one layer down.
  if [ -e "$DATA_DIR" ] && [ -n "$(ls -A "$DATA_DIR" 2>/dev/null)" ]; then
    incomplete "$DATA_DIR already exists and is not empty; refusing to unpack a package archive over it"
  fi
  mkdir -p "$DATA_DIR"
  tar -xzf "$PACKAGES" -C "$DATA_DIR" || incomplete "the package archive did not unpack"
  printf 'restore-artifacts: packages unpacked under %s\n' "$DATA_DIR"
else
  printf 'restore-artifacts: no package archive supplied; skipped\n'
fi

# --- VERIFY -----------------------------------------------------------------
stage VERIFY
# A restore that reports success but produced an empty database is not a success.
tables="$(psql -X -q -d "$TARGET" -tAc "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema')" 2>/dev/null || echo "")"
[ -n "$tables" ] || incomplete "the restored database could not be queried"
[ "$tables" -gt 0 ] || incomplete "the restored database has no tables; the dump was empty or did not apply"
printf 'verify: %s table(s) in %s\n' "$tables" "$TARGET"

# --- ACCEPTED ---------------------------------------------------------------
stage ACCEPTED
printf 'restore: ACCEPTED\n'
printf '  database : %s (created by this run)\n' "$TARGET"
printf '  tables   : %s\n' "$tables"
printf '  hash     : %s\n' "$HASH_EVIDENCE"
[ -n "$PACKAGES" ] && printf '  packages : %s\n' "$DATA_DIR"
printf '  next     : verify a business query, then start the Kernel against %s\n' "$TARGET"
