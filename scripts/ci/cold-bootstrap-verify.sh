#!/usr/bin/env bash
# TASK-53: prove a snapshot can cold-bootstrap a build, with no network.
#
# THE CLAIM THIS TESTS, STATED PRECISELY
#
#   A fresh, empty Maven local repository + one snapshot + `mvn -o` produces the
#   build artifact, with no other dependency input and no fallback to Central.
#
# WHAT IT IS NOT
#
# It is not an air-gapped proof for the whole repository. The JDK and Maven
# themselves come from the image, Node/pnpm dependencies are untouched, and Docker
# base images are assumed present. The brief is explicit that a Java Maven offline
# success must not be described as "the repository is entirely air-gapped".
#
# HOW OFFLINE IS ENFORCED
#
# `-o` alone is a promise by Maven to not resolve remotely. To make the promise
# checkable, the build also points at an UNREACHABLE mirror: if Maven ignored `-o`
# and tried the network, the unreachable mirror turns that into a visible failure
# instead of a silent success.
set -euo pipefail

SNAPSHOT="${1:?usage: cold-bootstrap-verify.sh <snapshot.tar> [closure-manifest]}"
MANIFEST="${2:-tests/ci/fixtures/hello-java-build-closure.txt}"
POM="${POM:-plugins/hello-java/pom.xml}"
UNREACHABLE="${UNREACHABLE_MIRROR:-https://127.0.0.1:1/nonexistent}"

die() { printf '::error::%s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

[ -f "$SNAPSHOT" ] || die "no snapshot at $SNAPSHOT"

COLD="$(mktemp -d)"
trap 'rm -rf "$COLD"' EXIT

# --- 1. archive path safety, on the archive about to be restored --------------
# Restoring is the operation that can write outside the target, so this is checked
# here as well as at build time: a snapshot from an untrusted producer has not been
# through that check.
if tar -tf "$SNAPSHOT" | grep -qE '(^/|(^|/)\.\.(/|$))'; then
  die "the snapshot contains an absolute path or a '..' entry; refusing to restore it"
fi

# --- 2. restore into a repository that is EMPTY, and check it was -------------
before="$(find "$COLD" -mindepth 1 2>/dev/null | wc -l | tr -d ' ')"
[ "$before" = "0" ] || die "the cold repository was not empty before restore ($before entries)"

tar -xf "$SNAPSHOT" -C "$COLD"
restored="$(find "$COLD" -name '*.jar' -o -name '*.pom' 2>/dev/null | wc -l | tr -d ' ')"
[ "$restored" -gt 0 ] || die "the snapshot restored nothing"

# --- 3. every artifact must match the closure it claims to be ---------------
bash scripts/ci/verify-build-closure.sh "$MANIFEST" --verify "$COLD" >/dev/null 2>&1 \
  || die "the restored repository does not match the closure manifest"

# --- 4. the build, offline, with an unreachable mirror ----------------------
rm -rf "$(dirname "$POM")/target"
if ! mvn -o -B -Dmaven.repo.local="$COLD" -Dmaven.repo.remote="$UNREACHABLE" \
       -f "$POM" -DskipTests package >/tmp/cold-build.log 2>&1; then
  tail -20 /tmp/cold-build.log
  die "the offline build failed against a restored snapshot; it is not a valid cold bootstrap input"
fi

out="$(dirname "$POM")/target/hello-java-0.0.1.jar"
[ -f "$out" ] || { ls -la "$(dirname "$POM")/target" 2>/dev/null; die "the build reported success but produced no artifact"; }

say "cold bootstrap: restored $restored artifact(s) into an empty repository, built offline"
say "artifact: $out ($(wc -c < "$out" | tr -d ' ') bytes)"
