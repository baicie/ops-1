#!/usr/bin/env python3
# Turn the Kernel's /api/v1/nodes response into one line for `platform_up.sh status`.
#
# WHY THIS IS A FILE AND NOT AN INLINE `python3 -c`
#
# The first attempt inlined it with hand-escaped quotes inside a shell function that
# was itself inside a $( ) inside a heredoc. It ended up using chr() arithmetic to
# avoid quote collisions, which is unreadable and untestable. A status line is read by
# an operator; the code producing it should be readable too.
#
# INPUT  stdin: the JSON array from GET /api/v1/nodes, or a marker string when the
#              query could not be made.
# OUTPUT one line: "<STATE> (<n> enrolled: name=status, ...)"
import json
import sys

RAW = sys.stdin.read().strip()

if not RAW:
    print("NOT_QUERIED (no response from the Kernel)")
    raise SystemExit(0)
if RAW.startswith("NOT_QUERIED"):
    print(RAW)
    raise SystemExit(0)

try:
    nodes = json.loads(RAW)
except Exception:
    print("NOT_QUERIED (the node list was not JSON)")
    raise SystemExit(0)

if not isinstance(nodes, list):
    print("NOT_QUERIED (the node list was not an array)")
    raise SystemExit(0)
if not nodes:
    print("NO_NODE enrolled")
    raise SystemExit(0)

# READY means the Kernel currently trusts this node: it reported recently AND has not
# been revoked. A node can be `READY` with `stale: true` in a narrow window, and calling
# that healthy is the "stale heartbeat read as healthy" mistake the standards forbid.
ready = [n for n in nodes if n.get("status") == "READY" and not n.get("stale")]
states = ", ".join(f"{n.get('name', '?')}={n.get('status', '?')}" for n in nodes)

# The headline is the state of the node that IS ready, so a single-node install reads
# "READY" rather than an opaque "1 enrolled". Where none is ready the word says so.
headline = ready[0].get("status", "READY") if ready else "NO_READY_NODE"
print(f"{headline} ({len(nodes)} enrolled: {states})")
