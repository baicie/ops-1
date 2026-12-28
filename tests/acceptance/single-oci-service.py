"""Short-lived internal-only OCI test, driven via private stdin JSONL."""
import base64
import hashlib
import ipaddress
import json
import re
import secrets
import signal
import subprocess as sp
import sys
import time
from urllib.parse import urlsplit

DOCKER = ["docker", "--host", "unix:///var/run/docker.sock"]
ENV = {"PATH": "/usr/bin:/usr/local/bin:/bin", "HOME": "/nonexistent", "DOCKER_CONFIG": "/nonexistent"}
OWNER = "ow.p012.owner"
PLUGINS = {"data-catalog": "opsweave.data-catalog", "data-integration": "opsweave.data-integration", "hello-ops": "dev.opsweave.hello"}
IMAGES = {
    "db": "sha256:31ba9c94a03ada9988f2bb493a22a75eef3a185884533e5cdbcd498ea835b08f",
    "data-catalog": "sha256:0d3351a040a6930795b3862e3d3dccad81f46007c1350bbc7ccaec0953424cee",
    "data-integration": "sha256:390c1e53db3810fe94de07395d26c8532030dd8b7853735717b6b571316186b5",
    "hello-ops": "sha256:52c8c22eab6e2419b3b86833e21fed3957354da14f207930bb7148ff9c1ac9bf",
}
LOCK = {"data-catalog": "b03ca74141b7d57de6cbca9359029b50d000fcf43ebf45ef1aef851f65fea8a2",
        "data-integration": "65c1b24995a259666508df60575453a2dc4b5caf47a26e49491f2cea2f05fe55"}
IDENTITY = "faff337adbf51b53b401e562b4703ffa9a9f07055169102d40e15f725db875ae"
FILES = {
    "data-catalog": {"server.mjs": "08b2120c8d8286f63f25995944267107d0a1b454bad649de81044cc278fd2c82",
                     "identity.mjs": IDENTITY,
                     "quality.mjs": "04c5b930fb40757b08cbaec3ddc350a3d14041da15a82a3595e8490bf0ada799"},
    "data-integration": {"server.mjs": "9bb8ec8bdd1f2eecc72d4a40cc9acf995b9c316c886030b57254876a591adf0e", "identity.mjs": IDENTITY},
    "hello-ops": {"server.mjs": "167644effe2618b9d743238e0a33fed146a6bc287bc3ff830cc851c8f70a2a23"},
}
ALLOWED = {"PORT", "NODE_ENV"} | {"OPSWEAVE_" + k for k in (
    "PLUGIN_ID", "PLUGIN_VERSION", "INSTANCE_ID", "CAPABILITY_DIGEST", "BUILD_DIGEST", "CALLER_CONTEXT_KEY",
    "KERNEL_URL", "PLUGIN_DATABASE_URL", "AUTOMATION_PUBLIC_KEY", "CAPABILITY_TOKENS")}
MB = 1024**2


def check(condition):
    if not condition:
        raise ValueError("verification failed")


def command(*args, seconds=10, required=True):
    p = sp.run([*DOCKER, *args], stdin=sp.DEVNULL, capture_output=True, env=ENV, timeout=seconds)
    if p.returncode:
        if required:
            raise RuntimeError("docker")
        return ""
    return p.stdout.decode().strip()


def inspect(kind, ident):
    obj, = json.loads(command(kind, "inspect", ident))
    return obj


def cid(raw):
    check(re.fullmatch("[0-9a-f]{64}", raw))
    return raw


def stop_signal(*unused):
    raise TimeoutError("deadline")


class Pilot:
    def __init__(self):
        self.name = "ow-p012-" + secrets.token_hex(12)
        self.label = OWNER + "=" + self.name
        self.network = self.pg = None
        self.containers = {}
        self.procs = {}
        self.stage = "input"
        self.started = False

    def resources(self, kind):
        args = ["ps", "-aq", "--no-trunc"] if kind == "container" else ["network", "ls", "-q", "--no-trunc"]
        return [cid(s) for s in command(*args, "--filter", "label=" + self.label).splitlines()]

    def owned(self, name, ident):
        obj = inspect("container", cid(ident))
        check(obj["Id"] == ident and obj["Name"] == "/" + self.name + "-" + name
              and obj["Image"] == IMAGES[name] and obj["Config"]["Labels"].get(OWNER) == self.name)
        return obj

    def net(self, ident):
        obj = inspect("network", cid(ident))
        check(obj["Id"] == ident and obj["Name"] == self.name and obj["Labels"].get(OWNER) == self.name
              and obj["Driver"] == "bridge" and obj["Internal"] and not obj.get("EnableIPv6"))
        return obj

    def payload(self, name, files, env):
        check(name in PLUGINS and isinstance(files, dict) and files.keys() == FILES[name].keys())
        check(isinstance(env, dict) and set(env) <= ALLOWED)
        check(all(isinstance(v, str) and len(v) <= 16384 and v.isascii() and v.isprintable() for v in env.values()))
        check(env.get("PORT", "8080") == "8080" and env.get("NODE_ENV", "production") == "production")
        check(env.get("OPSWEAVE_PLUGIN_ID") == PLUGINS[name] and env.get("OPSWEAVE_KERNEL_URL", "http://127.0.0.1:1") == "http://127.0.0.1:1")
        check(re.fullmatch(r"[a-f0-9-]{36}", env.get("OPSWEAVE_INSTANCE_ID", "")))
        check(re.fullmatch(r"[0-9A-Za-z.-]{1,74}", env.get("OPSWEAVE_PLUGIN_VERSION", "")))
        for k in ("OPSWEAVE_BUILD_DIGEST", "OPSWEAVE_CAPABILITY_DIGEST"):
            check(re.fullmatch(r"sha256:[a-f0-9]{64}", env.get(k, "")))
        if name in LOCK:
            db = urlsplit(env.get("OPSWEAVE_PLUGIN_DATABASE_URL", ""))
            check(db.scheme in ("postgres", "postgresql") and db.hostname == self.pg and db.port == 5432
                  and db.username == "plugin_opsweave_" + name.replace("-", "_") + "_role"
                  and db.password and db.path == "/postgres" and db.query in ("", "sslmode=disable") and not db.fragment)
            check(re.fullmatch("[a-f0-9]{64}", env.get("OPSWEAVE_CALLER_CONTEXT_KEY", "")))
        else:
            check("OPSWEAVE_PLUGIN_DATABASE_URL" not in env)
        # No commands, filenames or expected hashes originate in the JSON request.
        # Neither source content nor credentials enter Docker Config, argv or a log.
        lines = []
        program = ["set -eu", "umask 077", "cd /run/pilot"]
        sums = []
        for filename, pin in FILES[name].items():
            item = files[filename]
            check(item["sha256"] == pin and hashlib.sha256(base64.b64decode(item["data"], validate=True)).hexdigest() == pin)
            lines.append(item["data"])
            program += ["IFS= read -r bytes", "printf '%s' \"$bytes\" | base64 -d > " + filename, "unset bytes"]
            sums.append(pin + "  " + filename)
        if name in LOCK:
            sums.append(LOCK[name] + "  /app/package-lock.json")
            program += ["test -d /app/node_modules", "ln -s /app/node_modules node_modules"]
        program += ["sha256sum -c - <<'PIN'", *sums, "PIN",
                    'while :; do IFS= read -r pair || exit 5; test -n "$pair" || break; export "$pair"; done',
                    "export NODE_ENV=production PORT=8080", "exec timeout -k 5 690 node server.mjs"]
        env = {"OPSWEAVE_KERNEL_URL": "http://127.0.0.1:1", **env}
        lines += [key + "=" + value for key, value in env.items()] + [""]
        return "\n".join(program), ("\n".join(lines) + "\n").encode()

    def launch(self, name, script, data):
        self.stage = "create-" + name
        check(self.network and name not in self.containers and name in IMAGES)
        self.net(self.network)
        db = name == "db"
        user, mem, cpu = ("postgres", 352, 65) if db else ("65532:65532", 128, 40)
        tmp = {"/tmp": 32 if db else 4}
        if db:
            tmp.update({"/var/lib/postgresql/data": 192, "/var/run/postgresql": 2})
        else:
            tmp["/run/pilot"] = 2
        args = ["create", "--name", self.name + "-" + name, "--label", self.label, "--network", self.network,
                "--rm", "--read-only", "--cap-drop=ALL", "--user", user, "--security-opt=no-new-privileges",
                "--pids-limit=80", "--cpus=0." + str(cpu), "--memory=" + str(mem) + "m", "--memory-swap=" + str(mem) + "m",
                "--no-healthcheck", "--log-driver=none", "--pull=never", "--init", "-i", "--entrypoint", "/bin/sh"]
        for path, size in tmp.items():
            args.extend(["--tmpfs", f"{path}:rw,noexec,nosuid,nodev,size={size}m,mode=1777"])
        if db:
            args.extend(["-e", "PGDATA=/var/lib/postgresql/data/pgdata"])
        ident = cid(command(*args, IMAGES[name], "-ec", script, seconds=18))
        self.containers[name] = ident
        self.stage = "config-" + name
        obj = self.owned(name, ident)
        cfg = obj["HostConfig"]
        check(obj["Config"]["User"] == user and not cfg.get("PortBindings") and not cfg.get("PublishAllPorts")
              and not cfg["Privileged"] and cfg["ReadonlyRootfs"] and cfg["AutoRemove"] and not cfg.get("Binds")
              and cfg["LogConfig"]["Type"] == "none" and set(cfg["Tmpfs"]) == set(tmp)
              and all(m["Type"] == "tmpfs" for m in obj.get("Mounts", [])))
        check(cfg["NetworkMode"] == self.network and cfg["Memory"] == cfg["MemorySwap"] == mem * MB
              and cfg["PidsLimit"] == 80 and cfg["NanoCpus"] == cpu * 10000000)
        self.stage = "start-" + name
        proc = sp.Popen([*DOCKER, "start", "-ai", ident], stdin=sp.PIPE, stdout=sp.DEVNULL, stderr=sp.DEVNULL, env=ENV)
        self.procs[name] = proc
        with proc.stdin:
            proc.stdin.write(data)
        for _ in range(35):
            time.sleep(.2)
            obj = self.owned(name, ident)
            if obj["State"]["Running"]:
                break
            check(proc.poll() is None)
        check(obj["State"]["Running"])
        self.stage = "network-" + name
        networks = list(obj["NetworkSettings"]["Networks"].values())
        check(len(networks) == 1 and networks[0]["NetworkID"] == self.network)
        check(not any((obj["NetworkSettings"].get("Ports") or {}).values()))
        ip = ipaddress.ip_address(networks[0]["IPAddress"])
        check(ip.version == 4 and ip.is_private and not ip.is_loopback and not ip.is_link_local)
        self.stage = "isolation-" + name
        script = ('test "$(id -u)" -ne 0 && test ! -e /var/run/docker.sock && '
                  'cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/pids.max /sys/fs/cgroup/cpu.max && '
                  'grep -E "^(CapEff|NoNewPrivs):" /proc/self/status')
        values = command("exec", ident, "/bin/sh", "-ec", script)
        check(re.search(r"CapEff:\s*0+\b", values) and re.search(r"NoNewPrivs:\s*1\b", values))
        check(values.splitlines()[:3] == [str(mem * MB), "80", f"{cpu * 1000} 100000"])
        return str(ip)

    def start(self, pw):
        self.stage = "preflight"
        check(not self.started and re.fullmatch(r"[A-Za-z0-9_-]{22,100}", pw))
        check(not self.resources("container") and not self.resources("network"))
        with open("/proc/meminfo") as info:
            check(int(re.search(r"MemAvailable:\s+(\d+)", info.read())[1]) >= 960 * 1024)
        images = {}
        for name, ref in IMAGES.items():
            self.stage = "pin-" + name
            obj = inspect("image", ref)
            check(obj["Id"] == ref and obj["Architecture"] == "amd64" and obj["Os"] == "linux")
            check(set(obj["Config"].get("Volumes") or {}) <= ({"/var/lib/postgresql/data"} if name == "db" else set()))
            if name != "db":
                repo = "hello-ts" if name == "hello-ops" else name
                image = f"127.0.0.1:15001/opsweave/{repo}@{ref}"
                check(image in obj["RepoDigests"])
                images[name] = image
        self.stage = "network-create"
        self.started = True
        self.network = cid(command("network", "create", "--label", self.label, "--internal", "--driver", "bridge", self.name))
        check(not self.net(self.network).get("Containers"))
        prog = """IFS= read -r POSTGRES_PASSWORD
export POSTGRES_PASSWORD
exec timeout -k 5 705 /usr/local/bin/docker-entrypoint.sh postgres -c max_connections=35 -c shared_buffers=24MB -c work_mem=1MB -c max_wal_size=128MB -c min_wal_size=32MB"""
        self.pg = self.launch("db", prog, (pw + "\n").encode())
        self.stage = "database-ready"
        ident = self.containers["db"]
        for _ in range(42):
            self.owned("db", ident)
            if "accepting connections" in command("exec", ident, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", required=False):
                break
            time.sleep(.4)
        else:
            raise TimeoutError()
        sql = "SELECT count(*) FROM pg_namespace WHERE nspname='kernel'"
        check(command("exec", ident, "psql", "-XqAtw", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres", "-c", sql) == "0")
        return dict(ip=self.pg, port=5432, images=images, empty=True, isolated=True)

    def run(self, name, env, files):
        self.stage = "plugin-request"
        check(self.pg and name in PLUGINS and name not in self.containers)
        code, body = self.payload(name, files, env)
        ip = self.launch(name, code, body)
        self.stage = "ready-" + name
        ident = self.containers[name]
        ready = """const http = require("node:http");
http.get("http://127.0.0.1:8080/_opsweave/health/ready", res => {
  res.resume(); if (res.statusCode !== 200) process.exit(1);
  http.get("http://127.0.0.1:8080/_opsweave/runtime/v1/info", r => {
    let s=""; r.on("data", c=>s+=c); r.on("end",()=>{if(r.statusCode===200)console.log(s)});
  }).on("error",()=>process.exit(1));
}).on("error",()=>process.exit(1));"""
        for _ in range(20):
            self.owned(name, ident)
            response = command("exec", ident, "node", "-e", ready, seconds=5, required=False)
            if response:
                break
            time.sleep(.4)
        else:
            raise TimeoutError()
        info = json.loads(response)
        check(info["runtimeProtocol"] == "http-json-v1" and info["pluginId"] == PLUGINS[name]
              and info["version"] == env["OPSWEAVE_PLUGIN_VERSION"] and info["capabilityDigest"] == env["OPSWEAVE_CAPABILITY_DIGEST"]
              and info["buildDigest"] == env["OPSWEAVE_BUILD_DIGEST"])
        return dict(ip=ip, port=8080, verified=True, memoryMiB=128, cpuMillis=400, pids=80,
                    readOnly=True, nonRoot=True, noNewPrivileges=True, published=0, hostMounts=0, internal=True)

    def stop(self, name):
        self.stage = "stop-" + name
        ident = self.containers[name]
        if ident in self.resources("container"):
            obj = self.owned(name, ident)
            if obj["State"]["Running"]:
                command("stop", "--time", "4", ident, required=False)
            for _ in range(12):
                if ident not in self.resources("container"):
                    break
                time.sleep(.15)
            else:
                self.owned(name, ident)
                command("rm", "-f", ident)
        check(ident not in self.resources("container"))
        if name in self.procs:
            self.procs.pop(name).wait(timeout=6)
        del self.containers[name]
        return {}

    def cleanup(self):
        signal.alarm(0)
        for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, signal.SIG_IGN)
        if not self.started:
            return
        for name in (*PLUGINS, "db"):
            if name in self.containers:
                try:
                    self.stop(name)
                except Exception:
                    pass
        # A signal can arrive between a successful create and reading its ID.
        for ident in self.resources("container"):
            role = inspect("container", ident)["Name"][len(self.name) + 2:]
            check(role in IMAGES)
            self.owned(role, ident)
            command("rm", "-f", ident)
        check(not self.resources("container"))
        for ident in self.resources("network"):
            check(not self.network or ident == self.network)
            check(not self.net(ident).get("Containers"))
            command("network", "rm", ident)
        check(not self.resources("network"))


def reply(**fields):
    print(json.dumps(fields, separators=(",", ":")), flush=True)


def main():
    pilot = Pilot()
    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGALRM, signal.SIGINT):
        signal.signal(sig, stop_signal)
    signal.alarm(720)
    error = None
    cleaned = False
    try:
        for _ in range(24):
            pilot.stage = "input"
            line = sys.stdin.buffer.readline(262145)
            check(line.endswith(b"\n") and len(line) <= 262144)
            request = json.loads(line)
            op = request.pop("op")
            if op == "close":
                check(not request)
                break
            if op == "start":
                result = pilot.start(**request)
            elif op == "run":
                result = pilot.run(**request)
            elif op == "stop":
                check(request.get("name") in PLUGINS and request["name"] in pilot.containers)
                result = pilot.stop(**request)
            else:
                raise ValueError("unknown op")
            reply(ok=True, **result)
        else:
            raise TimeoutError()
    except BaseException as exc:
        error = {"stage": pilot.stage, "error": type(exc).__name__}
    finally:
        try:
            pilot.cleanup()
            cleaned = True
        except BaseException as exc:
            error = {"stage": "cleanup", "error": type(exc).__name__}
    reply(ok=not error, clean=cleaned, **(error or {}))
    return int(bool(error))


if __name__ == "__main__":
    sys.exit(main())
