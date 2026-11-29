#!/usr/bin/env bash
# TASK-34: the Maven dependency set is a RECORDED FACT, not something reconstructed
# from whatever happens to be in a cache.
#
# WHY THIS EXISTS ON TOP OF TASK-33
#
# TASK-33 runs `mvn -o` after the online build, which proves the WARM path: every
# artifact this build needs is already in `~/.m2`. It says nothing about a machine
# that starts cold, and a cold cache is exactly the case where "the build needs
# Central" matters - an air-gapped runner, a registry outage, a cache eviction.
#
# This does not make a cold build work. It pins WHAT the dependency set is, so that:
#
#   1. a POM change that adds or drops a dependency is VISIBLE in review as a change
#      to a committed file, rather than appearing as an unrelated cache miss;
#   2. there is a list to prefetch from, so a cold machine has something to warm
#      from that is not "run the build and hope";
#   3. the claim "this is the dependency set" is checkable without a network, which
#      is what makes it usable as a TASK-34 input.
#
# WHAT IT DOES NOT CLAIM
#
# It does not prove an offline cold build. It proves the set is what the project
# says it is. Those are different claims and `docs/ci/phase10b-task-34-*.md` keeps
# them separate.
set -euo pipefail

WRITE=0
ARGS=()
for a in "$@"; do
  case "$a" in
    --write) WRITE=1 ;;
    *) ARGS+=("$a") ;;
  esac
done
set -- "${ARGS[@]+"${ARGS[@]}"}"
POM="${1:-plugins/hello-java/pom.xml}"
MANIFEST="${2:-tests/ci/fixtures/hello-java-runtime-deps.txt}"
ACTUAL="$(mktemp)"
trap 'rm -f "$ACTUAL"' EXIT

# Resolving requires the POM and a repository - it is not an offline operation. That
# is fine: this step runs where the online build already ran, and the question is
# "does the recorded set match the resolved one", not "can it resolve".
if ! mvn -B -q -f "$POM" dependency:list -DincludeScope=runtime \
       -DoutputFile="$ACTUAL" -DappendOutput=false >/dev/null 2>&1; then
  printf '::error::could not resolve the dependency set for %s\n' "$POM"
  exit 1
fi

# A MAVEN COORDINATE, not "a line starting with a letter". The first version used
# `^[a-zA-Z]`, which let Maven's own header ("The following files have been
# resolved:") into the manifest - so the file recorded 35 lines when 34 were
# dependencies, and a change to the header would have read as a dependency change.
sed -e 's/ -- .*//' -e 's/^ *//' "$ACTUAL" \
  | grep -E '^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+:(jar|pom|war|ear|zip):' \
  | sort > "$ACTUAL.sorted"

if [ "$WRITE" = "1" ]; then
  cp "$ACTUAL.sorted" "$MANIFEST"
  printf 'wrote %s entries to %s\n' "$(wc -l < "$MANIFEST" | tr -d ' ')" "$MANIFEST"
  exit 0
fi

if ! diff -u "$MANIFEST" "$ACTUAL.sorted" > /tmp/deps-diff.txt 2>&1; then
  printf '::error::the dependency manifest is stale; a POM change alters the resolved set\n'
  printf '%s\n' "--- recorded ($MANIFEST) vs resolved ---"
  head -40 /tmp/deps-diff.txt
  printf '\nRegenerate with: bash %s --write\n' "$0"
  exit 1
fi

printf 'dependency manifest matches: %s entries\n' "$(wc -l < "$MANIFEST" | tr -d ' ')"
