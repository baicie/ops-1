#!/usr/bin/env python3
"""DEV_ONLY Zeus baseline. Private PostgreSQL, Kernel, signed ZIPs and JS backends.
Requires locally built plugin web assets, trusted executables and a populated npm
cache. The test node is an HTTP protocol fixture, not an OCI or release check.
"""
import argparse
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import traceback

RT = runpy.run_path(str(Path(__file__).with_name("zeus-baseline-plugins-runtime.py")))
LOCAL, ROOT, SIGNED, require, report, NAMES, write = (
    RT[k] for k in ("LOCAL", "ROOT", "SIGNED", "require", "report", "NAMES", "write"))
GATEWAY = {key: "/api/v1/gateway/" + pid + RT["PATHS"][key] for key, pid in NAMES.items()}
NAME = "data-integration"
SOURCE = GATEWAY[NAME]
PLUGIN = "/api/v1/plugins/" + NAMES[NAME]


def reject_update(site):
    work = site.root / NAME
    stage, package = work / "next", work / "next.zip"
    version = "0.0.4-u5.fixture"
    previous = site.api("manager", PLUGIN + "/packages")
    require(len(previous) == 1 and previous[0]["version"] == "0.0.3-u5.fixture", "unexpected base version")
    site.run(sys.executable, "-B", ROOT / "scripts/assemble_plugin.py", "--template", work / "draft.json",
             "--out", stage, "--version", version, "--image-ref", SIGNED["historical_images"](ROOT)[NAME],
             "--frontend-dist", ROOT / "plugins" / NAME / "web/dist")
    site.run(site.args.opsctl, "--url", site.url, "bundle", "--dir", stage, "--out", package,
             "--key", site.root / "keys/publisher.key")
    require(0 < package.stat().st_size <= 2 * RT["MIB"], "unexpected candidate size")
    damaged = SIGNED["damaged_copy"](package.read_bytes(), SIGNED["SIGNATURE"])
    SIGNED["upload"](site, damaged, 400, "SIGNATURE_OR_BUNDLE_INVALID")
    require(site.api("manager", PLUGIN + "/packages") == previous, "rejected upgrade changed package")
    report("upgrade-rejected", version=version, code="SIGNATURE_OR_BUNDLE_INVALID", packagesUnchanged=True)


def exercise(site, runtime, workspace):
    runtime.activate_all()
    before = len(runtime.proxy.events)
    site.api(None, GATEWAY["hello-ops"], 401)
    write(site, PLUGIN + "/disable", {}, status=403, actor="viewer")
    require(len(runtime.proxy.events) == before, "denied request reached backend")
    hello = site.api("manager", GATEWAY["hello-ops"])
    require(hello["pluginId"] == NAMES["hello-ops"] and hello["instanceId"] == runtime.instances["hello-ops"],
            "unrelated hello response")
    require(site.api("manager", GATEWAY["data-catalog"])["items"] == [], "expected fresh catalog")
    path = SOURCE + "?workspaceId=" + workspace
    require(site.api("manager", path) == [], "expected fresh integration")
    # Metadata only. Never test a source connection or run a connector.
    created = write(site, path, dict(name="Acceptance", connectorType="http-json", endpoint=site.url + "/unused",
                    credential=dict(credentialRef="secret://local/acceptance", kind="none", maskedHint="local")),
                    status=201)
    require(created["sourceId"] and created["status"] == "UNVERIFIED"
            and site.api("manager", path) == [created], "source readback")
    report("gateway", reads=3, writeReadback=True, anonymous=401, viewerDisable=403)
    # The same session must gain and then lose read access immediately.
    site.member("viewer", workspace)
    require(site.api("viewer", path) == [created], "member readback")
    site.member("viewer", workspace, add=False)
    site.api("viewer", path, 403, "WORKSPACE_FORBIDDEN")
    report("workspace", memberRead=200, revokedRead=403)
    reject_update(site)
    require(site.api("manager", path) == [created], "failed upgrade changed data")
    refused = write(site, "/api/v1/plugins/" + NAMES["data-catalog"] + "/disable", {}, status=409)
    require(refused["code"] == "DEPENDENCY_BLOCKED", "expected dependency rejection")
    old_generation = runtime.revisions[NAME]
    write(site, PLUGIN + "/disable", {})
    count = len(runtime.proxy.events)
    site.api("manager", path, 503, "CAPABILITY_UNAVAILABLE")
    require(len(runtime.proxy.events) == count, "disabled service still routed")
    runtime.stop_backend(NAME)
    runtime.activate(NAME, resume=True)
    require(runtime.revisions[NAME] > old_generation and site.api("manager", path) == [created],
            "reactivation or source retention")
    # Stop only the disposable Hello process. Report STOPPED via heartbeat
    # before proving the Gateway refuses the missing instance.
    RT["stop"](runtime.jobs["hello-ops"])
    runtime.health()
    site.api("manager", GATEWAY["hello-ops"], 503, "CAPABILITY_UNAVAILABLE")
    require(site.api("manager", path) == [created], "unrelated backend stopped")
    report("unavailable", hello=503, integration=200)
    report("recovered", dependency="DEPENDENCY_BLOCKED", unavailable=503, rowsPreserved=1,
           processRestarted=True, backendRequests=len(runtime.proxy.events))


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--kernel", type=Path, required=True)
    parser.add_argument("--opsctl", type=Path, required=True)
    parser.add_argument("--scratch-parent", type=Path, required=True, help="private short directory outside repository")
    args = parser.parse_args()
    parent = args.scratch_parent
    RT["private_directory"](parent)
    require(len(str(parent)) <= 70, "scratch path too long for socket")
    for name in ("kernel", "opsctl"):
        path = getattr(args, name).resolve(strict=True)
        require(path.is_file() and os.access(path, os.X_OK) and not path.stat().st_mode & 0o022,
                "expected trusted local executable")
        setattr(args, name, path)
    args.console_dist = args.ops_web_dist = None
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    root = Path(subprocess.check_output(["mktemp", "-d", str(parent / "pg.XXXXXXXX")], text=True, timeout=5).strip())
    RT["private_directory"](root)
    site = LOCAL["Site"](args, root)
    try:
        report("DEV_ONLY", adapter=RT["ADAPTER"], kernel=LOCAL["digest"](args.kernel),
               opsctl=LOCAL["digest"](args.opsctl), oci=False)
        for name in NAMES:
            RT["prepare_source"](site, name)
        site.env.update(OPSWEAVE_ALLOW_INSECURE_NODE_TRANSPORT="true", OPSWEAVE_ALLOWED_NODE_DATA_HOSTS="127.0.0.1")
        site.init_db(max_connections=40)
        site.start("off", bootstrap=True)
        site.login("manager")
        ws = site.api("manager", LOCAL["WORKSPACES"], 201, method="POST", data=dict(key="studio", name="Studio"))
        site.member("manager", ws["workspaceId"])
        site.api("manager", "/api/v1/users", method="POST",
                 data={**site.users["viewer"], "displayName": "Reader", "role": "viewer"})
        site.login("viewer")
        with RT["Runtime"](site) as runtime:
            exercise(site, runtime, ws["workspaceId"])
    finally:
        site.close()
    report("DEV_ONLY-passed", plugins=len(NAMES), cleanup=True, releaseApproval=False)


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt) as exc:
        report("DEV_ONLY-failed", reason=str(exc) if isinstance(exc, LOCAL["Failure"]) else type(exc).__name__,
               lines=[f.lineno for f in traceback.extract_tb(exc.__traceback__) if "zeus-baseline-plugins" in f.filename])
        sys.exit(1)
