#!/usr/bin/env bash
# The counterfactuals for `scripts/ci/verify-dependency-manifest.sh`.
#
# The script's value is that a STALE manifest fails. A version that always passed
# would record nothing. Both directions are driven here against a stub `mvn`, so the
# test needs no network and no real repository.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/scripts/ci/verify-dependency-manifest.sh"
STUB="$(mktemp -d)"
trap 'rm -rf "$STUB"' EXIT

fails=0
check() {
  local label="$1" want="$2" got="$3"
  if [ "$want" = "$got" ]; then printf 'ok   %s\n' "$label"
  else printf 'FAIL %s: want %s, got %s\n' "$label" "$want" "$got"; fails=$((fails+1)); fi
}

# A stub `mvn` that copies a fixture to wherever --outputFile points.
make_stub() {
  local body="$1"
  cat > "$STUB/mvn" <<STUBEOF
#!/bin/sh
out=""
for a in "\$@"; do
  case "\$a" in -DoutputFile=*) out="\${a#-DoutputFile=}" ;; esac
done
[ -n "\$out" ] || exit 1
cat > "\$out" <<'RESOLVED'
$body
RESOLVED
exit 0
STUBEOF
  chmod +x "$STUB/mvn"
}

FIXTURE="$STUB/manifest.txt"
RESOLVED_BODY='The following files have been resolved:
   org.example:alpha:jar:1.0:compile -- module alpha
   org.example:beta:jar:2.0:compile'
printf 'org.example:alpha:jar:1.0:compile\norg.example:beta:jar:2.0:compile\n' > "$FIXTURE"
make_stub "$RESOLVED_BODY"

# 1. matching manifest -> pass
PATH="$STUB:$PATH" bash "$SCRIPT" "$STUB/pom.xml" "$FIXTURE" >/dev/null 2>&1
check "a matching manifest passes" 0 "$?"

# 2. A DEPENDENCY REMOVED FROM THE MANIFEST -> must fail
printf 'org.example:alpha:jar:1.0:compile\n' > "$FIXTURE"
PATH="$STUB:$PATH" bash "$SCRIPT" "$STUB/pom.xml" "$FIXTURE" > "$STUB/o2" 2>&1
check "a manifest missing a dependency fails" 1 "$?"
grep -q 'beta' "$STUB/o2" && printf 'ok   it names the missing coordinate\n' || { printf 'FAIL it did not name it\n'; fails=$((fails+1)); }

# 3. an extra dependency in the manifest -> must fail
printf 'org.example:alpha:jar:1.0:compile\norg.example:beta:jar:2.0:compile\ncom.ghost:x:jar:9:compile\n' > "$FIXTURE"
PATH="$STUB:$PATH" bash "$SCRIPT" "$STUB/pom.xml" "$FIXTURE" > "$STUB/o3" 2>&1
check "a manifest with an extra dependency fails" 1 "$?"

# 4. Maven's HEADER must not enter the manifest. This is the defect the first
#    version had: `grep '^[a-zA-Z]'` let "The following files have been resolved:"
#    through, so the file recorded one more line than it had dependencies.
printf 'The following files have been resolved:\norg.example:alpha:jar:1.0:compile\norg.example:beta:jar:2.0:compile\n' > "$FIXTURE"
PATH="$STUB:$PATH" bash "$SCRIPT" "$STUB/pom.xml" "$FIXTURE" > "$STUB/o4" 2>&1
check "the 'resolved:' header is not treated as a dependency" 1 "$?"

# 5. --write regenerates, and then the file passes
printf 'stale\n' > "$FIXTURE"
PATH="$STUB:$PATH" bash "$SCRIPT" --write "$STUB/pom.xml" "$FIXTURE" >/dev/null 2>&1
check "--write succeeds" 0 "$?"
PATH="$STUB:$PATH" bash "$SCRIPT" "$STUB/pom.xml" "$FIXTURE" >/dev/null 2>&1
check "and the file it wrote passes" 0 "$?"
check "and it contains exactly the two coordinates" 2 "$(wc -l < "$FIXTURE" | tr -d ' ')"

printf 'dependency-manifest selftest: %d failure(s)\n' "$fails"
exit $((fails > 0))
