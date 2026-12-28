"""DEV_ONLY private protocol fixture. No Docker, image pull, mount or external backend."""
import base64
from datetime import datetime, timezone
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import http.client
import json
import os
from pathlib import Path
import platform
import re
import runpy
import secrets
import socket
import subprocess
import threading
import time
from urllib.parse import quote, urlsplit
import uuid

SIGNED = runpy.run_path(str(Path(__file__).with_name("zeus-signed-plugins.py")))
LOCAL, ROOT, require, report = (SIGNED[k] for k in ("LOCAL", "ROOT", "require", "report"))
NAMES = {k: SIGNED["PLUGINS"][k][0] for k in ("data-catalog", "data-integration", "hello-ops")}
PATHS = {"hello-ops": "/api/hello", "data-catalog": "/api/data-catalog/datasets",
         "data-integration": "/api/data-integration/sources"}
ADAPTER = "dev-only-protocol-fixture-no-oci"
MIB = 1024 * 1024


def private_directory(path):
    require(path.resolve(strict=True) == path and path.is_dir() and path.stat().st_uid == os.geteuid()
            and not path.stat().st_mode & 0o077 and not path.is_relative_to(ROOT)
            and os.geteuid() != 0 and re.fullmatch(r'[A-Za-z0-9/._-]+', str(path)), 'private directory required')


def private_site(site):
    private_directory(site.root)
    require(site.url == f"http://127.0.0.1:{site.port}"
            and site.env["PGHOST"] == str(site.root) and site.kernel.poll() is None, "private site required")
    require(site.sql("SHOW data_directory") == str(site.root / "pg")
            and site.sql("SELECT inet_server_addr() IS NULL AND current_setting('listen_addresses')=''") == "t",
            "private socket required")


def prepare_source(site, name):
    """Extract only lock-pinned cached tarballs. npm has a private home/cache and no network."""
    private_directory(site.root)
    require(name in NAMES, "unknown repository plugin")
    source = ROOT / "plugins" / name / ("backend-ts" if name == "hello-ops" else "backend")
    folder = site.root / ("js-" + name)
    folder.mkdir(mode=0o700)
    files = ["server.mjs"]
    if name != "hello-ops":
        files.extend(["identity.mjs", "package-lock.json", "package.json"])
    if name == "data-catalog":
        files.append("quality.mjs")
    for item in files:
        path = source / item
        require(path.resolve(strict=True) == path and path.is_file() and 0 < path.stat().st_size <= MIB,
                "unexpected backend input")
        data = path.read_bytes()
        if item == "server.mjs":
            # Bind the trusted copy, including Hello, to a single loopback interface.
            bind = b"server.listen(PORT, '0.0.0.0'"
            require(data.count(bind) == 1 and data.count(b"server.listen(") == 1, "unexpected listener")
            data = data.replace(bind, b"server.listen(PORT, '127.0.0.1'")
        (folder / item).write_bytes(data)
    if name != "hello-ops":
        packages = json.loads((folder / "package-lock.json").read_text())["packages"]
        require(1 < len(packages) <= 100, "unexpected dependency count")
        for package, row in packages.items():
            if not package:
                continue
            require(row["integrity"].startswith("sha512-") and
                    row["resolved"].startswith("https://registry.npmjs.org/"), "unpinned dependency")
            digest = base64.b64decode(row["integrity"][7:], validate=True).hex()
            require(len(digest) == 128, "dependency digest")
            part = Path("_cacache/content-v2/sha512") / digest[:2] / digest[2:4] / digest[4:]
            src = Path.home() / ".npm" / part
            require(src.resolve(strict=True) == src and src.is_file() and src.stat().st_size <= 4 * MIB,
                    "dependency unavailable offline")
            data = src.read_bytes()
            require(hashlib.sha512(data).hexdigest() == digest, "cached dependency mismatch")
            dest = folder / ".npm" / part
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)
        subprocess.run(["npm", "ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
                        "--no-update-notifier", "--cache", str(folder / ".npm")],
                       cwd=folder, env=dict(HOME=str(folder), TMPDIR=str(folder), PATH=site.env["PATH"]),
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       check=True, timeout=45)
    report("plugin-source", name=name, sourceSha256=LOCAL["digest"](source / "server.mjs"),
           loopbackSha256=LOCAL["digest"](folder / "server.mjs"),
           lock=LOCAL["digest"](folder / "package-lock.json") if name != "hello-ops" else None)
    return folder


def stop(proc):
    if proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=8)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=5)
        raise


def ready(proc, port):
    if proc.poll() is not None:
        return False
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        conn.request("GET", "/_opsweave/health/ready")
        response = conn.getresponse()
        return response.status == 200 and len(response.read(4097)) <= 4096 and proc.poll() is None
    except (OSError, http.client.HTTPException):
        return False
    finally:
        conn.close()


def launch(site, name, item, node_env):
    private_site(site)
    require(name in NAMES and node_env["OPSWEAVE_KERNEL_URL"] == site.url, "unexpected deployment")
    folder = site.root / ("js-" + name)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = dict(HOME=str(folder), TMPDIR=str(folder), PATH=site.env["PATH"], PORT=str(port), TZ="UTC",
               NODE_ENV="production", NO_PROXY="*", OPSWEAVE_PLUGIN_ID=NAMES[name],
               OPSWEAVE_KERNEL_URL=site.url, OPSWEAVE_PLUGIN_VERSION=item["version"],
               OPSWEAVE_INSTANCE_ID=item["instanceId"], OPSWEAVE_CAPABILITY_DIGEST=item["backend"]["capabilityDigest"],
               OPSWEAVE_BUILD_DIGEST="sha256:" + LOCAL["digest"](folder / "server.mjs"))
    if name != "hello-ops":
        # Keep only the credential of the assigned, non-privileged role. Never follow
        # a supplied database host. The fixture's PostgreSQL has no TCP listener.
        role = "plugin_opsweave_" + name.replace("-", "_") + "_role"
        db = urlsplit(node_env["OPSWEAVE_PLUGIN_DATABASE_URL"])
        context = node_env["OPSWEAVE_CALLER_CONTEXT_KEY"]
        require(db.scheme in ("postgres", "postgresql") and db.username == role
                and re.fullmatch("[a-f0-9]{64}", context), "unexpected plugin credential")
        require(site.sql(f"""SELECT count(*) FROM kernel.plugin_storage_bindings b
                            JOIN pg_roles r ON b.role_name=r.rolname
                            WHERE b.plugin_id='{NAMES[name]}' AND b.state='READY' AND b.role_name='{role}'
                            AND NOT r.rolsuper AND NOT r.rolcreatedb AND NOT r.rolcreaterole""") == "1",
                "unverified storage role")
        env.update(OPSWEAVE_CALLER_CONTEXT_KEY=context,
                   OPSWEAVE_PLUGIN_DATABASE_URL=f"postgresql://{role}@localhost/postgres"
                   f"?host={quote(str(site.root), safe='')}&sslmode=disable")
    for variable in ("OPSWEAVE_AUTOMATION_PUBLIC_KEY", "OPSWEAVE_CAPABILITY_TOKENS"):
        if variable in node_env:
            env[variable] = node_env[variable]
    # The port allocation does not reserve the socket for Node. Wait for
    # our own listen callback before sending even a readiness probe.
    log = folder / f"startup-{uuid.uuid4()}.log"
    marker = (f"hello-ops TypeScript runtime listening on {port}" if name == "hello-ops"
              else f"{name} {item['version']} listening {port}").encode()
    with log.open("xb") as stream:
        proc = subprocess.Popen(["node", "server.mjs"], cwd=folder, env=env, stdin=subprocess.DEVNULL,
                                stdout=stream, stderr=subprocess.DEVNULL)
    try:
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline and proc.poll() is None:
            require(log.stat().st_size <= 65536, "backend startup output limit")
            if marker in log.read_bytes() and ready(proc, port):
                return proc, port
            time.sleep(.2)
        raise TimeoutError("backend readiness")
    except BaseException:
        stop(proc)
        raise


ROUTES = {
    "data-catalog": re.compile(r"/api/data-catalog/datasets(?:/[a-f0-9-]{36}"
                               r"(?:/(?:schemas(?:/drafts|/[1-9][0-9]*/(?:publish|diff))?|lineage|"
                               r"quality-rules|quality-runs|records|effect-receipts|fenced-records))?)?"),
    "data-integration": re.compile(r"/api/data-integration/(?:sources|ingestion-runs)"),
    "hello-ops": re.compile(r"/api/hello(?:/echo)?"),
}


class Handler(BaseHTTPRequestHandler):
    timeout = 5

    def log_message(self, *args):
        pass

    def forward(self):
        proxy = self.server
        if (self.client_address[0] != "127.0.0.1" or self.headers.get("Host") != f"127.0.0.1:{proxy.server_port}"
                or "Cookie" in self.headers or not secrets.compare_digest(
                    self.headers.get("Authorization", ""), "Bearer " + proxy.token)):
            return self.send_error(403)
        match = re.fullmatch(r"/internal/v1/proxy/([a-f0-9-]{36})(/api/[a-z0-9/-]+(?:\?[a-zA-Z0-9=&:_%.-]{1,512})?)", self.path)
        if not match or match[1] not in proxy.targets:
            return self.send_error(404)
        instance, path = match.groups()
        name, proc, port = proxy.targets[instance]
        if not ROUTES[name].fullmatch(path.split("?")[0]):
            return self.send_error(404)
        if proc.poll() is not None or len(proxy.events) >= 200:
            return self.send_error(503)
        size = self.headers.get("Content-Length", "0")
        if "Transfer-Encoding" in self.headers or not re.fullmatch("[0-9]{1,5}", size) or int(size) > 65536:
            return self.send_error(413)
        body = self.rfile.read(int(size))
        headers = {key: val for key, val in self.headers.items() if key.lower() in {
            "x-opsweave-request-id", "x-opsweave-user-context", "content-type", "idempotency-key",
            "x-opsweave-workload-id", "x-opsweave-workload-plugin-id", "x-opsweave-capability",
            "x-opsweave-caller-context", "x-opsweave-automation-context", "x-opsweave-workspace-id"}}
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        try:
            conn.request(self.command, path, body=body or None, headers=headers)
            reply = conn.getresponse()
            payload = reply.read(MIB + 1)
            if len(payload) > MIB:
                return self.send_error(502)
            proxy.events.append((self.command, path.split("?")[0], reply.status))
            self.send_response(reply.status)
            self.send_header("Content-Type", reply.getheader("Content-Type", "application/json"))
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("x-opsweave-instance-id", instance)
            self.end_headers()
            self.wfile.write(payload)
        finally:
            conn.close()

    do_GET = do_POST = forward


class Proxy(HTTPServer):
    def __init__(self, token):
        require(isinstance(token, str) and 16 <= len(token) <= 512, "node credential")
        super().__init__(("127.0.0.1", 0), Handler)
        self.token = token
        self.events = []
        self.targets = {}
        self.thread = threading.Thread(target=self.serve_forever, daemon=True)
        self.thread.start()

    def handle_error(self, *args):
        pass

    def close(self):
        self.shutdown()
        self.server_close()
        self.thread.join(timeout=2)


def snapshot(now):
    if platform.system() == "Darwin":
        total = int(subprocess.check_output(["sysctl", "-n", "hw.memsize"], timeout=3))
        pages = subprocess.check_output(["vm_stat"], text=True, timeout=3)
        size = int(re.search(r"page size of (\d+) bytes", pages)[1])
        available = sum(int(re.search("Pages " + kind + ": +([0-9]+)", pages)[1])
                        for kind in ("free", "inactive", "speculative")) * size
    else:
        memory = Path("/proc/meminfo").read_text()
        total, available = (int(re.search(k + ": +([0-9]+) kB", memory)[1]) * 1024
                            for k in ("MemTotal", "MemAvailable"))
    return dict(sampledAt=now, cpuUtilization=None, memoryUsedBytes=total-available,
                memoryTotalBytes=total, cpuCores=os.cpu_count())


def write(site, path, data, method="POST", status=200, actor="manager", key=None):
    require(site.url == f"http://127.0.0.1:{site.port}" and site.kernel.poll() is None
            and path.startswith("/api/v1/"), "local request required")
    cookie, csrf = site.cookies[actor]
    conn = http.client.HTTPConnection("127.0.0.1", site.port, timeout=25)
    try:
        conn.request(method, path, json.dumps(data).encode(),
                     {"Cookie": cookie, "X-CSRF-Token": csrf, "Idempotency-Key": key or str(uuid.uuid4()),
                      "Content-Type": "application/json"})
        response = conn.getresponse()
        raw = response.read(2 * MIB + 1)
        require(len(raw) <= 2 * MIB, "action response too large")
        body = json.loads(raw) if raw else {}
        code = str(body.get("code", "")) if isinstance(body, dict) else ""
        code = code if re.fullmatch("[A-Z_]{1,64}", code) else "OTHER"
        require(response.status in (status if isinstance(status, tuple) else (status,)),
                f"local action HTTP {response.status} {code}")
        return body
    finally:
        conn.close()


class Runtime:
    """Drive the node API for the three fixed sources, never run downloaded code."""

    def __init__(self, site):
        self.site = site
        self.identity = site.root / "private-node.json"
        self.lock = threading.RLock()
        self.shutdown = threading.Event()
        self.jobs, self.observations = {}, {}
        self.instances, self.deployments, self.versions, self.revisions = {}, {}, {}, {}
        self.proxy = self.background = self.failure = None

    validate_site = staticmethod(private_site)
    start_backend = staticmethod(launch)
    adapter = ADAPTER

    def prepare_packages(self):
        return SIGNED["prepare"](self.site, ROOT)

    def __enter__(self):
        site = self.site
        self.validate_site(site)
        if "manager" not in site.cookies:
            site.login("manager")
        token = site.api("manager", "/api/v1/nodes/enrollment-tokens", method="POST",
                         data=dict(label="zeus-loopback-fixture", ttlMinutes=5))["token"]
        # The scheduler requires this capability. The test adapter uses local
        # repository processes only and cannot provide OCI runtime evidence.
        self.host = dict(os=platform.system().lower(), arch=platform.machine(),
                         labels=dict(role="node", scope="zeus-local"), capabilities=["oci.docker.v1"])
        node = site.api(None, "/api/v1/node-enrollment/redeem", 201, method="POST",
                        data=dict(self.host, name="zeus-private-protocol-fixture", token=token))
        self.node_id = str(uuid.UUID(node["nodeId"]))
        self.credential = node["credential"]
        self.base = "/internal/v1/nodes/" + self.node_id
        with self.identity.open("x") as stream:
            os.fchmod(stream.fileno(), 0o600)
            json.dump(dict(nodeId=self.node_id, credential=self.credential, generation=1), stream)
        self.proxy = Proxy(node["dataToken"])
        try:
            self.health()
            self.background = threading.Thread(target=self.monitor, daemon=True)
            self.background.start()
            return self
        except BaseException:
            self.close()
            raise

    def monitor(self):
        try:
            while not self.shutdown.wait(2):
                self.health()
        except BaseException as exc:
            self.failure = exc

    def health(self):
        with self.lock:
            if self.failure:
                raise RuntimeError("heartbeat failed") from self.failure
            now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
            observed = []
            for name, obs in self.observations.items():
                proc = self.jobs[name]
                state = "READY" if ready(proc, obs["hostPort"]) else "UNHEALTHY"
                if proc.poll() is not None:
                    state = "STOPPED"
                observed.append(dict(obs, state=state, observedAt=now))
            payload = dict(self.host, generation=1, observedAt=now, status="READY", resourceSnapshot=snapshot(now),
                           instances=observed, dataEndpoint=f"http://127.0.0.1:{self.proxy.server_port}",
                           runtimeAdapterVersion=self.adapter)
            result = self.site.api(None, self.base + "/heartbeat", method="POST", data=payload, bearer=self.credential)
            require(result["nodeId"] == self.node_id, "unrelated heartbeat response")
            return result["desired"]

    def activate_all(self):
        public, fp, packages = self.prepare_packages()
        pub = self.site.api("manager", "/api/v1/publishers", method="POST",
                            data=dict(publisherId=SIGNED["PUBLISHER"], publicKeyHex=public))
        require((pub["trustState"], pub["fingerprint"]) == ("TRUSTED", fp), "publisher trust")
        self.packages = {}
        for name, (raw, expected, _) in zip(SIGNED["PLUGINS"], packages, strict=True):
            posted = SIGNED["upload"](self.site, raw, 202)
            require(all(posted[k] == v for k, v in expected.items()), "uploaded package mismatch")
            self.packages[name] = posted["packageId"]
        for name in NAMES:
            self.activate(name)
        return self

    def activate(self, name, resume=False):
        site = self.site
        path = "/api/v1/plugins/" + NAMES[name]
        packages = site.api("manager", path + "/packages")
        digest = SIGNED["sha"]((site.root / name / "signed.zip").read_bytes())
        require(len(packages) == 1 and packages[0]["bundleDigest"] == digest
                and name not in self.jobs, "expected one signed package")
        version = self.versions[name] = packages[0]["version"]
        if resume:
            body = write(site, path + "/enable", {}, status=202)
        else:
            body = write(site, path + "/deployments", dict(version=version, desiredReplicas=1,
                         nodeSelector={"scope": "zeus-local"}), status=202)
        deployment = self.deployments[name] = body["id"]
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            items = [d for d in self.health() if d["deploymentId"] == deployment]
            if items:
                break
            time.sleep(.5)
        else:
            raise TimeoutError("assignment")
        require(len(items) == 1 and items[0]["pluginId"] == NAMES[name] and items[0]["version"] == version,
                "unexpected workload")
        item = items[0]
        instance = self.instances[name] = str(uuid.UUID(item["instanceId"]))
        env = site.api(None, self.base + "/instances/" + instance + "/env", bearer=self.credential)["env"]
        proc, port = self.start_backend(site, name, item, env)
        with self.lock:
            self.jobs[name] = proc
            self.proxy.targets[instance] = (name, proc, port)
            self.observations[name] = dict(instanceId=instance, deploymentId=deployment, generation=item["generation"],
                                           hostPort=port, restartCount=0, runtimeAdapterVersion=self.adapter)
        self.health()
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            current = site.api("manager", "/api/v1/deployments/" + deployment)
            if current["status"] == "READY" and current["readyInstances"] == 1:
                break
            time.sleep(.5)
        else:
            raise TimeoutError("deployment readiness")
        active = write(site, path + "/activations", dict(version=version, expectedRevision=0))
        require(active["deploymentId"] == deployment, "unexpected activation")
        self.revisions[name] = active["generation"]
        report("active", name=name, version=version, generation=active["generation"], resumed=resume)
        return active

    def stop_backend(self, name):
        with self.lock:
            self.proxy.targets.pop(self.instances[name])
            self.observations.pop(name)
            stop(self.jobs.pop(name))

    def close(self):
        self.shutdown.set()
        if self.background:
            self.background.join(timeout=30)
        self.proxy.close()
        for proc in self.jobs.values():
            stop(proc)

    def __exit__(self, kind, *args):
        self.close()
        if self.failure and not kind:
            raise RuntimeError("background health failed") from self.failure
