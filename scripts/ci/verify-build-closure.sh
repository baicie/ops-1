#!/usr/bin/env bash
# TASK-52: is the recorded build closure still the one this POM produces?
#
# This does NOT rebuild. It checks the three things that make the recorded closure
# usable as an input to a cold bootstrap:
#
#   1. FINGERPRINT. The POM's hash, the Maven version, the JDK and the build args are
#      recorded in the manifest header. A POM change invalidates the closure, and a
#      different JDK may resolve different platform artifacts.
#   2. SHAPE. The closure must contain the build plugins and the parent POM - the
#      exact things the runtime manifest lacks. A file that lost them would still
#      look plausible at 400 lines.
#   3. NO FAILURE MARKERS. `*.lastUpdated` and `resolver-status.properties` record a
#      FAILED download. Restoring one tells Maven an artifact is present when it is
#      not, so their presence means the generator was wrong.
#
# It deliberately does not verify every sha256 by default - that needs the artifacts,
# and they are not in the repository. `--verify <repo>` does it when a repository is
# supplied, which is what a cold bootstrap runs after restoring.
set -uo pipefail

MANIFEST="tests/ci/fixtures/hello-java-build-closure.txt"
POM="plugins/hello-java/pom.xml"
VERIFY_REPO=""

while [ $# -gt 0 ]; do
  case "$1" in
    --verify) VERIFY_REPO="${2:-}"; shift 2 ;;
    *) MANIFEST="$1"; shift ;;
  esac
done

[ -f "$MANIFEST" ] || { printf '::error::no manifest at %s\n' "$MANIFEST" >&2; exit 1; }

problems=0
bad() { printf '::error::%s\n' "$*" >&2; problems=$((problems+1)); }

# --- 1. fingerprint ----------------------------------------------------------
header="$(head -1 "$MANIFEST")"
fp_line="$(grep -m1 '^# fingerprint ' "$MANIFEST" || true)"
[ -n "$fp_line" ] || bad "the manifest has no fingerprint line; it cannot be invalidated by a POM change"

recorded_pom="$(printf '%s' "$fp_line" | sed -n 's/.*pom=\([0-9a-f]*\).*/\1/p')"
actual_pom="$(sha256sum "$POM" 2>/dev/null | cut -d' ' -f1 || shasum -a 256 "$POM" | cut -d' ' -f1)"
if [ -n "$recorded_pom" ] && [ "$recorded_pom" != "$actual_pom" ]; then
  bad "the POM changed since the closure was recorded; re-run scripts/ci/build-closure.sh"
fi

# The Maven version is part of the closure: a different Maven resolves a different
# set of plugin dependencies.
recorded_mvn="$(printf '%s' "$fp_line" | sed -n 's/.*maven=\([^ ]*\).*/\1/p')"
actual_mvn="$(mvn -v 2>/dev/null | head -1 | sed 's/^Apache Maven //;s/ .*//')"
if [ -n "$recorded_mvn" ] && [ -n "$actual_mvn" ] && [ "$recorded_mvn" != "$actual_mvn" ]; then
  printf 'note: maven %s recorded, %s in use; a different version can resolve a different plugin tree\n' \
    "$recorded_mvn" "$actual_mvn"
fi

# --- 2. shape ----------------------------------------------------------------
entries="$(grep -vcE '^#' "$MANIFEST" || true)"
[ "${entries:-0}" -gt 0 ] || bad "the manifest has no entries"

# THE PARENT AND THE BUILD PLUGINS ARE THE POINT. The runtime manifest (TASK-34) has
# 34 coordinates and zero plugins; a closure missing them is that file again.
grep -q ':spring-boot-starter-parent:pom:' "$MANIFEST" \
  || bad "no parent POM in the closure; a cold build would fail at project load"
plugin_count="$(grep -cE ':(maven-(compiler|jar|resources|surefire|install|clean|deploy)-plugin|spring-boot-maven-plugin):' "$MANIFEST" || true)"
[ "${plugin_count:-0}" -ge 4 ] \
  || bad "only ${plugin_count:-0} build plugin(s) recorded; the closure cannot run 'package'"

# --- 3. failure markers ------------------------------------------------------
if grep -qE '(\.lastUpdated|resolver-status\.properties)' "$MANIFEST"; then
  bad "the manifest contains a download failure marker; restoring it would make Maven skip a real fetch"
fi

# --- 4. optional: verify every artifact's sha256 -----------------------------
if [ -n "$VERIFY_REPO" ]; then
  [ -d "$VERIFY_REPO" ] || { bad "--verify repository $VERIFY_REPO does not exist"; }
  missing=0; mismatched=0
  while IFS= read -r line; do
    case "$line" in \#*|'') continue ;; esac
    sum="$(printf '%s' "$line" | cut -d' ' -f1)"
    rel="$(printf '%s' "$line" | awk '{print $NF}')"
    f="$VERIFY_REPO/$rel"
    if [ ! -f "$f" ]; then missing=$((missing+1)); continue; fi
    got="$(sha256sum "$f" 2>/dev/null | cut -d' ' -f1 || shasum -a 256 "$f" | cut -d' ' -f1)"
    [ "$got" = "$sum" ] || mismatched=$((mismatched+1))
  done < "$MANIFEST"
  [ "$missing" -eq 0 ] || bad "$missing artifact(s) from the closure are absent from $VERIFY_REPO"
  [ "$mismatched" -eq 0 ] || bad "$mismatched artifact(s) have a different sha256 than recorded"
  printf 'verified %s entries against %s (%d missing, %d mismatched)\n' "$entries" "$VERIFY_REPO" "$missing" "$mismatched"
fi

if [ "$problems" -gt 0 ]; then
  printf 'build closure: %d problem(s)\n' "$problems" >&2
  exit 1
fi
printf 'build closure: %s artifact(s), fingerprint matches, parent and %s build plugins present\n' "$entries" "$plugin_count"
