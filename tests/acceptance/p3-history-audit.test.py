"""Offline evidence review. Original local logs are never required in CI."""
import contextlib
from io import StringIO
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch

audit = runpy.run_path(str(Path(__file__).with_name("p3-history-audit.py")))
read, decode, verify = (audit[k] for k in ("read", "decode", "verify"))
public = audit["PUBLIC"]


class HistoryEvidence(unittest.TestCase):
    def test_public_verification_has_no_private_claim(self):
        result = verify()
        self.assertFalse(result["privateFilesChecked"])
        self.assertFalse(result["pluginLogChecked"])
        self.assertEqual(result["verified"], ["P8.3-C9", "Z4-C9"])
        self.assertEqual([window["pages"] for window in result["summary"]], [5, 29, 116])
        self.assertEqual([window["nextP95Ms"] for window in result["summary"]], [18.1, 18.5, 139.5])
        self.assertEqual(result["pending"], 0)

    def test_constant_shift_applies_to_both_clocks_and_all_slots(self):
        replay = decode(read(public))["replay"]
        self.assertEqual([row["id"] for row in replay["attempts"]], [f"P3-S{i:02d}" for i in range(1, 5)])
        ms = audit["millis"]
        for row in replay["attempts"]:
            offsets = [ms(row["shifted"][k]) - ms(row[k]) for k in audit["P3"]["CLOCKS"]]
            self.assertEqual(offsets, [replay["shiftMs"]] * 5)

    def test_recalculate_does_not_trust_recorded_percentiles(self):
        data = decode(read(public))["benchmark"]
        data["windows"][0]["nextMs"][-1] = 11999
        self.assertNotEqual(audit["stats"](data["windows"], data["limits"]), data["summary"])

    def test_incomplete_pages_budget_or_disclosure_fail(self):
        for key in ("missing", "duplicate", "boundary", "latency", "leak", "cap", "nonfinite"):
            data = decode(read(public))["benchmark"]
            last = data["windows"][-1]
            if key == "missing":
                last["requestMs"].pop()
            elif key == "duplicate":
                last["samples"] += 1
            elif key == "boundary":
                last["boundaries"].pop()
            elif key == "latency":
                last["requestMs"][0] = 2001
            elif key == "leak":
                data["limits"]["resurfaced"] = True
            elif key == "cap":
                data["limits"]["browserPeak61s"] = 61
            elif key == "nonfinite":
                last["nextMs"][0] = float("nan")
            with self.subTest(key=key), self.assertRaises(ValueError):
                audit["stats"](data["windows"], data["limits"])

    def test_changed_manifest_and_fake_private_receipts_refused(self):
        with patch.dict(verify.__globals__, {"read": lambda _: read(public) + b" "}):
            with self.assertRaises(ValueError):
                verify()
        for inputs in ((b"{}", None), (None, b"{}"), (b"{}", b"{}")):
            with self.assertRaises(ValueError):
                verify(*inputs)

    def test_wrong_plugin_bytes_and_unpaired_private_inputs_fail(self):
        plugins = audit["verify_plugins"]
        for name in ("hello-ops", "data-catalog", "data-integration"):
            manifest = decode(read(public))
            manifest["pluginUi"]["assets"][name]["jsDigest"] = "sha256:" + "0" * 64
            with self.subTest(name=name), self.assertRaises(ValueError):
                plugins(manifest)
        with self.assertRaises(ValueError):
            verify(plugins=b"{}")
        with self.assertRaises(ValueError):
            plugins(decode(read(public)), b"{}")

    def test_previous_receipts_are_pinned_individually(self):
        for suffix in ("c6", "c7", "c8"):
            changed = public.with_name(f"p678-history-{suffix}.json")

            def substitute(path):
                return read(path) + (b" " if path == changed else b"")

            with self.subTest(candidate=suffix), patch.dict(verify.__globals__, {"read": substitute}):
                with self.assertRaises(ValueError):
                    verify()

    def test_cli_does_not_echo_failed_input(self):
        for args in (["--history", "private"], ["--offline", "private"],
                     ["--history", str(public), "--offline", str(public)]):
            out = StringIO()
            with contextlib.redirect_stdout(out):
                self.assertEqual(audit["main"](args), 2)
            self.assertEqual(out.getvalue(), '{"error":"INVALID_HISTORY_EVIDENCE"}\n')


if __name__ == "__main__":
    unittest.main()
