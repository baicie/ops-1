#!/usr/bin/env python3
"""Counterfactuals for `check_cluster_observation.py` / `.mjs` (C1).

Every mutation runs against a throw-away copy of the contract inputs under the
OS temp directory; the checked-in contracts are never touched. Each case first
proves the checker fails on the mutation and then restores the copy and proves
it passes again.

Run: python3 tests/contract/test_cluster_observation_check.py
Requires: node (>= 18), PyYAML, jsonschema, cryptography.
"""
from __future__ import annotations

import base64
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CHECKER = ROOT / "tests" / "contract" / "check_cluster_observation.py"
NODE_CHECKER = ROOT / "tests" / "contract" / "check_cluster_observation.mjs"
FIXTURE_REL = Path("contracts") / "examples" / "cluster-observation-v1.json"
COPIED_CONTRACTS = (
    "schema/cluster-observation.v1.schema.json",
    "schema/plugin-manifest.v1.schema.json",
    "examples/cluster-observation-v1.json",
    "openapi/ops-clusters-v1.yaml",
    "openapi/http-probe-v1.yaml",
)


def b64url_decode(segment: str) -> bytes:
    return base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4))


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


class ClusterObservationCheckTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = Path(tempfile.mkdtemp(prefix="ow-c1-"))
        self.addCleanup(shutil.rmtree, self.temp, True)
        for rel in COPIED_CONTRACTS:
            target = self.temp / "contracts" / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / "contracts" / rel, target)
        self.fixture_path = self.temp / FIXTURE_REL

    def run_checker(self, root: Path | None = None) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(CHECKER), "--root", str(root or self.temp)],
            capture_output=True,
            text=True,
            check=False,
        )

    def run_node(self, root: Path | None = None) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["node", str(NODE_CHECKER), "--root", str(root or self.temp)],
            capture_output=True,
            text=True,
            check=False,
        )

    def read_fixture(self) -> dict:
        return json.loads(self.fixture_path.read_text())

    def write_fixture(self, fixture: dict) -> None:
        self.fixture_path.write_text(json.dumps(fixture, ensure_ascii=False, indent=2) + "\n")

    def assert_fails_then_restores(self, original: bytes, mutate) -> subprocess.CompletedProcess[str]:
        """Apply mutate, prove the checker fails, restore the exact bytes and pass."""
        mutate()
        failed = self.run_checker()
        self.assertNotEqual(failed.returncode, 0, failed.stdout + failed.stderr)
        self.fixture_path.write_bytes(original)
        restored = self.run_checker()
        self.assertEqual(restored.returncode, 0, restored.stdout + restored.stderr)
        return failed

    def test_checked_in_contracts_pass_both_checkers(self) -> None:
        python = self.run_checker()
        self.assertEqual(python.returncode, 0, python.stdout + python.stderr)
        self.assertIn("OK: 6 operations, 12 valid, 15 rejected, manifest, Ed25519 valid + tamper rejected", python.stdout)
        node = self.run_node()
        self.assertEqual(node.returncode, 0, node.stdout + node.stderr)
        self.assertIn("Node cross-check OK", node.stdout)

    def test_history_scope_and_unknown_fields_fail_closed(self) -> None:
        original = self.fixture_path.read_bytes()

        def change_target() -> None:
            fixture = self.read_fixture()
            fixture["valid"]["TargetHistory"]["targetId"] = fixture["valid"]["TargetView"]["targetId"]
            self.write_fixture(fixture)

        def leak_route() -> None:
            fixture = self.read_fixture()
            fixture["valid"]["TargetHistory"]["items"][0]["routeKey"] = "private"
            self.write_fixture(fixture)

        for change in (change_target, leak_route):
            failed = self.assert_fails_then_restores(original, change)
            self.assertIn("TargetHistory", failed.stdout)

    def test_missing_sample_fails_closed(self) -> None:
        original = self.fixture_path.read_bytes()
        failed = self.assert_fails_then_restores(original, lambda: self.write_fixture({
            **self.read_fixture(),
            "valid": {k: v for k, v in self.read_fixture()["valid"].items() if k != "ProbeRequest"},
        }))
        self.assertIn("ProbeRequest", failed.stdout)

        # The independent Node cross-check must also fail on the missing sample.
        self.write_fixture({
            **self.read_fixture(),
            "valid": {k: v for k, v in self.read_fixture()["valid"].items() if k != "ProbeRequest"},
        })
        node = self.run_node()
        self.assertNotEqual(node.returncode, 0, node.stdout + node.stderr)
        self.fixture_path.write_bytes(original)

    def test_tampered_signature_fails_closed(self) -> None:
        original = self.fixture_path.read_bytes()

        def tamper() -> None:
            fixture = self.read_fixture()
            prefix, payload, signature = fixture["valid"]["ProbeRequest"]["ticket"].split(".")
            raw = bytearray(b64url_decode(signature))
            raw[0] ^= 0xFF
            fixture["valid"]["ProbeRequest"]["ticket"] = ".".join([prefix, payload, b64url_encode(bytes(raw))])
            self.write_fixture(fixture)

        failed = self.assert_fails_then_restores(original, tamper)
        self.assertIn("signature", failed.stdout.lower())

        tamper()
        node = self.run_node()
        self.assertNotEqual(node.returncode, 0, node.stdout + node.stderr)
        self.fixture_path.write_bytes(original)

    def test_wrong_prefix_fails_closed(self) -> None:
        original = self.fixture_path.read_bytes()

        def wrong_prefix() -> None:
            fixture = self.read_fixture()
            prefix, payload, signature = fixture["valid"]["ProbeRequest"]["ticket"].split(".")
            fixture["valid"]["ProbeRequest"]["ticket"] = ".".join(["owa2", payload, signature])
            self.write_fixture(fixture)

        failed = self.assert_fails_then_restores(original, wrong_prefix)
        self.assertIn("prefix", failed.stdout.lower())

        wrong_prefix()
        node = self.run_node()
        self.assertNotEqual(node.returncode, 0, node.stdout + node.stderr)
        self.fixture_path.write_bytes(original)

    def test_accepted_invalid_fixture_fails_closed(self) -> None:
        original = self.fixture_path.read_bytes()

        def make_invalid_row_valid() -> None:
            fixture = self.read_fixture()
            first = fixture["invalid"][0]
            self.assertEqual(first["type"], "DesiredTarget")
            # Removing the unknown `url` field leaves a valid DesiredTarget; the
            # row must then be reported as an invalid fixture that was accepted.
            first["input"].pop("url")
            self.write_fixture(fixture)

        failed = self.assert_fails_then_restores(original, make_invalid_row_valid)
        self.assertIn("ACCEPTED", failed.stdout)

        # The Node cross-check only covers the signature/ticket consistency and
        # still passes: the schema gate is the Python checker's responsibility.
        make_invalid_row_valid()
        node = self.run_node()
        self.assertEqual(node.returncode, 0, node.stdout + node.stderr)
        self.fixture_path.write_bytes(original)

    def test_history_is_a_bounded_authenticated_get(self) -> None:
        openapi = self.temp / "contracts" / "openapi" / "ops-clusters-v1.yaml"
        original = openapi.read_text()
        for name, value in [
            ("    get:\n      operationId: getOpsTargetHistory",
             "    put:\n      operationId: getOpsTargetHistory"),
            ("      operationId: getOpsTargetHistory",
             "      operationId: getOpsTargetHistory\n      security: []"),
            ("maximum: 100, default: 100", "maximum: 1000, default: 100"),
            ("#/$defs/TargetHistory", "#/$defs/ClusterDetail"),
        ]:
            with self.subTest(name=name):
                changed = original.replace(name, value, 1)
                self.assertNotEqual(changed, original)
                openapi.write_text(changed)
                try:
                    failed = self.run_checker()
                    self.assertNotEqual(failed.returncode, 0, failed.stdout + failed.stderr)
                    self.assertIn("getOpsTargetHistory", failed.stdout)
                finally:
                    openapi.write_text(original)
        restored = self.run_checker()
        self.assertEqual(restored.returncode, 0, restored.stdout + restored.stderr)

    def test_a_broken_openapi_operation_fails_closed(self) -> None:
        openapi = self.temp / "contracts" / "openapi" / "ops-clusters-v1.yaml"
        original = openapi.read_bytes()
        text = original.decode("utf-8")
        mutated = text.replace("      operationId: listOpsClusters\n", "", 1)
        self.assertNotEqual(mutated, text)
        openapi.write_text(mutated)
        try:
            failed = self.run_checker()
            self.assertNotEqual(failed.returncode, 0, failed.stdout + failed.stderr)
            self.assertIn("listOpsClusters", failed.stdout)
        finally:
            openapi.write_bytes(original)
        restored = self.run_checker()
        self.assertEqual(restored.returncode, 0, restored.stdout + restored.stderr)


if __name__ == "__main__":
    unittest.main()
