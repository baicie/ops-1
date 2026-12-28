"""Test A-B-A driver ordering and viewer safeguards without opening a site."""
from copy import deepcopy
from io import BytesIO
import json
from pathlib import Path
import runpy
import subprocess
import unittest
from unittest.mock import MagicMock, Mock, call, patch

DRIVER = runpy.run_path(str(Path(__file__).with_name("zeus-rollback.py")))


def fixture(write):
    site = MagicMock()
    site.root.parent = Path("/tmp").resolve()
    site.root.name = "ow-zeus-test0000"
    site.root.stat.return_value.st_mode = 0o700
    site.port, site.url = 12345, "http://127.0.0.1:12345"
    site.args.platform_only, site.args.rollback, site.args.rollback_write = False, True, write
    site.env, site.users = {}, {"manager": {}, "viewer": {"userId": "viewer"}}
    site.kernel.poll.return_value = None
    return site



class FirstBaseline(unittest.TestCase):
    def phase(self, phase, result):
        data = f"verified {phase} {json.dumps(result)}\n".encode()
        browser = Mock(stdin=BytesIO(), stdout=BytesIO(data))
        apps = {"admin": {"module": "/admin/assets/same.js"}, "app": {"module": "/app/assets/exact.js"}}
        with patch("select.select", return_value=([browser.stdout], [], [])):
            return DRIVER["browser_phase"](browser, dict(phase=phase, build="a", assets=apps), {"a": apps}, Mock())

    def test_single_version_restores_only_original_modules(self):
        expected = {"admin": "/admin/assets/same.js", "app": "/app/assets/exact.js"}
        self.assertEqual(self.phase("initial", {}), {})
        self.assertEqual(self.phase("restore", expected), expected)
        for invalid in ({}, {"admin": expected["admin"]}, {**expected, "app": "/app/assets/different.js"}):
            with self.assertRaises(RuntimeError):
                self.phase("restore", invalid)
        with self.assertRaises(RuntimeError):
            self.phase("upgrade", expected)


class Releases(unittest.TestCase):
    def test_switching_and_measurement_require_two_external_pins_before_setup(self):
        main = runpy.run_path(str(Path(__file__).with_name("zeus-local.py")))["main"]
        args = ["--previous-dir", "/previous", "--current-dir", "/current",
                "--previous-sha256", "a" * 64, "--current-sha256", "a" * 64]
        for mode in (["--rollback"], ["--platform-only"], ["--benchmark", "results"]):
            for supplied in ([], args[:4], args, [*args[:-1], "not-a-pin"]):
                with self.subTest(mode=mode, supplied=supplied), patch("sys.stderr"), \
                        patch("subprocess.check_output") as setup, \
                        patch("sys.argv", ["zeus-local", "--kernel", "unused", *mode, *supplied]):
                    with self.assertRaises(SystemExit) as result:
                        main()
                    self.assertEqual(result.exception.code, 2)
                    setup.assert_not_called()

    def test_repository_scratch_relative_overlapping_and_duplicate_sources_are_rejected(self):
        root = Path(__file__).resolve().parents[2]
        # Exercise the path guard on existing directories without reading their contents.
        scratch = root / "tests/ci"
        a, b = root / "packages", root / "apps"
        args = Mock(previous_dir=a, current_dir=b, previous_sha256="a" * 64, current_sha256="b" * 64)
        self.assertEqual(len(DRIVER["releases"](args, root / "contracts", scratch)), 2)
        with self.assertRaises(RuntimeError):
            DRIVER["releases"](args, root, scratch)
        for forbidden in (None, Path("apps"), a, a / "ui", scratch, root):
            args.current_dir = forbidden
            with self.subTest(source=forbidden), self.assertRaises(RuntimeError):
                DRIVER["releases"](args, root / "contracts", scratch)

    def test_stale_tab_identity_and_collision_checks(self):
        def item(module, html, digest, shared):
            return dict(admin=dict(module=module, html=html, files={module: digest, "shared.js": shared}))
        first = item("x.js", "a", "hash-x", "common")
        DRIVER["require_distinct"](dict(a=first, b=item("y.js", "b", "hash-y", "common")))
        for other in (first, item("x.js", "b", "hash-y", "common"), item("y.js", "a", "hash-y", "common"),
                      item("y.js", "b", "hash-x", "common"), item("y.js", "b", "hash-y", "changed")):
            with self.subTest(other=other), self.assertRaises(RuntimeError):
                DRIVER["require_distinct"](dict(a=first, b=other))

    def test_pinned_claim_cannot_replace_a_fresh_native_graph_audit(self):
        site = fixture(False)
        file = dict(name="assets/main.js", bytes={"raw": 1}, sha256="script", native=True, button=True)
        app = dict(files=[file], locked={"vite": "8.3.8"}, issues=[], unresolvedDynamic=0,
                   entries=[file["name"]], html=dict(sha256="entry", bytes={"raw": 2}))
        report = dict(format="opsweave-zeus-bundle-v1", target="platform", lockSha256="locked",
                      issues=[], apps={"platform-console": app})
        bundle = dict(admin=dict(files={"/admin/assets/main.js": "script", "/admin/index.html": "entry"},
                                 html="entry"))
        def audit(pinned, status=0):
            with patch("subprocess.run", return_value=Mock(returncode=status, stdout=json.dumps(report).encode())):
                DRIVER["verify_release"](site, Path.cwd(), "a", pinned, "platform", bundle)
        audit(report)
        with self.assertRaises(RuntimeError):
            audit(report, status=1)
        for change in ({"issues": ["broken"]}, {"target": "runtime"}, {"lockSha256": "other"}, {"apps": {}}):
            with self.subTest(change=change), self.assertRaises(RuntimeError):
                audit({**report, **change})
        for key, value in (("sha256", "other"), ("native", False), ("bytes", {"raw": 2})):
            changed = deepcopy(report)
            changed["apps"]["platform-console"]["files"][0][key] = value
            with self.subTest(field=key), self.assertRaises(RuntimeError):
                audit(changed)
        site.start.assert_not_called()
        site.init_db.assert_not_called()

    def test_every_stale_tab_must_probe_a_pinned_obsolete_script_in_both_directions(self):
        def phase(name, path):
            assets = {"admin": {"files": {"/admin/assets/shared.js": "common"}}}
            old = {"admin": {"files": {"/admin/assets/shared.js": "common", "/admin/assets/old.js": "old"}}}
            response = json.dumps({"admin": path} if path else {})
            browser = Mock(stdin=BytesIO(), stdout=BytesIO(f"verified {name} {response}\n".encode()))
            with patch("select.select", return_value=([browser.stdout], [], [])):
                return DRIVER["browser_phase"](browser, dict(phase=name, assets=assets), dict(a=old, b=old), Mock())
        for name in ("upgrade", "restore"):
            self.assertEqual(phase(name, "/admin/assets/old.js"), {"admin": "/admin/assets/old.js"})
            for path in (None, "/admin/assets/unknown.js", "/admin/assets/shared.js"):
                with self.subTest(phase=name, path=path), self.assertRaises(RuntimeError):
                    phase(name, path)


class Cleanup(unittest.TestCase):
    def test_broken_input_does_not_skip_reaping(self):
        browser = Mock()
        browser.stdin.close.side_effect = BrokenPipeError
        browser.poll.return_value = None
        browser.wait.side_effect = [subprocess.TimeoutExpired("browser", 10),
                                    subprocess.TimeoutExpired("browser", 5), -9]
        with self.assertRaises(BrokenPipeError):
            DRIVER["close_browser"](browser)
        browser.stdout.close.assert_called_once()
        self.assertEqual(browser.wait.call_args_list, [call(timeout=10), call(timeout=5), call(timeout=5)])
        browser.terminate.assert_called_once()
        browser.kill.assert_called_once()

    def test_upgrade_failure_restores_a_and_preserves_trigger(self):
        self.check_upgrade(False)

    def test_changed_a_cannot_be_restored(self):
        self.check_upgrade(True)

    def check_upgrade(self, changed):
        run = DRIVER["run"]
        report, site, browser = Mock(), fixture(False), Mock()
        trigger = BrokenPipeError("write")
        browser.stdin.close.side_effect = BrokenPipeError("close")
        browser.poll.return_value = 1
        verify = Mock(side_effect=[None, None, None, ValueError("changed") if changed else None])
        with patch.dict(run.__globals__, snapshot=Mock(return_value={"a": {}, "b": {}}),
                        budget=Mock(), static_checks=Mock(return_value={}), verify_files=verify,
                        state=Mock(return_value="identity"), browser_phase=Mock(side_effect=[{}, trigger])), \
                patch("shutil.disk_usage", return_value=Mock(free=2**30)), \
                patch("subprocess.Popen", return_value=browser):
            with self.assertRaises(BrokenPipeError) as failure:
                run(site, dict(report=report, digest=Mock(), ROOT=Path.cwd()), Path.cwd())
        self.assertIs(failure.exception, trigger)
        site.login.assert_not_called()
        site.api.assert_not_called()
        self.assertEqual([args[1] for args, _ in verify.call_args_list], ["a", "a", "b", "a"])
        self.assertEqual(site.start.call_count, 2 if changed else 3)
        events = [args[0] for args, _ in report.call_args_list]
        self.assertNotIn("passed", events)
        self.assertEqual(events[-3:], ["rollback-browser-cleanup-failed", "rollback-abort",
                                       "rollback-abort-restore-failed" if changed else "rollback-abort-restored"])


class Viewer(unittest.TestCase):
    def test_requires_full_rollback_before_setup(self):
        main = runpy.run_path(str(Path(__file__).with_name("zeus-local.py")))["main"]
        for extra in ([], ["--platform-only"], ["--legacy-check"]):
            with self.subTest(extra=extra), patch("sys.stderr"), patch("subprocess.check_output") as setup, \
                    patch("sys.argv", ["zeus-local", "--kernel", "unused", "--rollback-write", *extra]):
                with self.assertRaises(SystemExit) as result:
                    main()
                self.assertEqual(result.exception.code, 2)
                setup.assert_not_called()

    def test_refuse_nonempty_site(self):
        for row in ("3|1|0|0", "2|0|0|0", "2|1|1|0", "2|1|0|1"):
            site = fixture(True)
            site.sql.return_value = row
            with self.subTest(row=row), self.assertRaises(RuntimeError):
                DRIVER["create_viewer"](site)
            site.login.assert_not_called()
            site.api.assert_not_called()

    def test_unaudited_or_repeated_write_is_rejected(self):
        site = fixture(True)
        for row in ("viewer|8|t|3|1|1|0", "viewer|8|t|3|3|1|2", "viewer|8|t|3|2|1|0",
                    "other|8|t|3|2|1|1", "viewer|8|f|3|2|1|1"):
            site.sql.return_value = row
            with self.subTest(row=row), self.assertRaises(RuntimeError):
                DRIVER["viewer_version"](site, True)
        site.api.assert_not_called()

    def exercise(self, versions):
        run = DRIVER["run"]
        report, site, browser = Mock(), fixture(True), Mock()
        browser.wait.return_value = 0
        site.api.return_value = {"user": {"id": "viewer", "role": "viewer"}}
        site.sql.side_effect = [f"viewer|{v}|f|3|1|1|0" if index < 3 else f"viewer|{v}|t|3|2|1|1"
                                for index, v in enumerate(versions)]
        with patch.dict(run.__globals__, snapshot=Mock(return_value={"a": {}, "b": {}}),
                        budget=Mock(), static_checks=Mock(return_value={}), verify_files=Mock(),
                        state=Mock(return_value="identity"), browser_phase=Mock(return_value={}),
                        create_viewer=Mock(return_value="viewer")) as model, \
                patch("shutil.disk_usage", return_value=Mock(free=2**30)), \
                patch("subprocess.Popen", return_value=browser) as launch:
            run(site, dict(report=report, digest=Mock(), ROOT=Path.cwd()), Path.cwd())
            model["create_viewer"].assert_called_once_with(site)
            self.assertIn("--rollback-write", launch.call_args.args[0])
        return report, site

    def test_recovery_preserves_exactly_one_version_change(self):
        report, site = self.exercise([7, 7, 7, 8, 8, 8])
        self.assertEqual(site.api.call_args_list,
                         [call("viewer", "/api/v1/auth/me", status=s) for s in [200] * 3 + [401] * 3])
        writes = [kwargs["businessWrites"] for args, kwargs in report.call_args_list if args[0] == "rollback-verified"]
        self.assertEqual(writes, [1, 1, 0])

    def test_reject_missing_or_unexpected_version_change(self):
        for versions in ([7, 7, 7, 7], [7, 7, 8], [7, 7, 7, 8, 7], [7, 7, 7, 8, 8, 9]):
            with self.subTest(versions=versions), self.assertRaises(RuntimeError):
                self.exercise(versions)


if __name__ == "__main__":
    unittest.main()
