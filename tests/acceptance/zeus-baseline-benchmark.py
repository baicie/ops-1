#!/usr/bin/env python3
"""Collect one fixed, local development baseline. Never a release comparison."""
import argparse
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import signal
import subprocess
import sys

HERE = Path(__file__).resolve().parent
LOCAL = runpy.run_path(str(HERE / "cluster-observation-local.py"))
BENCH = runpy.run_path(str(HERE / "zeus-benchmark.py"))
ROOT, report, digest = (LOCAL[key] for key in ("ROOT", "report", "digest"))
STATIC, check, MIB = (BENCH[key] for key in ("STATIC", "check", "MIB"))


def collect(site, browsers):
    args = site.args
    check(site.root.stat().st_mode & 0o077 == 0 and shutil.disk_usage(site.root).free >= 768 * MIB)
    check(site.url == f"http://127.0.0.1:{site.port}")
    kernel = digest(args.kernel)
    lock = digest(ROOT / "pnpm-lock.yaml")
    bundles = STATIC["snapshot_baseline"](site, ROOT, report, args.baseline_dir, args.baseline_sha256)
    check(all(bundle["lock"] == lock for bundle in bundles["a"].values()))
    STATIC["verify_files"](site, "a", bundles, kernel, digest)
    args.console_dist = STATIC["dist"](site, "a", "admin")
    args.ops_web_dist = STATIC["dist"](site, "a", "app")
    out = site.root / "measure"
    out.mkdir()
    site.init_db()
    site.start("off", bootstrap=True)
    BENCH["seed"](site)
    site.login("manager")
    expected = BENCH["preflight"](site)
    report("baseline-ready", kernel=kernel, lock=lock,
           **STATIC["static_checks"](site, "a", bundles, {}))
    evidence = {}
    for case, name, validate in (
        ("console", "console-zeus-benchmark.json", BENCH["sanitize_console"]),
        ("history", "ops-zeus-history-benchmark.json", BENCH["sanitize_history"]),
        ("ops", "ops-zeus-benchmark.json", BENCH["sanitize"]),
    ):
        report("baseline-sampling", case=case)
        args.console_benchmark = case == "console"
        app = "admin" if args.console_benchmark else "app"
        history = expected[1] if case == "history" else None
        ok = BENCH["measure"](site, None, ROOT, browsers, bundles, out, report, history)
        check(BENCH["preflight"](site) == expected)
        STATIC["verify_files"](site, "a", bundles, kernel, digest)
        check(digest(ROOT / "pnpm-lock.yaml") == lock)
        result, failures = validate(json.loads(STATIC["bounded_file"](out / name, MIB)), initial=True)
        manifest = json.loads((ROOT / "package.json").read_text())
        result.update(mode="initial", reportSha256=args.baseline_sha256, kernel=kernel, lock=lock,
                      fixture="private-kernel-synthetic-node", passed=ok and not failures,
                      pinnedPnpm=BENCH["version"](manifest["packageManager"].removeprefix("pnpm@")),
                      lockedVite=BENCH["version"](bundles["a"][app]["vite"]),
                      tree=bundles["a"][app]["tree"], failedGates=failures)
        report("baseline-measured", case=case, metrics=result["metrics"]["a"],
               passed=result["passed"], failedGates=failures,
               windows=result.get("windows"), hidden=result.get("hidden"))
        evidence[name] = result
    site.stop()
    check(site.kernel.poll() is not None)
    args.output.mkdir(mode=0o700)
    for name, result in evidence.items():
        with (args.output / name).open("x") as stream:
            json.dump(result, stream, indent=2, allow_nan=False)
    check(all(row["passed"] for row in evidence.values()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kernel", type=Path, required=True)
    parser.add_argument("--baseline-dir", type=Path, required=True, help="canonical path outside the repository")
    parser.add_argument("--baseline-sha256", required=True, help="independently pinned zeus-bundle.json digest")
    parser.add_argument("--output", type=Path, required=True, help="new private directory outside the repository")
    args = parser.parse_args()
    if os.geteuid() == 0 or not args.kernel.is_file() or not os.access(args.kernel, os.X_OK):
        parser.error("run as a non-root user with a local executable Kernel")
    args.kernel = args.kernel.resolve(strict=True)
    if not re.fullmatch(r"[a-f0-9]{64}", args.baseline_sha256):
        parser.error("expected a lowercase SHA-256 pin")
    if args.output.exists() or args.output.is_symlink() or not args.output.parent.is_dir():
        parser.error("output must be a new directory")
    args.output = args.output.resolve()
    parent = args.output.parent
    if (args.output.is_relative_to(ROOT) or args.output.is_relative_to(args.baseline_dir.resolve())
            or not re.fullmatch(r"[/A-Za-z0-9._-]+", str(parent)) or len(str(parent)) > 70):
        parser.error("use a short external output path suitable for a private PostgreSQL socket")
    cache = "Library/Caches" if sys.platform == "darwin" else ".cache"
    browsers = Path(os.environ.get("PLAYWRIGHT_BROWSERS_PATH", Path.home() / cache / "ms-playwright"))
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    scratch = subprocess.check_output(["mktemp", "-d", str(parent / "z-bm.XXXXXXXX")], text=True).strip()
    site = LOCAL["Site"](args, Path(scratch).resolve())
    try:
        collect(site, browsers)
    except Exception as error:
        report("failed", error=type(error).__name__)
        return 1
    finally:
        site.close()
    report("passed", scope="initial baseline, loopback Kernel, synthetic offline node, simulated visibility")
    return 0


if __name__ == "__main__":
    sys.exit(main())
