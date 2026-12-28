"""Development baselines never claim to have passed a two-release comparison."""
from copy import deepcopy
from pathlib import Path
import runpy
import unittest
from unittest.mock import Mock, patch

HERE = Path(__file__).resolve().parent
STATIC = runpy.run_path(str(HERE / "zeus-rollback.py"))
BENCH = runpy.run_path(str(HERE / "zeus-benchmark.py"))


class PairedRelease(unittest.TestCase):
    def test_identical_control_with_a_real_change_does_not_allow_rollback_or_collisions(self):
        def version(name):
            return dict(module=name, html=name, files={name: name, "shared.js": "common"})
        first = dict(admin=version("console"), app=version("old"))
        next_build = dict(admin=version("console"), app=version("new"))
        pair = dict(a=first, b=next_build)
        self.assertEqual(BENCH["changed_apps"](pair), ["app"])
        with self.assertRaises(RuntimeError):
            STATIC["require_distinct"](pair)
        with self.assertRaises(RuntimeError):
            BENCH["changed_apps"](dict(a=first, b=deepcopy(first)))
        for app in ("admin", "app"):
            altered = deepcopy(pair)
            altered["b"][app]["files"]["shared.js"] = "changed"
            with self.subTest(app=app), self.assertRaises(RuntimeError):
                BENCH["changed_apps"](altered)


class FirstRelease(unittest.TestCase):
    def test_snapshot_requires_one_external_canonical_directory_and_pin(self):
        root = HERE.parents[1]
        snapshot = STATIC["snapshot_baseline"]
        site = Mock(root=root / "tests")
        with patch.dict(snapshot.__globals__, {"snapshot_records": Mock(return_value={"a": {}})}):
            good, pin = root / "apps", "a" * 64
            self.assertEqual(snapshot(site, root / "docs", Mock(), good, pin), {"a": {}})
            for source, digest in [(root, pin), (root / "docs", pin), (HERE, pin),
                                   (Path("apps"), pin), (good / ".." / "apps", pin),
                                   (good, None), (good, "z" * 64), (good, "abc")]:
                with self.subTest(source=source, pin=digest), self.assertRaises(RuntimeError):
                    snapshot(site, root / "docs", Mock(), source, digest)

    def test_unexpected_contents_prevent_any_setup(self):
        snapshot = STATIC["snapshot_baseline"]
        root = HERE.parents[1]
        site = Mock(root=HERE)
        with self.assertRaises(RuntimeError):
            snapshot(site, root / "docs", Mock(), root / "packages", "a" * 64)
        site.start.assert_not_called()
        site.init_db.assert_not_called()

    def test_wrong_pin_fails_before_lock_or_assets_are_read(self):
        root = HERE.parents[1]
        site = Mock(root=HERE)
        snapshot = STATIC["snapshot_baseline"]
        names = ("ops-web", "platform-console", "pnpm-lock.yaml", "zeus-bundle.json")
        source = root / "packages"
        read = Mock(return_value=b"{}")
        with patch.dict(snapshot.__globals__, {"bounded_file": read}), \
                patch.object(Path, "iterdir", return_value=[source / name for name in names]):
            with self.assertRaises(RuntimeError):
                snapshot(site, root / "docs", Mock(), source, "a" * 64)
        read.assert_called_once_with(source / "zeus-bundle.json", 4 * STATIC["MIB"])

    def test_existing_private_destination_and_links_are_refused(self):
        root = HERE.parents[1]
        snapshot = STATIC["snapshot_baseline"]
        source = root / "apps"
        site = Mock(root=HERE)
        with patch.object(Path, "is_symlink", return_value=True), self.assertRaises(RuntimeError):
            snapshot(site, root / "docs", Mock(), source, "a" * 64)
        with patch.object(Path, "exists", return_value=True), \
                patch.object(Path, "iterdir") as inspect, self.assertRaises(RuntimeError):
            snapshot(site, root / "docs", Mock(), source, "a" * 64)
        inspect.assert_not_called()


def fixture(config):
    return dict(startedAt="2026-12-27T05:00:00.000Z", generatedAt="2026-12-27T05:10:00.000Z",
                node="v22.23.3", browser="156.1.2.3", config=config, initial=True,
                fixture="private-postgresql-offline-node")


def rounds(**fields):
    return [dict(side="a", warmup=warm, round=i, ok=True, **fields)
            for warm, count in ((True, 3), (False, 20)) for i in range(1, count + 1)]


class Samples(unittest.TestCase):
    def test_history_single_release_does_not_report_a_ratio(self):
        raw = fixture(BENCH["HISTORY_CONFIG"])
        raw["samples"] = rounds(clickMs=1, requestMs=4, responseEndMs=7, chartCommitMs=8)
        raw["samples"][0]["chartCommitMs"] = 100
        raw["samples"][-1]["chartCommitMs"] = 30
        value, failures = BENCH["sanitize_history"](raw, initial=True)
        self.assertEqual(failures, [])
        self.assertEqual(value["metrics"], {"a": {"responseToChartCommitMs": dict(
            n=20, median=1, p95=1, min=1, max=23)}})
        self.assertNotIn("p95Ratio", value)
        with self.assertRaises(RuntimeError):
            BENCH["sanitize_history"](raw)
        for rows in (raw["samples"][:-1], raw["samples"][::-1], raw["samples"] * 2):
            with self.assertRaises(RuntimeError):
                BENCH["sanitize_history"]({**raw, "samples": rows}, initial=True)
        for change in (dict(side="b"), dict(chartCommitMs=float("inf")), dict(requestMs=20)):
            bad = deepcopy(raw)
            bad["samples"][4].update(change)
            with self.assertRaises(RuntimeError):
                BENCH["sanitize_history"](bad, initial=True)

    def test_omitted_or_failed_read_does_not_pass(self):
        raw = fixture(BENCH["INITIAL_CONSOLE_CONFIG"])
        raw["samples"] = rounds(firstOverviewStartMs=2, firstOverviewEndMs=3, coldStartMs=4,
                                overviewReads=1, scripts=2, compatibilityRequests=0,
                                gzipBodyBytes=280, jsBytesConsole=400)
        value, failures = BENCH["sanitize_console"](raw, initial=True)
        self.assertEqual(failures, [])
        self.assertNotIn("p95Ratio", value)
        self.assertNotIn("maxP95Ratio", value["config"])
        for change in (dict(overviewReads=2), dict(compatibilityRequests=1), dict(jsBytesConsole=1)):
            bad = deepcopy(raw)
            bad["samples"][0].update(change)
            with self.assertRaises(RuntimeError):
                BENCH["sanitize_console"](bad, initial=True)
        raw["samples"][0].update(ok=False, stage="CLOSE")
        raw["samples"][-1].update(ok=False, stage="AUTH")
        metrics, failures = BENCH["sanitize_console"](raw, initial=True)
        self.assertEqual(failures, ["incomplete", "warmup"])
        self.assertEqual(metrics["metrics"]["a"]["coldStartMs"], {"n": 19})

    def test_keep_foreground_and_hidden_budgets_without_comparison(self):
        raw = fixture(BENCH["CONFIG"])
        raw.update(coldStartSamples={"a": [dict(ok=True, round=i, coldStartMs=15,
                   responseToCommitMs=3, jsBytesFleet=101) for i in range(1, 21)]},
                   nodeWarmups={"a": [dict(ok=True, round=i) for i in range(1, 4)]},
                   nodeTransferSamples={"a": [dict(ok=True, round=i, coldStartMs=18,
                       phases=dict(entryEndMs=2, authStartMs=3, authEndMs=5, requestStartMs=6, responseEndMs=14),
                       jsBytesNode=102) for i in range(1, 21)]},
                   hidden={"a": dict(hiddenNewRequests=0, resumedRequests=1)},
                   windows=dict(fleet={"a": dict(fleet=13, totalOps=13, otherOps=0)},
                                node={"a": dict(node=7, instances=7, history=1, audit=1,
                                                totalOps=16, otherOps=0)}))
        raw["metrics"] = {"a": {k: dict(n=20, median=v, p95=v, min=v, max=v) for k, v in
                           dict(coldStartMs=15, responseToCommitMs=3, jsBytesFleet=101,
                                jsBytesNode=102, nodeColdStartMs=18).items()}}
        value, failures = BENCH["sanitize"](raw, initial=True)
        self.assertEqual(failures, [])
        self.assertEqual(set(value["metrics"]), {"a"})
        with self.assertRaises(RuntimeError):
            BENCH["sanitize"](raw)
        tamper = deepcopy(raw)
        tamper["nodeWarmups"]["a"].pop()
        with self.assertRaises(RuntimeError):
            BENCH["sanitize"](tamper, initial=True)
        tamper = deepcopy(raw)
        tamper["nodeTransferSamples"]["a"][0]["phases"]["requestStartMs"] = 15
        with self.assertRaises(RuntimeError):
            BENCH["sanitize"](tamper, initial=True)
        tamper = deepcopy(raw)
        tamper["metrics"]["a"]["coldStartMs"]["p95"] = 1
        with self.assertRaises(RuntimeError):
            BENCH["sanitize"](tamper, initial=True)
        paired = deepcopy(raw)
        paired["initial"] = False
        for source in (paired["metrics"], paired["coldStartSamples"], paired["nodeTransferSamples"],
                       paired["nodeWarmups"], paired["windows"]["fleet"], paired["windows"]["node"], paired["hidden"]):
            source["b"] = deepcopy(source["a"])
        observed, failures = BENCH["sanitize"](paired)
        self.assertEqual(failures, [])
        for key in ("startedAt", "nodeWarmups", "nodeTransferSamples"):
            self.assertEqual(observed[key], paired[key])
        bad = deepcopy(paired)
        bad["nodeWarmups"]["b"][0]["ok"] = False
        with self.assertRaises(RuntimeError):
            BENCH["sanitize"](bad)
        paired["nodeTransferSamples"]["a"][19]["phases"]["authStartMs"] = 1
        with self.assertRaises(RuntimeError):
            BENCH["sanitize"](paired)
        raw["windows"]["fleet"]["a"].update(fleet=14, totalOps=14)
        raw["hidden"]["a"]["hiddenNewRequests"] = 1
        self.assertEqual(BENCH["sanitize"](raw, initial=True)[1], ["fleet", "hidden"])

    def test_comparison_still_requires_both_sides_and_fails_on_regression(self):
        raw = fixture(BENCH["HISTORY_CONFIG"])
        raw.pop("initial")
        samples = rounds(clickMs=1, requestMs=4, responseEndMs=7, chartCommitMs=8)
        raw["samples"] = []
        for item in samples:
            pair = [item, {**item, "side": "b", "chartCommitMs": 9}]
            raw["samples"].extend(pair if item["round"] % 2 else reversed(pair))
        result, failures = BENCH["sanitize_history"](raw)
        self.assertEqual(failures, ["responseToChartCommitMs"])
        self.assertEqual(result["p95Ratio"], 2)
        with self.assertRaises(RuntimeError):
            BENCH["sanitize_history"](raw, initial=True)


if __name__ == "__main__":
    unittest.main()
