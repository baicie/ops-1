#!/usr/bin/env python3
"""DEV_ONLY: run the fixed services on one already authorized SSH master.

Requires explicit --control-socket. No host, credential, endpoint or image input.
The scheduler and Gateway use a development Node protocol adapter. Containers
run verified repository backends from tmpfs, never a local fallback process.
"""
import argparse
import base64
import contextlib
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import runpy
import secrets
import select
import shlex
import signal
import socket
import subprocess
import sys
import tempfile
import time
import traceback
from urllib.parse import urlsplit
import zlib

HERE = Path(__file__).resolve().parent
TEST = runpy.run_path(str(HERE / "zeus-baseline-plugins.py"))
RT = TEST["RT"]
LOCAL, ROOT, SIGNED, require, report = [RT[k] for k in ("LOCAL", "ROOT", "SIGNED", "require", "report")]
SERVICE = HERE / "single-oci-service.py"
PINS = runpy.run_path(str(SERVICE))


class Session:
    def __init__(self, path):
        RT["private_directory"](path.parent)
        require(path.resolve(strict=True) == path and path.is_socket() and path.stat().st_uid == os.getuid(),
                "expected private socket")
        self.ssh = ["ssh", "-T", "-F", "/dev/null", "-S", str(path), "-o", "BatchMode=yes",
                    "-o", "ProxyCommand=false", "-o", "ForwardAgent=no", "-o", "ConnectTimeout=5"]
        self.host = "pilot.invalid"
        self.closed = False

    def control(self, *options):
        result = subprocess.run([*self.ssh, "-O", *options, self.host], capture_output=True,
                                stdin=subprocess.DEVNULL, timeout=8)
        require(result.returncode == 0, "connection control failed")

    def __enter__(self):
        self.control("check")
        raw = base64.b64encode(zlib.compress(SERVICE.read_bytes())).decode()
        script = f'import base64,zlib;exec(compile(zlib.decompress(base64.b64decode("{raw}")),"service","exec"))'
        self.proc = subprocess.Popen([*self.ssh, self.host, "python3 -u -c " + shlex.quote(script)],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        return self

    def request(self, op, **data):
        line = json.dumps(dict(op=op, **data), separators=(",", ":")).encode() + b"\n"
        require(len(line) <= 262144, "payload size")
        self.proc.stdin.write(line)
        self.proc.stdin.flush()
        require(select.select([self.proc.stdout], [], [], 60)[0], "service timeout")
        result = json.loads(self.proc.stdout.readline(16384))
        self.closed = "clean" in result
        if result.get("ok") is not True:
            stage = result.get("stage", "")
            report("service-failure", stage=stage if stage.isascii() and len(stage) < 60 else "unknown",
                   cleaned=result.get("clean") is True)
            raise RuntimeError("isolated service failed")
        return result

    @contextlib.contextmanager
    def forward(self, ip, destination):
        address = ipaddress.ip_address(ip)
        require(address.version == 4 and address.is_private and not address.is_loopback
                and not address.is_unspecified and not address.is_link_local and destination in (5432, 8080),
                "expected private bridge address")
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        spec = f"127.0.0.1:{port}:{address}:{destination}"
        self.control("forward", "-L", spec)
        try:
            yield port
        finally:
            self.control("cancel", "-L", spec)

    def __exit__(self, *args):
        try:
            if not self.closed:
                require(self.request("close").get("clean") is True, "cleanup incomplete")
                report("containers-and-network-removed", verified=True)
        finally:
            self.proc.stdin.close()
            code = self.proc.wait(40)
            self.proc.stdout.close()
        require(code == 0, "service exit")


class Container:
    """Process interface used by the scoped readiness and disposal checks."""
    def __init__(self, session, name, launched):
        self.session, self.name = session, name
        self.stopped = False
        self.mapping = session.forward(launched["ip"], 8080)
        self.port = self.mapping.__enter__()

    def poll(self):
        return 0 if self.stopped else None

    def terminate(self):
        try:
            self.session.request("stop", name=self.name)
        finally:
            self.stopped = True
            self.mapping.__exit__(None, None, None)

    def wait(self, timeout):
        require(self.stopped, "unconfirmed container exit")
        return 0


class Runtime(RT["Runtime"]):
    adapter = "dev-only-oci-protocol-fixture"

    def validate_site(self, site):
        RT["private_directory"](site.root)
        require(site.env["PGHOST"] == "127.0.0.1" and site.kernel.poll() is None, "private session required")
        require(site.sql("SELECT inet_server_addr()") == site.database["ip"], "unexpected database")

    def prepare_packages(self):
        return SIGNED["prepare"](self.site, ROOT, isolated_images=self.site.database["images"])

    def start_backend(self, site, name, item, node_env):
        self.validate_site(site)
        require(item["backend"]["imageRef"] == site.database["images"][name], "runtime base mismatch")
        folder = ROOT / "plugins" / name / ("backend-ts" if name == "hello-ops" else "backend")
        files = {}
        for filename, digest in PINS["FILES"][name].items():
            src = folder / filename
            require(src == src.resolve(strict=True) and LOCAL["digest"](src) == digest, "backend changed")
            files[filename] = dict(data=base64.b64encode(src.read_bytes()).decode(), sha256=digest)
        if name in PINS["LOCK"]:
            require(LOCAL["digest"](folder / "package-lock.json") == PINS["LOCK"][name], "lock changed")
        payload = json.dumps({key: row["sha256"] for key, row in files.items()}, sort_keys=True).encode()
        env = dict(NODE_ENV="production", PORT="8080", OPSWEAVE_PLUGIN_ID=RT["NAMES"][name],
                   OPSWEAVE_KERNEL_URL="http://127.0.0.1:1", OPSWEAVE_PLUGIN_VERSION=item["version"],
                   OPSWEAVE_INSTANCE_ID=item["instanceId"], OPSWEAVE_CAPABILITY_DIGEST=item["backend"]["capabilityDigest"],
                   OPSWEAVE_BUILD_DIGEST="sha256:" + hashlib.sha256(payload).hexdigest())
        if name != "hello-ops":
            db = urlsplit(node_env["OPSWEAVE_PLUGIN_DATABASE_URL"])
            role = "plugin_opsweave_" + name.replace("-", "_") + "_role"
            require(db.username == role and db.hostname == site.database["ip"] and db.password
                    and db.port == int(site.env["PGPORT"]) and db.path == "/postgres", "unexpected plugin credential")
            require(site.sql(f"SELECT count(*) FROM pg_roles WHERE rolname='{role}' AND NOT rolsuper "
                             "AND NOT rolcreatedb AND NOT rolcreaterole") == "1", "invalid storage role")
            env.update(OPSWEAVE_PLUGIN_DATABASE_URL=f"postgres://{role}:{db.password}@{db.hostname}:5432/postgres?sslmode=disable",
                       OPSWEAVE_CALLER_CONTEXT_KEY=node_env["OPSWEAVE_CALLER_CONTEXT_KEY"])
        for key in ("OPSWEAVE_CAPABILITY_TOKENS", "OPSWEAVE_AUTOMATION_PUBLIC_KEY"):
            if key in node_env:
                env[key] = node_env[key]
        data = site.session.request("run", name=name, files=files, env=env)
        require(data.pop("verified") and data["port"] == 8080, "missing service identity")
        container = Container(site.session, name, data)
        try:
            require(RT["ready"](container, container.port), "service readiness")
            report("oci", name=name, base=PINS["IMAGES"][name], source=env["OPSWEAVE_BUILD_DIGEST"],
                   **{k: data[k] for k in ("memoryMiB", "cpuMillis", "pids", "readOnly", "nonRoot",
                                            "noNewPrivileges", "published", "hostMounts", "internal")})
            return container, container.port
        except BaseException:
            container.terminate()
            raise


def run(site, port, password):
    site.env.update(PGHOST="127.0.0.1", PGPORT=str(port), PGPASSWORD=password)
    require(site.sql("SELECT inet_server_addr()") == site.database["ip"], "database mismatch")
    require(site.sql("SELECT count(*) FROM pg_namespace WHERE nspname='kernel'") == "0", "database in use")
    user = site.users["manager"]
    env = dict(site.env, OPSWEAVE_BIND=f"127.0.0.1:{site.port}", OPSWEAVE_PUBLIC_URL=site.url,
               OPSWEAVE_PLUGIN_KERNEL_URL=site.url, OPSWEAVE_CLUSTER_OBSERVATION_MODE="off",
               OPSWEAVE_ALLOW_INSECURE_NODE_TRANSPORT="true", OPSWEAVE_ALLOWED_NODE_DATA_HOSTS="127.0.0.1",
               OPSWEAVE_PLUGIN_DB_HOST=site.database["ip"], OPSWEAVE_DATA_DIR=str(site.root / "data"),
               OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL=user["email"], OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD=user["password"],
               DATABASE_URL=f"postgres://postgres:{password}@127.0.0.1:{port}/postgres?sslmode=disable")
    log = site.root / "kernel.log"
    with log.open("xb") as stream:
        site.kernel = subprocess.Popen([site.args.kernel], cwd=site.root, env=env,
                                       stdin=subprocess.DEVNULL, stdout=stream, stderr=stream)
    for _ in range(225):
        require(site.kernel.poll() is None and log.stat().st_size < 2**20, "startup")
        if b"OpsWeave Kernel listening" in log.read_bytes() and site.request("/readyz")[0] == 200:
            break
        time.sleep(.2)
    else:
        raise TimeoutError("kernel startup")
    site.login("manager")
    workspace = site.api("manager", LOCAL["WORKSPACES"], 201, method="POST", data=dict(key="studio", name="Studio"))
    ws = workspace["workspaceId"]
    site.member("manager", ws)
    site.api("manager", "/api/v1/users", method="POST",
             data={**site.users["viewer"], "displayName": "Reader", "role": "viewer"})
    site.login("viewer")
    with Runtime(site) as runtime:
        TEST["exercise"](site, runtime, ws)
        path = TEST["SOURCE"] + "?workspaceId=" + ws
        original = site.api("manager", path)
        result = RT["write"](site, TEST["PLUGIN"] + "/uninstall", {})
        require(result["ok"] and result["dataRetained"], "uninstall")
        runtime.stop_backend(TEST["NAME"])
        before = len(runtime.proxy.events)
        require(site.request(path, actor="manager")[0] == 503 and len(runtime.proxy.events) == before, "still routed")
        runtime.activate(TEST["NAME"])
        require(site.api("manager", path) == original and len(original) == 1, "data not retained")
        report("reinstalled", preserved=1, disabledRoute=503, forwardedWhileDisabled=0)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    for flag in ("kernel", "opsctl", "control-socket"):
        parser.add_argument("--" + flag, type=Path, required=True)
    args = parser.parse_args()
    for name in ("kernel", "opsctl"):
        exe = getattr(args, name).resolve(strict=True)
        require(exe.is_file() and os.access(exe, os.X_OK) and not exe.stat().st_mode & 0o022, "invalid binary")
        setattr(args, name, exe)
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    RT["private_directory"](args.control_socket.parent)
    report("single-oci", kernel=LOCAL["digest"](args.kernel), driver=LOCAL["digest"](SERVICE),
           release=False, nodeProtocolFixture=True, codeInTmpfs=True)
    with Session(args.control_socket) as session:
        password = secrets.token_urlsafe(32)
        database = session.request("start", pw=password)
        require(database["empty"] and database["isolated"] and database["port"] == 5432, "private database")
        with session.forward(database["ip"], 5432) as port:
            site = LOCAL["Site"](args, Path(tempfile.mkdtemp(prefix="ow-oci-", dir=args.control_socket.parent)))
            site.session, site.database = session, database
            try:
                run(site, port, password)
            finally:
                site.close()
    report("passed", privateSiteRemoved=True, oci=True, release=False)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        report("failed", kind=type(exc).__name__, trace=[f.lineno for f in traceback.extract_tb(exc.__traceback__)])
        sys.exit(1)
