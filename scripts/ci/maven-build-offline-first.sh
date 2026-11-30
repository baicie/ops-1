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
if mvn -o "${REPO_ARGS[@]+"${REPO_ARGS[@]}"}" "${BUILD_ARGS[@]}" >/tmp/mboff.log 2>&1; then
  printf 'maven: built offline; the local repository was complete\n'
  exit 0
fi

# The offline failure is reported but does NOT decide the outcome: a partial
# repository is a normal state (a new dependency, an evicted cache), and the online
# path below is the supported way out of it. What must not happen is the online path
# running silently - a green build after an offline miss is exactly the "unmeasured"
# state TASK-32 removed.
printf 'maven: the offline build did not complete; falling back to the online path\n'
if grep -qE 'Cannot access|Could not resolve|was not found in|non-resolvable' /tmp/mboff.log; then
  grep -E 'Cannot access|Could not resolve|was not found in|non-resolvable' /tmp/mboff.log | head -3 | sed 's/^/  offline: /'
fi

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
