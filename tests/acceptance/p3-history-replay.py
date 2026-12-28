#!/usr/bin/env python3
"""P8.3 offline only. The P3 source pin cannot be supplied by callers."""
from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path
import re
import runpy
import sys

HERE = Path(__file__).resolve().parent
MODEL = runpy.run_path(str(HERE / "http-incident-replay.py"))
require = MODEL["require"]
SOURCE = HERE.parents[1] / "docs/design/ops-web-zeus/p3-site-acceptance.json"
PIN = "b25776c98262480e063f9874eddf4d4c621cfcd785d925f65513e4b900d2b088"
CLOCKS = ("scheduledAt", "claimedAt", "deadlineAt", "observedAt", "occurredAt")
EXPECTED = (
    (200, "HTTP_OK", "HEALTHY", None, "HEALTHY"),
    (503, "HTTP_STATUS", "UNHEALTHY", "active", "ALERT"),
    (None, "TIMEOUT", "UNKNOWN", "unconfirmed", "UNCONFIRMED"),
    (200, "HTTP_OK", "HEALTHY", None, "CLEAR"),
)


def millis(value):
    require(re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", value))
    return round(datetime.fromisoformat(value[:-1] + "+00:00").timestamp() * 1000)


def project(receipt):
    def events(name):
        return [e for e in receipt["events"] if e["event"] == name]

    require(receipt["exitCode"] == 0 and receipt["existingBusinessTargeted"] is False)
    settled, ui = events("settled"), events("ui")
    (stop,), (trace,), (exit_trace,) = events("stopped"), events("target-trace"), events("target-exit-trace")
    require(trace["data"] == exit_trace["rows"] and trace["data"][0]["event"] == "server-ready")
    hits = trace["data"][1:]
    require(len(hits) == len(ui) == len(settled) == stop["attempts"] == stop["settled"] == 4)
    require(stop["targets"] == 1 and stop["missed"] == 0 and stop["nextSlotChecked"] is True)
    require(len({s["attemptId"] for s in settled}) == 4)
    rows = []
    for i, (s, screen, hit, expected) in enumerate(zip(settled, ui, hits, EXPECTED), 1):
        require(s["seq"] == screen["seq"] == hit["seq"] == i and hit["event"] == "hit")
        require(s["phase"] == "SETTLED" and s["generation"] == s["epoch"] == 1)
        require(hit["status"] == s["code"] and s["mode"] == screen["mode"])
        require((s["code"], s["reason"], screen["state"], screen["alert"]) == expected[:4])
        slot, claim, deadline, observed, _ = map(millis, (s[k] for k in CLOCKS))
        require(slot <= claim <= observed <= deadline and deadline - claim == 6000)
        require(not rows or slot - millis(rows[-1]["scheduledAt"]) == 30000)
        require(type(s["durationMs"]) is int and 0 <= s["durationMs"] <= 6000)
        rows.append({**{k: s[k] for k in (*CLOCKS, "seq", "code", "reason", "durationMs")},
                     "alert": screen["alert"]})
    return rows


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def load(path=SOURCE):
    raw = MODEL["read_bytes"](path)
    require(sha256(raw).hexdigest() == PIN)
    rows = project(MODEL["decode"](raw))
    return rows, {"source": "P3_REVISED", "sourceSha256": PIN,
                  "samplesSha256": sha256(canonical(rows).encode()).hexdigest()}


def report(path=SOURCE):
    rows, provenance = load(path)
    replay = MODEL["Replay"]()
    steps = []
    for row, expected in zip(rows, EXPECTED):
        outcome = replay.apply({"seq": row["seq"], "result": row["code"] or row["reason"]})
        matched = outcome == {"decision": expected[4], "alert": row["alert"], "incident": None}
        steps.append({**row, "expected": expected[4], "actual": outcome["decision"],
                      "actualAlert": outcome["alert"], "passed": matched})
    # Keep the original P0–P2 command and its separate verification intact.
    original = MODEL["report"]()
    return {"scope": "OFFLINE_REPLAY", "version": 1, **provenance,
            "passed": original["passed"] and not replay.incidents and all(s["passed"] for s in steps),
            "recorded": {"steps": steps, "incidents": replay.incidents},
            "legacyPassed": original["recorded"]["passed"],
            "fixturesSha256": original["fixturesSha256"], "simulated": original["simulated"]}


def main(args):
    try:
        require(not args or (len(args) == 2 and args[0] == "--receipt"))
        result = report(Path(args[1]) if args else SOURCE)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError, IndexError, OverflowError):
        print('{"error":"INVALID_REPLAY_INPUT"}')
        return 2
    print(canonical(result))
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
