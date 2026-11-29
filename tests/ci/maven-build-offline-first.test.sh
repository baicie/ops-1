#!/usr/bin/env bash
# Counterfactuals for `scripts/ci/maven-build-offline-first.sh`.
#
# A stub `mvn` on PATH decides what each attempt returns, so the ORDER can be
# checked without Maven, a network or a real repository.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/scripts/ci/maven-build-offline-first.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fails=0
check() { local l="$1" w="$2" g="$3"; if [ "$w" = "$g" ]; then printf 'ok   %s\n' "$l"; else printf 'FAIL %s: want %s got %s\n' "$l" "$w" "$g"; fails=$((fails+1)); fi; }

# A stub that logs how it was invoked and returns a scripted status.
make_stub() {
  cat > "$TMP/mvn" <<STUB
#!/bin/sh
case "\$*" in
  # `-o` is the FIRST argument, so the pattern must allow the start of the string.
  # The first version looked for " -o " and never matched, so the stub answered
  # "online" for the offline attempt and the order assertion was measuring nothing.
  "-o "*|*" -o "*) printf 'offline\n' >> "$TMP/calls"; exit $1 ;;
  *) printf 'online\n' >> "$TMP/calls"; exit $2 ;;
esac
STUB
  chmod +x "$TMP/mvn"
}

# 1. offline succeeds -> online must NOT run
rm -f "$TMP/calls"; make_stub 0 0
PATH="$TMP:$PATH" bash "$SCRIPT" >/dev/null 2>&1
check "a warm repository builds offline" 0 "$?"
check "and the online path never runs" "offline" "$(tr '\n' ',' < "$TMP/calls" | sed 's/,$//')"

# 2. offline fails -> online runs and succeeds
rm -f "$TMP/calls"; make_stub 1 0
PATH="$TMP:$PATH" bash "$SCRIPT" >/dev/null 2>&1
check "a cold repository falls back to online" 0 "$?"
check "and both attempts are recorded" "offline,online" "$(tr '\n' ',' < "$TMP/calls" | sed 's/,$//')"

# 3. both fail -> non-zero, and the offline miss is named first
rm -f "$TMP/calls"; make_stub 1 1
PATH="$TMP:$PATH" bash "$SCRIPT" > "$TMP/out" 2>&1
check "both failing exits non-zero" 1 "$?"
grep -q "offline build did not complete" "$TMP/out" \
  && printf 'ok   the offline miss is reported before the online failure\n' \
  || { printf 'FAIL the offline miss was not reported\n'; fails=$((fails+1)); }

# 4. the ONLINE path must still carry -U. Dropping it would break the 429 retry,
#    which is the whole reason it is there (run 45001045124).
cat > "$TMP/mvn" <<STUB
#!/bin/sh
printf '%s\n' "\$*" >> "$TMP/args"
exit 1
STUB
chmod +x "$TMP/mvn"; rm -f "$TMP/args"
PATH="$TMP:$PATH" bash "$SCRIPT" >/dev/null 2>&1
if grep -q -- '-U' "$TMP/args"; then
  printf 'ok   the online attempt keeps -U\n'
else
  printf 'FAIL the online attempt dropped -U\n'; fails=$((fails+1))
fi

# 5. the OFFLINE attempt must not carry -U (it would defeat the point)
if grep -qE -- '(-o |^-o)' "$TMP/args" && ! grep -E -- '(-o |^-o)' "$TMP/args" | grep -q -- '-U'; then
  printf 'ok   the offline attempt omits -U\n'
else
  printf 'FAIL the offline attempt passed -U\n'; fails=$((fails+1))
fi

printf 'maven-offline-first selftest: %d failure(s)\n' "$fails"
if [ "$fails" -gt 0 ]; then exit 1; fi
exit 0
