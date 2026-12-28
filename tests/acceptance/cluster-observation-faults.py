#!/usr/bin/env python3
"""D1/D2 loopback fault tests. Requires the local acceptance prerequisites,
Node 22 and Python cryptography. Run with --kernel PATH --opsctl PATH.
Only child processes and a new private database are controlled. Node routing,
heartbeat and activation metadata are fixtures. No OCI or site validation.
"""

import argparse
import datetime as dt
import hashlib
import http.client
import json
import os
import re
from pathlib import Path
import runpy
import select
import signal
import subprocess
import time
import traceback
import uuid

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, ed25519

LOCAL = runpy.run_path(str(Path(__file__).with_name("cluster-observation-local.py")))
Site, report, require = (LOCAL[k] for k in ("Site", "report", "require"))
RELAY = Path(__file__).with_name("cluster-observation-relay.mjs").resolve()


def wait(check, label, seconds=12):
    stop = time.monotonic() + seconds
    while time.monotonic() < stop:
        if check():
            return
        time.sleep(0.04)
    raise LOCAL["Failure"](label)


def certificate(root):
    # Self-signed leaf trusted only by this process's injected probe transport.
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "Disposable test")])
    names = [x509.DNSName(x + ".example.invalid") for x in ("orders", "search", "login")]
    now = dt.datetime.now(dt.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .issuer_name(name)
        .subject_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(minutes=1))
        .not_valid_after(now + dt.timedelta(minutes=30))
        .add_extension(x509.SubjectAlternativeName(names), critical=False)
        .sign(key, hashes.SHA256())
    )
    pem = serialization.Encoding.PEM
    (root / "key.pem").write_bytes(
        key.private_bytes(pem, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    )
    (root / "cert.pem").write_bytes(cert.public_bytes(pem))


class Faults(Site):
    relay_script = RELAY
    relay = None
    inspector = None
    stage = "setup"

    def sql(self, query):
        # Do not fork a psql process on each poll inside a short RPC deadline.
        # A dedicated connection sees committed rows independently of Kernel.
        if not self.inspector:
            self.inspector = subprocess.Popen(
                ["psql", "-XqAtw", "-v", "ON_ERROR_STOP=1"],
                env=self.env,
                cwd=self.root,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            )
        proc = self.inspector
        marker = uuid.uuid4().hex
        proc.stdin.write((query.rstrip().rstrip(";") + ";\n\\echo " + marker + "\n").encode())
        proc.stdin.flush()
        data = bytearray()
        deadline = time.monotonic() + 30
        while not data.endswith(marker.encode() + b"\n"):
            left = deadline - time.monotonic()
            require(left > 0 and select.select([proc.stdout], [], [], left)[0], "SQL inspection timeout")
            block = os.read(proc.stdout.fileno(), 65536)
            require(block and len(data) + len(block) < 1048576, "SQL inspection failed")
            data.extend(block)
        return data[: -len(marker) - 1].decode().strip()

    def disconnect(self):
        if self.inspector:
            proc, self.inspector = self.inspector, None
            try:
                proc.communicate(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.communicate(timeout=5)

    def setup(self, *, cycle=False):
        self.env["OPSWEAVE_ALLOW_INSECURE_NODE_TRANSPORT"] = "1"
        self.init_db()
        self.seed()
        for actor in ("manager", "reader"):
            self.grant(actor, self.ws)
        self.stop()
        self.detail = f"{LOCAL['OPS']}/{self.ws}/clusters/{self.cluster}"
        self.target, self.other_profile, _ = self.desired["targets"]
        if not cycle:
            self.desired["targets"] = [self.target]
        policy = json.loads((self.root / "policy.json").read_text())
        self.node = uuid.UUID(policy["collectors"][0]["nodeId"])
        self.instances = [str(uuid.uuid4()) for _ in range(2)]
        self.publisher = str(uuid.uuid4())
        token = self.node_token
        certificate(self.root)
        self.gate("pass")
        (self.root / "mode").write_text("normal" if cycle else "single")
        (self.root / "release").write_text("0")
        (self.root / "events").touch()
        # Only the public verifier key for this brand-new DB goes to the relay.
        raw = self.sql("SELECT value::text FROM kernel.platform_settings WHERE key='cursor_secret'")
        seed = hashlib.sha256(b"opsweave-automation-signing-v1" + bytes.fromhex(json.loads(raw))).digest()
        pub = ed25519.Ed25519PrivateKey.from_private_bytes(seed).public_key()
        self.relay = subprocess.Popen(
            ["node", self.relay_script],
            env=self.env,
            cwd=self.root,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
        )
        self.relay.stdin.write(
            json.dumps(
                {
                    "instances": self.instances,
                    "token": token,
                    "pub": pub.public_bytes(
                        serialization.Encoding.Raw, serialization.PublicFormat.Raw
                    ).hex(),
                }
            )
        )
        self.relay.stdin.close()
        require(select.select([self.relay.stdout], [], [], 15)[0], "relay startup")
        ports = json.loads(self.relay.stdout.readline())
        port = int(ports["port"])
        self.plugin_ports = ports["pluginPorts"]
        self.orders_port = int(ports["ordersPort"])
        self.sql(f"""
          INSERT INTO kernel.trusted_publishers(publisher_id,public_key_hex,fingerprint,trust_state)
            VALUES ('{self.publisher}','00','00','TRUSTED');
          UPDATE kernel.nodes SET labels='{{"purpose":"pilot"}}',generation=1,status='READY',
            last_seen_at=now(),data_endpoint='http://127.0.0.1:{port}',data_token='{token}'
            WHERE id='{self.node}';
        """)
        self.activate(1)
        self.start("collect")
        if cycle:
            return
        self.apply()
        self.settled(1)
        require(self.events().count("hit-orders") == 1, "first HTTPS request")
        report("baseline", targets=1, http=200)

    def activate(self, n):
        # Stand in for an activation transaction, without installing a bundle.
        x = self.instances[n - 1]
        self.sql(f"""
          BEGIN;
          UPDATE kernel.activation_revisions SET status='SUPERSEDED',superseded_at=now()
            WHERE plugin_id='opsweave.http-probe' AND status='ACTIVE';
          INSERT INTO kernel.plugin_packages(package_id,plugin_id,version,schema_version,publisher,
            manifest,artifact_digest,bundle_digest,payload_digest,status,signature_state)
            VALUES ('{x}','opsweave.http-probe','0.0.{n}','1.1','{self.publisher}',
              '{{}}','{x}','{x}','{x}','INSTALLED','VERIFIED');
          INSERT INTO kernel.plugin_deployments(id,plugin_id,package_id,version,desired_replicas,
            generation,placement,resources,status)
            VALUES ('{x}','opsweave.http-probe','{x}','0.0.{n}',1,1,
              '{{"nodeSelector":{{"purpose":"pilot"}}}}','{{}}','ACTIVE');
          INSERT INTO kernel.activation_revisions(id,plugin_id,package_id,version,deployment_id,
            generation,status,policy_digest,activated_at)
            VALUES ('{x}','opsweave.http-probe','{x}','0.0.{n}','{x}',{n},'ACTIVE','test',now());
          INSERT INTO kernel.plugin_instances(id,deployment_id,node_id,slot,deployment_generation,
            desired_action,state) VALUES ('{x}','{x}','{self.node}',0,1,'START','READY');
          COMMIT;
        """)

    def apply(self, *, in_flight=False):
        # The initial configuration and normal edits always use opsctl.
        # D2 races a live, authenticated Cookie PUT against a held HTTP reply.
        r = (
            self.api("manager", self.detail, method="PUT", data=self.desired)
            if in_flight
            else self.cli(self.desired)
        )
        require(r["revision"] == self.desired["expectedRevision"] + 1, "apply revision")
        self.desired["expectedRevision"] = r["revision"]

    def gate(self, mode):
        (self.root / "gate.new").write_text(mode)
        (self.root / "gate.new").replace(self.root / "gate")

    def events(self):
        require(self.relay.poll() is None, "relay unavailable")
        events = (self.root / "events").read_text().splitlines()
        require("unexpected" not in events, "unexpected transport event")
        return events

    def pulse(self):
        for port in self.plugin_ports:
            conn = http.client.HTTPConnection("127.0.0.1", int(port), timeout=2)
            try:
                conn.request("GET", "/_opsweave/health/ready")
                require(conn.getresponse().status == 200, "fixture plugin readiness")
            finally:
                conn.close()
        self.sql(f"""
          UPDATE kernel.nodes SET last_seen_at=clock_timestamp(),status='READY' WHERE id='{self.node}';
          UPDATE kernel.plugin_instances SET observed_at=clock_timestamp(),state='READY'
            WHERE node_id='{self.node}' AND desired_action='START' AND state<>'READY'
              AND id IN ('{self.instances[0]}','{self.instances[1]}');
        """)

    def view(self):
        return self.api("reader", self.detail)["targets"][0]

    def pointers(self):
        return self.sql("SELECT last_attempt_seq,last_http_seq FROM ops_observe.targets")

    def status(self, seq):
        return self.sql(f"SELECT phase,reason FROM ops_observe.attempts WHERE seq={seq}")

    def settled(self, seq):
        def ready():
            status = self.status(seq)
            if status in ("", "IN_FLIGHT|"):
                return False
            if status != "SETTLED|HTTP_OK":
                report("settlement-mismatch", seq=seq, result=status)
                raise LOCAL["Failure"]("unexpected terminal state")
            return True

        wait(ready, "expected successful settlement")
        require(self.pointers() == f"{seq}|{seq}", "fresh 200 must advance both pointers")
        require(self.view()["reason"] == "HTTP_OK", "fresh route required for current 200")

    def due(self, mode):
        self.pulse()
        self.gate(mode)
        previous = self.events().count(mode)
        # Accelerate only the next slot in this fixture. The worker owns all
        # subsequent scheduling, dispatch and settlement, including crash recovery.
        seq = int(
            self.sql("UPDATE ops_observe.targets SET next_due_at=clock_timestamp() RETURNING next_seq")
        )
        if mode != "pass":
            wait(lambda: self.events().count(mode) == previous + 1, "relay barrier")
            require(self.status(seq) == "IN_FLIGHT|", "durable in-flight row")
        return seq

    def crash(self, phase):
        self.stage = "D1-" + phase
        rpc = self.events().count("rpc")
        hits = sum(e.startswith("hit-") for e in self.events())
        before = self.pointers()
        seq = self.due(phase if phase != "after-commit" else "pass")
        if phase == "after-commit":
            self.settled(seq)
            before = self.pointers()
        due_at = self.sql("SELECT next_due_at FROM ops_observe.targets")
        history = self.view()["lastHttp"]
        aborted = self.events().count("aborted")
        self.kernel.kill()
        require(self.kernel.wait(timeout=8) == -signal.SIGKILL, "owned Kernel crash")
        if phase != "after-commit":
            wait(lambda: self.events().count("aborted") == aborted + 1, "cut off old relay")
            require(self.status(seq) == "IN_FLIGHT|", "crash must precede settlement")
        self.gate("pass")
        self.pulse()
        self.start("collect")
        self.live_route()
        time.sleep(1.25)
        expected = "SETTLED|HTTP_OK" if phase == "after-commit" else "DISCARDED|RESTART"
        require(self.status(seq) == expected and self.pointers() == before, "crash settlement")
        require(self.sql("SELECT next_due_at FROM ops_observe.targets") == due_at, "unchanged slot")
        view = self.view()
        require(view["lastHttp"] == history and view["state"] == "NO_DATA", "old sample is history")
        events = self.events()
        delta = sum(e.startswith("hit-") for e in events) - hits
        require(
            delta == int(phase != "before-plugin") and events.count("rpc") == rpc + 1,
            "replayed RPC or unexpected target count",
        )
        report(
            self.stage,
            seq=seq,
            settlement=expected,
            targetHits=delta,
            rpc=1,
            previousHttpPreserved=True,
            state=view["state"],
        )

    def live_route(self):
        for tick in range(24):
            if self.sql("SELECT verified_until>clock_timestamp() FROM ops_observe.collectors") == "t":
                return
            if tick % 4 == 3:
                states = self.sql("""SELECT n.status,i.desired_action,i.state,d.status
                    FROM kernel.nodes n JOIN kernel.plugin_instances i ON i.node_id=n.id
                    JOIN kernel.plugin_deployments d ON d.id=i.deployment_id
                    JOIN kernel.activation_revisions r ON r.deployment_id=d.id WHERE r.status='ACTIVE'""")
                report("await-route", state=states)
                self.pulse()
            time.sleep(0.5)
        raise LOCAL["Failure"]("route did not recover")

    def outage(self):
        self.stage = "D1-database"
        self.pulse()
        history = self.view()["lastHttp"]
        old = self.events()
        seq, missed, epoch = map(
            int,
            self.sql("""
          UPDATE ops_observe.targets SET next_due_at=clock_timestamp()+interval '2 seconds'
            RETURNING next_seq,missed,(SELECT route_epoch FROM ops_observe.collectors)
        """).split("|"),
        )
        self.disconnect()
        self.run("pg_ctl", "-D", "pg", "-m", "fast", "-w", "stop")
        since = time.monotonic()
        # The acceptance window must be met while the database is down,
        # independent of how fast pg_ctl starts the private cluster.
        minimum = 35
        report("database-down", plannedSeconds=minimum)
        time.sleep(minimum)
        require(time.monotonic() - since >= minimum, "short database outage")
        require(self.events() == old, "RPC during outage")
        require(self.kernel.poll() is None, "Kernel exited during outage")
        self.run(
            "pg_ctl",
            "-D",
            "pg",
            "-l",
            "pg.log",
            "-w",
            "-o",
            f"-c listen_addresses='' -k {self.root} -c max_connections=24",
            "start",
        )
        seconds = round(time.monotonic() - since, 3)
        require(self.sql("SHOW listen_addresses") == "", "private socket only")
        view = self.view()
        require(view["lastHttp"] == history and view["state"] == "UNKNOWN", "history after outage")
        self.pulse()
        self.live_route()
        self.settled(seq)
        time.sleep(1.25)
        events = self.events()[len(old) :]
        require(events == ["rpc", "hit-orders", "forwarded"], "outage burst")
        require(
            self.sql(f"""SELECT missed={missed}+1 AND next_seq={seq}+1 AND
            (SELECT route_epoch FROM ops_observe.collectors)>{epoch} FROM ops_observe.targets""")
            == "t",
            "missed slot or unchanged epoch",
        )
        report(
            self.stage,
            seconds=seconds,
            outageRpc=0,
            missed=1,
            recoveredRpc=1,
            newEpoch=True,
            previousHttpPreserved=True,
            stateBeforePulse=view["state"],
        )

    def delayed(self, change):
        self.stage = "D2-" + change
        before = self.pointers()
        history = self.view()["lastHttp"]
        epoch = int(self.sql("SELECT route_epoch FROM ops_observe.collectors"))
        seq = self.due("after-plugin")
        held = self.events()
        ordinal = held.count("rpc")
        if change == "disable":
            self.target["enabled"] = False
            self.apply(in_flight=True)
        elif change == "profile":
            self.target["profileId"] = self.other_profile["profileId"]
            self.apply(in_flight=True)
        elif change == "activation":
            self.activate(2)
        elif change == "revoke":
            self.trust("REVOKED")
        else:
            raise ValueError("unknown scenario")

        # Release exactly this 200. A replacement binding may already have
        # started a new RPC. Keep its response held until both checks finish.
        (self.root / "release").write_text(str(ordinal))
        wait(
            lambda: self.events().count("forwarded") == held.count("forwarded") + 1,
            "old response was not delivered",
            4,
        )
        reason = "BINDING_CHANGED" if change in ("disable", "profile") else "STALE_ATTEMPT"
        wait(lambda: self.status(seq) == "DISCARDED|" + reason, "old attempt accepted")
        require(
            self.sql(f"""SELECT observed_at<deadline_at AND http_status IS NULL
          FROM ops_observe.attempts WHERE seq={seq}""")
            == "t",
            "incorrect discard timing",
        )
        require(self.pointers() == before, "late result advanced pointers")
        view = self.view()
        require(
            view["lastHttp"] == history and view["state"] in ("DISABLED", "NO_DATA", "UNKNOWN"),
            "history changed or previously healthy result revived",
        )
        if change == "revoke":
            self.trust("TRUSTED")
        if change in ("activation", "revoke"):
            self.live_route()
            require(
                int(self.sql("SELECT route_epoch FROM ops_observe.collectors")) > epoch,
                "route epoch was reused",
            )
            require(self.view()["state"] == "NO_DATA", "reauthorized old sample")
            self.due("pass")
        else:
            self.gate("pass")
            if change == "disable":
                self.target["enabled"] = True
                self.apply()

        self.settled(seq + 1)
        require(self.view()["lastHttp"]["observedAt"] > history["observedAt"], "sample time")
        # A newly eligible binding can start its own request before the old
        # reply is released. Check destinations and delivery counts independently.
        delta = self.events()[len(held) :]
        hits = [event for event in delta if event.startswith("hit-")]
        expected = "hit-orders" if change == "disable" else "hit-search"
        require(delta.count("rpc") == 1 and delta.count("forwarded") == 2, "replacement RPC count")
        require(hits == [expected], "replacement destination")
        report(
            self.stage,
            seq=seq,
            dropped=reason,
            unchangedPointers=True,
            previousHttpPreserved=True,
            blockedState=view["state"],
            replacementHits=len(hits),
            newSample=seq + 1,
        )

    def trust(self, state):
        self.sql(
            f"UPDATE kernel.trusted_publishers SET trust_state='{state}' "
            f"WHERE publisher_id='{self.publisher}'"
        )

    def totals(self):
        self.stage = "counts"
        events = self.events()
        attempts, unique, good, dropped = map(
            int,
            self.sql("""
          SELECT count(*),count(DISTINCT scheduled_at),
            count(*) FILTER(WHERE phase='SETTLED' AND http_status=200),
            count(*) FILTER(WHERE phase='DISCARDED')
          FROM ops_observe.attempts
        """).split("|"),
        )
        hits = sum(e.startswith("hit-") for e in events)
        require(attempts == unique == events.count("rpc") == hits + 1 == 13, "slot or RPC counts")
        require((good, dropped) == (7, 6) and events.count("aborted") == 2, "settlement counts")
        report(
            "reconciled",
            slots=attempts,
            settled=good,
            discarded=dropped,
            targetHits=hits,
            duplicateSlots=attempts - unique,
            rpc=events.count("rpc"),
        )

    def close(self):
        try:
            self.stop()
        finally:
            self.disconnect()
            if self.relay and self.relay.poll() is None:
                self.relay.kill()
                self.relay.wait(timeout=8)
            super().close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kernel", type=Path, required=True)
    parser.add_argument("--opsctl", type=Path, required=True)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--cycle", action="store_true", help="Run local A1-A3 instead of D1-D2")
    group.add_argument("--restore", action="store_true", help="Run an isolated PG copy rehearsal")
    group.add_argument(
        "--capacity", action="store_true", help="Exercise storage limits with synthetic rows"
    )
    args = parser.parse_args()
    args.kernel = args.kernel.resolve(strict=True)
    args.opsctl = args.opsctl.resolve(strict=True)
    args.console_dist = args.ops_web_dist = None
    if args.cycle:
        args.console_dist = LOCAL["ROOT"] / "apps/platform-console/dist"
        args.ops_web_dist = LOCAL["ROOT"] / "apps/ops-web/dist"
        for dist in (args.ops_web_dist, args.console_dist):
            require((dist / "index.html").is_file(), "both built web apps required")
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    root = Path(subprocess.check_output(["mktemp", "-d", "/tmp/ow-faults.XXXXXXXX"], text=True).strip())
    s = Faults(args, root.resolve())
    try:
        report(
            "local-faults",
            kernel=LOCAL["digest"](args.kernel),
            opsctl=LOCAL["digest"](args.opsctl),
            node=s.run("node", "--version"),
            transport="loopback-fixture",
        )
        s.setup(cycle=args.cycle)
        if args.cycle:
            cycle = runpy.run_path(str(RELAY.with_name("cluster-observation-cycle.py")))
            cycle["run"](s, require, report, wait)
        elif args.restore:
            restore = runpy.run_path(str(RELAY.with_name("cluster-observation-restore.py")))
            restore["run"](s, require, report)
        elif args.capacity:
            capacity = runpy.run_path(str(RELAY.with_name("cluster-observation-capacity.py")))
            capacity["run"](s, require, report, wait)
        else:
            for phase in ("before-plugin", "after-plugin", "after-commit"):
                s.crash(phase)
            s.outage()
            for change in ("disable", "profile", "activation", "revoke"):
                s.delayed(change)
            s.totals()
    except Exception as exc:
        # No passwords, fixture identities, request bodies or database errors in reports.
        hint = str(exc) if isinstance(exc, LOCAL["Failure"]) and "/" not in str(exc) else type(exc).__name__
        code = re.search(r"HTTP (\d{3}), expected (\d{3})", str(exc))
        if code:
            hint = code.group(0)
        frames = traceback.extract_tb(exc.__traceback__)
        calls = [
            f"{f.name}:{f.lineno}"
            for f in frames
            if Path(f.filename).name.startswith("cluster-observation-")
        ]
        report("failed", stage=s.stage, reason=hint, calls=calls)
        return 1
    finally:
        s.close()
    report("complete", privateResourcesRemoved=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
