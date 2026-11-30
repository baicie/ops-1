#!/usr/bin/env bash
# TASK-41A follow-up: a network Maven step must have a deadline.
#
# THE DEFECT THIS PINS
#
# Measured 2026-11-30 on run 46358810761. The job `legacy-regression` has a 45-minute
# limit and this step - `mvn dependency:list`, the one step in the job that must reach
# the network - sat on it for over 50 minutes when Maven Central rate-limited us. The
# job would have been killed as a TIMEOUT, which:
#
#   * names no cause, so the next reader blames the change under test;
#   * discards the E2E step queued behind it, so a hang in step 15 also hides whether
#     the product still works.
#
# A bounded wait turns that into a fast, named failure.
#
# WHAT IS TESTED, AND WHAT IS NOT
#
# These cases drive the SCRIPT with a stub `timeout` and a stub `mvn`. They prove the
# script passes its work through a deadline and reports a labelled failure. They do NOT
# prove a real Maven download was cancelled - that needs a real network stall, which is
# not reproducible on demand. The distinction is the point of TASK-33's pattern and is
# kept here rather than blurred.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fails=0
check() { local l="$1" w="$2" g="$3"; if [ "$w" = "$g" ]; then printf 'ok   %s\n' "$l"; else printf 'FAIL %s: want %s got %s\n' "$l" "$w" "$g"; fails=$((fails+1)); fi; }
contains() { if grep -qE "$2" "$3" 2>/dev/null; then printf 'ok   %s\n' "$1"; else printf 'FAIL %s\n' "$1"; fails=$((fails+1)); fi; }

mkdir -p "$TMP/bin"

# A `timeout` that records its argument and then runs the command, so the deadline
# value reaches the assertion without waiting for it.
cat > "$TMP/bin/timeout" <<'STUB'
#!/bin/sh
printf '%s\n' "$1" > "$STUB_TIMEOUT_ARG"
shift
exec "$@"
STUB
# A `timeout` that simulates expiry: exit 124 without running the command.
cat > "$TMP/bin/timeout-expire" <<'STUB'
#!/bin/sh
printf '%s\n' "$1" > "$STUB_TIMEOUT_ARG"
exit 124
STUB
# `mvn` that records it ran and returns the scripted status.
cat > "$TMP/bin/mvn" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$STUB_MVN_CALLS"
exit "${STUB_MVN_RC:-1}"
STUB
chmod +x "$TMP/bin"/*
export STUB_TIMEOUT_ARG="$TMP/timeout.arg"
export STUB_MVN_CALLS="$TMP/mvn.calls"

# --- A. verify-dependency-manifest passes its mvn through a deadline ------------
rm -f "$STUB_TIMEOUT_ARG" "$STUB_MVN_CALLS"
PATH="$TMP/bin:$PATH" OPSWEAVE_MAVEN_TIMEOUT=123 \
  bash "$ROOT/scripts/ci/verify-dependency-manifest.sh" > "$TMP/a.out" 2>&1
check "A: the manifest check refuses when mvn fails" 1 "$?"
check "A: it passed a deadline to timeout" 123 "$(cat "$STUB_TIMEOUT_ARG" 2>/dev/null)"
contains "A: the mvn call is the one under the deadline" 'dependency:list' "$STUB_MVN_CALLS"

# --- B. an expired deadline surfaces as a failure that names the step ----------
# The mvn stub exits 1, so this case is about the MESSAGE, not the status: it must
# mention the deadline so a reader knows a hang was possible.
contains "B: the failure names the deadline" 'exceeded [0-9]+s|exceeded 123s' "$TMP/a.out"

# --- C. the default deadline is finite when the environment does not set one ---
rm -f "$STUB_TIMEOUT_ARG"
PATH="$TMP/bin:$PATH" bash "$ROOT/scripts/ci/verify-dependency-manifest.sh" > /dev/null 2>&1
arg="$(cat "$STUB_TIMEOUT_ARG" 2>/dev/null || echo missing)"
case "$arg" in
  ''|missing) printf 'FAIL C: no deadline was passed at all\n'; fails=$((fails+1)) ;;
  *) if [ "$arg" -gt 0 ] 2>/dev/null; then printf 'ok   C: a positive default deadline is used (%s)\n' "$arg"
     else printf 'FAIL C: deadline was not a positive number: %s\n' "$arg"; fails=$((fails+1)); fi ;;
esac
# A finite default, not an hour-long one: this has to fit inside the job's own limit.
if [ "$arg" -le 1800 ] 2>/dev/null; then printf 'ok   C: and it fits inside a 45-minute job\n'; else printf 'FAIL C: default deadline %s is larger than half the job limit\n' "$arg"; fails=$((fails+1)); fi

# --- D. THE COUNTERFACTUAL ---------------------------------------------------
# Remove the wrapper and the deadline disappears: `mvn` is invoked directly, so a
# stalling network hangs the step for as long as the job allows. This is what the fix
# is for, asserted rather than asserted-about.
# The mutation is done in python, not sed: BSD sed does not expand `\n` in a
# replacement, and the first version of this test produced a mangled `elif` line. The
# script then died with a SYNTAX ERROR, `timeout` was never invoked, and the assertion
# passed anyway - a zero-assertion pass, which is the failure mode this suite exists to
# catch. The syntax check below makes that impossible to repeat.
mut="$TMP/manifest-no-timeout.sh"
python3 - "$ROOT/scripts/ci/verify-dependency-manifest.sh" "$mut" <<'PYMUT'
import pathlib, sys
src = pathlib.Path(sys.argv[1]).read_text()
old = '  if command -v timeout >/dev/null 2>&1; then\n    timeout "$MAVEN_TIMEOUT" mvn "$@"'
new = '  if false; then\n    timeout "$MAVEN_TIMEOUT" mvn "$@"'
if old not in src:
    sys.exit("the run_mvn deadline branch was not found - did the script change?")
pathlib.Path(sys.argv[2]).write_text(src.replace(old, new, 1))
PYMUT
if bash -n "$mut" 2>/dev/null; then
  printf 'ok   D: the mutated script is syntactically valid\n'
else
  printf 'FAIL D: the mutation produced a syntax error, so this case proves nothing\n'
  fails=$((fails+1))
fi
rm -f "$STUB_TIMEOUT_ARG" "$STUB_MVN_CALLS"
PATH="$TMP/bin:$PATH" bash "$mut" > "$TMP/d.out" 2>&1 || true
check "D: with the deadline bypassed, timeout is never invoked" "" "$(cat "$STUB_TIMEOUT_ARG" 2>/dev/null)"
# And it must have RUN, not crashed before reaching the wrapper.
contains "D: and the script still reached mvn" 'dependency:list' "$STUB_MVN_CALLS"

# And with it intact, the same run DOES invoke timeout - the control that keeps D
# from passing because the script failed for some unrelated reason.
rm -f "$STUB_TIMEOUT_ARG"
PATH="$TMP/bin:$PATH" OPSWEAVE_MAVEN_TIMEOUT=77 \
  bash "$ROOT/scripts/ci/verify-dependency-manifest.sh" > /dev/null 2>&1 || true
check "D: control - with the guard intact timeout IS invoked" 77 "$(cat "$STUB_TIMEOUT_ARG" 2>/dev/null)"

# --- E. the offline-first online path carries a deadline too ------------------
# It already had Aether per-request timeouts, which a wagon stalling BETWEEN requests
# does not trip. This pins the process-level one.
rm -f "$STUB_TIMEOUT_ARG"
# TASK-43B made the online fallback CONDITIONAL: the offline failure is classified
# first, and only DEPENDENCY_MISSING falls back. A stub that just exits 1 is UNKNOWN,
# which deliberately does not retry - so this stub must say what a cold repository
# actually says, or there is no online attempt to put a deadline around.
# The reason goes to STDOUT, which the script captures into its offline log; the call
# trace goes to STUB_MVN_CALLS. Writing the reason into the trace file put it nowhere
# the classifier could see it, and an empty log is correctly UNKNOWN - so there was no
# fallback to time. The same trap is recorded in TASK-43B's own harness.
cat > "$TMP/bin/mvn" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$STUB_MVN_CALLS"
# `-o` is the FIRST argument when no repo override is passed, so the pattern must
# allow the start of the string. Matching only " -o " made the offline attempt look
# like the online one and the assertion measured nothing.
case "$*" in
  "-o "*|*" -o "*)
    echo "[ERROR] Cannot access central (https://repo.maven.apache.org/maven2)"
    echo "[ERROR] Could not resolve dependencies for project dev.opsweave:hello-java"
    exit 1 ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$TMP/bin/mvn"
PATH="$TMP/bin:$PATH" MAVEN_REPO_LOCAL="$TMP/repo" \
  bash "$ROOT/scripts/ci/maven-build-offline-first.sh" > "$TMP/e.out" 2>&1 || true
if grep -q ' -U ' "$STUB_MVN_CALLS" 2>/dev/null; then
  printf 'ok   E: the online attempt ran\n'
else
  printf 'FAIL E: the online attempt did not run\n'; fails=$((fails+1))
fi
check "E: the online attempt is wrapped in a deadline" 1 \
  "$(grep -c . "$STUB_TIMEOUT_ARG" 2>/dev/null || echo 0)"

printf 'maven-deadline selftest: %d failure(s)\n' "$fails"
if [ "$fails" -gt 0 ]; then exit 1; fi
exit 0
