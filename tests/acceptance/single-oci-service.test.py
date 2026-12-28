import base64
from io import BytesIO
import json
from pathlib import Path
import runpy
import subprocess
from unittest.mock import Mock, patch
import unittest

REMOTE = Path(__file__).with_name("single-oci-service.py")
with patch("subprocess.run", side_effect=AssertionError), patch("subprocess.Popen", side_effect=AssertionError):
    driver = runpy.run_path(str(REMOTE))


class Protocol(unittest.TestCase):
    def setUp(self):
        self.site = driver["Pilot"]()
        self.site.pg = "172.24.0.2"
        self.site.network = "a" * 64

    def fixture(self, name):
        files = {}
        path = Path("plugins") / name / ("backend-ts" if name == "hello-ops" else "backend")
        for filename, sha in driver["FILES"][name].items():
            files[filename] = dict(data=base64.b64encode((path / filename).read_bytes()).decode(), sha256=sha)
        env = dict(OPSWEAVE_PLUGIN_ID=driver["PLUGINS"][name], OPSWEAVE_PLUGIN_VERSION="0.0.3-u5.fixture",
                   OPSWEAVE_INSTANCE_ID="0" * 36, OPSWEAVE_BUILD_DIGEST="sha256:" + "0" * 64,
                   OPSWEAVE_CAPABILITY_DIGEST="sha256:" + "1" * 64, OPSWEAVE_KERNEL_URL="http://127.0.0.1:1")
        if name != "hello-ops":
            role = "plugin_opsweave_" + name.replace("-", "_") + "_role"
            env.update(OPSWEAVE_PLUGIN_DATABASE_URL=f"postgres://{role}:opaque@{self.site.pg}:5432/postgres?sslmode=disable",
                       OPSWEAVE_CALLER_CONTEXT_KEY="a" * 64)
        return files, env

    def test_trusted(self):
        for name in driver["PLUGINS"]:
            files, env = self.fixture(name)
            code, payload = self.site.payload(name, files, env)
            subprocess.run(["/bin/sh", "-n", "-c", code], check=True)
            self.assertTrue(payload.endswith(b"\n\n"))
            self.assertIn("node server.mjs", code)
            self.assertIn("sha256sum", code)
            self.assertIn(b"OPSWEAVE_INSTANCE_ID=", payload)
            self.assertNotIn(env["OPSWEAVE_INSTANCE_ID"], code)

    def test_rejected(self):
        name = "data-catalog"
        for extra in ({"NODE_OPTIONS": "--invalid"}, {"OPSWEAVE_INSTANCE_ID": "x\nmore"},
                      {"OPSWEAVE_PLUGIN_DATABASE_URL": "postgres://postgres@127.0.0.1/postgres"},
                      {"OPSWEAVE_KERNEL_URL": "https://example.invalid"}):
            files, env = self.fixture(name)
            with self.assertRaises(ValueError):
                self.site.payload(name, files, {**env, **extra})
        for mode in ("file", "bad", "hash", "extra"):
            files, env = self.fixture(name)
            if mode == "file":
                del files["identity.mjs"]
            if mode == "bad":
                files["server.mjs"]["data"] = "QQ=="
            if mode == "hash":
                files["server.mjs"]["sha256"] = "1" * 64
            if mode == "extra":
                files["../x"] = {}
            with self.assertRaises(ValueError):
                self.site.payload(name, files, env)

    def test_checked_identity(self):
        ident = "a" * 64
        db = dict(Id=ident, Name="/" + self.site.name + "-db", Image=driver["IMAGES"]["db"],
                  Config={"Labels": {driver["OWNER"]: self.site.name}})
        fn = self.site.owned.__func__.__globals__
        with patch.dict(fn, {"inspect": lambda *args: db}):
            self.assertEqual(self.site.owned("db", ident), db)
            for patch_field in ({"Id": "b" * 64}, {"Name": "/foreign"}, {"Image": "foreign"},
                                {"Config": {"Labels": {driver["OWNER"]: "foreign"}}}):
                with patch.dict(db, patch_field), self.assertRaises(ValueError):
                    self.site.owned("db", ident)

    def test_cleanup_ignores_unrelated(self):
        fn = self.site.owned.__func__.__globals__
        self.site.started = True
        self.site.resources = lambda kind: ["a" * 64] if kind == "container" else []
        with patch("signal.alarm"), patch("signal.signal"), patch.dict(fn, {
                             "inspect": lambda *args: {"Id": "b" * 64, "Name": "/other"},
                             "command": lambda *args, **kw: (_ for _ in ()).throw(AssertionError("unexpected deletion"))}):
            with self.assertRaises(ValueError):
                self.site.cleanup()

    def test_wrong_config_never_starts(self):
        ident = "b" * 64
        fn = self.site.owned.__func__.__globals__
        safe = dict(Privileged=False, ReadonlyRootfs=True, AutoRemove=True, LogConfig={"Type": "none"},
                    Tmpfs={"/tmp": "", "/run/pilot": ""}, NetworkMode=self.site.network,
                    Memory=128*1024**2, MemorySwap=128*1024**2, PidsLimit=80, NanoCpus=400000000)
        for override in (dict(Privileged=True), dict(Binds=["/host"]), dict(Memory=0), dict(PidsLimit=0),
                         dict(NanoCpus=0), dict(NetworkMode="host"), dict(PortBindings={"8080": "80"}),
                         dict(AutoRemove=False), dict(ReadonlyRootfs=False), dict(LogConfig={"Type": "json-file"})):
            self.site.containers.clear()
            self.site.net = lambda _: {}
            self.site.owned = lambda *_: dict(Config={"User": "65532:65532"}, HostConfig={**safe, **override})
            with patch("subprocess.Popen", side_effect=AssertionError("started")), patch.dict(fn, {"command": lambda *a, **kw: ident}):
                with self.assertRaises(ValueError):
                    self.site.launch("hello-ops", "unused", b"test")

    def test_never_exposes_stdin_or_trace_on_invalid_operation_or_eof(self):
        main = driver["main"]
        fn = main.__globals__
        for request in (b'', b'{"op":"unknown","pw":"private"}\n', b'{"op":"start","pw":"private"}\n',
                        b'{"op":"stop","name":"db"}\n', b'{"op":"run","name":"private","env":{},"files":{}}\n',
                        b'{"op":"start","pw":"incomplete"}', b'Z'*262146):
            reply = Mock()
            with patch("sys.stdin", Mock(buffer=BytesIO(request))), patch("signal.alarm"), patch("signal.signal"), \
                 patch("subprocess.run", side_effect=AssertionError), patch("subprocess.Popen", side_effect=AssertionError), \
                 patch.dict(fn, {"reply": reply}):
                self.assertEqual(main(), 1)
                self.assertEqual(reply.call_count, 1)
                result = reply.call_args.kwargs
                self.assertFalse(result["ok"])
                self.assertTrue(result["clean"])
                self.assertNotEqual(result["error"], "AssertionError")
                self.assertNotIn("private", json.dumps(result))

    def test_cleanup_verifies_internal_network(self):
        fn = self.site.owned.__func__.__globals__
        self.site.started = True
        self.site.resources = lambda kind: [self.site.network] if kind == "network" else []
        net = dict(Id=self.site.network, Name=self.site.name, Labels={driver["OWNER"]: self.site.name},
                   Driver="bridge", Internal=True, EnableIPv6=False)
        for override in ({"Id": "c"*64}, {"Name": "foreign"}, {"Internal": False}, {"Labels": {}},
                         {"Containers": {"foreign": {}}}):
            with patch("signal.alarm"), patch("signal.signal"), patch.dict(fn, {
                    "inspect": lambda *args: {**net, **override},
                    "command": lambda *a, **kw: (_ for _ in ()).throw(AssertionError("unexpected deletion"))}):
                with self.assertRaises(ValueError):
                    self.site.cleanup()


if __name__ == "__main__":
    unittest.main()
