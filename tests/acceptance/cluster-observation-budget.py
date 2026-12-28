#!/usr/bin/env python3
"""Offline B1 arithmetic only. Reads JSON on stdin. No credentials, DB client or probes.

  python3 -I -B tests/acceptance/cluster-observation-budget.py diagnostic < window.json
  python3 -I -B tests/acceptance/cluster-observation-budget.py baseline < three-windows.json

diagnostic takes one export from cluster-observation-budget.sql. Optional noRoute
entries [n,generation,scheduledAt] require independent evidence for the missing
dispatch. Current collector state cannot establish a past outage. Use the n from
the same export. UTC timestamps, [start,end), capture >= end+6s, before retention.

baseline takes an array of three exports. Add to each object:
  tier: idle | real | isolated (0, 3, 20 enabled throughout warmup and measurement)
  warmupStart, environmentSha256 (same fixed hardware/build/log/network record),
  evidenceSha256 (tier-specific raw evidence index), operationMs, postExitRequests,
  visibilityMs (worst observed stable change for real tier), initialDbBytes,
  cgroupLimits: [cpuMillis, memoryMiB, pids] verified from the actual runtime,
  samples: one per consecutive 10s bucket, measured after 5min warmup, each with
    at (bucket timestamp), queryMs (successful query), dbBytes, schemaBytes
    (including indexes), rows (attempt count), pids, and kernel, pg, node, probe.
    Each component = [single-core CPU %, RSS MiB, bucket RX bytes, bucket TX bytes].
    Report failed queries as null. Convert cumulative counters to deltas first.

The tool checks the supplied numbers only. Keep timeout, cleanup and fault loads
separate. Source integrity, egress restrictions, real vs isolated topology, actual
cgroup enforcement and final budget approval require independent review.
"""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
import json
import math
import re
import sys

PERIOD = timedelta(seconds=30)
GRACE = timedelta(seconds=6)
DAY = timedelta(days=1)
MIB = 1024**2
COMPONENTS = ("kernel", "pg", "node", "probe")
TIERS = {"idle": 0, "real": 3, "isolated": 20}
ERRORS = {"CONNECT_ERROR", "TLS_ERROR", "TIMEOUT", "PROTOCOL_ERROR", "CLOCK_SKEW",
          "BAD_RESULT", "PROBE_REJECTED", "PROBE_UNAVAILABLE", "ATTEMPT_EXPIRED"}


def require(ok):
    if not ok:
        raise ValueError("incomplete or inconsistent evidence")


def number(value, integer=False):
    require(type(value) in (int, float) and math.isfinite(value) and value >= 0)
    require(not integer or type(value) is int)
    return value


def utc(value):
    require(re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|\+00:00)", value))
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)


def classify(row, captured):
    _, _, raw, claim, deadline, observed, phase, reason, status = row
    slot, claim, deadline = map(utc, (raw, claim, deadline))
    require(slot <= claim <= captured and deadline == claim + GRACE <= slot + PERIOD)
    if phase == "IN_FLIGHT":
        require(observed is None and reason is None and status is None)
        return "IN_FLIGHT"
    observed = utc(observed)
    require(claim <= observed <= captured)
    if phase == "DISCARDED":
        require(status is None and reason in {"RESTART", "BINDING_CHANGED", "STALE_ATTEMPT"})
        return "LATE_DISCARD" if observed >= deadline else "DISCARDED"
    require(phase == "SETTLED" and (observed >= deadline) == (reason == "ATTEMPT_EXPIRED"))
    if status is None:
        require(reason in ERRORS)
        return reason
    require(200 <= number(status, True) <= 599 and reason == ("HTTP_OK" if status < 300 else "HTTP_STATUS"))
    return "HTTP"


def key(n, generation, timestamp):
    require(1 <= number(n, True) <= 20 and number(generation, True) >= 1)
    return n, generation, utc(timestamp)


def opportunities(window, start, end, captured):
    # Reconstruct from enabled binding history. next_due_at, seq, missed and
    # attempts alone cannot reveal the untouched tail of a stopped scheduler.
    require(isinstance(window["bindings"], list) and isinstance(window["attempts"], list))
    expected, bounds, prior = set(), {}, {}
    for n, generation, begin, finish in sorted(window["bindings"], key=lambda b: b[:2]):
        k = key(n, generation, begin)
        origin = k[2]
        stop = min(end, utc(finish)) if finish is not None else end
        require(origin <= stop and origin >= prior.get(n, origin) and k[:2] not in bounds)
        prior[n] = stop
        bounds[k[:2]] = (origin, stop)
        slot = origin + max(0, -((origin - start) // PERIOD)) * PERIOD
        while slot < stop:
            expected.add((n, generation, slot))
            slot += PERIOD

    facts = defaultdict(list)
    for row in window["attempts"]:
        k = key(*row[:3])
        if start <= k[2] < end:
            require(k in expected)
            facts[k].append(classify(row, captured))
    route_evidence = window.get("noRoute", [])
    require(isinstance(route_evidence, list))
    no_route = {key(*r) for r in route_evidence}
    require(len(no_route) == len(route_evidence) and no_route <= expected - facts.keys())
    counts, gaps = Counter(), Counter()
    longest = run = duplicate = pending = 0
    longest_by_reason = Counter()
    reasons_run = 0
    prior_reason = None
    previous = None
    for k in sorted(expected):
        rows = facts.get(k, [])
        if not rows:
            # A claim may legitimately start up to 24s after scheduled_at.
            pending += int(k[2] + PERIOD > captured)
            reason = "NO_ROUTE" if k in no_route else "NO_DISPATCH"
        elif len(rows) > 1:
            duplicate += int(sum(r not in {"IN_FLIGHT", "DISCARDED", "LATE_DISCARD"} for r in rows) > 1)
            reason = "DUPLICATE"
        else:
            reason = rows[0]
        counts[reason] += 1
        if reason == "HTTP":
            run = 0
        else:
            consecutive = previous == (k[0], k[1], k[2] - PERIOD)
            run = run + 1 if consecutive else 1
            reasons_run = reasons_run + 1 if consecutive and prior_reason == reason else 1
            longest_by_reason[reason] = max(longest_by_reason[reason], reasons_run*30)
            gaps[reason] += 1
            longest = max(longest, run)
        previous, prior_reason = k, reason
    total = len(expected)
    return bounds, dict(expected=total, http=counts["HTTP"], gap=total-counts["HTTP"],
                        httpPct=100*counts["HTTP"]/total if total else None,
                        gapReasons=dict(gaps), longestGapSlotSeconds=longest*30,
                        longestGapSlotSecondsByReason=dict(longest_by_reason),
                        duplicateSettledSlots=duplicate, pendingUnclaimed=pending)


def stats(values):
    # Same nearest-rank rule as scripts/ci/benchmark-golden.mjs.
    ordered = sorted(values)
    return {k: ordered[math.ceil(len(ordered)*p/100)-1] for k, p in (("p50", 50), ("p95", 95), ("peak", 100))}


def metrics(w, start):
    samples = w["samples"]
    require(len(samples) == 180)
    resources = defaultdict(list)
    for index, sample in enumerate(samples):
        require((utc(sample["at"]) - start) // timedelta(seconds=10) == index)
        for field in ("dbBytes", "rows", "schemaBytes", "pids", "queryMs"):
            resources[field].append(number(sample[field], field != "queryMs"))
        require(sample["dbBytes"] >= sample["schemaBytes"] > 0 and sample["pids"] >= 1)
        for component in COMPONENTS:
            cpu, rss, rx, tx = sample[component]
            require(number(rss) > 0)
            resources[component].append((number(cpu), rss, number(rx, True), number(tx, True)))
    result = {}
    for component in COMPONENTS:
        cpu, rss, rx, tx = zip(*resources[component])
        result[component] = dict(cpuPct=stats(cpu), rssMiB=stats(rss), rxBytes=sum(rx), txBytes=sum(tx))
    result.update(queryMs=stats(resources["queryMs"]), pidsPeak=max(resources["pids"]),
                  dbDeltaBytes=resources["dbBytes"][-1]-number(w["initialDbBytes"], True),
                  schemaPeakBytes=max(resources["schemaBytes"]), rowsPeak=max(resources["rows"]),
                  operationMs=number(w["operationMs"]), probeTxBytesDayEstimate=result["probe"]["txBytes"]*48)
    return result


def summarize(w, formal):
    start, end, captured = map(utc, (w["start"], w["end"], w["capturedAt"]))
    require(timedelta() < end-start <= DAY and captured >= start)
    bounds, result = opportunities(w, start, end, captured)
    result.update(start=w["start"], end=w["end"], durationSeconds=(end-start).total_seconds(),
                  settlementWaitSeconds=(captured-end).total_seconds())
    blocked = []
    if captured < end + GRACE or result["pendingUnclaimed"] or "IN_FLIGHT" in result["gapReasons"]:
        blocked.append("UNRESOLVED_WINDOW")
    if captured-start >= DAY:
        blocked.append("RETENTION_RISK")
    if "NO_DISPATCH" in result["gapReasons"]:
        blocked.append("UNEXPLAINED_MISSING_SLOTS")
    result["blocked"] = blocked
    if not formal:
        return result
    tier = w["tier"]
    warm = utc(w["warmupStart"])
    count = TIERS[tier]
    if (end-start != timedelta(minutes=30) or start-warm < timedelta(minutes=5)
            or len(bounds) != count or result["expected"] != count*60
            or any(begin > warm or stop != end for begin, stop in bounds.values())):
        blocked.append("TIER_COVERAGE")
    for name in ("environmentSha256", "evidenceSha256"):
        require(re.fullmatch("[a-f0-9]{64}", w[name]) and w[name] != "0"*64)
        result[name] = w[name]
    m = metrics(w, start)
    if tier == "real":
        m["visibilityMs"] = number(w["visibilityMs"])
    failures = {
        "DUPLICATE": "DUPLICATE" in result["gapReasons"],
        "HTTP_COVERAGE": 100*result["http"] < 99*result["expected"],
        "QUERY_P95": m["queryMs"]["p95"] > 500,
        "QUERY_TIMEOUT": m["queryMs"]["peak"] > 2000,
        "CHANGE_VISIBILITY": m.get("visibilityMs", 0) > 45000,
        "POST_EXIT_TRAFFIC": number(w["postExitRequests"], True) > 0,
        "CGROUP": w["cgroupLimits"] != [250, 128, 256],
        "PROBE_RESOURCES": (m["probe"]["cpuPct"]["peak"] > 25 or m["probe"]["rssMiB"]["peak"] > 128
                            or m["pidsPeak"] > 256),
        "STORAGE": m["schemaPeakBytes"] >= 128*MIB or m["rowsPeak"] >= 65000,
    }
    result.update(metrics=m, failures=[key for key, bad in failures.items() if bad],
                  rowWarning=m["rowsPeak"] >= 60000, projectedEgressWarning=m["probeTxBytesDayEstimate"] >= 2048*MIB)
    return result


def aggregate(payload, formal):
    if not formal:
        return {"status": "DIAGNOSTIC_ONLY", "summary": summarize(payload, False)}
    require(isinstance(payload, list) and len(payload) == 3)
    windows = {w["tier"]: w for w in payload}
    require(windows.keys() == TIERS.keys())
    require(len({w["environmentSha256"] for w in payload}) == 1 and len({w["evidenceSha256"] for w in payload}) == 3)
    spans = sorted((utc(w["warmupStart"]), utc(w["end"])) for w in payload)
    require(all(a[1] <= b[0] for a, b in zip(spans, spans[1:])))
    reports = {tier: summarize(windows[tier], True) for tier in TIERS}
    idle, real = reports["idle"]["metrics"], reports["real"]["metrics"]
    cost = {"dbDeltaBytes": real["dbDeltaBytes"] - idle["dbDeltaBytes"]}
    for c in COMPONENTS:
        cost[c] = {key: real[c][key]-idle[c][key] for key in ("txBytes", "rxBytes")}
        for key in ("cpuPct", "rssMiB"):
            cost[c][key] = {p: real[c][key][p]-idle[c][key][p] for p in real[c][key]}
    status = "REVIEW_REQUIRED"
    if any(r["blocked"] for r in reports.values()):
        status = "BLOCKED"
    if any(r["failures"] for r in reports.values()):
        status = "FAIL"
    return dict(status=status, tiers=reports, realMinusIdle=cost)


def unique_fields(items):
    obj = dict(items)
    require(len(obj) == len(items))
    return obj


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("mode", choices=("diagnostic", "baseline"))
    try:
        mode = parser.parse_args().mode
        payload = sys.stdin.buffer.read(8*1024*1024+1)
        require(len(payload) <= 8*1024*1024)
        output = aggregate(json.loads(payload, object_pairs_hook=unique_fields), mode == "baseline")
        print(json.dumps(output, allow_nan=False))
        sys.exit(1 if output["status"] in {"BLOCKED", "FAIL"} else 0)
    except (ValueError, TypeError, OverflowError, IndexError, KeyError, RecursionError):
        print(json.dumps({"status": "BLOCKED", "reason": "MISSING_OR_INVALID_EVIDENCE"}))
        sys.exit(2)
