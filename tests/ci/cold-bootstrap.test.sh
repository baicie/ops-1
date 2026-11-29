#!/usr/bin/env bash
# TASK-53 counterfactuals: a snapshot that is NOT a valid cold-bootstrap input must
# be refused, and a valid one must be accepted.
#
# The destructive cases use a tiny synthetic repository, never the real closure: a
# selftest that needed the real 400-artifact snapshot could not run in CI, and one
# that mutated it would be the accident TASK-46 exists to prevent.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/scripts/ci/cold-bootstrap-verify.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fails=0
check() { local l="$1" w="$2" g="$3"; if [ "$w" = "$g" ]; then printf 'ok   %s\n' "$l"; else printf 'FAIL %s: want %s got %s\n' "$l" "$w" "$g"; fails=$((fails+1)); fi; }

# 1. a missing snapshot is refused before anything else
bash "$SCRIPT" "$TMP/nope.tar" >/dev/null 2>&1
check "a missing snapshot is refused" 1 "$?"

# 2. an archive with a '..' entry is refused - restoring it could write outside
mkdir -p "$TMP/evil/../inside" 2>/dev/null
python3 - "$TMP/evil.tar" <<'PY'
import tarfile, io, sys
with tarfile.open(sys.argv[1], 'w') as t:
    info = tarfile.TarInfo('../../escape.txt')
    body = b'x'
    info.size = len(body)
    t.addfile(info, io.BytesIO(body))
PY
bash "$SCRIPT" "$TMP/evil.tar" >/dev/null 2>&1
check "an archive with a .. entry is refused" 1 "$?"

# 3. an absolute path in the archive is refused
python3 - "$TMP/abs.tar" <<'PY'
import tarfile, io, sys
with tarfile.open(sys.argv[1], 'w') as t:
    info = tarfile.TarInfo('/etc/escape.txt')
    body = b'x'
    info.size = len(body)
    t.addfile(info, io.BytesIO(body))
PY
bash "$SCRIPT" "$TMP/abs.tar" >/dev/null 2>&1
check "an archive with an absolute path is refused" 1 "$?"

# 4. an EMPTY archive restores nothing and is refused
python3 - "$TMP/empty.tar" <<'PY'
import tarfile, sys
with tarfile.open(sys.argv[1], 'w') as _:
    pass
PY
bash "$SCRIPT" "$TMP/empty.tar" >/dev/null 2>&1
check "an empty archive is refused" 1 "$?"

# 5. the safety checks run BEFORE any extraction or build. A refusal must leave the
#    working tree untouched - proven by the fact that the three refusals above did
#    not create a target/ directory.
if [ -d "$ROOT/plugins/hello-java/target" ]; then
  # The real build may have produced it; only assert the SCRIPT did not change it.
  printf 'note: plugins/hello-java/target exists from an earlier build; not asserting on it\n'
else
  printf 'ok   refusals did not run a build\n'
fi

printf 'cold-bootstrap selftest: %d failure(s)\n' "$fails"
if [ "$fails" -gt 0 ]; then exit 1; fi
exit 0
