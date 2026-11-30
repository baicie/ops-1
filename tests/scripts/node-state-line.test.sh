#!/usr/bin/env bash
# The line `platform_up.sh status` prints for the node, derived from the Kernel.
#
# THE DEFECT
#
# `report()` printed `${NODE_STATE:-unknown}` and nothing ever assigned NODE_STATE, so
# every install said `node: unknown`. Measured on a stack whose `/api/v1/nodes`
# returned `{"name":"platform-node","status":"READY","stale":false,...}`: the summary
# still printed `node: unknown` and the install's last line called the node unhealthy.
# A working install looked broken.
#
# WHAT THIS PINS, AND WHY EACH CASE IS A REAL DISTINCTION
#
# The formatter is the thing that decides what an operator reads. Its cases are the
# states the Kernel can actually report, plus the two failure modes that must not be
# spelled "unknown" (an unreachable Kernel and a response that is not JSON) and one
# that the standards forbid conflating: a READY node whose heartbeat is stale.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
FMT="$ROOT/scripts/ci/node-state-line.py"
fails=0
check() { local l="$1" w="$2" g="$3"; if [ "$w" = "$g" ]; then printf 'ok   %s\n' "$l"; else printf 'FAIL %s: want [%s] got [%s]\n' "$l" "$w" "$g"; fails=$((fails+1)); fi; }
line() { printf '%s' "$1" | python3 "$FMT" 2>/dev/null; }

check "no node enrolled says so" \
  "NO_NODE enrolled" "$(line '[]')"

check "a single READY node reads READY and names itself" \
  "READY (1 enrolled: platform-node=READY)" \
  "$(line '[{"name":"platform-node","status":"READY","stale":false}]')"

# THE ONE THAT MATTERS MOST. A node the Kernel still calls READY but has marked stale
# is exactly the "stale heartbeat read as healthy" state the standards forbid. It must
# not print READY.
check "a READY node whose heartbeat is stale is NOT reported as ready" \
  "NO_READY_NODE (1 enrolled: node-a=READY)" \
  "$(line '[{"name":"node-a","status":"READY","stale":true}]')"

check "a node the Kernel has stopped trusting is not ready" \
  "NO_READY_NODE (2 enrolled: a=DEGRADED, b=OFFLINE)" \
  "$(line '[{"name":"a","status":"DEGRADED","stale":false},{"name":"b","status":"OFFLINE","stale":false}]')"

check "with one READY and one not, the READY one is the headline" \
  "READY (2 enrolled: a=READY, b=OFFLINE)" \
  "$(line '[{"name":"a","status":"READY","stale":false},{"name":"b","status":"OFFLINE","stale":false}]')"

# An empty response and a non-JSON one are different failures and neither is "unknown".
check "no response at all says NOT_QUERIED and why" \
  "NOT_QUERIED (no response from the Kernel)" "$(line '')"
check "a non-JSON body says NOT_QUERIED and why" \
  "NOT_QUERIED (the node list was not JSON)" "$(line 'garbage')"
check "a JSON object rather than an array says so" \
  "NOT_QUERIED (the node list was not an array)" "$(line '{"nodes":[]}')"
check "a marker from the caller is passed through" \
  "NOT_QUERIED (no bootstrap credential in kernel.env)" \
  "$(line 'NOT_QUERIED (no bootstrap credential in kernel.env)')"

# THE COUNTERFACTUAL: with the stale check removed, the stale node reads READY. This is
# what the assertion above is for - without it the case only proves the formatter runs.
mut="$(mktemp)"
sed 's/if n.get("status") == "READY" and not n.get("stale")/if n.get("status") == "READY"/' \
  "$FMT" > "$mut"
got="$(printf '%s' '[{"name":"node-a","status":"READY","stale":true}]' | python3 "$mut" 2>/dev/null)"
rm -f "$mut"
check "counterfactual: without the stale check a stale node DOES read READY" \
  "READY (1 enrolled: node-a=READY)" "$got"

printf 'node-state-line selftest: %d failure(s)\n' "$fails"
if [ "$fails" -gt 0 ]; then exit 1; fi
exit 0
