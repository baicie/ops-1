"""P6 isolated control plane. Accepts a private, already authenticated transport.
Never reads the operator's home, contacts a registry or selects a remote host.
"""
from pathlib import Path
import hashlib
import json
import re
import runpy
import secrets
import socket
import subprocess
import tempfile
import time
import zipfile

LOCAL = runpy.run_path(str(Path(__file__).with_name("cluster-observation-local.py")))
check, API = LOCAL["require"], LOCAL["API"]
HELLO = "hello-ops"
IDS = {HELLO: "dev.opsweave.hello", "data-catalog": "opsweave.data-catalog",
       "data-integration": "opsweave.data-integration"}
PREFIX = {HELLO: "/api/hello", "data-catalog": "/api/data-catalog/datasets",
          "data-integration": "/api/data-integration/sources"}


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def gateway(key):
    return API + "/gateway/" + IDS[key] + PREFIX[key]


def detail(key):
    return API + "/plugins/" + IDS[key]


class Site(LOCAL["Site"]):
    def __init__(self, args, link):
        super().__init__(args, Path(tempfile.mkdtemp(dir="/tmp", prefix="p678-")).resolve())
        self.env.update(OPSWEAVE_ALLOW_INSECURE_NODE_TRANSPORT="1", OPSWEAVE_NODE_HEARTBEAT_SECONDS="2")
        self.link = link
        self.records, self.nodes, self.installed = {}, {}, []
        self.publisher = None
        self.stage = "setup"

    def emit(self, event, **fields):
        self.link.note(dict(controller=dict(event=event, **fields)))
        print(event, json.dumps(fields, ensure_ascii=False)[:420], flush=True)

    def cli(self, *args, timeout=40):
        check(self.kernel.poll() is None, "kernel down")
        cmd = [self.args.opsctl, "--url", self.url, *args]
        result = subprocess.run(cmd, env=self.env, cwd=self.root, capture_output=True, text=True, timeout=timeout)
        if result.returncode:
            codes = sorted(set(re.findall(r"\b[A-Z_]{6,}\b", result.stderr)))
            self.emit("cli-error", command=args[0], codes=codes)
            raise ValueError("opsctl " + args[0])
        return result.stdout.strip()

    def setup(self):
        self.init_db(max_connections=40)
        check(self.sql("SHOW data_directory") == str(self.root / "pg"), "database scope")
        self.start("off", bootstrap=True)
        self.login("manager")
        user = self.users["manager"]
        self.run(self.args.opsctl, "--url", self.url, "login", extra={
            "OPSWEAVE_LOGIN_EMAIL": user["email"], "OPSWEAVE_LOGIN_PASSWORD": user["password"]})
        check(self.sql("SELECT NOT EXISTS(SELECT FROM kernel.nodes) AND NOT EXISTS"
                       "(SELECT FROM kernel.plugin_packages) AND NOT EXISTS"
                       "(SELECT FROM kernel.plugin_deployments)") == "t", "not empty")
        check(self.api("manager", API + "/publishers") == [], "unexpected publisher")
        self.api("manager", API + "/users", method="POST",
                 data={**self.users["viewer"], "displayName": "Viewer", "role": "viewer"})
        self.login("viewer")
        self.stage = "publisher"
        public = (self.args.dist / "publisher.pub").read_text().strip()
        pub = self.api("manager", API + "/publishers", method="POST",
                       data=dict(publisherId="trusted-team", publicKeyHex=public))
        check(pub["publisherId"] == "trusted-team" and pub["trustState"] == "TRUSTED"
              and pub["fingerprint"] == digest(bytes.fromhex(public)), "publisher")
        self.publisher = pub["publisherId"]
        self.emit("fresh-kernel", trust=pub["fingerprint"], nodes=0, packages=0)

    def enroll(self, key):
        self.stage = "enroll-" + key
        token = self.cli("node-token", "--label", "p6", "--ttl-minutes", "5")
        check(re.fullmatch("ow_enroll_[a-zA-Z0-9_-]{43}", token), "enrollment")
        label = secrets.token_hex(10)
        target, origin = port(), port()
        self.link.bridge.add(key, self.port, target)
        self.link.send(dict(cmd="start", key=key, K=origin, N=target, token=token, selector="p6=" + label))
        del token
        check(self.link.until("node-listening", 30)["key"] == key, "node ready")
        deadline = time.monotonic() + 24
        while True:
            nodes = self.api("manager", API + "/nodes")
            check(len(nodes) <= 1 + len(self.nodes), "additional nodes")
            found = [n for n in nodes if n["labels"].get("p6") == label]
            if found and found[0]["status"] == "READY" and not found[0]["stale"] and found[0]["dataEndpoint"]:
                break
            check(time.monotonic() < deadline, "node unavailable")
            time.sleep(.4)
        node, = found
        check(node["os"] == "linux" and not node["revokedAt"] and
              {"oci.docker.v1", "rootless-docker-reference"} <= set(node["capabilities"]) and
              node["runtimeAdapterVersion"].startswith("opsweave-node/0.0.1+docker-cli docker/") and
              node["dataEndpoint"].rstrip("/") == f"http://127.0.0.1:{target}", "wrong node")
        self.nodes[key] = node
        self.emit("enrolled", key=key, node=node["id"], adapter=node["runtimeAdapterVersion"])

    def deploy(self, key, install=True, *, reinstall=False):
        node = self.nodes[key]
        bundle = self.args.dist / (key + "-0.0.1.plugin.zip")
        with zipfile.ZipFile(bundle) as zf:
            manifest = json.loads(zf.read("manifest.json"))
        if install:
            self.stage = "install-" + key
            self.cli("install", bundle)
            self.installed.append(key)
            d = self.api("manager", detail(key))
            check(d["state"] == ("UNINSTALLED" if reinstall else "STAGED") and not d["activeRevision"] and not d["activeVersion"], "staging")
        self.stage = "deploy-" + key
        if install:
            self.cli("deploy", IDS[key], "0.0.1", "--replicas", "1", "--selector",
                     "p6=" + node["labels"]["p6"], "--wait", timeout=135)
        else:
            dep = self.api("manager",detail(key)+"/enable",202,method="POST")
            deadline = time.monotonic()+110
            while True:
                current = self.api("manager",API+"/deployments/"+dep["id"])
                if current["status"]=="READY" and current["readyInstances"]==1:
                    break
                check(time.monotonic()<deadline,"resume timeout")
                time.sleep(.6)
        self.stage = "activate-" + key
        self.cli("activate", IDS[key], "0.0.1")
        self.stage = "readback-" + key
        d = self.api("manager", detail(key))
        package, = d["packageVersions"]
        check(d["manifest"] == manifest and d["id"] == IDS[key] and d["publisher"] == self.publisher
              and d["state"] == package["status"] == "INSTALLED" and package["signatureState"] == "VERIFIED"
              and package["artifactDigest"] == manifest["artifactDigest"]
              and package["bundleDigest"] == digest(bundle.read_bytes()), "package identity")
        rev = d["activeRevision"]
        dep, = [v for v in d["deployments"] if v["status"] == "ACTIVE"]
        i, = dep["instances"]
        check(d["activeVersion"] == dep["version"] == rev["version"] == package["version"] == "0.0.1"
              and rev["status"] == "ACTIVE" and dep["desiredReplicas"] == dep["readyInstances"] == dep["totalInstances"] == 1
              and dep["placement"]["nodeSelector"] == {"p6": node["labels"]["p6"]} and i["nodeId"] == node["id"]
              and i["slot"] == 0 and i["deploymentId"] == dep["id"] and i["generation"] == dep["generation"]
              and i["state"] == "READY" and i["desiredAction"] == "START"
              and i["imageDigest"] == manifest["backend"]["imageRef"] == package["imageRef"]
              and re.fullmatch("[a-f0-9]{64}", i["containerId"]), "active route")
        row = self.records[key] = dict(nodeId=node["id"], nodeGeneration=node["generation"], deploymentId=dep["id"],
            generation=dep["generation"], activationId=rev["id"], revision=rev["generation"], instanceId=i["id"],
            containerId=i["containerId"], imageDigest=i["imageDigest"].split("@")[1], plugin=IDS[key],
            signatureState=package["signatureState"], artifact=package["artifactDigest"], bundle=package["bundleDigest"])
        self.emit("active", **row)
        self.confirm()

    def confirm(self):
        self.link.send(dict(cmd="deployed", containers={k:r["containerId"] for k,r in self.records.items()},
            expected={k:{"plugin-id":IDS[k],"node-id":r["nodeId"],"deployment-id":r["deploymentId"],
                         "instance-id":r["instanceId"],"cache-generation":str(r["generation"]),"version":"0.0.1"}
                      for k,r in self.records.items()}))
        result = self.link.until("confirmed", 20)
        check(result["count"] == len(self.records), "unconfirmed inventory")
        self.data_calls = result.get("dataCalls")
        return result["calls"]

    def hello(self):
        self.stage = "hello"
        path = gateway(HELLO)
        before = self.confirm()
        self.api(None, path, 401)
        self.api("viewer", detail(HELLO) + "/disable", 403, method="POST", data={})
        self.api("manager", path + "/echo", 403, method="POST", data={}, csrf=False)
        check(self.confirm() == before, "denial forwarded")
        a = self.api("manager", path)
        body = dict(synthetic=secrets.token_hex(8))
        b = self.api("manager", path + "/echo", method="POST", data=body)
        check(all(x["pluginId"] == IDS[HELLO] and x["instanceId"] == self.records[HELLO]["instanceId"]
                  and x["version"] == "0.0.1" for x in (a,b)) and a["requestId"] != b["requestId"]
              and b["echoed"] == body and b["deliveredUnsignedRole"] is None and b["deliveredSignedContext"], "echo")
        after = self.confirm()
        check(after == [v+1 for v in before], "forward count")
        self.emit("hello", anonymous=401, viewerDisable=403, missingCsrf=403, get=200, echo=200,
                  signedContext=True, deniedForwarded=0, before=before, after=after,
                  requests=[a["requestId"], b["requestId"]], instance=a["instanceId"])

    def uninstall(self, key):
        self.cli("uninstall", IDS[key])
        deadline = time.monotonic()+45
        while True:
            d = self.api("manager", detail(key))
            check(d["state"] == "UNINSTALLED" and not d["activeRevision"] and not d["activeVersion"], "uninstall")
            if all(i["desiredAction"]=="STOP" and i["state"]=="STOPPED" and not i["containerId"]
                   for dep in d["deployments"] for i in dep["instances"]):
                break
            check(time.monotonic()<deadline, "container not stopped")
            time.sleep(.5)
        self.installed.remove(key)
        self.records.pop(key, None)
        before = self.confirm()
        data_calls = self.data_calls
        self.api("manager", gateway(key), 503, "CAPABILITY_UNAVAILABLE")
        check(self.confirm() == before and self.data_calls == data_calls, "uninstalled request forwarded")
        self.emit("uninstalled", key=key, refused=503, stopped=True, forwarded=0)

    def cleanup(self):
        results = {}
        def attempt(name, fn):
            try:
                fn()
                results[name] = True
            except Exception as exc:
                results[name] = False
                self.emit("cleanup-failed", action=name, error=type(exc).__name__)
        for key in reversed(self.installed.copy()):
            attempt(key, lambda: self.uninstall(key))
        def revoke():
            rows = self.api("manager", API + "/nodes")
            for node in rows:
                path = API + "/nodes/" + node["id"]
                check(self.api("manager", path, method="DELETE") == {"ok": True}, "revoke")
                check(self.api("manager", path)["revokedAt"], "revocation readback")
        if self.cookies:
            attempt("revokedNodes", revoke)
        def publisher():
            self.api("manager", API + "/publishers/" + self.publisher, method="DELETE")
            p, = self.api("manager", API + "/publishers")
            check(p["trustState"] == "REVOKED", "revoke publisher")
        if self.publisher:
            attempt("revokedPublisher", publisher)
        attempt("privateDatabase", self.close)
        results["privateDatabase"] &= not self.root.exists()
        self.emit("teardown", **results)
        return all(results.values())
