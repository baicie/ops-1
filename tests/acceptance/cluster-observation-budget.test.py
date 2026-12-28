"""Synthetic inputs only. Never invoke a database client or contact any target."""
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import runpy
import subprocess
import sys
import unittest

SCRIPT = Path(__file__).with_name("cluster-observation-budget.py")
aggregate = runpy.run_path(str(SCRIPT))["aggregate"]


def at(second):
    return (datetime(2026, 1, 1, tzinfo=timezone.utc) + timedelta(seconds=second)).isoformat()


def fact(n, slot, gen=1, delay=0):
    t = slot + delay
    return [n, gen, at(slot), at(t), at(t+6), at(t+1), "SETTLED", "HTTP_STATUS", 503]


def window():
    return dict(start=at(0), end=at(60), capturedAt=at(90), bindings=[[1, 1, at(-30), None]], attempts=[])


def baseline():
    result = []
    for i, (tier, count) in enumerate((("idle", 0), ("real", 3), ("isolated", 20)), 1):
        t = i*2400
        w = dict(tier=tier, start=at(t), end=at(t+1800), capturedAt=at(t+1806), warmupStart=at(t-300),
                 initialDbBytes=1000, cgroupLimits=[250, 128, 256], visibilityMs=45000,
                 operationMs=100, postExitRequests=0, environmentSha256="a"*64, evidenceSha256=str(i)*64,
                 bindings=[[n, 1, at(t-300), None] for n in range(1, count+1)],
                 attempts=[fact(n, t+offset) for n in range(1, count+1) for offset in range(0, 1800, 30)])
        w["samples"] = [dict(at=at(t+10*j), dbBytes=1000+count+j, schemaBytes=500, rows=j,
                             pids=2, queryMs=j+1, **{c: [count, 10, 5, count] for c in
                                                   ("kernel", "pg", "node", "probe")}) for j in range(180)]
        result.append(w)
    return result


class Budget(unittest.TestCase):
    def test_registration_phase_and_half_open_windows(self):
        w = window()
        w.update(bindings=[[1, 1, at(-31.5), at(30)], [1, 3, at(59.5), None]],
                 attempts=[fact(1, -1.5), fact(1, 28.5), fact(1, 59.5, 3, 2), fact(1, 60)])
        r = aggregate(w, False)
        self.assertEqual(r["status"], "DIAGNOSTIC_ONLY")
        self.assertEqual((r["summary"]["expected"], r["summary"]["http"]), (2, 2))

    def test_zero_dispatch_and_no_route_need_evidence(self):
        w = window()
        r = aggregate(w, False)["summary"]
        self.assertEqual((r["gapReasons"], r["longestGapSlotSeconds"]), ({"NO_DISPATCH": 2}, 60))
        w["noRoute"] = [[1, 1, at(0)]]
        self.assertEqual(aggregate(w, False)["summary"]["gapReasons"], {"NO_ROUTE": 1, "NO_DISPATCH": 1})

    def test_final_slot_may_remain_unclaimed_after_grace(self):
        w = window()
        w.update(bindings=[[1, 1, at(59), None]], capturedAt=at(66))
        self.assertEqual(aggregate(w, False)["summary"]["pendingUnclaimed"], 1)
        w.update(attempts=[fact(1, 59, delay=24)], capturedAt=at(90))
        self.assertEqual(aggregate(w, False)["summary"]["http"], 1)

    def test_no_double_credit_or_late_result(self):
        w = window()
        w["attempts"] = [fact(1, 0), fact(1, 0), fact(1, 30)[:5] + [at(36), "DISCARDED", "STALE_ATTEMPT", None]]
        r = aggregate(w, False)["summary"]
        self.assertEqual((r["duplicateSettledSlots"], r["http"], r["gapReasons"]["LATE_DISCARD"]), (1, 0, 1))
        w["attempts"] = [fact(1, 0)[:5] + [at(1), "SETTLED", "CONNECT_ERROR", None],
                         fact(1, 30)[:5] + [None, "IN_FLIGHT", None, None]]
        r = aggregate(w, False)["summary"]
        self.assertEqual(r["gapReasons"], {"CONNECT_ERROR": 1, "IN_FLIGHT": 1})
        self.assertIn("UNRESOLVED_WINDOW", r["blocked"])

    def test_complete_arithmetic_requires_review(self):
        result = aggregate(baseline(), True)
        self.assertEqual(result["status"], "REVIEW_REQUIRED")
        self.assertEqual([r["expected"] for r in result["tiers"].values()], [0, 180, 1200])
        self.assertEqual(result["tiers"]["real"]["metrics"]["queryMs"], dict(p50=90, p95=171, peak=180))
        self.assertEqual(result["realMinusIdle"]["probe"]["txBytes"], 540)
        self.assertEqual(result["realMinusIdle"]["dbDeltaBytes"], 3)

    def test_coverage_and_budgets(self):
        w = baseline()
        w[1]["attempts"].pop()
        self.assertEqual(aggregate(w, True)["status"], "BLOCKED")
        w[1]["attempts"].pop()
        w[1]["postExitRequests"] = 1
        w[1]["visibilityMs"] += 1
        for sample in w[1]["samples"][-10:]:
            sample.update(rows=65000, queryMs=501, pids=257)
        r = aggregate(w, True)
        self.assertEqual(r["status"], "FAIL")
        self.assertCountEqual(r["tiers"]["real"]["failures"],
            ["HTTP_COVERAGE", "QUERY_P95", "STORAGE", "POST_EXIT_TRAFFIC", "CHANGE_VISIBILITY", "PROBE_RESOURCES"])

    def test_missing_or_nonconsecutive_measurements_are_not_zero_filled(self):
        w = baseline()
        with self.assertRaises(ValueError):
            aggregate(w[:2], True)
        w[0]["samples"][1]["at"] = w[0]["samples"][0]["at"]
        with self.assertRaises(ValueError):
            aggregate(w, True)
        w[0]["samples"].pop()
        with self.assertRaises(ValueError):
            aggregate(w, True)

    def test_cli_rejects_missing_evidence_without_echo(self):
        r = subprocess.run([sys.executable, "-I", "-B", SCRIPT, "baseline"], input=b'{"private":"sample"}',
                           capture_output=True)
        self.assertEqual(r.returncode, 2)
        self.assertEqual(json.loads(r.stdout)["status"], "BLOCKED")
        self.assertNotIn(b"sample", r.stdout + r.stderr)


if __name__ == "__main__":
    unittest.main()
