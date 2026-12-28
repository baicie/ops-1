#!/usr/bin/env python3
"""Local-only four-slot HTTPS observation from a disposable private Kernel.

Supply an already-forwarded loopback port and a single temporary PEM trust
anchor for orders.example.invalid. For each "service-needed" stdout event,
switch the temporary service and write its mode plus newline to stdin.
The driver does not connect to any remote host or modify the test service.
Node transport and activation metadata use the local development fixture.
"""
import argparse
from pathlib import Path
import json
import os
import runpy
import select
import signal
import subprocess
import sys
import time
import traceback

from cryptography import x509
from cryptography.hazmat.primitives.serialization import Encoding

HERE = Path(__file__).resolve().parent
FIXTURE = runpy.run_path(str(HERE / "cluster-observation-faults.py"))
LOCAL = FIXTURE["LOCAL"]
ROOT, require, report, digest = (LOCAL[k] for k in ("ROOT", "require", "report", "digest"))
SLOTS = [
    ("normal", "HEALTHY", "HTTP_OK", 200, None),
    ("failure", "UNHEALTHY", "HTTP_STATUS", 503, "active"),
    ("timeout", "UNKNOWN", "TIMEOUT", None, "unconfirmed"),
    ("recovery", "HEALTHY", "HTTP_OK", 200, None),
]


class Cycle(FIXTURE["Faults"]):
    relay_script = HERE / "single-service-relay.mjs"

    def seed_policy(self):
        super().seed_policy()
        path = self.root / "policy.json"
        policy = json.loads(path.read_text())
        policy["profiles"] = policy["profiles"][:1]
        require(policy["profiles"][0]["profileId"] == self.desired["targets"][0]["profileId"], "profile")
        path.chmod(0o600)
        path.write_text(json.dumps(policy))
        path.chmod(0o400)

    def command(self, mode):
        self.stage = "controller-" + mode
        report("service-needed", mode=mode)
        require(select.select([sys.stdin], [], [], 12)[0], "controller timeout")
        require(sys.stdin.readline(16) == mode + "\n", "controller response")

    def browser_message(self, payload, seconds=24):
        self.driver.stdin.write(json.dumps(payload) + "\n")
        self.driver.stdin.flush()
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.pulse()
            if select.select([self.driver.stdout], [], [], 1)[0]:
                response = json.loads(self.driver.stdout.readline(4096))
                if response.get("failed"):
                    self.stage = response["stage"]
                    raise LOCAL["Failure"]("browser assertion")
                return response
        raise LOCAL["Failure"]("browser timeout")

    def observe(self):
        user = self.users["reader"]
        self.stage = "login"
        ui = self.browser_message(dict(origin=self.url, cluster=self.cluster, workspace=self.ws,
                                       target=self.target["targetId"], shots=str(self.args.shots),
                                       auth={k: user[k] for k in ("email", "password")}))
        require(ui.get("ready"), "browser startup")
        report("browser", chromium=ui["chromium"])
        previous = None
        images = {}
        for seq, (mode, state, reason, code, notice) in enumerate(SLOTS, 1):
            self.command(mode)
            self.stage = "slot-" + mode
            self.pulse()
            if seq == 1:
                self.desired["targets"] = [self.target]
                receipt = self.cli(self.desired)
                require(receipt["result"] == "CREATED" and receipt["revision"] == 1, "registration")
                require(self.cli()["targets"] == [self.target], "configuration readback")
                require(self.cli(self.desired)["result"] == "UNCHANGED", "idempotent replay")
            # No forced due times. Every sample must be scheduled by Kernel.
            deadline = time.monotonic() + 48
            while self.status(seq) in ("", "IN_FLIGHT|"):
                require(time.monotonic() < deadline and self.kernel.poll() is None, "slot timeout")
                self.pulse()
                time.sleep(0.55)
            snapshot = self.api("reader", self.detail)
            item, = snapshot["targets"]
            attempt, http = item["lastAttempt"], item["lastHttp"]
            report("settled", seq=seq, cluster=snapshot["cluster"]["state"], target=item["state"],
                   reason=item["reason"], code=attempt["httpStatus"], durationMs=attempt["durationMs"],
                   observedAt=attempt["observedAt"], occurredAt=attempt["occurredAt"])
            require(self.status(seq) == "SETTLED|" + reason, "slot reason")
            require(snapshot["cluster"]["state"] == item["state"] == state, "state")
            require(item["reason"] == attempt["reason"] == reason and attempt["httpStatus"] == code, "outcome")
            require(http is not None and http["bindingGeneration"] == item["bindingGeneration"], "binding")
            if code is None:
                require(http == previous and http["httpStatus"] == 503, "retained HTTP after timeout")
            else:
                require(http == attempt and http["httpStatus"] == code, "current HTTP")
                require(not previous or http["observedAt"] > previous["observedAt"], "new HTTP")
            previous = http
            require(self.pointers() == f"{seq}|{2 if seq == 3 else seq}", "sequence pointers")
            self.stage = "browser-" + mode
            observed = self.browser_message(dict(mode=mode, code=code, state=state, reason=reason,
                                                   observedAt=attempt["observedAt"], lastHttpAt=http["occurredAt"]))
            require(observed.get("ok") and observed["mode"] == mode and observed["notice"] == notice, "alert")
            expected = {f"{mode}-{width}-{theme}.png" for width in (1440, 1024, 390) for theme in ("light", "dark")}
            require(len(observed["images"]) == 6 and set(observed["images"]) == expected, "screen matrix")
            for name in sorted(expected):
                path = self.args.shots / name
                require(path.is_file() and not path.is_symlink() and 0 < path.stat().st_size < 2**22, "screen")
                images[name] = digest(path)
            report("ui", seq=seq, mode=mode, alert=notice, reads=observed["reads"],
                   documents=observed["documents"], images=len(expected))
        self.stage = "reconcile"
        self.driver.stdin.close()
        require(self.driver.wait(timeout=8) == 0, "browser exit")
        self.stop()
        counts = self.sql("""SELECT count(*),count(DISTINCT scheduled_at),count(DISTINCT target_id),
                       count(*) FILTER(WHERE phase='SETTLED') FROM ops_observe.attempts""")
        require(counts == "4|4|1|4", "slot reconciliation")
        events = self.events()
        require(all(events.count(k) == 4 for k in ("rpc", "probe", "forwarded")), "probe count")
        require(len(images) == 24, "image count")
        manifest = self.args.shots / "images.json"
        manifest.write_text(json.dumps(images, indent=2) + "\n")
        report("reconciled", slots=4, distinctSlots=4, targets=1, probeCalls=4, images=24,
               imageManifest=digest(manifest), cliChecks=self.cli_checks)

    def exercise(self):
        self.stage = "setup"
        (self.root / "service.json").write_text(json.dumps(dict(port=self.args.port, ca=self.args.cert)))
        self.setup(cycle=True)
        cache = "Library/Caches" if sys.platform == "darwin" else ".cache"
        cache = os.environ.get("PLAYWRIGHT_BROWSERS_PATH", str(Path.home() / cache / "ms-playwright"))
        self.driver = subprocess.Popen(
            ["node", HERE / "single-service-browser.mjs"], cwd=self.root, text=True,
            env=dict(self.env, PLAYWRIGHT_BROWSERS_PATH=cache), stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
        try:
            self.observe()
        finally:
            if self.driver.poll() is None:
                self.driver.stdin.close()
                try:
                    self.driver.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    self.driver.terminate()
                    self.driver.wait(timeout=5)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("kernel", "opsctl", "ca", "shots"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()
    if os.geteuid() == 0 or not 1024 <= args.port <= 65535:
        parser.error("requires an unprivileged user and an unprivileged loopback port")
    for key in ("kernel", "opsctl"):
        path = getattr(args, key).resolve(strict=True)
        if not path.is_file() or not os.access(path, os.X_OK):
            parser.error("expected executable")
        setattr(args, key, path)
    if not args.ca.is_file() or args.ca.is_symlink() or args.ca.stat().st_size > 32768:
        parser.error("expected temporary public certificate")
    pem = args.ca.read_bytes()
    cert = x509.load_pem_x509_certificate(pem)
    if cert.public_bytes(Encoding.PEM).strip() != pem.strip():
        parser.error("expected exactly one PEM certificate")
    args.cert = pem.decode("ascii")
    args.console_dist = ROOT / "apps/platform-console/dist"
    args.ops_web_dist = ROOT / "apps/ops-web/dist"
    for dist in (args.ops_web_dist, args.console_dist):
        require((dist / "index.html").is_file(), "build both applications")
    parent = args.shots.parent.resolve(strict=True)
    if (not args.shots.is_absolute() or args.shots.resolve() != args.shots or parent.is_relative_to(ROOT)
            or parent.stat().st_uid != os.getuid() or parent.stat().st_mode & 0o077
            or args.shots.is_symlink() or args.shots.exists()):
        parser.error("expected new directory under private external parent")
    os.umask(0o077)
    args.shots.mkdir(mode=0o700)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    root = Path(subprocess.check_output(["mktemp", "-d", "/tmp/ow-cycle.XXXXXXXX"], text=True).strip())
    site = Cycle(args, root.resolve())
    try:
        report("start", kernel=digest(args.kernel), opsctl=digest(args.opsctl), ca=digest(args.ca),
               app=digest(args.ops_web_dist / "index.html"), relay="loopback-only", nodeFixture=True,
               activationFixture=True, oci=False)
        site.exercise()
    except Exception as exc:
        frame = traceback.extract_tb(exc.__traceback__)[-1]
        report("failed", stage=site.stage, kind=type(exc).__name__, line=frame.lineno,
               reason=str(exc) if isinstance(exc, LOCAL["Failure"]) and "/" not in str(exc) else None)
        return 1
    finally:
        site.close()
    report("complete", privateResourcesRemoved=True, release=False)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
