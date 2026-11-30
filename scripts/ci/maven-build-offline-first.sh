#!/usr/bin/env bash
# TASK-54: try the offline build first, and go online only when the repository is
# actually incomplete.
#
# THE PROBLEM WITH THE PREVIOUS SHAPE
#
# `scripts/build-plugins.sh` runs `mvn -B -U ... package`, and the offline check
# (`verify-offline-maven.sh`) ran AFTER it. So the sequence proved "the repository
# is warm" without ever using that fact: every production build still contacted
# Central, and every production build could therefore still fail on a 429.
#
# WHY `-U` CANNOT SIMPLY BE DROPPED
#
# `-U` is load-bearing for the RETRY, and that is measured, not assumed. Run
# 45001045124: attempt 1 failed with a 429; the retry ran 16 s later and failed
# immediately with
#
#   was not found in ... during a previous attempt. This failure was cached in the
#   local repository and resolution is not reattempted until the update interval of
#   central has elapsed or updates are forced
#
# Maven had memoised the FAILURE. A retry without `-U` is not a retry. So the online
# path must keep it.
#
# THE ORDER THIS IMPLEMENTS
#
#   1. offline build  - no network at all; succeeds when the closure is present
#   2. if it failed   - the online build, unchanged: `-U`, the resilience flags and
#                       the retry wrapper, because that is the path for a cold or
#                       partial repository and its behaviour must not regress
#   3. if that failed - fail, with the OFFLINE failure named first, so a reader can
#                       tell "the cache was incomplete" from "Central is down"
#
# WHAT IT DOES NOT DO
#
# It does not retry the offline build. An offline build that fails is not a transient
# failure; the repository is missing something. Retrying it would only spend time.
set -uo pipefail

POM="${POM:-plugins/hello-java/pom.xml}"
REPO_ARGS=()
[ -n "${MAVEN_REPO_LOCAL:-}" ] && REPO_ARGS=(-Dmaven.repo.local="$MAVEN_REPO_LOCAL")
BUILD_ARGS=(-B -f "$POM" -DskipTests package)

# --- 1. offline ---------------------------------------------------------------
OFFLINE_LOG="$(mktemp)"
trap 'rm -f "$OFFLINE_LOG"' EXIT

if mvn -o "${REPO_ARGS[@]+"${REPO_ARGS[@]}"}" "${BUILD_ARGS[@]}" >"$OFFLINE_LOG" 2>&1; then
  printf 'maven: built offline; the local repository was complete\n'
  exit 0
fi

# TASK-43B: NOT EVERY OFFLINE FAILURE IS A MISSING DEPENDENCY.
#
# The previous version fell back to the online path on ANY failure. Measured with a
# deliberate compile error (`class Broken { this is not java }` appended to a source
# file): the offline build failed with MojoFailureException, the script fell back,
# the online build failed the same way - and the script exited 0. A compile error
# was reported as a successful build.
#
# Worse, on a real network the online fallback re-downloads and re-compiles before
# failing, so a product defect costs a full online build every time.
#
# The classification is deliberately SMALL. It does not try to recognise every Maven
# message; it recognises the one family the fallback can actually fix -
# dependency resolution - and treats everything else as a failure to report.
#
#   DEPENDENCY_MISSING     a dependency cannot be resolved from the local repo
#   PRODUCT_BUILD_FAILURE  compilation or a plugin failed; a network cannot help
#   TOOLCHAIN_FAILURE      mvn/java itself is unusable
#   UNKNOWN                everything else - reported, NOT retried online
CLASS="UNKNOWN"
EVIDENCE=""
if grep -qE 'COMPILATION ERROR|Compilation failure|MojoFailureException|MojoExecutionException' "$OFFLINE_LOG"; then
  CLASS="PRODUCT_BUILD_FAILURE"
  EVIDENCE="$(grep -E 'COMPILATION ERROR|Compilation failure|\[ERROR\].*\.java' "$OFFLINE_LOG" | head -3)"
elif grep -qE 'command not found|No such file or directory.*mvn|JAVA_HOME' "$OFFLINE_LOG"; then
  CLASS="TOOLCHAIN_FAILURE"
  EVIDENCE="$(grep -E 'command not found|No such file or directory.*mvn|JAVA_HOME' "$OFFLINE_LOG" | head -3)"
elif grep -qE 'Cannot access|Could not resolve|was not found in|non-resolvable|Could not find artifact' "$OFFLINE_LOG"; then
  CLASS="DEPENDENCY_MISSING"
  EVIDENCE="$(grep -E 'Cannot access|Could not resolve|was not found in|non-resolvable|Could not find artifact' "$OFFLINE_LOG" | head -3)"
fi

case "$CLASS" in
  DEPENDENCY_MISSING)
    printf 'maven: offline build could not resolve the dependency set; falling back to the online path\n'
    printf '%s\n' "$EVIDENCE" | sed 's/^/  offline: /'
    ;;
  PRODUCT_BUILD_FAILURE)
    # NO FALLBACK. The network does not compile code. Reporting the real Maven output
    # is the entire value here - a fallback would hide it behind a second, slower
    # failure with the same cause.
    printf '::error::the build failed to compile; this is a product defect, not a cache miss\n'
    printf '%s\n' "$EVIDENCE" | sed 's/^/  maven: /'
    tail -15 "$OFFLINE_LOG"
    exit 1
    ;;
  TOOLCHAIN_FAILURE)
    printf '::error::the Maven toolchain is unusable; refusing to retry online\n'
    printf '%s\n' "$EVIDENCE" | sed 's/^/  maven: /'
    exit 1
    ;;
  *)
    # UNKNOWN IS NOT A CACHE MISS. The brief is explicit: an unclassifiable failure
    # must be reported, not retried, because a retry turns one failure into two and
    # hides the first.
    printf '::error::the offline build failed for a reason this script cannot classify; not retrying online\n'
    tail -20 "$OFFLINE_LOG"
    exit 1
    ;;
esac

# --- 2. online, exactly as before ---------------------------------------------
#
# The resilience flags and `-U` are copied from `build-plugins.sh` deliberately: this
# is the SAME command that has been running, so a cold repository behaves as it
# always has.
MAVEN_RESILIENCE=(
  -Dmaven.wagon.http.retryHandler.count=4
  -Daether.connector.connectTimeout=60000
  -Daether.connector.requestTimeout=180000
)
# A PROCESS-LEVEL DEADLINE, because the Aether timeouts above are per-request and a
# wagon that stalls between requests never trips them. Measured 2026-11-30: run
# 46358810761's sibling step sat for 50+ minutes in precisely this shape. `timeout`
# is GNU coreutils, present on the ubuntu runners; a developer's macOS may not have
# it, and the fallback runs unbounded rather than refusing.
run_online_mvn() {
  if command -v timeout >/dev/null 2>&1; then
    timeout "${OPSWEAVE_MAVEN_TIMEOUT:-900}" "$@"
  else
    "$@"
  fi
}
if run_online_mvn mvn -B -U "${MAVEN_RESILIENCE[@]}" "${REPO_ARGS[@]+"${REPO_ARGS[@]}"}" "${BUILD_ARGS[@]}" >/tmp/mbon.log 2>&1; then
  printf 'maven: built online; run scripts/ci/build-closure.sh to refresh the closure\n'
  exit 0
fi

echo '::error::the Maven build failed both offline and online'
tail -15 /tmp/mbon.log
exit 1
