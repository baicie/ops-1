#!/usr/bin/env bash
# TASK-43B: an offline failure is classified before it is retried.
#
# THE DEFECT
#
# The previous script fell back to the online path on ANY offline failure. Measured
# with a deliberate compile error: offline failed with MojoFailureException, the
# script fell back, the online build failed the same way - and the script exited 0.
# A compile error was reported as a successful build.
#
# A stub `mvn` decides what each attempt reports, so every class is driven without a
# network or a real Maven.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/scripts/ci/maven-build-offline-first.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fails=0
check() { local l="$1" w="$2" g="$3"; if [ "$w" = "$g" ]; then printf 'ok   %s\n' "$l"; else printf 'FAIL %s: want %s got %s\n' "$l" "$w" "$g"; fails=$((fails+1)); fi; }
contains() { if grep -qE "$2" "$3" 2>/dev/null; then printf 'ok   %s\n' "$1"; else printf 'FAIL %s: %s\n' "$1" "$(head -3 "$3" 2>/dev/null | tr '\n' ' ')"; fails=$((fails+1)); fi; }

mkdir -p "$TMP/bin"
# stub: offline attempt prints $OFFLINE_MSG and exits $OFFLINE_RC;
#       online attempt prints nothing and exits $ONLINE_RC.
cat > "$TMP/bin/mvn" <<'STUB'
#!/bin/sh
# The offline attempt is the one whose FIRST argument is -o. A quoted pattern
# `"-o "*` matches a literal prefix and did not fire here; the glob form does.
case "$*" in
  -o\ *|-o) printf '%s\n' "$OFFLINE_MSG"; printf 'offline\n' >> "$STUBDIR/trace"; exit "${OFFLINE_RC:-1}" ;;
  *)         printf 'online\n' >> "$STUBDIR/trace"; exit "${ONLINE_RC:-0}" ;;
esac
STUB
chmod +x "$TMP/bin/mvn"
export STUBDIR="$TMP"
export PATH="$TMP/bin:$PATH"

# EXPORTED, because the script under test is a separate bash process: a prefix
# assignment like `OFFLINE_MSG=x bash script` reaches the script's own environment
# but NOT the `mvn` it spawns unless the variable is exported. The first version
# relied on the prefix form, so the stub always saw an empty message and every case
# classified as UNKNOWN.
# STDOUT IS THE RESULT. The previous attempts captured the exit code through a file
# and through a second function call; both returned empty because the function's own
# stdout was consumed by the command substitution before the helper ran. Printing the
# code as the function's last statement is the only shape that works.
# DEFAULTS FOR ALL THREE. `set -u` at the top of this file turns an unset
# `ONLINE_RC` into "unbound variable", which aborted `run` before it printed
# anything - the reason every case reported an empty exit code.
: "${OFFLINE_MSG:=}"; : "${OFFLINE_RC:=1}"; : "${ONLINE_RC:=0}"
run() {
  : > "$TMP/trace"
  OFFLINE_MSG="$OFFLINE_MSG" OFFLINE_RC="$OFFLINE_RC" ONLINE_RC="$ONLINE_RC" \
    bash "$SCRIPT" > "$TMP/out" 2>&1
  local rc=$?
  echo "$rc"
}
export OFFLINE_MSG OFFLINE_RC ONLINE_RC
# Count ONLINE invocations only. The first version appended "online" for the offline
# attempt too, so every "did not fall back" assertion saw 1 and failed.
online_ran() { local n; n=$(grep -cx online "$TMP/trace" 2>/dev/null); printf '%s' "${n:-0}"; }

# 1. warm cache -> offline success, online never runs
OFFLINE_MSG="[INFO] BUILD SUCCESS"; OFFLINE_RC=0
check "a warm repository builds offline" 0 "$(run)"
check "and the online path never runs" 0 "$(online_ran)"

# 2. dependency missing -> falls back, online runs and succeeds
OFFLINE_MSG="[FATAL] Non-resolvable parent POM: Cannot access central in offline mode"; OFFLINE_RC=1;  ONLINE_RC=0
check "a missing dependency falls back online" 0 "$(run)"
contains "and the class is named" "could not resolve the dependency set" "$TMP/out"
check "and the online path ran" 1 "$(online_ran)"

# 3. THE ONE THAT MATTERS: a compile error must NOT fall back
OFFLINE_MSG="[ERROR] COMPILATION ERROR : [ERROR] /x/Y.java:[3,5] illegal start"; OFFLINE_RC=1;  ONLINE_RC=0
check "a compile error fails" 1 "$(run)"
contains "and it is named a product defect" "product defect, not a cache miss" "$TMP/out"
check "and the online path did NOT run" 0 "$(online_ran)"

# 4. MojoFailureException alone is also a product failure
OFFLINE_MSG="[ERROR] Failed to execute goal: MojoFailureException"; OFFLINE_RC=1;  ONLINE_RC=0
check "a MojoFailureException fails" 1 "$(run)"
check "and does not fall back" 0 "$(online_ran)"

# 5. toolchain failure -> reported, no retry
OFFLINE_MSG="mvn: command not found"; OFFLINE_RC=127;  ONLINE_RC=0
check "an unusable toolchain fails" 1 "$(run)"
contains "and is named" "toolchain is unusable" "$TMP/out"
check "and does not fall back" 0 "$(online_ran)"

# 6. UNKNOWN -> reported, NOT retried
OFFLINE_MSG="[ERROR] something nobody anticipated"; OFFLINE_RC=1;  ONLINE_RC=0
check "an unclassifiable failure fails" 1 "$(run)"
contains "and says it will not retry" "cannot classify; not retrying" "$TMP/out"
check "and the online path did NOT run" 0 "$(online_ran)"

# 7. both attempts fail -> non-zero, offline reason first
OFFLINE_MSG="[FATAL] Cannot access central"; OFFLINE_RC=1;  ONLINE_RC=1
check "both failing is non-zero" 1 "$(run)"
contains "and the offline reason is printed first" "could not resolve the dependency set" "$TMP/out"

# 8. the online attempt still carries -U (the 429 retry depends on it)
cat > "$TMP/bin/mvn" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$STUBDIR/args"
# The offline attempt must PRINT the reason, not only exit non-zero: the script
# classifies on the message, and a stub that exits silently is UNKNOWN - which by
# design does not fall back. That is the defect this version fixes.
case "$*" in -o\ *|-o) echo "Cannot access central"; exit 1 ;; *) exit 0 ;; esac
STUB
chmod +x "$TMP/bin/mvn"; : > "$TMP/args"
# The classification must reach DEPENDENCY_MISSING for the online attempt to run at
# all. Resetting the three variables here matters: they carry the previous case's
# values otherwise, and one of those cases ends in "do not fall back".
OFFLINE_MSG="Cannot access central"; OFFLINE_RC=1; ONLINE_RC=0
export OFFLINE_MSG OFFLINE_RC ONLINE_RC
bash "$SCRIPT" >/dev/null 2>&1 || true
if grep -q -- '-U' "$TMP/args"; then printf 'ok   the online attempt keeps -U\n'; else printf 'FAIL -U missing\n'; fails=$((fails+1)); fi

printf 'maven-classification selftest: %d failure(s)\n' "$fails"
if [ "$fails" -gt 0 ]; then exit 1; fi
exit 0
