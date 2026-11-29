#!/usr/bin/env bash
# The counterfactuals for `scripts/ci/verify-offline-maven.sh`.
#
# The script's whole value is that it FAILS when the cache is incomplete. A version
# that always succeeded would be indistinguishable from a green step, which is the
# defect family this phase keeps finding. So both directions are driven here, with a
# stub `mvn` on PATH - no network, no real Maven, no ~/.m2 dependency.
set -uo pipefail

SCRIPT="$(cd "$(dirname "$0")/../.." && pwd)/scripts/ci/verify-offline-maven.sh"
STUB="$(mktemp -d)"
trap 'rm -rf "$STUB"' EXIT

fails=0
check() {
  local label="$1" want="$2" got="$3"
  if [ "$want" = "$got" ]; then
    printf 'ok   %s\n' "$label"
  else
    printf 'FAIL %s: want exit %s, got %s\n' "$label" "$want" "$got"
    fails=$((fails+1))
  fi
}

# A stub `mvn` that prints what the test tells it to and exits as told.
make_stub() {
  local code="$1" body="$2"
  cat > "$STUB/mvn" <<STUBEOF
#!/bin/sh
if [ "\$1" = "-v" ]; then echo "Apache Maven 3.9.16"; exit 0; fi
printf '%s\n' "$body"
exit $code
STUBEOF
  chmod +x "$STUB/mvn"
}

# 1. warm cache -> success, and it says so
make_stub 0 "[INFO] Total time:  2.414 s"
PATH="$STUB:$PATH" bash "$SCRIPT" > "$STUB/out1" 2>&1
rc=$?
check "a successful offline build passes" 0 "$rc"
grep -q "the warm path is proven" "$STUB/out1" \
  && printf 'ok   it reports the warm path\n' \
  || { printf 'FAIL it did not report the warm path\n'; fails=$((fails+1)); }

# 2. THE ONE THAT MATTERS: an incomplete cache must fail the step
make_stub 1 "[FATAL] Non-resolvable parent POM for dev.opsweave:hello-java:0.0.1: The following artifacts could not be resolved: org.springframework.boot:spring-boot-starter-parent:pom:3.3.5 (absent)"
PATH="$STUB:$PATH" bash "$SCRIPT" > "$STUB/out2" 2>&1
rc=$?
check "an incomplete cache fails the step" 1 "$rc"
grep -q "NOT fully cached" "$STUB/out2" \
  && printf 'ok   it names the condition\n' \
  || { printf 'FAIL it did not name the condition\n'; fails=$((fails+1)); }
# Naming the missing artifact is the difference between a red step and a usable one.
grep -q "spring-boot-starter-parent" "$STUB/out2" \
  && printf 'ok   it names the missing artifact\n' \
  || { printf 'FAIL it did not name the missing artifact\n'; fails=$((fails+1)); }

# 3. `-o` must actually be passed. A script that resolved online would pass every
#    warm-cache test while proving nothing, so the flag is asserted directly.
make_stub 0 "[INFO] Total time:  1.0 s"
grep -n -- "-o" "$SCRIPT" >/dev/null \
  && printf 'ok   the script passes -o\n' \
  || { printf 'FAIL the script does not pass -o\n'; fails=$((fails+1)); }
if grep -qE 'mvn -B[^|]*-o|mvn[^|]*-o[^|]*-f' "$SCRIPT"; then
  printf 'ok   -o is on the mvn invocation, not only in prose\n'
else
  printf 'FAIL -o appears but not on the mvn invocation\n'; fails=$((fails+1))
fi

printf 'offline-verifier selftest: %d failure(s)\n' "$fails"
exit $((fails > 0))
