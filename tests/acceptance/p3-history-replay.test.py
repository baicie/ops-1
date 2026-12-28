"""Tests for the pinned P3 projection and the offline command's refusal path."""
import contextlib
from io import StringIO
import json
from pathlib import Path
import runpy
import subprocess
import sys
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).with_name("p3-history-replay.py")
p3 = runpy.run_path(str(SCRIPT))
source = p3["SOURCE"]
model = p3["MODEL"]


class P3HistoryReplay(unittest.TestCase):
    def test_pinned_source_makes_one_deterministic_redacted_projection(self):
        rows, provenance = p3["load"]()
        self.assertEqual(provenance["samplesSha256"],
                         "53fb7807247233efb8ecfe660f10c944331e8cace4c33b3d90acf8ce96c7ab95")
        record = model["read_json"](source)
        raw = [e for e in record["events"] if e["event"] == "settled"]
        self.assertEqual(len(rows), 4)
        for row, event in zip(rows, raw):
            self.assertEqual(set(row), {*p3["CLOCKS"], "seq", "code", "durationMs", "reason", "alert"})
            self.assertNotEqual(row["occurredAt"], row["observedAt"])
            for clock in p3["CLOCKS"]:
                self.assertEqual(row[clock], event[clock])

    def test_four_steps_and_original_scenarios(self):
        output = p3["report"]()
        self.assertTrue(output["passed"] and output["legacyPassed"])
        self.assertEqual(output["recorded"]["incidents"], [])
        steps = output["recorded"]["steps"]
        self.assertEqual([s["actual"] for s in steps], ["HEALTHY", "ALERT", "UNCONFIRMED", "CLEAR"])
        self.assertEqual([s["actualAlert"] for s in steps], [None, "active", "unconfirmed", None])
        previous = model["report"]()
        self.assertEqual(previous["recorded"]["source"], "P012_SINGLE_SERVICE")
        self.assertEqual(output["simulated"], previous["simulated"])
        self.assertEqual(len(output["simulated"]), 12)
        self.assertEqual(sum(len(c["steps"]) for c in output["simulated"].values()), 105)

    def test_cli_deterministic_no_path_or_private_identity(self):
        command = [sys.executable, "-B", SCRIPT]
        a = subprocess.check_output(command)
        b = subprocess.check_output([*command, "--receipt", source])
        self.assertEqual(a, b)
        self.assertEqual(json.loads(a), p3["report"]())
        for forbidden in (b"attemptId", b"hostOrdinal", b"signature", b"publicKey", b"targetId",
                          b"workspaceId", b"token", b"http://", b"https://", str(source).encode()):
            self.assertNotIn(forbidden, a)

    def reject(self, args):
        out = StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(p3["main"](args), 2)
        self.assertEqual(out.getvalue(), '{"error":"INVALID_REPLAY_INPUT"}\n')

    def test_untrusted_cli_and_mismatched_source(self):
        for args in (["--receipt"], ["--sha256", "bogus"], ["--receipt", str(model["BASE"])],
                     ["--receipt", str(source.parent)], ["--receipt", "missing-private-name.json"]):
            with self.subTest(args=args):
                self.reject(args)
        with patch.dict(model, {"read_bytes": lambda _: source.read_bytes() + b" "}):
            self.reject([])

    def test_semantics_do_not_depend_only_on_the_file_hash(self):
        for event, key, value in (
            ("settled", "seq", 5), ("settled", "code", 503), ("settled", "epoch", 2),
            ("settled", "generation", 2), ("settled", "phase", "DISCARDED"),
            ("settled", "observedAt", "2026-12-27T13:46:59Z"),
            ("settled", "scheduledAt", "2026-12-27T13:46:58.854Z"),
            ("ui", "state", "UNKNOWN"), ("ui", "alert", "active"),
            ("stopped", "attempts", 5), ("stopped", "missed", 1), ("target-exit-trace", "rows", []),
        ):
            with self.subTest(event=event, key=key):
                data = model["read_json"](source)
                next(row for row in data["events"] if row["event"] == event)[key] = value
                with self.assertRaises(ValueError):
                    p3["project"](data)

    def test_duplicate_attempt_or_reordered_trace_rejected(self):
        for key in ("attemptId", "seq"):
            raw = model["read_json"](source)
            settled = [event for event in raw["events"] if event["event"] == "settled"]
            settled[2][key] = settled[1][key]
            with self.assertRaises(ValueError):
                p3["project"](raw)


if __name__ == "__main__":
    unittest.main()
