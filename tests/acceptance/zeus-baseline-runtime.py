#!/usr/bin/env python3
"""DEV_ONLY runtime checks against one pinned Zeus build, on loopback with a fresh PG socket.

Supply prebuilt binaries, the absolute baseline directory and its independently recorded
report SHA-256. The real Node gets a read-only Docker CLI filter and no deployments.
For the real worker, signed plugin packages use the local protocol fixture and repository
JS backends. No OCI image, registry, external source, production account or release approval.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import platform
import re
import runpy
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import traceback
import uuid

HERE = Path(__file__).resolve().parent
PLUGINS = runpy.run_path(str(HERE / "zeus-baseline-plugins-runtime.py"))
BASELINE = runpy.run_path(str(HERE / "zeus-rollback.py"))
LOCAL, ROOT, require, report, write = (PLUGINS[k] for k in ("LOCAL", "ROOT", "require", "report", "write"))
digest = LOCAL["digest"]
NODE_NAME = "zeus-isolated-node"
PIPELINE = "zeus-local-pipeline"
JOBS = "/api/v1/jobs"
DATASETS = "/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets"
SOURCE_PATH = "/private-observations.json"


def browser(site, mode, item=None, expected=None, workspace=None):
    user = site.users["reader" if mode == "operator" else "manager"]
    payload = dict(origin=site.url, auth={key: user[key] for key in ("email", "password")},
                   mode=mode, id=item, expected=expected, workspace=workspace, pipeline=PIPELINE if workspace else None)
    # An inherited pipe keeps the one-use enrollment token out of logs and CLI arguments.
    read_fd, write_fd = os.pipe()
    with os.fdopen(read_fd, "rb") as one_use:
        with os.fdopen(write_fd, "wb"):
            result = subprocess.run(
                ["node", HERE / "zeus-baseline-runtime.cjs"], cwd=site.root, pass_fds=(write_fd,),
                env=dict(site.env, PLAYWRIGHT_BROWSERS_PATH=str(site.args.browsers)),
                input=json.dumps(dict(payload, channel=write_fd)), capture_output=True, text=True, timeout=60)
        status = json.loads(result.stdout)
        if result.returncode != 0 or status.get("ok") is not True:
            # Never log the browser response, page contents, credentials or request URL.
            stages = {"login", "overview", "node-list", "node-summary", "node-detail", "node-instances",
                      "operator-enrollment", "node-state", "operator-revocation", "issue", "revoke",
                      "run-form", "queued", "job-detail", "cancel-running", "result", "browser-errors"}
            stage = status.get("stage")
            reason = status.get("reason")
            report("runtime-browser-failed", mode=mode, stage=stage if stage in stages else "unknown",
                   reason=reason if reason in ("timeout", "assertion", "browser") else "unknown")
            require(False, "browser " + mode)
        report("runtime-browser", mode=mode, expected=expected, writes=status["writes"], browser=status["browser"])
        if mode == "join":
            token = one_use.read(512).decode()
            require(token.startswith("ow_enroll_") and 16 < len(token) < 512, "enrollment")
            return token
        if mode == "submit":
            return str(uuid.UUID(status["job"]))


# Only pass through real Docker version and listing commands scoped to both fresh identities.
# Any image or container mutation attempted by the Node must also fail this test.
READ_ONLY = """#!/bin/sh
set -eu
if [ "$#" -eq 3 ] && [ "$1" = version ] && [ "$2" = --format ] && [ "$3" = '{{.Server.Version}}' ]; then
    exec docker "$@"
fi
if [ "$#" -eq 10 ] && [ "$1 $2 $3 $4 $5" = 'ps -a --filter label=opsweave.managed=true --filter' ] &&
   [ "$7" = --filter ] && [ "$9" = --format ] && [ "${10}" = '{{.Names}}' ]; then
    case "$6:$8" in
      label=opsweave.node-id=?*:label=opsweave.installation-id=?*) exec docker "$@" ;;
    esac
fi
touch "$HOME/docker-denied"
exit 1
"""


class Node:
    def __init__(self, site):
        self.site = site
        self.state = site.root / "node"
        self.identity = self.state / "node-identity.json"
        self.proc = None
        self.cli = site.root / "docker-read-only"
        self.cli.write_text(READ_ONLY)
        self.cli.chmod(0o700)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.address = f"127.0.0.1:{sock.getsockname()[1]}"

    def start(self, token=None):
        site = self.site
        require(self.proc is None or self.proc.poll() is not None, "node already running")
        env = dict(site.env, OPSWEAVE_DOCKER_HOST="unix://" + str(site.args.docker_socket),
                   OPSWEAVE_DOCKER_BIN=str(self.cli), OPSWEAVE_KERNEL_URL=site.url, OPSWEAVE_NODE_NAME=NODE_NAME,
                   OPSWEAVE_NODE_DATA_BIND=self.address, OPSWEAVE_NODE_DATA_ENDPOINT="http://" + self.address,
                   OPSWEAVE_NODE_STATE_DIR=str(self.state), OPSWEAVE_NODE_MAX_INSTANCES="1",
                   OPSWEAVE_NODE_HEARTBEAT_SECONDS="2", OPSWEAVE_NODE_LEASE_SECONDS="12")
        if token:
            env["OPSWEAVE_ENROLLMENT_TOKEN"] = token
        self.proc = subprocess.Popen([site.args.node], cwd=site.root, env=env, stdin=subprocess.DEVNULL,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def stop(self):
        if self.proc is not None and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=35)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=10)
                raise

    def wait(self, state, generation, revoked=False):
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            require(state != "READY" or self.proc.poll() is None, "node exited")
            for node in self.site.api("manager", "/api/v1/nodes"):
                if (node["name"] != NODE_NAME or node["status"] != state or node["generation"] != generation
                        or bool(node.get("revokedAt")) != revoked):
                    continue
                local = json.loads(self.identity.read_text())
                require(local["nodeId"] == node["id"] and local["generation"] == generation, "node identity")
                if state == "READY":
                    require(node["dataEndpoint"] == "http://" + self.address and not node["stale"]
                            and node["lastSeenAt"], "heartbeat")
                elif not revoked:
                    require(node["stale"], "offline without stale observation")
                report("node-state", status=state, generation=generation, revoked=revoked, stale=node["stale"])
                return str(uuid.UUID(node["id"]))
            time.sleep(.5)
        raise TimeoutError(state)


def node_checks(site):
    reader = site.users["reader"]
    site.api("manager", "/api/v1/users", method="POST", data=dict(reader, displayName="Operator", role="operator"))
    site.login("reader")
    tokens = "/api/v1/nodes/enrollment-tokens"
    site.api("reader", tokens, method="POST", data={}, status=403)
    site.api("manager", tokens, method="POST", data={}, csrf=False, status=403)
    node = Node(site)
    try:
        node.start(browser(site, "join"))
        key = node.wait("READY", 1)
        site.api("reader", "/api/v1/nodes/" + key, method="DELETE", status=403)
        browser(site, "operator", key, "READY")
        node.stop()
        require(node.wait("UNREACHABLE", 1) == key, "stale identity")
        browser(site, "offline", key, "UNREACHABLE")
        node.start()
        require(node.wait("READY", 2) == key, "lost identity")
        # Replay the enrolled credential after an actual UI revocation.
        credential = json.loads(node.identity.read_text())["credential"]
        browser(site, "revoke", key, "READY")
        require(node.wait("UNREACHABLE", 2, revoked=True) == key, "revocation")
        now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        heartbeat = dict(generation=2, observedAt=now, status="READY", instances=[], labels={}, capabilities=[],
                         dataEndpoint="http://" + node.address, runtimeAdapterVersion="local-test",
                         os=platform.system().lower(), arch=platform.machine(), resourceSnapshot=dict(
                             sampledAt=now, cpuUtilization=None, memoryUsedBytes=None, memoryTotalBytes=None))
        code, _, _ = site.request("/internal/v1/nodes/" + key + "/heartbeat", method="POST",
                                  bearer=credential, data=heartbeat)
        require(code == 403, "revoked heartbeat")
    finally:
        node.stop()
    require(not (site.root / "docker-denied").exists(), "unexpected Docker command")
    report("node-lifecycle", realNode=True, operatorIssue=403, operatorRevoke=403, missingCsrf=403,
           revokedHeartbeat=code, restoredIdentity=True, deployments=0, oci=False)


class Source(BaseHTTPRequestHandler):
    """A local two-row source with a bounded pause before the cancelled worker gets its first byte."""
    timeout = 5

    def log_message(self, *args):
        pass

    def do_GET(self):
        server = self.server
        if (self.path != SOURCE_PATH or self.headers.get("Host") != f"127.0.0.1:{server.server_port}"
                or "Authorization" in self.headers or "Cookie" in self.headers):
            server.invalid = True
            return self.send_error(400)
        server.calls += 1
        if server.action == "unavailable":
            return self.send_error(503)
        if server.action == "pause":
            server.arrived.set()
            if not server.release.wait(12):
                server.invalid = True
                return self.send_error(504)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(server.data)))
        self.end_headers()
        self.wfile.write(server.data)


def publish(site, workspace, server):
    fields = [dict(name="id", type="string", nullable=False, ordinal=0),
              dict(name="name", type="string", nullable=True, ordinal=1)]
    metadata = write(site, DATASETS + "?workspaceId=" + workspace, dict(name="zeus-hosts", fields=fields), status=201)
    require(metadata["workspaceId"] == workspace, "wrong dataset workspace")
    dataset = str(uuid.UUID(metadata["datasetId"]))
    definition = json.loads((ROOT / "contracts/examples/pipeline-definition.json").read_text())
    definition.update(pipelineId=PIPELINE, name=PIPELINE, digest="sha256:" + "0" * 64, revision=1)
    endpoint = f"http://127.0.0.1:{server.server_port}" + SOURCE_PATH
    nodes = {node["nodeId"]: node for node in definition["nodes"]}
    require(len(nodes) == len(definition["nodes"]) == 6 and nodes["source"]["type"] == "builtin.source.http_json"
            and nodes["sink"]["type"] == "builtin.sink.dataset", "unexpected example definition")
    nodes["source"]["config"] = dict(endpoint=endpoint, maxRecords=2, timeoutSeconds=15)
    nodes["sink"]["config"] = dict(datasetId=dataset, schemaRevision=metadata["schemaRevision"])
    require(re.findall(r'https?://[^"]+', json.dumps(definition)) == [endpoint], "loopback source required")
    publication = write(site, "/api/v1/pipelines", definition, status=(200, 201))
    deployed = {node["nodeId"]: node["config"] for node in publication["definition"]["nodes"]}
    require(deployed["source"]["endpoint"] == endpoint and deployed["sink"]["datasetId"] == dataset
            and deployed["sink"]["schemaDigest"] == metadata["schemaDigest"], "pipeline pin")
    return dataset


def worker(runtime, job, *, unbound=False):
    site = runtime.site
    instance = str(uuid.uuid4()) if unbound else runtime.instances["data-integration"]
    env = dict(site.env, OPSWEAVE_WORKER_KERNEL_URL=site.url, OPSWEAVE_WORKER_NODE_IDENTITY=str(runtime.identity),
               OPSWEAVE_WORKER_JOB_ID=job, OPSWEAVE_WORKER_INSTANCE_ID=instance, OPSWEAVE_WORKER_SOURCE_ALLOWLIST="127.0.0.1")
    return subprocess.run([site.args.worker], cwd=site.root, env=env, stdin=subprocess.DEVNULL,
                          text=True, capture_output=True, timeout=60)


def retained(site, dataset, expected):
    table = "plugin_opsweave_data_catalog."
    rows = site.sql(f"SELECT count(*) FROM {table}catalog_records WHERE dataset_id='{dataset}'")
    receipts = site.sql(f"SELECT count(*) FROM {table}catalog_effect_receipts "
                        f"WHERE dataset_id='{dataset}' AND status='COMMITTED'")
    require(int(rows) == expected == 2 * int(receipts), "unexpected row or receipt count")


def job_checks(runtime, server, workspace):
    site = runtime.site
    dataset = publish(site, workspace, server)
    path = DATASETS + "/" + dataset + "/records?limit=100&workspaceId=" + workspace

    def enqueue(seconds=90):
        new = write(site, JOBS, dict(pipelineId=PIPELINE, pipelineRevision=1, workspaceId=workspace,
                                    input={}, maxAttempts=1, timeoutSeconds=seconds), status=201)
        require(new["status"] == "QUEUED", "queue")
        return str(uuid.UUID(new["jobId"]))

    def check(key, status, attempts=1):
        state = site.api("manager", JOBS + "/" + key)
        require(state["status"] == status and state["attempts"] == attempts, "job state " + status)
        return state

    def records(count):
        rows = site.api("manager", path)["items"]
        retained(site, dataset, count)
        require(not server.invalid and len(rows) == count, "unexpected source or records")
        expected = sorted((r["id"], r["name"]) for r in json.loads(server.data)) * (count // 2)
        require(sorted((r["id"], r["name"]) for r in rows) == sorted(expected), "catalog contents")
        return sorted(rows, key=lambda row: row["recordId"])

    def success(key):
        require(worker(runtime, key).returncode == 0, "worker execution")
        check(key, "SUCCEEDED")
        result = site.api("manager", JOBS + "/" + key + "/result")
        require(result["status"] == "SUCCEEDED" and result["output"] == {"accepted": 2, "batches": 1}, "job output")
        browser(site, "verify", key, "SUCCEEDED", workspace)

    # The real UI submits the first job. Reject a valid node credential paired with an unassigned instance.
    job = browser(site, "submit", workspace=workspace)
    check(job, "QUEUED", attempts=0)
    denied = worker(runtime, job, unbound=True)
    require(denied.returncode != 0 and "claim failed (403" in denied.stderr and not server.calls, "unbound claim")
    check(job, "QUEUED", attempts=0)
    success(job)
    initial = records(2)
    require(worker(runtime, job).returncode != 0 and server.calls == 1 and records(2) == initial, "duplicate write")
    check(job, "SUCCEEDED")
    report("worker-success", realWorker=True, nodeProtocolFixture=True, unboundClaim=403, sourceReads=1,
           records=2, receipts=1, duplicateRejected=True)

    server.action = "pause"
    job = enqueue()
    with ThreadPoolExecutor(max_workers=1) as pool:
        running = pool.submit(worker, runtime, job)
        try:
            require(server.arrived.wait(10), "worker did not read source")
            check(job, "RUNNING")
            browser(site, "cancel", job, "RUNNING", workspace)
        finally:
            server.release.set()
        stale = running.result(timeout=30)
    check(job, "CANCELLED")
    require(stale.returncode != 0 and "STALE_FENCE" in stale.stderr and server.calls == 2
            and records(2) == initial, "late worker after cancellation")
    report("worker-cancelled", status="CANCELLED", error="STALE_FENCE", records=2, receipts=1)

    # The one-shot worker exits on 503. The next claim after the real deadline finalizes the job.
    server.action = "unavailable"
    job = enqueue(5)
    failed = worker(runtime, job)
    require(failed.returncode != 0 and "503" in failed.stderr and server.calls == 3, "unavailable source")
    check(job, "RUNNING")
    time.sleep(5.2)
    require(worker(runtime, job).returncode != 0, "expired claim")
    state = check(job, "FAILED")
    require(state["lastErrorCode"] == "JOB_DEADLINE_EXCEEDED" and server.calls == 3
            and records(2) == initial, "expired worker")
    browser(site, "verify", job, "FAILED", workspace)
    report("worker-timeout", sourceHttp=503, status="FAILED", error=state["lastErrorCode"], records=2, receipts=1)

    server.action = "ready"
    success(enqueue())
    recovered = records(4)
    require(server.calls == 4, "unexpected source access")
    report("worker-recovered", status="SUCCEEDED", records=4, receipts=2)

    name = "data-catalog"
    removed = write(site, "/api/v1/plugins/" + PLUGINS["NAMES"][name] + "/uninstall", {})
    require(removed["ok"] and removed["dataRetained"], "uninstall")
    runtime.stop_backend(name)
    before = len(runtime.proxy.events)
    code, _, _ = site.request(path, actor="manager")
    require(code == 503 and len(runtime.proxy.events) == before, "uninstalled route still active")
    retained(site, dataset, 4)
    runtime.activate(name)
    require(records(4) == recovered, "reinstalled catalog mismatch")
    report("catalog-reinstalled", disabledRoute=code, forwardedWhileDisabled=0, preservedRecords=4, receipts=2)


def run(site):
    args = site.args
    PLUGINS["private_directory"](site.root)
    require(shutil.disk_usage(site.root).free > 768 * PLUGINS["MIB"], "disk budget")
    binaries = {name: digest(getattr(args, name)) for name in ("kernel", "node", "worker", "opsctl")}
    report("runtime-start", baseline=args.baseline_sha256, **binaries)
    bundles = BASELINE["snapshot_baseline"](site, ROOT, report, args.baseline_dir, args.baseline_sha256)
    lock = digest(ROOT / "pnpm-lock.yaml")
    require(all(item["lock"] == lock for item in bundles["a"].values()), "lock mismatch")
    args.console_dist = BASELINE["dist"](site, "a", "admin")
    args.ops_web_dist = BASELINE["dist"](site, "a", "app")
    for name in PLUGINS["NAMES"]:
        PLUGINS["prepare_source"](site, name)
    # Explicitly enable the operator surface on this temporary Kernel to check read-only node access.
    site.env.update(OPSWEAVE_ADMIN_SURFACE_ROLES="admin,operator", OPSWEAVE_NODE_STALE_SECONDS="8",
                    OPSWEAVE_ALLOW_INSECURE_NODE_TRANSPORT="true", OPSWEAVE_ALLOWED_NODE_DATA_HOSTS="127.0.0.1")
    site.init_db(max_connections=40)
    site.start("off", bootstrap=True)
    site.login("manager")
    PLUGINS["private_site"](site)
    report("runtime-assets", **BASELINE["static_checks"](site, "a", bundles, {}))
    node_checks(site)
    BASELINE["budget"](site.root)
    created = site.api("manager", "/api/v1/business-workspaces", 201, method="POST",
                       data=dict(key="zeuswork", name="Zeus Local"))
    workspace = str(uuid.UUID(created["workspaceId"]))
    site.member("manager", workspace)
    with PLUGINS["Runtime"](site) as runtime, HTTPServer(("127.0.0.1", 0), Source) as server:
        runtime.activate_all()
        server.invalid, server.calls, server.action = False, 0, "ready"
        server.arrived, server.release = threading.Event(), threading.Event()
        server.data = (ROOT / "tests/fixtures/data-hosts.json").read_bytes()
        require(0 < len(server.data) <= 4096 and len(json.loads(server.data)) == 2, "source fixture")
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            job_checks(runtime, server, workspace)
        finally:
            server.release.set()
            server.shutdown()
            thread.join(timeout=6)
    BASELINE["verify_files"](site, "a", bundles, binaries["kernel"], digest)
    require(all(digest(getattr(args, name)) == sha for name, sha in binaries.items()), "changed binary")
    report("runtime-verified", checks=site.api_checks, privateBytes=BASELINE["budget"](site.root))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("kernel", "opsctl", "node", "worker", "docker-socket", "baseline-dir"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--baseline-sha256", required=True)
    args = parser.parse_args()
    if os.geteuid() == 0 or not re.fullmatch("[a-f0-9]{64}", args.baseline_sha256):
        parser.error("requires an unprivileged user and a pinned report SHA-256")
    for name in ("kernel", "opsctl", "node", "worker"):
        path = getattr(args, name).resolve(strict=True)
        if not path.is_file() or not os.access(path, os.X_OK):
            parser.error("requires executable " + name)
        setattr(args, name, path)
    if not args.docker_socket.is_absolute() or not args.docker_socket.is_socket():
        parser.error("requires an explicit local Docker Unix socket")
    args.docker_socket = args.docker_socket.resolve(strict=True)
    cache = "Library/Caches" if sys.platform == "darwin" else ".cache"
    args.browsers = Path(os.environ.get("PLAYWRIGHT_BROWSERS_PATH", Path.home() / cache / "ms-playwright")).resolve()
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    root = subprocess.check_output(["mktemp", "-d", "/tmp/ow-zeus-XXXXXXXX"], text=True).strip()
    site = LOCAL["Site"](args, Path(root).resolve())
    try:
        run(site)
    except Exception as error:
        # No subprocess stderr, query strings, dynamic server responses, IDs or private credentials.
        frame = traceback.extract_tb(error.__traceback__)[-1]
        report("runtime-failed", kind=type(error).__name__, module=Path(frame.filename).name,
               line=frame.lineno, trace=[x.lineno for x in traceback.extract_tb(error.__traceback__)])
        return 1
    finally:
        site.close()
    report("passed", scope="initial Zeus development", nodeLifecycle=True, worker=True,
           pluginNodeAdapter="local-protocol-fixture", oci=False, release=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
