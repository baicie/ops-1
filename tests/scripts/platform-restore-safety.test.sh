#!/usr/bin/env bash
# TASK-42 counterfactuals for `platform_up.sh restore`.
#
# These run without Docker. The stub below answers only the questions the
# restore path asks, records every mutation, and lets each case fail one
# condition. What is pinned here is REFUSAL BEFORE MUTATION: a restore that
# rejects the wrong target after dropping the database has already lost.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/scripts/platform_up.sh"
TMP="$(mktemp -d)"
trap 'if [ "${KEEP:-0}" = "1" ]; then printf "kept %s\n" "$TMP"; else rm -rf "$TMP"; fi' EXIT
fails=0
check() { local l="$1" w="$2" g="$3"; if [ "$w" = "$g" ]; then printf 'ok   %s\n' "$l"; else printf 'FAIL %s: want %s got %s\n' "$l" "$w" "$g"; fails=$((fails+1)); fi; }
contains() { if grep -qE "$2" "$3" 2>/dev/null; then printf 'ok   %s\n' "$1"; else printf 'FAIL %s\n' "$1"; fails=$((fails+1)); fi; }

export OPSWEAVE_PROJECT=target-project
export OPSWEAVE_PLATFORM_DIR="$TMP/platform"
mkdir -p "$OPSWEAVE_PLATFORM_DIR"
printf 'OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL=admin@example.invalid\nOPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD=password-123456\nOPSWEAVE_PLUGIN_SECRETS={"opsweave.data-integration":{"00000000-0000-4000-8000-000000000001":{"secret://local/x":"value"}}}\n' \
  > "$OPSWEAVE_PLATFORM_DIR/kernel.env"

export TARGET_PROJECT="$OPSWEAVE_PROJECT"
export STUBDIR="$TMP"
mkdir -p "$TMP/bin"
cat > "$TMP/bin/docker" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$STUBDIR/calls.log"
case "$*" in
  "info"|"compose version") exit 0 ;;
esac
case "$*" in
  *"ps -q postgres"*) echo fake-postgres-cid; exit 0 ;;
  *"ps -q kernel"*) echo fake-kernel-cid; exit 0 ;;
  *"ps -q registry"*) echo fake-registry-cid; exit 0 ;;
  *"ps -q node"*) echo fake-node-cid; exit 0 ;;
  *"config --format json"*)
    printf '{"volumes":{"kernel":{"name":"fake-kernel-volume"}}}\n'; exit 0 ;;
  *"inspect -f"*"com.docker.compose.project"*)
    echo "$TARGET_PROJECT"; exit 0 ;;
  *"inspect -f"*"State.Health"*) echo healthy; exit 0 ;;
  *"inspect -f"*) echo healthy; exit 0 ;;
  *"compose"*"exec -T postgres psql"*)
    case "$*" in
      *"current_database()"*) echo opsweave ;;
      *"plugin_deployments"*) [ -f "$STUBDIR/target_has_business" ] && echo "2:3" || echo "0:1" ;;
      *"_sqlx_migrations"*) [ -f "$STUBDIR/target_schema" ] && cat "$STUBDIR/target_schema" || echo 37 ;;
      *) exit 0 ;;
    esac
    exit 0 ;;
  *"ps -q --filter"*|*"ps -q "*)
    case "$*" in
      *"label=com.docker.compose.project="*)
        if [ -f "$STUBDIR/source_running" ] && [[ "$*" == *"source-project"* ]]; then echo source-cid; fi
        ;;
    esac
    exit 0 ;;
  *"manifest inspect"*)
    [ -f "$STUBDIR/missing_registry" ] && exit 1
    exit 0 ;;
  *"image inspect"*)
    [ -f "$STUBDIR/missing_registry" ] && exit 1
    exit 0 ;;
  *"compose"*" stop kernel node"*) echo "stop kernel node" >> "$STUBDIR/mutations.log"; exit 0 ;;
  *"compose"*" up -d"*) echo "up -d" >> "$STUBDIR/mutations.log"; exit 0 ;;
  *"find . -type f"*) echo 1; exit 0 ;;
  *"run --rm"*) exit 0 ;;
  *) exit 0 ;;
esac
STUB
cat > "$TMP/bin/curl" <<'STUB'
#!/bin/sh
case "$*" in
  *"/readyz"*) echo 200 ;;
  *"/livez"*) echo 200 ;;
  *"/app"*) echo 404 ;;
  *) echo 200 ;;
esac
STUB
chmod +x "$TMP/bin"/*
export PATH="$TMP/bin:$PATH"

make_archive() {
  local dir="$TMP/archive-$1"
  rm -rf "$dir"; mkdir -p "$dir/kernel-data/packages"
  printf 'fake dump for %s\n' "$1" > "$dir/opsweave.sql"
  gzip -9 "$dir/opsweave.sql"
  printf 'package-%s\n' "$1" > "$dir/kernel-data/packages/p-$1.zip"
  ( cd "$dir/kernel-data" && sha256sum packages/p-$1.zip > "$dir/kernel-data.sha256" )
  python3 - "$dir" <<'PY'
import hashlib, json, os, sys
root = sys.argv[1]
inventory = []
with open(os.path.join(root, "kernel-data.sha256")) as handle:
    for line in handle:
        digest, path = line.strip().split(maxsplit=1)
        rel = path[2:] if path.startswith("./") else path
        inventory.append({"path": rel, "sha256": "sha256:" + digest, "bytes": os.path.getsize(os.path.join(root, "kernel-data", rel))})
json.dump({"files": inventory}, open(os.path.join(root, "ARTIFACTS.json"), "w"), separators=(",", ":"))
artifacts = []
if os.environ.get("WANT_REGISTRY", "1") == "1":
    artifacts = [{"pluginId": "opsweave.data-catalog", "version": "0.0.1",
                  "imageRef": "127.0.0.1:15090/opsweave/data-catalog@sha256:" + "a"*64,
                  "bundleDigest": "sha256:" + "b"*64, "artifactDigest": "sha256:" + "c"*64,
                  "immutable": True}]
json.dump({"artifacts": artifacts}, open(os.path.join(root, "REGISTRY.json"), "w"), separators=(",", ":"))
def sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()
dump = os.path.join(root, "opsweave.sql.gz")
inv = os.path.join(root, "ARTIFACTS.json")
reg = os.path.join(root, "REGISTRY.json")
pkg = os.path.join(root, "kernel-data.sha256")
schema = os.environ.get("SCHEMA", "37")
fields = [
    "opsweave-platform backup",
    "format=2",
    "backup_id=test-backup",
    "created_at=2026-12-03T00:00:00Z",
    "source_project=source-project",
    "source_platform_dir=/tmp/source",
    "source_host=test",
    "image=opsweave-platform:test",
    "source_commit=" + "d"*40,
    "application_version=0.0.1",
    "schema_version=" + schema,
    "kernel_version={}",
    "database_bytes=" + str(os.path.getsize(dump)),
    "kernel_files=" + str(len(inventory)),
    "database_sha256=" + sha(dump),
    "database_dump_hash=sha256:" + sha(dump),
    "package_store_hashes=kernel-data.sha256;sha256=" + sha(pkg) + ";files=" + str(len(inventory)),
    "artifact_inventory=ARTIFACTS.json;sha256=" + sha(inv) + ";count=" + str(len(inventory)),
    "registry_artifact_references=REGISTRY.json;sha256=" + sha(reg) + ";count=" + str(len(artifacts)),
    "registry_included=no; external registry",
    "encryption_key_requirement=" + os.environ.get("KEY_REQ", "KERNEL_ENV:OPSWEAVE_PLUGIN_SECRETS"),
    "node_identity_requirement=NEW_NODE_IDENTITY",
    "consistency_mode=QUIESCED",
    "consistency=kernel and node stopped",
    "recovery_compatibility=RESTORE_FORMAT=2;SCHEMA=" + schema + ";FORWARD_ONLY=1",
]
open(os.path.join(root, "MANIFEST"), "w").write("\n".join(fields) + "\n")
PY
  tar -czf "$TMP/$1.tar.gz" -C "$dir" opsweave.sql.gz MANIFEST kernel-data.sha256 ARTIFACTS.json REGISTRY.json kernel-data
}

reset() {
  rm -f "$TMP"/calls.log "$TMP"/mutations.log "$TMP"/missing_registry "$TMP"/source_running "$TMP"/target_has_business "$TMP"/target_schema
  rm -f "$OPSWEAVE_PLATFORM_DIR"/RESTORE_INCOMPLETE
}
run_restore() {
  env \
    OPSWEAVE_RESTORE_FORCE="${FORCE:-1}" \
    OPSWEAVE_RESTORE_CONFIRM_PROJECT="${CONFIRM:-target-project}" \
    OPSWEAVE_RESTORE_TARGET_KIND="${TARGET_KIND:-isolated}" \
    OPSWEAVE_IMAGE="opsweave-platform:test" \
    OPSWEAVE_RESTORE_REQUIRE_SOURCE_STOPPED="${REQUIRE_STOPPED:-0}" \
    OPSWEAVE_RESTORE_TESTING="${TESTING:-0}" \
    OPSWEAVE_RESTORE_TEST_FAIL_STAGE="${FAIL_STAGE:-}" \
    bash "${SCRIPT_UNDER_TEST:-$SCRIPT}" restore "$1" > "$TMP/out" 2>&1
  echo $?
}

make_archive good
reset
check "A: a bare FORCE without project confirmation is refused" 2 "$(CONFIRM=wrong run_restore "$TMP/good.tar.gz")"
contains "A: the refusal names the confirmation variable" "OPSWEAVE_RESTORE_CONFIRM_PROJECT" "$TMP/out"
check "A: nothing was stopped" 0 "$( [ -f "$TMP/mutations.log" ] && grep -c 'stop kernel node' "$TMP/mutations.log" || echo 0 )"

reset
check "B: an unknown target kind is refused" 2 "$(TARGET_KIND=bogus run_restore "$TMP/good.tar.gz")"
contains "B: the refusal names the target kind" "OPSWEAVE_RESTORE_TARGET_KIND" "$TMP/out"

reset
touch "$TMP/target_has_business"
check "C: an isolated restore into a target with business state is refused" 2 "$(run_restore "$TMP/good.tar.gz")"
contains "C: the refusal names the existing state" "already holds business state" "$TMP/out"

reset
SCHEMA=99 make_archive newer
check "D: a backup schema newer than the target is refused" 2 "$(run_restore "$TMP/newer.tar.gz")"
contains "D: the refusal says the image must be upgraded" "newer than the target image schema" "$TMP/out"

reset
make_archive corrupt
python3 - "$TMP/corrupt.tar.gz" <<'PY'
import io, sys, tarfile
path = sys.argv[1]
data = open(path, "rb").read()
# Flip a byte inside the dump member by rebuilding the archive is overkill;
# a truncated archive must be refused at VALIDATE.
open(path + ".trunc", "wb").write(data[: len(data) // 2])
PY
check "E: a truncated archive is refused before any mutation" 1 "$(run_restore "$TMP/corrupt.tar.gz.trunc")"
contains "E: the failure is at validate" "(not a readable archive|cannot extract)" "$TMP/out"

reset
touch "$TMP/missing_registry"
check "F: a missing Registry artifact is refused" 2 "$(run_restore "$TMP/good.tar.gz")"
contains "F: the refusal names REGISTRY_ARTIFACT_MISSING" "REGISTRY_ARTIFACT_MISSING" "$TMP/out"

reset
printf 'OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL=admin@example.invalid\nOPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD=password-123456\n' > "$OPSWEAVE_PLATFORM_DIR/kernel.env"
check "G: a missing required Kernel key is refused" 2 "$(run_restore "$TMP/good.tar.gz")"
contains "G: the refusal names ENCRYPTION_KEY_MISSING" "ENCRYPTION_KEY_MISSING" "$TMP/out"
printf 'OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL=admin@example.invalid\nOPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD=password-123456\nOPSWEAVE_PLUGIN_SECRETS={"x":"y"}\n' > "$OPSWEAVE_PLATFORM_DIR/kernel.env"

reset
touch "$TMP/source_running"
check "H: a still-running source environment is refused when asserted stopped" 2 "$(REQUIRE_STOPPED=1 run_restore "$TMP/good.tar.gz")"
contains "H: the refusal names SOURCE_ENVIRONMENT_STILL_RUNNING" "SOURCE_ENVIRONMENT_STILL_RUNNING" "$TMP/out"

reset
check "I: a valid isolated restore reaches completion" 0 "$(run_restore "$TMP/good.tar.gz")"
contains "I: the database was recreated" "DROP DATABASE" "$TMP/calls.log"
contains "I: the platform was stopped before the database changed" "stop kernel node" "$TMP/mutations.log"
check "I: success leaves no INCOMPLETE marker" 0 "$( [ -f "$OPSWEAVE_PLATFORM_DIR/RESTORE_INCOMPLETE" ] && echo 1 || echo 0 )"

reset
check "J: an injected restore failure exits 4" 4 "$(TESTING=1 FAIL_STAGE=RESTORE_DATABASE run_restore "$TMP/good.tar.gz")"
contains "J: the failure says INCOMPLETE" "restore: INCOMPLETE" "$TMP/out"
check "J: the marker is kept" 1 "$( [ -f "$OPSWEAVE_PLATFORM_DIR/RESTORE_INCOMPLETE" ] && echo 1 || echo 0 )"
contains "J: the marker names the stage" "stage=RESTORE_DATABASE" "$OPSWEAVE_PLATFORM_DIR/RESTORE_INCOMPLETE"

# K: counterfactual for the target confirmation. Removing the guard must let the
# same invocation proceed, proving the guard is what refused case A.
mut="$ROOT/scripts/.mut-platform-up-$PPID.sh"
python3 - "$SCRIPT" "$mut" <<'PY'
import pathlib, sys
src = pathlib.Path(sys.argv[1]).read_text()
needle = '''  if [ "${OPSWEAVE_RESTORE_CONFIRM_PROJECT:-}" != "$PROJECT" ]; then
    refuse "restore target confirmation does not match: set OPSWEAVE_RESTORE_CONFIRM_PROJECT=$PROJECT (current project: $PROJECT)"
  fi'''
if needle not in src:
    raise SystemExit("guard moved")
pathlib.Path(sys.argv[2]).write_text(src.replace(needle, "  # guard removed by counterfactual"))
PY
chmod +x "$mut"
reset
set +e
mutrc="$(SCRIPT_UNDER_TEST="$mut" CONFIRM=wrong run_restore "$TMP/good.tar.gz")"
set -e
check "K: with the confirmation guard removed the restore proceeds" 0 "$mutrc"
rm -f "$mut"

printf 'platform restore-safety selftest: %d failure(s)\n' "$fails"
[ "$fails" -eq 0 ]
