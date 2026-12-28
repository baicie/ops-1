#!/usr/bin/env python3
"""Fresh local Kernel reads and PostgreSQL plans. Never accepts a database URL."""
import argparse
import os
import re
import runpy
import shutil
import signal
import subprocess
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
SESSION = runpy.run_path(str(HERE / "cluster-observation-session.py"))
LOCAL, require, report = (SESSION[k] for k in ("LOCAL", "require", "report"))
KERNEL_QUERY = """
SELECT seq, count(*) OVER () AS remaining, generation, route_epoch, scheduled_at,
       collector_name, observed_at, occurred_at, duration_ms, http_status, reason
  FROM ops_observe.attempts
 WHERE workspace_id=$1 AND target_id=$2 AND seq<=$3 AND phase='SETTLED'
   AND observed_at >= $4 AND observed_at < $5 AND observed_at <= transaction_timestamp()
 ORDER BY seq DESC LIMIT $6
"""


def measure_plans(site):
    """Run the bounded read against 20 private targets. Roll back the entire fixture."""
    source = LOCAL["ROOT"] / "apps/kernel/src/ops_clusters/history.rs"
    require(" ".join(KERNEL_QUERY.split()) in " ".join(source.read_text().split()), "history query changed")
    setup = r"""
    BEGIN;
    SET LOCAL statement_timeout = '30s';
    SET LOCAL temp_file_limit = '32MB';
    SELECT gen_random_uuid() AS ws, gen_random_uuid() AS node, gen_random_uuid() AS col, gen_random_uuid() AS cl \gset
    INSERT INTO kernel.business_workspaces(workspace_id,key,name) VALUES(:'ws','history-qa','History QA');
    INSERT INTO kernel.nodes(id,name,control_token_hash,data_token,os,arch,status)
        VALUES(:'node',:'node',:'node','test','linux','test','READY');
    INSERT INTO ops_observe.clusters(workspace_id,cluster_id,name,revision) VALUES(:'ws',:'cl','QA',1);
    INSERT INTO ops_observe.collectors(workspace_id,collector_id,name,node_id) VALUES(:'ws',:'col','QA',:'node');
    CREATE TEMP TABLE targets AS SELECT id,gen_random_uuid() AS target,gen_random_uuid() AS profile
        FROM generate_series(1,20) AS id;
    INSERT INTO ops_observe.profiles(workspace_id,profile_id,collector_id,destination_digest)
        SELECT :'ws',profile,:'col',repeat('1',64) FROM targets;
    INSERT INTO ops_observe.targets(workspace_id,target_id,cluster_id,name,enabled,profile_id,binding_generation,next_due_at)
        SELECT :'ws',target,:'cl','QA'||id,true,profile,1,now() FROM targets;
    INSERT INTO ops_observe.bindings(workspace_id,target_id,generation,profile_id,enabled,valid_from)
        SELECT :'ws',target,1,profile,true,now()-interval '1 day' FROM targets;
    WITH slots AS (
        SELECT n,target,date_trunc('milliseconds',now()) - (2880-n)*interval '30 seconds' - interval '5 seconds' AS slot
        FROM targets CROSS JOIN generate_series(1,2880) n
    )
    INSERT INTO ops_observe.attempts(workspace_id,target_id,seq,attempt_id,generation,
        route_epoch,route_key,collector_name,scheduled_at,claimed_at,deadline_at,
        phase,observed_at,occurred_at,reason,duration_ms,http_status)
        SELECT :'ws',target,n,gen_random_uuid(),1,1,'private-route','Probe',slot,slot,slot+interval '6 seconds',
               'SETTLED',slot+interval '999 microseconds',slot,'HTTP_OK',0,200 FROM slots;
    SET CONSTRAINTS ALL IMMEDIATE;
    ANALYZE ops_observe.attempts;
    SELECT count(*), count(DISTINCT target_id) FROM ops_observe.attempts;
    SELECT target AS tg FROM targets WHERE id=1 \gset
    SET LOCAL statement_timeout='2s';
    PREPARE history_plan(uuid,uuid,bigint,timestamptz,timestamptz,bigint) AS
    """
    explains = "".join(f"""
    SELECT 'hours {hours}';
    EXPLAIN (ANALYZE, BUFFERS, TIMING OFF) EXECUTE history_plan(:'ws',:'tg',9223372036854775807,
        date_trunc('milliseconds',now())-interval '{hours} hours'+interval '1 millisecond',
        date_trunc('milliseconds',now())+interval '1 millisecond',101);
    """ for hours in (1, 6, 24))
    output = site.sql(setup + KERNEL_QUERY + ";" + explains + "ROLLBACK;\n")
    require(output.startswith("57600|20\n"), "capacity sample")
    plans = []
    for part in output.split("hours ")[1:]:
        hours = int(part.splitlines()[0])
        rows = int(re.search(r"WindowAgg.*actual rows=(\d+)", part)[1])
        elapsed = float(re.search(r"Execution Time: ([\d.]+) ms", part)[1])
        require(rows == 120 * hours and elapsed < 2000 and "Index Scan" in part, "plan")
        plans.append(dict(hours=hours, matched=rows, ms=elapsed))
    require([p["hours"] for p in plans] == [1, 6, 24], "windows")
    require(site.sql("SELECT count(*) FROM ops_observe.attempts;") == "0", "fixture remaining")
    report("query-plans", targets=20, temporaryRows=57600, remainingRows=0, plans=plans)


def history(site):
    """Exercise the 100 + 19 boundary through the authenticated reader API."""
    target = uuid.UUID(site.api("reader", site.detail)["targets"][0]["targetId"])
    path = f"{site.detail}/targets/{target}/history"
    site.api("reader", path, 404, "OBSERVATION_DISABLED")
    site.env.update(OPSWEAVE_ENVIRONMENT="DEVELOPMENT", OPSWEAVE_CLUSTER_HISTORY_PREVIEW="1")
    site.start("read")
    require(not site.api("reader", path)["items"], "nonempty ledger")
    # One expired row, one in flight and one future row surround 119 eligible rows.
    site.sql(f"""WITH slots AS (
        SELECT n, date_trunc('milliseconds',now())-(120-n)*interval '30 seconds' AS slot
        FROM generate_series(0,121) AS n
    )
    INSERT INTO ops_observe.attempts(workspace_id,target_id,seq,attempt_id,generation,
        route_epoch,route_key,collector_name,scheduled_at,claimed_at,deadline_at,
        phase,observed_at,occurred_at,reason,duration_ms,http_status)
    SELECT '{uuid.UUID(site.ws)}','{target}',2000+n,gen_random_uuid(),1,1,'private-route','Probe',
        slot,slot,slot+interval '6 seconds',
        CASE WHEN n=120 THEN 'IN_FLIGHT' ELSE 'SETTLED' END,
        CASE WHEN n!=120 THEN slot+interval '999 microseconds' END,
        CASE WHEN n!=120 THEN slot END,
        CASE WHEN n!=120 THEN 'HTTP_OK' END,
        CASE WHEN n!=120 THEN n END,
        CASE WHEN n!=120 THEN 200 END
    FROM slots;""")
    first = site.api("reader", path)
    cursor = first["nextCursor"]
    second = site.api("reader", path + "?cursor=" + cursor)
    require(first["asOf"] == second["asOf"] and second["nextCursor"] is None, "cursor")
    items = first["items"] + second["items"]
    pages = [len(first["items"]), len(second["items"])]
    require(pages == [100, 19] and all(row["olderBoundary"] is None for row in items), "pages")
    require([row["observation"]["durationMs"] for row in items] == list(range(119, 0, -1)), "order")
    site.api("reader", path + "?limit=101", 400, "HISTORY_QUERY_INVALID")
    site.api("reader", path + "?hours=6&cursor=" + cursor, 400, "HISTORY_CURSOR_INVALID")
    del site.env["OPSWEAVE_CLUSTER_HISTORY_PREVIEW"]
    site.start("read")
    site.api("reader", path, 404, "OBSERVATION_DISABLED")
    require(site.sql("SELECT count(*) FROM ops_observe.attempts;") == "122", "retention")
    report("api-readback", eligiblePages=pages, retained=122, ordered=True, disabled=True,
           invalidLimit=400, wrongWindow=400)


def main():
    parser = argparse.ArgumentParser()
    for key in ("kernel", "opsctl"):
        parser.add_argument("--" + key, type=Path, required=True)
    args = parser.parse_args()
    args.kernel = args.kernel.resolve(strict=True)
    args.opsctl = args.opsctl.resolve(strict=True)
    args.console_dist = args.ops_web_dist = None
    require(os.geteuid() != 0 and shutil.disk_usage("/tmp").free > 900 * 2**20, "private database budget")
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    root = subprocess.check_output(["mktemp", "-d", "/tmp/ow-history.XXXXXXXX"], text=True).strip()
    site = SESSION["SessionSite"](args, Path(root).resolve())
    stage = "setup"
    try:
        report("start", kernel=LOCAL["digest"](args.kernel), opsctl=LOCAL["digest"](args.opsctl), liveProbe=False)
        site.setup()
        stage = "plans"
        measure_plans(site)
        stage = "readback"
        history(site)
    except Exception as error:
        report("failed", stage=stage, kind=type(error).__name__)
        return 1
    finally:
        site.close()
        require(not site.root.exists(), "cleanup")
        report("cleanup", privateResourcesRemoved=True)
    report("passed", apiChecks=site.api_checks)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
