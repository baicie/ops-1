#!/usr/bin/env python3
"""Restore one pinned development build after a rejected private copy. No release claim."""
import argparse
import os
from pathlib import Path
import re
import runpy
import shutil
import signal
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
LOCAL = runpy.run_path(str(HERE / "cluster-observation-local.py"))
DRIVER = runpy.run_path(str(HERE / "zeus-rollback.py"))
ROOT, report, digest = (LOCAL[k] for k in ("ROOT", "report", "digest"))
check = DRIVER["check"]


def reject_damage(site, bundles, kernel):
    """Only corrupt the driver-owned copy, while the Kernel is stopped."""
    check(site.kernel.poll() is not None)
    bundle = bundles["a"]["admin"]
    path = DRIVER["dist"](site, "a", "admin") / bundle["module"].removeprefix("/admin/")
    check(path.resolve(strict=True) == path and path.is_relative_to(site.root / "a"))
    check(path.is_file() and path.stat().st_nlink == 1 and digest(path) == bundle["files"][bundle["module"]])
    path.chmod(0o600)
    with path.open("r+b") as stream:
        stream.write(b"invalid test copy")
    check(digest(path) != bundle["files"][bundle["module"]])
    try:
        DRIVER["verify_files"](site, "a", bundles, kernel, digest)
    except RuntimeError:
        check(digest(site.args.kernel) == kernel)
    else:
        raise RuntimeError("corrupt directory was accepted")
    # Keep the damaged tree separate for the lifetime of the private site.
    (site.root / "a").rename(site.root / "rejected-copy")
    report("baseline-rejected", reason="modified-module", served=False)


def run(site, browsers):
    args = site.args
    platform = args.platform_only
    check(site.root.parent == Path("/tmp").resolve() and re.fullmatch(r"ow-zeus-\w{8}", site.root.name))
    check(site.root.stat().st_mode & 0o077 == 0 and site.url == f"http://127.0.0.1:{site.port}")
    check(shutil.disk_usage(site.root).free >= 768 * DRIVER["MIB"])
    kernel = digest(args.kernel)
    lock = digest(ROOT / "pnpm-lock.yaml")
    report("baseline-start", product="platform" if platform else "runtime", kernel=kernel, lock=lock)

    def snapshot():
        assets = DRIVER["snapshot_baseline"](site, ROOT, report, args.baseline_dir, args.baseline_sha256,
                                              console_only=platform)
        check(all(item["lock"] == lock for item in assets["a"].values()))
        DRIVER["verify_files"](site, "a", assets, kernel, digest)
        return assets

    bundles = snapshot()
    site.init_db()
    (site.root / "origin").write_text(site.url)
    args.console_dist = DRIVER["dist"](site, "a", "admin")
    args.ops_web_dist = None if platform else DRIVER["dist"](site, "a", "app")
    cmd = ["node", str(HERE / "zeus-rollback.mjs"), "--initial-baseline",
           "--platform-only" if platform else "--check-write"]
    browser = subprocess.Popen(cmd, cwd=site.root, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL,
                               env=dict(site.env, PLAYWRIGHT_BROWSERS_PATH=str(browsers.resolve())))
    saved = None
    try:
        for first in (True, False):
            phase = "initial" if first else "restore"
            started = time.monotonic()
            if not first:
                reject_damage(site, bundles, kernel)
                check(snapshot() == bundles)
            DRIVER["budget"](site.root)
            site.start("off", bootstrap=first)
            if platform:
                DRIVER["platform_checks"](site, report)
            current = DRIVER["state"](site, first)
            checks = DRIVER["static_checks"](site, "a", bundles, {})
            request = dict(phase=phase, build="a", assets=bundles["a"])
            if first:
                db = current
                request.update(origin=site.url, user=site.users["manager"].copy(), uid=db.split("|")[0])
                if not platform:
                    request["viewerId"] = DRIVER["create_viewer"](site)
                    original = DRIVER["viewer_version"](site, False)
            else:
                check(current == db)
                if not platform:
                    check(saved is not None and DRIVER["viewer_version"](site, True) == saved)
            recovered = DRIVER["browser_phase"](browser, request, bundles, report)
            if not first:
                browser.stdin.close()
                check(browser.wait(timeout=15) == 0)
            if not platform:
                observed = DRIVER["viewer_version"](site, True)
                if first:
                    check(observed != original)
                    saved = observed
                else:
                    check(observed == saved)
            check(site.kernel.poll() is None and DRIVER["state"](site, False) == db)
            DRIVER["verify_files"](site, "a", bundles, kernel, digest)
            report("baseline-phase", phase=phase, sameDatabase=True, reloadedTabs=len(recovered),
                   viewerDisableWrites=int(first and not platform), replayedWrites=0,
                   durationMs=round((time.monotonic() - started) * 1000), **checks)
            site.stop()
    finally:
        DRIVER["close_browser"](browser)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kernel", type=Path, required=True)
    parser.add_argument("--baseline-dir", type=Path, required=True)
    parser.add_argument("--baseline-sha256", required=True)
    parser.add_argument("--platform-only", action="store_true")
    args = parser.parse_args()
    if os.geteuid() == 0 or not re.fullmatch("[a-f0-9]{64}", args.baseline_sha256):
        parser.error("requires an unprivileged account and pinned report SHA-256")
    args.kernel = args.kernel.resolve(strict=True)
    cache = "Library/Caches" if sys.platform == "darwin" else ".cache"
    browsers = Path(os.environ.get("PLAYWRIGHT_BROWSERS_PATH", Path.home() / cache / "ms-playwright"))
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    root = subprocess.check_output(["mktemp", "-d", "/tmp/ow-zeus-XXXXXXXX"], text=True).strip()
    site = LOCAL["Site"](args, Path(root).resolve())
    try:
        run(site, browsers)
    except Exception as error:
        report("failed", error=type(error).__name__)
        return 1
    finally:
        site.close()
    report("passed", scope="initial baseline recovery, loopback Kernel, no OCI or cross-version upgrade")
    return 0


if __name__ == "__main__":
    sys.exit(main())
