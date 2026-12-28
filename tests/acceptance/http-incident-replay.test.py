"""P5 model checks. No Kernel, network access, user accounts or mutable store."""
import contextlib
from io import StringIO
import json
from pathlib import Path
import runpy
import subprocess
import sys
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).with_name("http-incident-replay.py")
module = runpy.run_path(str(SCRIPT))
Replay = module["Replay"]
report = module["report"]
main = module["main"]


class HttpIncidentReplay(unittest.TestCase):
    def setUp(self):
        self.replay = Replay()

    def step(self, **step):
        return self.replay.apply(step)

    def test_pinned_projection_matches_real_alert_trace_without_creating_work(self):
        data = report()
        self.assertTrue(data["passed"])
        self.assertEqual(data["scope"], "OFFLINE_REPLAY")
        self.assertEqual([s["code"] for s in data["recorded"]["steps"]], [200, 503, None, 200])
        self.assertEqual([s["actual"] for s in data["recorded"]["steps"]],
                         [None, "active", "unconfirmed", None])
        self.assertEqual(data["recorded"]["incidents"], [])
        self.assertEqual(data, report())

    def test_scenarios_have_independent_expectations(self):
        cases = report()["simulated"]
        self.assertLessEqual({
            "transient", "sustained-recovery-and-recurrence", "timeout-and-tls", "lost-collector",
            "delayed-and-expired", "switched-binding", "switched-route", "relapse-before-close",
            "scope-isolation", "revocation-and-restoration", "claim-and-close-guards", "missed-slot",
        }, set(cases))
        for name, case in cases.items():
            with self.subTest(name=name):
                self.assertTrue(case["passed"])
                self.assertEqual(case["actual"], case["expected"])
                for step in case["steps"]:
                    self.assertEqual(step["actual"], step["expected"])

    def test_failures_are_not_reported_as_success(self):
        fixtures = module["read_json"](SCRIPT.with_suffix(".json"))
        scenario = next(iter(fixtures.values()))
        scenario["steps"][0]["expect"] = "WRONG"
        result = module["simulate"](scenario)
        self.assertFalse(result["passed"])
        self.assertFalse(result["steps"][0]["passed"])

    def test_single_failure_clears_without_work(self):
        for seq, result in enumerate((200, 503, 200, 500, 204, 302, 200), 1):
            self.step(seq=seq, result=result)
        self.assertEqual(self.replay.incidents, [])

    def test_adjacent_failure_threshold_and_concurrent_claim(self):
        self.assertEqual(self.step(seq=1, result=300)["alert"], "active")
        self.assertEqual(self.step(seq=2, result=599)["incident"], 1)
        self.assertEqual(self.step(op="claim", incident=1, actor="a", revision=1)["decision"], "CLAIMED")
        for actor, code in (("b", "CLAIM_TAKEN"), ("a", "CLAIM_REPLAY")):
            self.assertEqual(self.step(op="claim", incident=1, actor=actor, revision=1)["decision"], code)
        self.assertEqual(self.replay.incidents[0]["revision"], 2)

    def test_unauthorized_actors_cannot_inspect_or_modify(self):
        for seq in (1, 2):
            self.step(seq=seq, result=503)
        for op in ["read", "claim", "verdict", "close"]:
            extra = {"revision": 1} if op in ("claim", "close") else {}
            if op == "close":
                extra["key"] = "k1"
            for actor, decision in (("guest", "UNAUTHENTICATED"), ("viewer", "FORBIDDEN")):
                self.assertEqual(self.step(op=op, actor=actor, incident=1, **extra), {"decision": decision})
        self.assertEqual(self.replay.incidents[0]["revision"], 1)

    def test_revision_and_close_preconditions(self):
        for seq in (1, 2):
            self.step(seq=seq, result=503)
        who = {"actor": "a", "incident": 1}
        self.assertEqual(self.step(op="claim", revision=2, **who)["decision"], "CLAIM_CONFLICT")
        self.step(op="claim", revision=1, **who)
        close = dict(op="close", key="k1", revision=2, **who)
        self.assertEqual(self.step(**close)["decision"], "REQUIRES_CONCLUDED")
        self.step(op="verdict", **who)
        self.assertEqual(self.step(**close)["decision"], "VERSION_CONFLICT")
        close["revision"] = 3
        self.assertEqual(self.step(**close)["decision"], "CLOSED")
        self.assertEqual(self.step(**close)["decision"], "CLOSE_REPLAY")
        self.assertEqual(self.step(**dict(close, key="k2"))["decision"], "ALREADY_CLOSED")
        self.assertEqual(self.replay.incidents[0]["revision"], 4)

    def test_closed_record_stays_frozen_without_implicit_recovery(self):
        for seq in (1, 2):
            self.step(seq=seq, result=503)
        who = {"actor": "a", "incident": 1}
        self.step(op="claim", revision=1, **who)
        self.step(op="verdict", **who)
        self.step(op="close", key="k1", revision=3, **who)
        self.assertEqual(self.step(seq=3, result=503)["decision"], "ALERT")
        self.assertEqual(self.step(seq=4, result=204)["decision"], "CLEAR")
        self.assertEqual(self.replay.incidents[0]["recoveries"], [])
        self.assertEqual(len(self.replay.incidents), 1)
        self.step(seq=5, result=400)
        self.assertEqual(self.step(seq=6, result=500)["incident"], 2)

    def test_unknown_after_rebind_cannot_resolve_or_create(self):
        self.step(seq=1, result=503)
        self.step(seq=2, result=503)
        self.step(op="rebind")
        for seq in range(3, 16):
            self.assertIsNone(self.step(seq=seq, result="TIMEOUT", generation=2)["alert"])
        self.step(seq=16, result=200, generation=2)
        self.assertEqual(len(self.replay.incidents), 1)
        self.assertEqual(self.replay.incidents[0]["recoveries"], [])

    def test_invalid_values_do_not_create_an_attempt(self):
        for invalid in [{"seq": 0}, {"seq": True}, {"result": 199}, {"result": 600},
                        {"result": "503"}, {"age": -1}, {"source": "ZABBIX"},
                        {"workspace": "outside"}, {"actor": "a"}, {"route": 0}]:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                self.step(**dict({"seq": 1, "result": 503}, **invalid))
        self.assertEqual(self.step(seq=2, result=503)["decision"], "ALERT")
        self.assertFalse(self.replay.incidents)

    def test_invalid_metadata_rejected_before_discarding_retired_generation(self):
        self.step(op="rebind")
        with self.assertRaises(ValueError):
            self.step(seq=1, result=503, generation=1, route="malformed")

    def test_links_remain_local_to_their_series(self):
        cases = report()["simulated"]
        scoped = cases["scope-isolation"]["steps"]
        self.assertEqual([s["incident"] for s in scoped if s["actual"] == "OPEN"], [1, 2, 3, 4])
        self.assertEqual([s["incident"] for s in scoped if s["actual"] == "RECOVERED"], [4])
        rebound = cases["switched-binding"]["steps"]
        self.assertEqual([s["incident"] for s in rebound if s["actual"] == "RECOVERED"], [2])
        recurrence = cases["sustained-recovery-and-recurrence"]["actual"]
        self.assertEqual(recurrence[0]["status"], "CLOSED")
        self.assertEqual(recurrence[1]["recurrenceOf"], 1)

    def test_missing_attempt_or_elapsed_window_breaks_streak(self):
        for second in [{"seq": 3}, {"seq": 2, "slot": 3}, {"seq": 2, "age": 90}]:
            replay = Replay()
            replay.apply({"seq": 1, "result": 503})
            replay.apply(dict(second, result=503))
            self.assertFalse(replay.incidents)

    def test_expired_200_and_delayed_200_cannot_confirm_recovery(self):
        for seq in (1, 2):
            self.step(seq=seq, result=503)
        self.assertEqual(self.step(seq=4, result=200, age=90)["alert"], "unconfirmed")
        self.assertEqual(self.step(seq=3, result=200)["decision"], "LATE")
        self.assertEqual(self.replay.incidents[0]["recoveries"], [])
        self.step(seq=5, result=200, age=89)
        self.step(seq=6, result=200)
        self.assertEqual(self.replay.incidents[0]["recoveries"], [5])

    def test_budget_and_unexpected_content_fail_closed(self):
        invalid = {"steps": [{"seq": i, "result": 503, "expect": "ALERT"}
                             for i in range(1, 66)], "incidents": []}
        with self.assertRaises(ValueError):
            module["simulate"](invalid)
        with self.assertRaises(ValueError):
            module["decode"](b'{"seq":1,"seq":2}')
        with self.assertRaises(ValueError):
            module["decode"](b' ' * (128 * 1024) + b'{}')

    def test_expected_rows_and_commands_cannot_carry_untrusted_content(self):
        invalid = {"steps": [{"seq": 1, "result": 503, "expect": "ALERT"}],
                   "incidents": [{"wrong": "must-never-be-echoed"}]}
        with self.assertRaises(ValueError):
            module["simulate"](invalid)
        with self.assertRaises(ValueError):
            self.step(op="gap", account="unauthorized")
        with self.assertRaises(ValueError):
            self.step(op="claim", actor="a", incident=1, revision=1, permissions="admin")

    def test_wrong_private_receipt_never_uses_tracked_extract_as_fallback(self):
        stream = StringIO()
        with contextlib.redirect_stdout(stream):
            self.assertEqual(main(["--receipt", str(SCRIPT.with_suffix(".json"))]), 2)
        self.assertEqual(json.loads(stream.getvalue()), {"error": "INVALID_REPLAY_INPUT"})

    def test_private_receipt_requires_both_digest_and_matching_rows(self):
        baseline = module["read_json"](module["BASE"])
        trace = baseline["service"]
        raw = json.dumps({"events": trace["settled"] + trace["ui"]}).encode()
        verified = json.loads(json.dumps(baseline))
        verified["runs"]["single-service"]["sha256"] = module["sha256"](raw).hexdigest()
        fakes = {"read_json": lambda _: verified, "read_bytes": lambda _: raw}
        with patch.dict(module["recorded"].__globals__, fakes):
            self.assertTrue(module["recorded"](SCRIPT)["receiptVerified"])
            verified["service"]["ui"][1]["reads"] += 1
            with self.assertRaises(ValueError):
                module["recorded"](SCRIPT)

    def test_cli_has_no_network_or_write_dependency(self):
        with patch("socket.socket", side_effect=AssertionError), patch("subprocess.Popen", side_effect=AssertionError), \
             patch.object(Path, "write_text", side_effect=AssertionError), contextlib.redirect_stdout(StringIO()):
            self.assertEqual(main([]), 0)
        # Exercise validation even if the interpreter was started with -O.
        result = subprocess.run([sys.executable, "-B", "-O", str(SCRIPT), "--receipt", str(SCRIPT)],
                                capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 2)
        self.assertEqual(json.loads(result.stdout), {"error": "INVALID_REPLAY_INPUT"})
        self.assertFalse(result.stderr)


if __name__ == "__main__":
    unittest.main()
