#!/usr/bin/env bash
# TASK-53: package a proven Maven repository into a snapshot a cold machine can
# restore and verify.
#
# WHAT THIS IS, AND WHAT IT IS NOT
#
# It is a tar archive of exactly the artifacts the build closure manifest names, plus
# a manifest of its own. It is NOT a Nexus, not an OCI blob and not a new package
# manager - the brief forbids standing up infrastructure for a single small Java
# plugin, and the question here is only "can a fresh runner restore a dependency set
# and build offline from it".
#
# THE SAFETY PROPERTIES, EACH WITH A REASON
#
#   content-addressed name   the archive is named after the sha256 of its contents,
#                            so an archive that differs at all has a different name
#   verified against closure the snapshot is built FROM the closure manifest and
#                            every included file's hash is checked against it, so a
#                            tampered repository cannot become a trusted snapshot
#   no failure markers       `.lastUpdated` / `resolver-status.properties` are
#                            refused, not silently dropped: their presence means the
#                            repository is not a clean closure
#   archive path safety      every member is checked to be a relative path with no
#                            `..`, so restoring cannot write outside the target
#   size limit               a restore of an absurdly large archive is refused before
#                            it is unpacked
#
# USAGE
#
#   scripts/ci/snapshot-maven-repo.sh <repo-dir> <out-dir> [closure-manifest]
#
# Prints the snapshot path and its sha256 on stdout. Exits non-zero on any violation.
set -euo pipefail

REPO="${1:?usage: snapshot-maven-repo.sh <repo-dir> <out-dir> [manifest]}"
OUT="${2:?usage: snapshot-maven-repo.sh <repo-dir> <out-dir> [manifest]}"
MANIFEST="${3:-tests/ci/fixtures/hello-java-build-closure.txt}"
MAX_BYTES="${MAX_SNAPSHOT_BYTES:-536870912}"   # 512 MiB

die() { printf '::error::%s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

[ -d "$REPO" ] || die "no repository at $REPO"
[ -f "$MANIFEST" ] || die "no closure manifest at $MANIFEST"
mkdir -p "$OUT"

# --- the repository must not contain a failed download ------------------------
# Checked BEFORE building, because a snapshot built from a dirty repository would
# carry the marker into every restore.
markers="$(find "$REPO" \( -name '*.lastUpdated' -o -name 'resolver-status.properties' \) 2>/dev/null | wc -l | tr -d ' ')"
[ "$markers" = "0" ] || die "$REPO contains $markers download failure marker(s); it is not a clean closure"

# --- every artifact in the manifest must be present and match ----------------
missing=0; mismatched=0; checked=0
while IFS= read -r line; do
  case "$line" in \#*|'') continue ;; esac
  sum="$(printf '%s' "$line" | cut -d' ' -f1)"
  rel="$(printf '%s' "$line" | awk '{print $NF}')"
  f="$REPO/$rel"
  if [ ! -f "$f" ]; then missing=$((missing+1)); continue; fi
  got="$(sha256sum "$f" 2>/dev/null | cut -d' ' -f1 || shasum -a 256 "$f" | cut -d' ' -f1)"
  [ "$got" = "$sum" ] || mismatched=$((mismatched+1))
  checked=$((checked+1))
done < "$MANIFEST"
[ "$missing" = "0" ] || die "$missing artifact(s) named by the closure are absent from $REPO"
[ "$mismatched" = "0" ] || die "$mismatched artifact(s) do not match the closure's hash"
[ "$checked" -gt 0 ] || die "the closure named no artifacts; the snapshot would be empty"

# --- build the archive -------------------------------------------------------
# Only the manifest's own paths: a repository may hold extra files and including
# them would make the snapshot's contents larger than the set it is evidence for.
LIST="$(mktemp)"; trap 'rm -f "$LIST"' EXIT
grep -vE '^#' "$MANIFEST" | awk '{print $NF}' | sed 's#^#./#' | sort > "$LIST"
tar -C "$REPO" -cf "$OUT/repo.tar" -T "$LIST" 2>/dev/null \
  || die "tar failed; a path in the closure is not inside $REPO"

bytes="$(wc -c < "$OUT/repo.tar" | tr -d ' ')"
[ "$bytes" -le "$MAX_BYTES" ] || die "the archive is $bytes bytes, over the $MAX_BYTES limit"

sum="$(sha256sum "$OUT/repo.tar" 2>/dev/null | cut -d' ' -f1 || shasum -a 256 "$OUT/repo.tar" | cut -d' ' -f1)"

# CONTENT-ADDRESSED. Renaming by hash means two snapshots of the same repository have
# the same name and a changed snapshot cannot keep the old one.
mv "$OUT/repo.tar" "$OUT/repo-$sum.tar"

# --- archive path safety, checked on the archive itself ----------------------
# A `..` entry would let a restore write outside the target. This is checked on the
# produced archive rather than trusted from how it was built, because a restore is
# the operation that can hurt.
if tar -tf "$OUT/repo-$sum.tar" | grep -qE '(^/|(^|/)\.\.(/|$))'; then
  rm -f "$OUT/repo-$sum.tar"
  die "the archive contains an absolute path or a .. entry; refusing to ship it"
fi

{
  printf '# TASK-53 Maven repository snapshot\n'
  printf 'archive=repo-%s.tar\n' "$sum"
  printf 'sha256=%s\n' "$sum"
  printf 'bytes=%s\n' "$bytes"
  printf 'artifacts=%s\n' "$checked"
  printf 'closure_manifest=%s\n' "$MANIFEST"
} > "$OUT/snapshot.properties"

say "$OUT/repo-$sum.tar"
say "sha256=$sum artifacts=$checked bytes=$bytes"
