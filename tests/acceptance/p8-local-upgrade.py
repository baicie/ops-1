#!/usr/bin/env python3
"""P8.1 DEV_ONLY upgrade rehearsal on one disposable, local catalog.

A real Kernel, private socket PostgreSQL and repository JS processes run behind
the development Node protocol adapter. No daemon, network destination, registry,
credential or preexisting database input. Process observations are not OCI data.
The signed P6 set supplies the verified frontend and stale backend reference.
"""
import argparse
from datetime import datetime, timezone
import http.client
import json
import os
from pathlib import Path
import re
import runpy
import signal
import subprocess
import sys
import time
import traceback
import uuid
import zipfile

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PrivateFormat, PublicFormat, NoEncryption

HERE = Path(__file__).resolve().parent
RT = runpy.run_path(str(HERE / "zeus-baseline-plugins-runtime.py"))
LOCAL, SIGNED, require, report, write = (RT[key] for key in ("LOCAL", "SIGNED", "require", "report", "write"))
P6 = runpy.run_path(str(HERE / "p6-plugin-build.test.py"))
sha, data = P6["sha"], P6["data"]
NAME = "data-catalog"
PID = RT["NAMES"][NAME]
PLUGIN = "/api/v1/plugins/" + PID
DATASETS = "/api/v1/gateway/" + PID + RT["PATHS"][NAME]
BASE, STALE, TIMEOUT = ("0.0." + str(i) for i in (1, 2, 3))
UNAVAILABLE = "/_opsweave/health/next-startup"


def wait_for(check, reason, seconds=25):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        value = check()
        if value:
            return value
        time.sleep(.25)
    raise LOCAL["Failure"](reason)


def bundles(site, evidence):
    """Use a new signer shared by the initial and candidate versions, never on disk."""
    key = Ed25519PrivateKey.generate()
    public = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    publisher = site.api("manager", "/api/v1/publishers", method="POST",
                         data=dict(publisherId="trusted-team", publicKeyHex=public.hex()))
    require(publisher["trustState"] == "TRUSTED" and publisher["fingerprint"] == sha(public), "signer")
    source = site.args.set / "transfer" / (NAME + "-0.0.1.plugin.zip")
    require(sha(source.read_bytes()) == evidence["signed"]["release"]["files"][source.name], "P6 bundle")
    work = site.root / NAME
    work.mkdir()
    versions = {}
    with zipfile.ZipFile(source) as z:
        for version in (BASE, STALE, TIMEOUT):
            staging = work / version
            (staging / "frontend").mkdir(parents=True)
            for asset in (SIGNED["ENTRY"], SIGNED["INDEX"]):
                (staging / asset).write_bytes(z.read(asset))
            spec = json.loads(z.read("manifest.json"))
            spec["version"] = version
            if version == TIMEOUT:
                spec["backend"]["health"]["startupPath"] = UNAVAILABLE
            (staging / "manifest.json").write_bytes(data(spec))
            output = work / ("signed.zip" if version == BASE else version + ".zip")
            site.run(site.args.opsctl, "bundle", "--dir", staging, "--out", output, "--key", "/dev/stdin",
                     stdin=key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption()).hex())
            versions[version] = output.read_bytes()
    report("private-bundles", publisherFingerprint=sha(public), zips={k: sha(v) for k, v in versions.items()},
           imageReference=evidence["signed"]["release"]["images"][NAME]["ref"])
    return versions


def stage(site, version, raw):
    result = SIGNED["upload"](site, raw, 202)
    require(result["pluginId"] == PID and result["version"] == version and result["signatureState"] == "VERIFIED"
            and result["bundleDigest"] == sha(raw) and result["status"] == "STAGED", "candidate staging")


def seed(site, ws):
    fields = [dict(name="id", type="string", nullable=False, ordinal=0)]
    scope = "?workspaceId=" + ws
    dataset = write(site, DATASETS + scope, dict(name="isolated-upgrade", fields=fields), status=201)
    require(dataset["workspaceId"] == ws and dataset["schemaRevision"] == 1, "workspace ownership")
    ident = str(uuid.UUID(dataset["datasetId"]))
    path = DATASETS + "/" + ident
    expanded = fields + [dict(name="detail", type="string", nullable=True, ordinal=1)]
    write(site, path + "/schemas/drafts" + scope, dict(baseRevision=1, fields=expanded), status=201)
    published = write(site, path + "/schemas/2/publish" + scope, {})
    require(published["status"] == "PUBLISHED" and published["schemaRevision"] == 2, "schema version")
    row = dict(id="probe", detail="retained")
    receipt = write(site, path + "/records" + scope,
                    dict(schemaRevision=2, sourceBatchKey=str(uuid.uuid4()), records=[row]), status=201)
    require(receipt["accepted"] == 1 and receipt["rejected"] == receipt["unknown"] == 0, "catalog write")
    records = site.api("manager", path + "/records" + scope)
    require(len(records["items"]) == 1 and all(records["items"][0][k] == v for k, v in row.items()), "record")
    return path, scope, fields, records, receipt


def exercise(site, runtime, evidence, workspace):
    packages = bundles(site, evidence)
    stage(site, BASE, packages[BASE])
    runtime.activate(NAME)
    process = runtime.jobs[NAME]
    with runtime.lock:
        runtime.observations[NAME]["containerId"] = f"dev-process:{process.pid}"
        runtime.health()
    path, scope, fields, records, receipt = seed(site, workspace)
    original = site.api("manager", PLUGIN)["activeRevision"]
    require(original["generation"] == runtime.revisions[NAME] and original["version"] == BASE, "active")
    active = "/api/v1/deployments/" + runtime.deployments[NAME]

    def verify(label):
        require(site.api("manager", PLUGIN)["activeRevision"] == original, "activation changed")
        view = site.api("manager", active)
        slot, = view["instances"]
        require(slot["state"] == "READY" and slot["desiredAction"] == "START"
                and slot["nodeStatus"] == "READY" and slot["id"] == runtime.instances[NAME]
                and slot["containerId"] == f"dev-process:{process.pid}", "serving instance changed")
        count = len(runtime.proxy.events)
        require(site.api("manager", path + "/records" + scope) == records
                and len(runtime.proxy.events) == count + 1, "readback through original route")
        facts = site.sql("""SELECT json_build_object('record',r.record_id,'receipt',c.receipt_id,
            'payload',r.payload,'revision',d.schema_revision,'workspace',d.workspace_id,'batch',r.source_batch_key)
            FROM plugin_opsweave_data_catalog.catalog_records r
            JOIN plugin_opsweave_data_catalog.catalog_receipts c USING(dataset_id,source_batch_key)
            JOIN plugin_opsweave_data_catalog.catalog_datasets d USING(dataset_id)""")
        saved = json.loads(facts)
        require(saved["receipt"] == receipt["receiptId"] and saved["batch"] == receipt["sourceBatchKey"]
                and dict(saved["payload"], recordId=saved["record"]) == records["items"][0]
                and saved["revision"] == 2 and saved["workspace"] == workspace, "stored row changed")
        report("retained", after=label, generation=original["generation"], version=original["version"],
               revisionDigest=sha(data(original)), instanceDigest=sha(slot["id"].encode()),
               recordDigest=sha(data(records)), sqlDigest=sha(data(saved)), gateway=200, forwards=1)

    verify("baseline")
    before = site.api("manager", PLUGIN + "/packages")
    bad = SIGNED["damaged_copy"](packages[STALE], SIGNED["SIGNATURE"])
    SIGNED["upload"](site, bad, 400, "SIGNATURE_OR_BUNDLE_INVALID")
    require(before == site.api("manager", PLUGIN + "/packages"), "bad signature mutated packages")
    report("signature-refused", status=400, code="SIGNATURE_OR_BUNDLE_INVALID", zip=sha(bad))
    verify("signature")
    refused = write(site, path + "/schemas/drafts" + scope, dict(baseRevision=2, fields=fields), status=409)
    require(refused["code"] == "SCHEMA_INCOMPATIBLE" and len(site.api("manager", path + "/schemas" + scope)) == 2,
            "accepted incompatible schema")
    report("schema-downgrade-refused", status=409, code=refused["code"], current=2, requestedShape=1)
    verify("schema-downgrade")
    for version in (STALE, TIMEOUT):
        stage(site, version, packages[version])
        candidate(site, runtime, version, verify)
    outage(site, runtime, active)
    verify("heartbeat-restored")


def probe(proc, port, path):
    require(proc.poll() is None and path in (UNAVAILABLE, "/_opsweave/runtime/v1/info"), "unapproved probe")
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    try:
        conn.request("GET", path)
        res = conn.getresponse()
        body = res.read(65537)
        require(proc.poll() is None and len(body) <= 65536, "probe ownership or size")
        return res.status, json.loads(body)
    finally:
        conn.close()


def observe(runtime, item, proc, state, error=None):
    with runtime.lock:
        now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        token = f"dev-process:{proc.pid}" if proc.poll() is None else None
        require((state == "STOPPED") == (token is None), "unconfirmed process stop")
        obs = dict(instanceId=item["instanceId"], deploymentId=item["deploymentId"], generation=item["generation"],
                   state=state, observedAt=now, containerId=token, restartCount=0, error=error,
                   runtimeAdapterVersion=runtime.adapter)
        payload = dict(runtime.host, generation=1, observedAt=now, status="READY", resourceSnapshot=RT["snapshot"](now),
                       instances=[obs], dataEndpoint=f"http://127.0.0.1:{runtime.proxy.server_port}",
                       runtimeAdapterVersion=runtime.adapter)
        runtime.site.api(None, runtime.base + "/heartbeat", method="POST", data=payload, bearer=runtime.credential)
        view = runtime.site.api("manager", "/api/v1/deployments/" + item["deploymentId"])
        slot, = view["instances"]
        require(slot["id"] == item["instanceId"] and slot["containerId"] == token
                and slot["state"] == state and slot["lastError"] == error, "observation changed")


def candidate(site, runtime, version, verify):
    job = write(site, PLUGIN + "/deployments", dict(version=version, desiredReplicas=1,
                nodeSelector={"scope": "zeus-local"}), status=202)
    item = wait_for(lambda: next((i for i in runtime.health() if i["deploymentId"] == job["id"]), None),
                    "candidate assignment")
    require(item["version"] == version and item["pluginId"] == PID and item["action"] == "START"
            and item["instanceId"] != runtime.instances[NAME], "expected isolated candidate")
    credentials = site.api(None, runtime.base + "/instances/" + item["instanceId"] + "/env",
                           bearer=runtime.credential)["env"]
    # A new package still points to the original image whose baked-in version is BASE.
    proc, port = RT["launch"](site, NAME, dict(item, version=BASE), credentials)
    try:
        observe(runtime, item, proc, "STARTING")
        if version == STALE:
            status, info = probe(proc, port, "/_opsweave/runtime/v1/info")
            require(status == 200 and info["pluginId"] == PID and info["runtimeProtocol"] == "http-json-v1"
                    and info["capabilityDigest"] == item["backend"]["capabilityDigest"]
                    and info["version"] == BASE and info["version"] != version, "expected runtime mismatch")
            reason = "RUNTIME_VERSION_MISMATCH"
            report("runtime-mismatch", expected=version, actual=info["version"], status=status)
        else:
            require(item["backend"]["startupPath"] == UNAVAILABLE, "unexpected startup path")
            start = time.monotonic()
            probes = 0
            while True:
                status, _ = probe(proc, port, UNAVAILABLE)
                require(status == 401, "unexpected startup probe result")
                probes += 1
                if probes == 2:
                    verify("startup-pending")
                if time.monotonic() - start >= 90:
                    break
                time.sleep(1)
            reason = "STARTUP_PROBE_TIMEOUT"
            report("startup-timeout", probes=probes, status=status, elapsedSeconds=int(time.monotonic() - start))
        observe(runtime, item, proc, "UNHEALTHY", reason)
        rejected = write(site, PLUGIN + "/activations", dict(version=version, expectedRevision=runtime.revisions[NAME]),
                         status=409)
        require(rejected["code"] == "DEPLOYMENT_NOT_READY", "activation failure reason")
        report("activation-refused", version=version, reason=reason, status=409, code=rejected["code"])
        verify(reason)
        deployment = "/api/v1/deployments/" + item["deploymentId"]
        retired = write(site, deployment + "/retire", dict(expected_generation=item["generation"]))
        require(retired["status"] == "DISABLED" and retired["kept"]["businessData"], "candidate retirement")
        if version == STALE:
            # Suspend only this test child, so a real SIGTERM cannot yet be confirmed.
            proc.send_signal(signal.SIGSTOP)
            try:
                time.sleep(.15)
                proc.terminate()
                try:
                    proc.wait(timeout=.5)
                except subprocess.TimeoutExpired:
                    observe(runtime, item, proc, "UNHEALTHY", "CONTAINER_CLEANUP_UNCONFIRMED")
                    report("cleanup-unconfirmed", devProcessIdRetained=True, oci=False)
                else:
                    raise LOCAL["Failure"]("failed to isolate pending termination")
            finally:
                proc.send_signal(signal.SIGCONT)
    finally:
        RT["stop"](proc)
    observe(runtime, item, proc, "STOPPED")
    report("candidate-stopped", version=version, processExited=proc.poll() is not None)


def outage(site, runtime, active):
    # The background reporter cannot heartbeat while this lock is held. Leave
    # the service itself running, and let the Kernel's own stale sweep fire.
    with runtime.lock:
        runtime.health()
        wait_for(lambda: site.api("manager", active)["instances"][0]["state"] == "UNREACHABLE",
                 "no stale heartbeat sweep")
        slot, = site.api("manager", active)["instances"]
        proc = runtime.jobs[NAME]
        require(slot["nodeStatus"] == "UNREACHABLE" and slot["containerId"] == f"dev-process:{proc.pid}"
                and RT["ready"](proc, slot["hostPort"]), "stale identity or process")
        before = len(runtime.proxy.events)
        site.api("manager", DATASETS, 503, "CAPABILITY_UNAVAILABLE")
        require(len(runtime.proxy.events) == before, "forwarded despite heartbeat loss")
        report("heartbeat-lost", node=slot["nodeStatus"], state=slot["state"],
               desiredAction=slot["desiredAction"], gateway=503,
               forwards=0, devProcessIdRetained=True, processReady=True)
        runtime.health()
    # A live process can report READY before the planner has re-issued START.
    # Match the Gateway's routing predicate, never retry the original write.
    transitions = []

    def routable():
        slot, = site.api("manager", active)["instances"]
        status = [slot["nodeStatus"], slot["state"], slot["desiredAction"]]
        if not transitions or status != transitions[-1]:
            transitions.append(status)
        if status == ["READY", "READY", "START"]:
            return any(i["instanceId"] == runtime.instances[NAME] and i["action"] == "START"
                       for i in runtime.health())
        return False

    wait_for(routable, "no recovery")
    report("heartbeat-restored", nodeInstanceIntent=transitions)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("kernel", "opsctl", "set", "scratch-parent"):
        parser.add_argument("--" + option, type=Path, required=True)
    args = parser.parse_args()
    args.console_dist = args.ops_web_dist = None
    parent = args.scratch_parent
    RT["private_directory"](parent)
    require(len(str(parent)) <= 70, "private socket path too long")
    for name in ("kernel", "opsctl"):
        path = getattr(args, name).resolve(strict=True)
        require(path.is_file() and os.access(path, os.X_OK) and not path.stat().st_mode & 0o022, "local binary")
        setattr(args, name, path)
    evidence = P6["test"](args.set, Path.home() / ".npm/_cacache")
    require(os.statvfs(parent).f_bavail * os.statvfs(parent).f_frsize >= 256 * 1024 * 1024, "insufficient space")
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    root = Path(subprocess.check_output(["mktemp", "-d", str(parent / "pg.XXXXXXXX")], text=True, timeout=5).strip())
    RT["private_directory"](root)
    site = LOCAL["Site"](args, root)
    try:
        report("DEV_ONLY", adapter=RT["ADAPTER"], kernel=LOCAL["digest"](args.kernel),
               opsctl=LOCAL["digest"](args.opsctl), oci=False, releasePin=evidence["releasePin"])
        RT["prepare_source"](site, NAME)
        site.env.update(OPSWEAVE_ALLOW_INSECURE_NODE_TRANSPORT="true", OPSWEAVE_ALLOWED_NODE_DATA_HOSTS="127.0.0.1",
                        OPSWEAVE_NODE_STALE_SECONDS="8")
        site.init_db(max_connections=40)
        site.start("off", bootstrap=True)
        site.login("manager")
        ws = site.api("manager", LOCAL["WORKSPACES"], 201, method="POST", data=dict(key="stage", name="Stage"))
        site.member("manager", ws["workspaceId"])
        with RT["Runtime"](site) as runtime:
            exercise(site, runtime, evidence, ws["workspaceId"])
    finally:
        site.close()
        require(not root.exists(), "cleanup pending")
        report("closed", privateDatabaseRemoved=True, kernelExited=site.kernel is None or site.kernel.poll() is not None)
    report("P8.1-local-passed", releaseApproval=False)


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt) as exc:
        reason = str(exc) if isinstance(exc, LOCAL["Failure"]) else type(exc).__name__
        report("failed", reason=re.sub(r"[0-9a-f-]{36}", "<id>", reason),
               lines=[f.lineno for f in traceback.extract_tb(exc.__traceback__) if f.filename == __file__])
        sys.exit(1)
