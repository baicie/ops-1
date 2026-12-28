#!/usr/bin/env bash
# M1, owner Codex. Run as a non-root user, with PostgreSQL 15+ and Python 3.9+.
# Usage: bash tests/acceptance/cluster-observation-migration.sh candidate [previous-0050 [historical-0037]]
# Reference revisions: ede8f874 (0050), 4cf55078 (0037). Pass executable paths.
# This test never accepts a connection string or dump. Only the disposable
# instance below can be used for fault injection. No installed services needed.
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/../.." && pwd -P)
exec python3 -I -B -u - "$root" "$@" <<'PY'
import contextlib
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import subprocess as sp
import sys
import time
from urllib.parse import quote
import uuid

if len(sys.argv) not in (3, 4, 5) or os.geteuid() == 0:
    sys.exit("run unprivileged with Kernel paths: candidate [previous-0050 [historical-0037]]")
root = Path(sys.argv[1])
bins = [Path(name).resolve(strict=True) for name in sys.argv[2:]]
if not all(p.is_file() and os.access(p, os.X_OK) for p in bins):
    sys.exit("Kernel must be an executable file")


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as src:
        for chunk in iter(lambda: src.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


digests = [digest(binary) for binary in bins]
if len(set(digests)) != len(bins):
    sys.exit("the previous Kernel must be a distinct binary")
print("M1 Kernel SHA-256", *digests)

# No inherited PG*, connection URLs, cookies, policy, proxy, service files or
# user profile. The PG service has no TCP listener, even during the fault tests.
env = {"PATH": os.environ["PATH"], "LC_ALL": "C", "TZ": "UTC"}
pgbin = Path(sp.check_output(["pg_config", "--bindir"], env=env, text=True).strip())
scratch = Path(sp.check_output(["mktemp", "-d", "/tmp/ow-m1.XXXXXXXX"], env=env, text=True).strip()).resolve()
work = scratch / "run"
work.mkdir(mode=0o700)
env.update(HOME=str(work), TMPDIR=str(work))
pg = work / "pg"
admin, owner = "m1_super", "m1_owner"
email, password = "probe@example.invalid", secrets.token_urlsafe(32)
ws, cluster, node, collector, profile, target = [str(uuid.uuid4()) for _ in range(6)]
endpoint = f"/api/v1/apps/opsweave.ops/workspaces/{ws}/clusters"
print(f"M1 scratch={scratch}", flush=True)


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def tool(name, *args, input=None):
    return sp.check_output([str(pgbin / name), *args], input=input, env=env, cwd=work, timeout=45)


def client(name, db, *args, role=owner, input=None):
    return tool(name, "-h", str(work), "-p", "5432", "-U", role, "-d", db, "-w", *args, input=input)


def sql(db, query, role=owner):
    return client("psql", db, "-XqAt", "-v", "ON_ERROR_STOP=1", role=role,
                  input=query.encode()).decode().strip()


def database(db, backup=None):
    sql("postgres", f"CREATE DATABASE {db} OWNER {owner}", admin)
    if backup:
        client("pg_restore", db, "--single-transaction", "--no-owner", "--no-acl", input=backup)


def ledger(db, schema="public"):
    return sql(db, f"SELECT row_to_json(m) FROM {schema}._sqlx_migrations m ORDER BY version")


def wait_for(predicate, label, seconds=15):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if predicate():
            return
        time.sleep(0.1)
    raise RuntimeError("timeout waiting for " + label)


@contextlib.contextmanager
def kernel(db, mode, tag, binary=bins[0]):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    output = work / (tag + ".log")
    address = f"127.0.0.1:{port}"
    options = dict(env, OPSWEAVE_BIND=address, OPSWEAVE_PUBLIC_URL="http://" + address,
        OPSWEAVE_DATA_DIR=str(work / tag), OPSWEAVE_CLUSTER_OBSERVATION_MODE=mode,
        OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL=email, OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD=password,
        TOKIO_WORKER_THREADS="2", RUST_LOG="info",
        DATABASE_URL=f"postgresql://{owner}@{quote(str(work), safe='')}/{db}?host={quote(str(work), safe='')}"
                     f"&port=5432&sslmode=disable&application_name={tag}")
    with output.open("wb") as log:
        proc = sp.Popen([binary], env=options, cwd=work, stdout=log, stderr=log, stdin=sp.DEVNULL)
        try:
            yield proc, port, output
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(7)
                except sp.TimeoutExpired:
                    proc.kill()
                    proc.wait()
                    raise RuntimeError("Kernel did not shut down cleanly")


def request(port, path, cookie=None, body=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=4)
    headers = {"content-type": "application/json"}
    if cookie:
        headers["cookie"] = cookie
    try:
        conn.request("POST" if body else "GET", path, json.dumps(body) if body else None, headers)
        r = conn.getresponse()
        data = json.loads(r.read(65536))
        return r.status, data, r.getheader("set-cookie", "").split(";")[0]
    finally:
        conn.close()


def ready(instance):
    proc, port, log = instance

    def probe():
        check(proc.poll() is None, f"{log.stem}: Kernel exited before readiness")
        if "OpsWeave Kernel listening" not in log.read_text():
            return False
        try:
            return request(port, "/readyz")[0] == 200
        except (ConnectionError, TimeoutError):
            return False
    wait_for(probe, log.stem, 55)
    return port


def observe(instance, status=200, code=None, rows=0):
    port = ready(instance)
    check(request(port, "/api/v1/auth/me", session)[0] == 200, "platform session unavailable")
    actual, data, _ = request(port, endpoint, session)
    check(actual == status and data.get("code") == code, f"{instance[2].stem}: unexpected HTTP {actual} / {data.get('code')}")
    if status == 200:
        expected = [cluster] if rows else []
        check([item["clusterId"] for item in data["items"]] == expected, "wrong observation snapshot")
    if status == 503:
        check("MIGRATION_FAILED" in instance[2].read_text(), "missing migration failure diagnostic")


def verify(db, expected):
    check(ledger(db) == expected, f"{db}: platform migration ledger changed")
    version = sql(db, "SELECT version,success FROM ops_observe._sqlx_migrations")
    check(version == "1|t", "expected one successful observation migration")
    tables = sql(db, """SELECT tablename FROM pg_tables WHERE schemaname='ops_observe'
                       AND tableowner=current_user ORDER BY tablename""").splitlines()
    check(tables == "_sqlx_migrations attempts bindings clusters collectors profiles runtime targets".split(),
          "missing or unexpected observation tables")
    check(sql(db, "SELECT count(*) FROM ops_observe.runtime") == "0", "read mode started collection")


def history(db):
    return sql(db, """SELECT row_to_json(k), row_to_json(t), row_to_json(b), row_to_json(a)
        FROM ops_observe.clusters k JOIN ops_observe.targets t USING(workspace_id, cluster_id)
        JOIN ops_observe.bindings b USING(workspace_id,target_id)
        JOIN ops_observe.attempts a USING(workspace_id,target_id)""")


def seed_history(db):
    # A disabled binding with one historical HTTP result, no live node endpoint.
    sql(db, f"""BEGIN;
    INSERT INTO kernel.nodes(id,name,control_token_hash,data_token,os,arch,status)
      VALUES('{node}','fixture',gen_random_uuid()::text,gen_random_uuid()::text,'linux','test','READY');
    INSERT INTO ops_observe.collectors(workspace_id,collector_id,name,node_id)
      VALUES('{ws}','{collector}','Fixture','{node}');
    INSERT INTO ops_observe.profiles(workspace_id,profile_id,collector_id,destination_digest)
      VALUES('{ws}','{profile}','{collector}',repeat('a',64));
    INSERT INTO ops_observe.clusters(workspace_id,cluster_id,name,revision) VALUES('{ws}','{cluster}','Fixture',1);
    INSERT INTO ops_observe.targets(workspace_id,target_id,cluster_id,name,enabled,profile_id,binding_generation)
      VALUES('{ws}','{target}','{cluster}','Fixture',false,'{profile}',1);
    INSERT INTO ops_observe.bindings(workspace_id,target_id,generation,profile_id,enabled,valid_from)
      VALUES('{ws}','{target}',1,'{profile}',false,now());
    INSERT INTO ops_observe.attempts(workspace_id,target_id,seq,attempt_id,generation,route_epoch,route_key,
        collector_name,scheduled_at,claimed_at,deadline_at,phase,observed_at,occurred_at,reason,duration_ms,http_status)
      VALUES('{ws}','{target}',1,gen_random_uuid(),1,1,'fixture','Fixture',now(),now(),now()+interval '4s',
        'SETTLED',now(),now(),'HTTP_STATUS',20,503);
    UPDATE ops_observe.targets SET last_http_seq=1,last_attempt_seq=1,next_seq=2 WHERE target_id='{target}';
    COMMIT;""")


def faults(backup, baseline):
    # Schema owner and CREATE grants are independent trust boundaries.
    for db, setup in (
        ("foreign_owner", "CREATE SCHEMA ops_observe AUTHORIZATION m1_super; GRANT USAGE ON SCHEMA ops_observe TO m1_owner"),
        ("writable", "CREATE SCHEMA ops_observe AUTHORIZATION m1_owner; GRANT CREATE ON SCHEMA ops_observe TO PUBLIC"),
    ):
        database(db, backup)
        sql(db, setup, admin)
        with kernel(db, "read", db) as app:
            observe(app, 503, "OBSERVATION_UNAVAILABLE")
        check(sql(db, "SELECT to_regclass('ops_observe._sqlx_migrations')", admin) == "", "untrusted schema modified")
        check(ledger(db) == baseline, "platform ledger changed after schema rejection")
        print("PASS", db)

    # Corrupt only an in-memory copy of a disposable dump. The source database,
    # SQL files and previously executed migration rows are never edited.
    database("corrupt")
    dump = client("pg_dump", "upgrade", "--no-owner", "--no-acl")
    checksum = sql("upgrade", "SELECT encode(checksum,'hex') FROM ops_observe._sqlx_migrations").encode()
    check(len(checksum) == 96 and dump.count(checksum) == 1, "expected a single SHA-384 checksum in the dump")
    client("psql", "corrupt", "-Xq", "-v", "ON_ERROR_STOP=1", input=dump.replace(checksum, b"0" * 96))
    corrupt = ledger("corrupt", "ops_observe")
    check(corrupt != ledger("upgrade", "ops_observe"), "fixture checksum did not change")
    with kernel("corrupt", "read", "checksum") as app:
        observe(app, 503, "OBSERVATION_UNAVAILABLE")
    check(ledger("corrupt") == baseline and ledger("corrupt", "ops_observe") == corrupt,
          "checksum rejection changed a migration ledger")
    check(history("corrupt") == history("upgrade"), "checksum rejection deleted history")
    print("PASS checksum rejected without ledger repair or history loss")

    database("failure", backup)
    # Pause after real DDL has started inside SQLx's transaction. This hook is
    # local to one scratch database and only affects the explicitly named clients.
    sql("failure", """CREATE FUNCTION public.m1_fault() RETURNS event_trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT FROM pg_event_trigger_ddl_commands() WHERE object_identity='ops_observe.clusters') THEN
        CASE current_setting('application_name')
          WHEN 'ddl_fail' THEN RAISE EXCEPTION 'M1_DDL_FAILURE';
          WHEN 'ddl_interrupt' THEN PERFORM pg_sleep(20);
          ELSE NULL;
        END CASE;
      END IF;
    END $$;
    CREATE EVENT TRIGGER m1_ddl ON ddl_command_end WHEN TAG IN ('CREATE TABLE')
      EXECUTE FUNCTION public.m1_fault();""", admin)
    for tag in ("ddl_fail", "ddl_interrupt"):
        with kernel("failure", "read", tag) as app:
            if tag == "ddl_interrupt":
                active = """SELECT pid FROM pg_stat_activity WHERE datname='failure'
                    AND usename='m1_owner' AND application_name='ddl_interrupt' AND wait_event='PgSleep'"""
                wait_for(lambda: sql("failure", active, admin), tag)
                check(sql("failure", f"SELECT pg_terminate_backend(pid) FROM ({active}) s", admin) == "t",
                      "failed to interrupt exactly one test migration")
            observe(app, 503, "OBSERVATION_UNAVAILABLE")
        check(ledger("failure") == baseline and not ledger("failure", "ops_observe"), "partial migration recorded")
        check(sql("failure", """SELECT count(*) FROM pg_tables WHERE schemaname='ops_observe'
                AND tablename<>'_sqlx_migrations'""") == "0", "partial DDL survived rollback")
        print("PASS", tag, "rolled back, platform remains available")

    # Hold the bootstrap lock until both Kernels reach it after their platform
    # migrations. Close the helper's stdin to release its session-level lock.
    lock = "locktype='advisory' AND classid=1331120945 AND objid=1"
    with sp.Popen([pgbin / "psql", "-XqAtw", "-h", work, "-p", "5432", "-U", owner, "-d", "failure"],
                  env=env, cwd=work, stdin=sp.PIPE, stdout=sp.DEVNULL) as helper:
        helper.stdin.write(b"SELECT pg_advisory_lock(1331120945,1);\n")
        helper.stdin.flush()
        wait_for(lambda: sql("failure", f"SELECT pid FROM pg_locks WHERE {lock} AND granted"), "test lock")
        with kernel("failure", "read", "parallel_a") as a, kernel("failure", "read", "parallel_b") as b:
            wait_for(lambda: sql("failure", f"SELECT count(*) FROM pg_locks WHERE {lock} AND NOT granted") == "2",
                     "two concurrent migration waiters", 5)
            helper.stdin.close()
            check(helper.wait(2) == 0, "test lock helper failed")
            observe(a)
            observe(b)
    verify("failure", baseline)
    print("PASS concurrent recovery produced exactly one completed migration")


def provision(db, app):
    global session
    port = ready(app)
    status, _, session = request(port, "/api/v1/auth/login", body={"email": email, "password": password})
    check(status == 200 and session.startswith("opsweave_session="), "fixture login failed")
    sql(db, f"""INSERT INTO kernel.business_workspaces(workspace_id,key,name)
          VALUES('{ws}','m1-fixture','Fixture');
        INSERT INTO kernel.business_workspace_members(workspace_id,user_id)
          SELECT '{ws}',id FROM kernel.users WHERE email='{email}';
        INSERT INTO kernel.application_grants(application_id,user_id,permissions)
          SELECT 'opsweave.ops',id,ARRAY['clusters.read'] FROM kernel.users WHERE email='{email}'
          ON CONFLICT(application_id,user_id) DO UPDATE SET permissions=excluded.permissions;""")


def historical(columns):
    # Only the historical Kernel can construct the source ledger. The platform
    # migrations after 0037 must be real SQLx upgrades, never inferred records.
    database("legacy")
    with kernel("legacy", "off", "original", bins[2]) as app:
        provision("legacy", app)
        check(request(app[1], "/api/v1/auth/me", session)[0] == 200, "0037 session failed")
    old = ledger("legacy")
    check(sql("legacy", "SELECT count(*),max(version),bool_and(success) FROM public._sqlx_migrations") == "37|37|t",
          "historical Kernel did not create the expected 0037 platform")
    check(sql("legacy", "SELECT to_regnamespace('ops_observe')") == "", "unexpected historical observation schema")
    database("upgraded", client("pg_dump", "legacy", "--format=custom"))
    check(ledger("upgraded") == old, "0037 restore changed the source ledger")
    with kernel("upgraded", "read", "from_0037") as app:
        observe(app)
    through_37 = "SELECT row_to_json(m) FROM public._sqlx_migrations m WHERE version<=37 ORDER BY version"
    check(sql("upgraded", through_37) == old, "upgrade rewrote historical rows")
    check(sql("upgraded", columns) == sql("platform", columns), "0037 upgrade drifted from 0050")
    platform = ledger("upgraded")
    verify("upgraded", platform)
    first = ledger("upgraded", "ops_observe")
    seed_history("upgraded")
    records = history("upgraded")
    check(records and '"http_status":503' in records, "missing historical sample")
    print("PASS 0037 pg_dump/pg_restore upgrade, 37 unchanged ledger rows and 0050 checksums")

    # SQLx must reject a binary that is missing platform migrations. Confirm
    # that specific refusal and recover with a compatible pre-observation build.
    with kernel("upgraded", "off", "blocked", bins[2]) as (proc, _, output):
        check(proc.wait(30) != 0, "0037 unexpectedly exited successfully")
        log = output.read_text()
        check("run kernel migrations" in log and "previously applied but is missing" in log
              and "Kernel listening" not in log, "0037 failed for an unexpected reason")
    verify("upgraded", platform)
    check(history("upgraded") == records and ledger("upgraded", "ops_observe") == first,
          "rejected downgrade changed observation state")
    with kernel("upgraded", "off", "compatible", bins[1]) as app:
        check(request(ready(app), "/api/v1/auth/me", session)[0] == 200, "compatible recovery failed")
    with kernel("upgraded", "read", "resume_0037") as app:
        observe(app, rows=1)
    verify("upgraded", platform)
    check(history("upgraded") == records and ledger("upgraded", "ops_observe") == first,
          "recovery changed observation state")
    check(ledger("legacy") == old, "original source changed")
    print("PASS blocked 0037 downgrade, compatible 0050 recovery and read-mode history")


def exercise():
    sql("postgres", "CREATE ROLE m1_owner LOGIN", admin)
    database("fresh")
    with kernel("fresh", "read", "fresh") as app:
        ready(app)
    database("platform")
    with kernel("platform", "off", "platform") as app:
        provision("platform", app)
        observe(app, 404, "OBSERVATION_DISABLED")
    check(sql("platform", "SELECT to_regnamespace('ops_observe')") == "", "off created observation objects")
    platform = ledger("platform")
    check(sql("platform", "SELECT max(version) FROM public._sqlx_migrations") == "50", "expected 0050 baseline")
    columns = "SELECT version,checksum,success FROM public._sqlx_migrations ORDER BY version"
    verify("fresh", ledger("fresh"))
    check(sql("fresh", columns) == sql("platform", columns), "fresh install platform checksum drift")
    check(sql("fresh", """SELECT schemaname,tablename FROM pg_tables WHERE schemaname NOT IN ('ops_observe',
        'pg_catalog','information_schema') ORDER BY 1,2""") == sql("platform", """SELECT schemaname,tablename
        FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema') ORDER BY 1,2"""),
          "observation tables escaped the dedicated schema")
    print("PASS empty database and release 0050 off baseline")
    backup = client("pg_dump", "platform", "--format=custom")
    database("upgrade", backup)
    check(ledger("upgrade") == platform, "copy differs from baseline")
    with kernel("upgrade", "read", "upgrade") as app:
        observe(app)
    verify("upgrade", platform)
    first = ledger("upgrade", "ops_observe")
    seed_history("upgrade")
    records = history("upgrade")
    check(records and '"http_status":503' in records, "fixture has no historical result")
    for mode, tag in (("read", "repeat"), ("off", "rollback"), ("read", "resume")):
        with kernel("upgrade", mode, tag) as app:
            if mode == "read":
                observe(app, rows=1)
            else:
                observe(app, 404, "OBSERVATION_DISABLED")
        verify("upgrade", platform)
        check(ledger("upgrade", "ops_observe") == first and history("upgrade") == records,
              "restart or mode change modified observation rows")
    print("PASS pg_dump/pg_restore upgrade, read/off/read, ledger and history retention")
    faults(backup, platform)
    if len(bins) >= 2:
        with kernel("upgrade", "off", "previous", bins[1]) as app:
            check(request(ready(app), "/api/v1/auth/me", session)[0] == 200, "previous Kernel failed")
        verify("upgrade", platform)
        check(history("upgrade") == records and ledger("upgrade", "ops_observe") == first,
              "previous Kernel changed observation state")
        print("PASS previous Kernel on upgraded database")
    else:
        print("NOT_RUN previous Kernel binary")
    if len(bins) == 3:
        historical(columns)
    else:
        print("NOT_RUN historical 0037 database")


def stop(signum, frame):
    raise SystemExit(128 + signum)


signal.signal(signal.SIGTERM, stop)
try:
    tool("initdb", "-D", pg, "-U", admin, "--auth-local=trust", "--auth-host=reject", "-E", "UTF8", "--no-locale")
    tool("pg_ctl", "-D", pg, "-l", work / "postgres.log", "-w", "-t", "20", "-o",
         f"-c listen_addresses='' -k {work} -p 5432 -c unix_socket_permissions=0700", "start")
    check(sql("postgres", "SHOW data_directory", admin) == str(pg), "unexpected PostgreSQL instance")
    print("PostgreSQL", sql("postgres", "SHOW server_version", admin))
    exercise()
    check([digest(binary) for binary in bins] == digests, "Kernel changed during acceptance")
finally:
    if (pg / "postmaster.pid").exists():
        tool("pg_ctl", "-D", pg, "-m", "fast", "-w", "-t", "20", "stop")
    # The only disposable tree is the child of this task's private mktemp root.
    sp.run(["bash", root / "scripts/ci/workspace-safety.sh", "check-remove", work, "--owned", work],
           cwd=scratch, env=dict(env, WORKSPACE_ROOT=str(scratch)), check=True)
    shutil.rmtree(work)
PY
