#!/usr/bin/env python3
"""DEV_ONLY Chromium acceptance of three signed Zeus extensions via the real Gateway.

Use a full, pinned --baseline-dir and report --baseline-sha256, locally built
--kernel and --opsctl, built plugin web assets and cached backend packages.
--shots must be a new directory outside the repository. No target URL, account,
external source probe, worker, OCI image pull or production credentials.
"""
import argparse
from collections import Counter
from itertools import product
import json
import os
from pathlib import Path
import re
import runpy
import select
import shutil
import signal
import subprocess
import sys
import time
import traceback

HERE = Path(__file__).resolve().parent
DEV = runpy.run_path(str(HERE / "zeus-baseline-plugins-runtime.py"))
STATIC = runpy.run_path(str(HERE / "zeus-rollback.py"))
LOCAL, ROOT, SIGNED, NAMES = (DEV[k] for k in ("LOCAL", "ROOT", "SIGNED", "NAMES"))
Site, report, digest, require = (LOCAL[k] for k in ("Site", "report", "digest", "require"))
PUBLISHER = SIGNED["PUBLISHER"]
MARKERS = {"hello-ops": "hello-page", "data-catalog": "catalog-page", "data-integration": "integration-page"}
ACTIONS = ("revoke", "restore", "revoke-publisher", "restore-publisher")
GATEWAY = "/api/v1/gateway/"


def extensions(site, runtime):
    rows = site.api("manager", "/api/v1/extensions")
    by_plugin = {row["pluginId"]: row for row in rows}
    require(len(rows) == 3 and set(by_plugin) == set(NAMES.values()), "extension set")
    screen = {}
    for name, plugin in NAMES.items():
        row = by_plugin[plugin]
        require(row["publisher"] == PUBLISHER and row["activationRevision"] == runtime.revisions[name]
                and row["version"] == runtime.versions[name] and not row["rejections"], "activation mismatch")
        route = f"/ext/{PUBLISHER}/" + ("hello" if name == "hello-ops" else name)
        require([c["path"] for c in row["contributions"] if c["kind"] == "route.page.v1"] == [route],
                "unexpected route")
        asset = row["assetBase"] + "/" + row["remoteEntry"]
        require(asset == f"/assets/{PUBLISHER}/{plugin}/{row['version']}/{SIGNED['ENTRY']}"
                and row["remoteEntry"] == SIGNED["ENTRY"], "unexpected script")
        script = ROOT / "plugins" / name / "web/dist" / Path(SIGNED["ENTRY"]).name
        require(script.resolve(strict=True) == script and script.is_file(), "script must be local")
        screen[name] = dict(asset=asset, hash=digest(script), marker=MARKERS[name], route="/admin" + route)
    return screen


def change_access(site, runtime, workspace, screen, action):
    if action in ("revoke", "restore"):
        site.member("manager", workspace, add=action == "restore")
    elif action == "revoke-publisher":
        receipt = site.api("manager", "/api/v1/publishers/" + PUBLISHER, method="DELETE")
        require(receipt == {"ok": True, "publisherId": PUBLISHER}
                and site.api("manager", "/api/v1/extensions") == [], "publisher revocation")
        for view in screen.values():
            status, _, body = site.request(view["asset"], actor="manager")
            require(status == 404 and b"__OPSWEAVE_REMOTES__" not in body, "revoked asset")
        report("revoked-scripts", denied404=len(screen))
    elif action == "restore-publisher":
        key = (site.root / "keys/publisher.pub").read_text().strip()
        fingerprint = (site.root / "keys/publisher.fingerprint").read_text().strip()
        new = site.api("manager", "/api/v1/publishers", method="POST",
                       data=dict(publisherId=PUBLISHER, publicKeyHex=key))
        require(new["trustState"] == "TRUSTED" and new["fingerprint"] == fingerprint
                and extensions(site, runtime) == screen, "publisher restoration")
    else:
        raise ValueError("unexpected request")
    report("access-change", action=action)


def browser(site, runtime, workspace, browsers, screen, console):
    """Use dedicated anonymous pipes. Never print browser errors, page text or requests."""
    cache = str(browsers.resolve(strict=True))
    env = dict(PATH=site.env["PATH"], PLAYWRIGHT_BROWSERS_PATH=cache, HOME=str(site.root),
               TMPDIR=str(site.root), NO_PROXY="*")
    cmd = ["node", str(HERE / "zeus-baseline-plugin-ui.cjs")]
    proc = subprocess.Popen(cmd, cwd=site.root, env=env, bufsize=0, stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)

    def send(data):
        line = json.dumps(data).encode() + b"\n"
        require(proc.stdin.write(line) == len(line), "browser pipe")

    try:
        send(dict(origin=site.url, admin=site.users["manager"], screen=screen,
                  helloInstance=runtime.instances["hello-ops"], consoleHash=console["html"],
                  staticPaths=list(console["files"])))
        deadline = time.monotonic() + 220
        step = 0
        # No read-ahead: a matrix result and an authorization request can arrive together.
        while time.monotonic() < deadline:
            require(select.select([proc.stdout], [], [], 45)[0], "browser timeout")
            line = proc.stdout.readline(4096)
            require(line.endswith(b"\n"), "incomplete browser record")
            message = json.loads(line)
            if "action" in message:
                require(step < len(ACTIONS) and message == {"action": ACTIONS[step]}, "access order")
                change_access(site, runtime, workspace, screen, ACTIONS[step])
                step += 1
                send({"ok": True})
                continue
            event = message.pop("event")
            require(event in ("hello", "catalog", "integration", "failed", "matrix", "publisher", "verified"),
                    "unexpected browser event")
            report("plugin-ui-" + event, **message)
            require(event != "failed", "browser assertion")
            if event == "verified":
                proc.stdin.close()
                require(step == len(ACTIONS) and proc.wait(timeout=12) == 0, "incomplete browser run")
                require(message["matchedScripts"] == 3 and message["confirmedPosts"] == message["distinctKeys"] == 5
                        and message["pageErrors"] == message["offOriginOrUnexpected"] == 0
                        and message["screenshots"] == 40, "incomplete browser coverage")
                return message
        raise TimeoutError("browser deadline")
    finally:
        proc.stdin.close()
        DEV["stop"](proc)
        proc.stdout.close()


def readback(site, runtime, result):
    events = list(runtime.proxy.events)
    require(sum(method == "POST" for method, _, _ in events) == 5
            and sum(method == "GET" for method, _, _ in events) == result["reads"], "unexpected gateway traffic")
    require(not any(path.endswith(("/test", "/discover", "/preview")) for _, path, _ in events), "source probe")
    statuses = Counter(f"{method} {status}" for method, _, status in events)
    require(statuses == {"GET 200": result["reads"] - 2, "GET 400": 2, "POST 200": 2, "POST 201": 3},
            "backend response statuses")
    datasets = site.api("manager", GATEWAY + NAMES["data-catalog"] + DEV["PATHS"]["data-catalog"])
    sources = site.api("manager", GATEWAY + NAMES["data-integration"] + DEV["PATHS"]["data-integration"])
    require(len(datasets["items"]) == 1 and datasets["items"][0]["schemaRevision"] == 2
            and datasets["items"][0]["name"] == "Zeus disposable dataset", "dataset revision")
    require(len(sources) == 1 and sources[0]["status"] == "UNVERIFIED"
            and sources[0]["name"] == "Zeus disposable source", "source state")
    report("plugin-ui-readback", browserStatuses=dict(statuses), catalogRevision=2, sources=1, sourceProbes=0)


def save_images(site, result):
    folder = site.root / "shots"
    manifest = folder / "images.json"
    require(digest(manifest) == result["listSha256"], "screenshot manifest")
    images = json.loads(manifest.read_text())
    expected = {f"{name}-{width}-{theme}-{lang}" for name, width, theme, lang in
                product(NAMES, (390, 1024, 1440), ("dark", "light"), ("en", "zh-CN"))}
    expected.update(("hello-echo", "catalog-revision", "integration-unverified", "integration-revoked"))
    require(len(images) == len(expected) and {row["name"] for row in images} == expected, "screenshot coverage")
    require({file.name for file in folder.iterdir()} == {name + ".png" for name in expected} | {"images.json"},
            "unexpected output")
    for row in images:
        path = folder / (row["name"] + ".png")
        png = STATIC["bounded_file"](path, 8 * STATIC["MIB"])
        require(png.startswith(b"\x89PNG\r\n\x1a\n") and int.from_bytes(png[16:20], "big") == row["width"]
                and row["overflow"] == 0 and STATIC["sha"](png) == row["sha256"], "image check")
    shutil.copytree(folder, site.args.shots)
    report("plugin-ui-images", verified=len(images), maxOverflow=0, listSha256=result["listSha256"])


def run(site, browsers):
    args = site.args
    require(site.root.parent == Path("/tmp").resolve() and re.fullmatch(r"ow-zeus-\w{8}", site.root.name)
            and not site.root.stat().st_mode & 0o077 and not site.root.is_relative_to(ROOT)
            and site.url == f"http://127.0.0.1:{site.port}", "temporary directory")
    require(shutil.disk_usage(site.root).free >= 1024 * STATIC["MIB"], "insufficient temporary space")
    kernel = digest(args.kernel)
    bundles = STATIC["snapshot_baseline"](site, ROOT, report, args.baseline_dir, args.baseline_sha256)
    require(all(x["lock"] == digest(ROOT / "pnpm-lock.yaml") for x in bundles["a"].values()), "lock mismatch")
    STATIC["verify_files"](site, "a", bundles, kernel, digest)
    args.console_dist = STATIC["dist"](site, "a", "admin")
    args.ops_web_dist = STATIC["dist"](site, "a", "app")
    report("plugin-ui-start", kernel=kernel, opsctl=digest(args.opsctl), protocolFixture=True, actualOCI=False)
    for name in NAMES:
        DEV["prepare_source"](site, name)
    site.env.update(OPSWEAVE_ALLOW_INSECURE_NODE_TRANSPORT="true", OPSWEAVE_ALLOWED_NODE_DATA_HOSTS="127.0.0.1")
    site.init_db(max_connections=40)
    site.start("off", bootstrap=True)
    site.login("manager")
    workspace = site.api("manager", LOCAL["WORKSPACES"], 201, method="POST",
                         data={"key": "browser", "name": "Zeus browser fixture"})["workspaceId"]
    site.member("manager", workspace)
    (site.root / "shots").mkdir(mode=0o700)
    (site.root / "origin").write_text(site.url)
    with DEV["Runtime"](site) as runtime:
        runtime.activate_all()
        screen = extensions(site, runtime)
        result = browser(site, runtime, workspace, browsers, screen, bundles["a"]["admin"])
        readback(site, runtime, result)
    STATIC["verify_files"](site, "a", bundles, kernel, digest)
    save_images(site, result)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("kernel", "opsctl", "baseline-dir", "shots"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--baseline-sha256", required=True)
    args = parser.parse_args()
    if os.geteuid() == 0 or not re.fullmatch("[a-f0-9]{64}", args.baseline_sha256):
        parser.error("requires an unprivileged user and pinned report SHA-256")
    if (args.shots.is_symlink() or args.shots.exists() or not args.shots.parent.is_dir()
            or args.shots.resolve().is_relative_to(ROOT)
            or args.shots.resolve().is_relative_to(args.baseline_dir.resolve())):
        parser.error("choose a fresh output outside the repository and baseline")
    args.shots = args.shots.resolve()
    args.kernel = args.kernel.resolve(strict=True)
    args.opsctl = args.opsctl.resolve(strict=True)
    cache = "Library/Caches" if sys.platform == "darwin" else ".cache"
    browsers = Path(os.environ.get("PLAYWRIGHT_BROWSERS_PATH", Path.home() / cache / "ms-playwright"))
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    tmp = subprocess.check_output(["mktemp", "-d", "/tmp/ow-zeus-XXXXXXXX"], text=True).strip()
    site = Site(args, Path(tmp).resolve())
    try:
        run(site, browsers)
    finally:
        site.close()
    report("passed", scope="Chromium, Kernel, private PG, 3 signed Zeus plugins, local JS, no OCI or live probes")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        frames = traceback.extract_tb(error.__traceback__)
        report("failed", error=type(error).__name__,
               lines=[(Path(f.filename).name, f.lineno) for f in frames if Path(f.filename).parent == HERE])
        sys.exit(1)
