#!/usr/bin/env bash
# TASK-33: after the online build has warmed `~/.m2`, prove the dependency set can
# be resolved with no network at all.
#
# WHY THIS IS A SEPARATE STEP AND NOT A FLAG ON THE EXISTING BUILD
#
# The existing build runs `mvn -B -U`. `-U` is load-bearing and is not a mistake:
# `scripts/build-plugins.sh:357-366` records the measurement that put it there - a
# retry after a 429 failed immediately with "resolution is not reattempted until the
# update interval of central has elapsed", so Maven had memoised the failure and the
# retry never issued a request. A loop that repeats a memoised command is not a retry.
#
# So the build must keep forcing updates, and that means it CANNOT also prove the
# offline path. Two properties, one command: the flag that makes retries work is the
# flag that requires the network. Splitting them is the only way to have both.
#
# WHAT `-o` PROVES, AND WHAT IT DOES NOT
#
# It proves the warm path: every artifact this build needs is already in the local
# repository, so a Central outage cannot stall it. That is the failure this phase has
# paid for four times (see docs/ci/phase10a-dependency-reliability.md).
#
# It does NOT prove an air-gapped build from a clean machine. A cold cache still
# resolves from Central; that is what the online build above is for. The brief is
# explicit that a network-warmed test is not an offline proof - this is the opposite
# direction, a proof the warm path is real, and the distinction is in the document.
#
# FAIL CLOSED. If `-o` fails, the cache is incomplete and the next Central 429 can
# still take this job down. The step exits non-zero naming the missing artifact. A
# step that warned and continued would restore exactly the unmeasured state TASK-32
# just removed.
set -euo pipefail

POM="${1:-plugins/hello-java/pom.xml}"
LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT

# THE SAME RESILIENCE FLAGS ARE DELIBERATELY ABSENT. `-o` makes them unreachable:
# there is no connection to time out or retry. Passing them would suggest they still
# do something.
if mvn -B -o -f "$POM" -DskipTests package >"$LOG" 2>&1; then
  total="$(sed -n 's/^\[INFO\] Total time: *//p' "$LOG" | tail -1)"
  printf 'offline build succeeded (maven %s); the warm path is proven\n' "${total:-?}"
  exit 0
fi

printf '::error::the dependency set is NOT fully cached; an offline build failed\n'
# Name what is missing rather than dumping the whole log. Maven's own message for a
# missing artifact is the sentence an operator needs.
grep -E "Cannot access|Could not resolve|was not found in|non-resolvable" "$LOG" | head -5 || true
tail -20 "$LOG"
exit 1
