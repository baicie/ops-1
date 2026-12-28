"""Database-only rehearsal for cluster-observation-faults.py --restore.
Two fresh private PostgreSQL clusters, one loopback relay, at most one Kernel.
No Docker, package store, registry, format-2 backup or installation identity.
"""

import copy
from pathlib import Path
import subprocess
import time


def contents(site):
    # Compare only in memory. Do not log these rows or fingerprints of test identities.
    return site.sql("""
        SELECT jsonb_agg(to_jsonb(t) ORDER BY target_id) FROM ops_observe.targets t;
        SELECT jsonb_agg(to_jsonb(b) ORDER BY generation) FROM ops_observe.bindings b;
        SELECT jsonb_agg(to_jsonb(c) ORDER BY cluster_id) FROM ops_observe.clusters c;
        SELECT jsonb_agg(to_jsonb(a) ORDER BY seq) FROM ops_observe.attempts a;
        SELECT version,checksum FROM ops_observe._sqlx_migrations ORDER BY version;
        SELECT version,checksum FROM public._sqlx_migrations ORDER BY version;
        SELECT count(*) FROM kernel.audit_events WHERE event_type='OPS_CLUSTER_APPLIED';
    """)


def run(s, require, report):
    s.stage = "U1-database-copy"
    history = s.view()["lastHttp"]
    config = s.cli()
    s.stop()
    snapshot = contents(s)
    require(s.status(1) == "SETTLED|HTTP_OK" and s.pointers() == "1|1", "baseline")
    original_events = s.events()
    dump = s.root / "data.dump"
    s.run("pg_dump", "-Fc", "-f", dump, "postgres")
    other = subprocess.check_output(["mktemp", "-d", "/tmp/ow-copy.XXXXXXXX"], text=True).strip()
    replica = type(s)(s.args, Path(other).resolve())
    try:
        replica.init_db()
        require(
            replica.root != s.root and replica.sql("SELECT to_regnamespace('kernel') IS NULL") == "t",
            "new restore database required",
        )
        start = time.monotonic()
        replica.run("pg_restore", "-e", "--single-transaction", "-d", "postgres", dump)
        require(contents(replica) == snapshot, "restored rows differ")
        report(
            "isolated-pg-copy",
            restoreMs=round(1000 * (time.monotonic() - start)),
            migrationChecksumsEqual=True,
            historicalRowsEqual=True,
        )
        replica.users = copy.deepcopy(s.users)
        replica.node_token = s.node_token
        replica.other = s.other
        replica.detail, replica.cluster, replica.ws = s.detail, s.cluster, s.ws
        replica.node, replica.instances, replica.plugin_ports = s.node, s.instances, s.plugin_ports
        replica.env["OPSWEAVE_ALLOW_INSECURE_NODE_TRANSPORT"] = "1"
        replica.desired = copy.deepcopy(s.desired)
        s.stage = "U1-no-policy"
        # Make the target immediately due. A real healthy relay is listening,
        # but a DB copy cannot grant the worker a new outbound authorization.
        replica.sql("UPDATE ops_observe.targets SET next_due_at=clock_timestamp()")
        replica.pulse()
        replica.start("read")
        replica.login("reader")
        view = replica.view()
        require(
            view["reason"] == "COLLECTION_PAUSED" and view["lastHttp"] == history, "read-only projection"
        )
        manager = replica.users["manager"]
        replica.run(
            replica.args.opsctl,
            "--url",
            replica.url,
            "login",
            extra={
                "OPSWEAVE_LOGIN_EMAIL": manager["email"],
                "OPSWEAVE_LOGIN_PASSWORD": manager["password"],
            },
        )
        require(replica.cli() == config, "read-only configuration")
        time.sleep(2.2)
        require(s.events() == original_events, "request from read mode")
        replica.start("collect", invalid=True)
        replica.api("reader", replica.detail, 503, "OBSERVATION_UNAVAILABLE")
        time.sleep(2.2)
        require(s.events() == original_events and replica.pointers() == "1|1", "request without policy")
        report("restored-without-policy", read="COLLECTION_PAUSED", invalidPolicy=503, outbound=0)
        s.stage = "U1-local-resume"
        replica.stop()
        require(s.kernel.poll() is not None, "source Kernel must stay off")
        policy = replica.root / "policy.json"
        policy.write_bytes((s.root / "policy.json").read_bytes())
        policy.chmod(0o400)
        replica.pulse()
        replica.start("collect")
        for seq in (2, 3):
            replica.desired["name"] = "Restored " + str(seq)
            replica.apply()
            require(replica.cli()["revision"] == seq, "post-restore config readback")
            deadline = time.monotonic() + 45
            while replica.status(seq) != "SETTLED|HTTP_OK":
                require(time.monotonic() < deadline, "post-restore observation")
                replica.pulse()
                time.sleep(2)
            replica.settled(seq)
            fresh = replica.view()["lastHttp"]
            require(fresh["observedAt"] > history["observedAt"], "old result revived")
            history = fresh
            report("restored-sample", revision=seq, seq=seq, status=200)
        replica.stop()
        events = s.events()[len(original_events) :]
        require(events == ["rpc", "hit-orders", "forwarded"] * 2, "unexpected request count")
        require(contents(s) == snapshot, "source changed during recovery")
        report("restored-reconciled", newHttp=2, sourceUnchanged=True, sourceKernelStopped=True)
    finally:
        replica.close()
