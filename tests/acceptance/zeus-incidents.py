#!/usr/bin/env python3
"""U2 local browser check with a private Kernel, PG and TEST_FIXTURE only."""
import argparse
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import signal
import subprocess
import sys
import traceback
import uuid

LOCAL = runpy.run_path(str(Path(__file__).with_name("cluster-observation-local.py")))
Site, ROOT, digest = LOCAL["Site"], LOCAL["ROOT"], LOCAL["digest"]
require, Failure, report = LOCAL["require"], LOCAL["Failure"], LOCAL["report"]
WORKSPACES = LOCAL["WORKSPACES"]
INCIDENTS = "/api/v1/incidents"
FIXTURE = "test-fixture-v1"
REASON = "Local exercise of an ownership change."
SERVICE_USER = "00000000-0000-4000-8000-0000000000a1"
AUDIT = ["INCIDENT_CREATED", "INCIDENT_EVIDENCE_ADDED", "INVESTIGATION_STARTED",
         "INVESTIGATION_FINISHED", "INVESTIGATION_REVIEWED", "INCIDENT_VERDICT_RECORDED", "INCIDENT_CLOSED"]
MIB = 1024 * 1024


def isolated(site):
    require(site.kernel.poll() is None and site.sql("SHOW data_directory") == str(site.root / "pg")
            and site.sql("""
                SELECT inet_server_addr() IS NULL AND current_setting('listen_addresses')=''
                  AND NOT EXISTS(SELECT FROM kernel.nodes)
                  AND NOT EXISTS(SELECT FROM kernel.plugin_packages)
                  AND NOT EXISTS(SELECT FROM kernel.plugin_instances)
                  AND NOT EXISTS(SELECT FROM kernel.telemetry_sources)
                  AND NOT EXISTS(SELECT FROM kernel.automation_jobs)
                  AND NOT EXISTS(SELECT FROM kernel.pipeline_jobs);
            """) == "t", "unexpected database, endpoint or job")
    providers = site.api("manager", "/api/v1/investigation-providers")
    require(providers["defaultProviderId"] == FIXTURE and providers["defaultUsable"]
            and [(row["providerId"], row["kind"], row["enabled"]) for row in providers["items"]]
            == [(FIXTURE, "TEST_FIXTURE", True)], "only the built-in test adapter is allowed")


def seed(site):
    site.init_db()
    site.env.update(OPSWEAVE_INVESTIGATION_PROVIDER=FIXTURE, OPSWEAVE_INVESTIGATION_TELEMETRY_QUERIES="false",
                    OPSWEAVE_INVESTIGATION_RELATED_SOURCES="", OPSWEAVE_AUTOMATION_SOURCES="")
    site.start("off", bootstrap=True)
    site.login("manager")
    isolated(site)
    uid = uuid.UUID(site.users["manager"]["userId"])
    workspace = site.api("manager", WORKSPACES, 201, method="POST", data={"key": "u2-local", "name": "Local U2"})
    ws = str(uuid.UUID(workspace["workspaceId"]))
    site.member("manager", ws)
    if site.args.handover:
        site.api("manager", "/api/v1/users", method="POST",
                 data={**site.users["reader"], "displayName": "Local operator", "role": "operator"})
        site.login("reader")
        site.member("reader", ws)
        reader = uuid.UUID(site.users["reader"]["userId"])
        require(reader != uid, "distinct actors required")
        site.sql(f"INSERT INTO kernel.application_grants(application_id,user_id) "
                 f"VALUES ('opsweave.ops','{reader}') ON CONFLICT DO NOTHING;")
        me = site.api("reader", "/api/v1/auth/me")
        require("workspace" in me["access"]["allowedSurfaces"]
                and any(app["applicationId"] == "opsweave.ops" for app in me["applications"]["applications"]),
                "missing operator admission")
    spaces = site.api("manager", WORKSPACES)
    require([row["workspaceId"] for row in spaces if row["member"]] == [ws], "unexpected workspace membership")
    queue = LOCAL["new_id"]()
    # Like the local session tests, grant only the application entry. The
    # API has no manual way to create an unowned automation incident. Seed
    # the input row used in incident_claims.rs, never a job or a claim.
    require(site.sql(f"""
        BEGIN;
        DO $$ BEGIN
          IF current_setting('data_directory') <> '{site.root}/pg'
             OR current_setting('listen_addresses') <> '' OR inet_server_addr() IS NOT NULL
             OR EXISTS(SELECT FROM kernel.incidents)
             OR EXISTS(SELECT FROM kernel.investigation_runs)
             OR NOT EXISTS(SELECT FROM kernel.users WHERE id='{uid}' AND email='manager@example.invalid')
          THEN RAISE EXCEPTION 'private database required'; END IF;
        END $$;
        INSERT INTO kernel.application_grants(application_id, user_id)
          VALUES ('opsweave.ops','{uid}') ON CONFLICT DO NOTHING;
        INSERT INTO kernel.incidents
          (incident_id,title,severity,status,source,native_id,started_at,owner,workspace_id,origin)
          VALUES ('{queue}','Synthetic local queue item','MAJOR','OPEN','ZABBIX','u2-local-queue',
                  now(),'{SERVICE_USER}','{ws}','AUTOMATION');
        COMMIT;
        SELECT count(*) FROM kernel.incidents;
    """) == "1", "isolated queue seed")
    me = site.api("manager", "/api/v1/auth/me")
    require("workspace" in me["access"]["allowedSurfaces"]
            and any(app["applicationId"] == "opsweave.ops" for app in me["applications"]["applications"]),
            "missing Ops admission")
    items = site.api("manager", INCIDENTS + "/claimable")["items"]
    require([(row["id"], row["revision"]) for row in items] == [(queue, 1)], "unexpected queue")
    if site.args.handover:
        pending = site.api("reader", INCIDENTS + "/claimable")["items"]
        require([(row["id"], row["revision"]) for row in pending] == [(queue, 1)], "operator queue")
        site.api("reader", INCIDENTS + "/" + queue, 404, "INCIDENT_NOT_FOUND")
    (site.root / "origin").write_text(site.url)
    report("U2-seed", automationInput="synthetic", syntheticAdapter=True, sources=0, jobs=0)
    return ws, queue


def browser(site, queue, ws):
    shots = site.args.shots
    cache = "Library/Caches" if sys.platform == "darwin" else ".cache"
    browsers = os.environ.get("PLAYWRIGHT_BROWSERS_PATH", str(Path.home() / cache / "ms-playwright"))
    env = {k: site.env[k] for k in ("PATH", "HOME", "TMPDIR", "LC_ALL", "TZ", "NO_PROXY")}
    request = dict(origin=site.url, user=site.users["manager"], queue=queue, workspaceId=ws)
    if site.args.handover:
        request.update(reader=site.users["reader"], reason=REASON)
    else:
        request["output"] = str(shots)
    require(site.kernel.poll() is None, "Kernel stopped")
    result = subprocess.run(["node", Path(__file__).with_suffix(".mjs").resolve()], cwd=site.root,
                            env=dict(env, PLAYWRIGHT_BROWSERS_PATH=browsers),
                            input=json.dumps(request), text=True, timeout=300, capture_output=True)
    if result.returncode:
        failure = re.fullmatch(r"failed ([a-z-]{1,50}) ([0-9]{1,3}) ([0-9]{1,4})", result.stdout.strip())
        report("U2-browser-failed", stage=failure[1] if failure else "runtime",
               status=int(failure[2]) if failure else 0, line=int(failure[3]) if failure else 0)
        raise Failure("browser assertions failed")
    if site.args.handover:
        require(result.stdout.strip() == "handover-verified" and site.kernel.poll() is None, "handover completion")
        report("U2-handover-browser", contexts=2, uiWrites=2, freshKeys=2, operatorReload=404,
               directoryDenied=403, ownerRevision=3, screenshots=0)
        return
    require(result.stdout.strip() == "verified" and site.kernel.poll() is None, "browser completion")
    rows = json.loads((shots / "geometry.json").read_text())
    names = {f"{page}-{width}-{theme}-{lang}" for page in ("review", "closed")
             for width in (1440, 1024, 390) for theme in ("light", "dark") for lang in ("en", "zh-CN")}
    require(len(rows) == len(names) and {row["name"] for row in rows} == names, "missing screenshot variant")
    for item in rows:
        image = shots / (item["name"] + ".png")
        require(item["overflow"] <= 1 and image.is_file() and not image.is_symlink()
                and image.stat().st_size <= 8 * MIB and digest(image) == item["sha256"], "screenshot integrity")
    report("U2-browser", screenshots=len(rows), indexSha256=digest(shots / "geometry.json"),
           uiWrites=8, login=True, syntheticAdapter=True, openPageRevocations=2, openPageRestores=2)


def verify_handover(site, ws, queue):
    isolated(site)
    reader = site.users["reader"]["userId"]
    manager = site.users["manager"]["userId"]
    path = INCIDENTS + "/" + queue
    # No workspace or application grants changed. Only the owner predicate moved.
    require([row["workspaceId"] for row in site.api("reader", WORKSPACES) if row["member"]] == [ws]
            and not site.api("reader", INCIDENTS)["items"]
            and not site.api("reader", INCIDENTS + "/claimable")["items"], "previous owner scope")
    for suffix in ("", "/evidence", "/timeline", "/investigations"):
        site.api("reader", path + suffix, 404, "INCIDENT_NOT_FOUND")
    # Separate, deliberate negative probes. Never replay the browser request.
    site.api("reader", path + "/owner", 404, "INCIDENT_NOT_FOUND", method="POST",
             data=dict(expectedRevision=3, toOwner=reader, reason="Previous owner must not reclaim."))
    site.api("manager", path + "/owner", 409, "INCIDENT_VERSION_CONFLICT", method="POST",
             data=dict(expectedRevision=2, toOwner=reader, reason="Stale revision must not transfer."))
    row = site.api("manager", path)
    require(row["id"] == queue and row["owner"] == manager and row["status"] == "OPEN"
            and row["revision"] == 3 and not row["claimable"]
            and not site.api("manager", INCIDENTS + "/claimable")["items"], "owner readback")
    timeline = site.api("manager", path + "/timeline")
    require(not timeline["truncated"] and len(timeline["items"]) == 2, "handover timeline length")
    for event, kind, old, new, rev in zip(timeline["items"],
                                          ("INCIDENT_CLAIMED", "INCIDENT_OWNER_TRANSFERRED"),
                                          (SERVICE_USER, reader), (reader, manager), (1, 2)):
        facts = event["details"]
        require(event["actorId"] == reader and event["result"] == "ACCEPTED" and event["eventType"] == kind
                and facts["fromOwner"] == old and facts["toOwner"] == new
                and facts["revisionFrom"] == rev and facts["revisionTo"] == rev + 1, "handover audit facts")
    require(timeline["items"][1]["details"]["reason"] == REASON and site.sql("""
        SELECT (SELECT count(*) FROM kernel.incidents),
               (SELECT count(*) FROM kernel.audit_events WHERE subject_type='INCIDENT'),
               (SELECT count(*) FROM kernel.investigation_runs);
    """) == "1|2|0", "unexpected handover side effects")
    report("U2-handover-audit", accepted=2, revision=3, deniedReads=4, deniedWrite=404, staleWrite=409, runs=0)


def verify(site, ws, queue):
    isolated(site)
    uid = site.users["manager"]["userId"]
    items = site.api("manager", INCIDENTS)["items"]
    require(len(items) == 2, "unexpected incident count")
    claimed = site.api("manager", INCIDENTS + "/" + queue)
    require(claimed["owner"] == SERVICE_USER and claimed["claimable"] and claimed["revision"] == 3,
            "queue release readback")
    ids = [row["id"] for row in items if row["source"] == "MANUAL"]
    require(len(ids) == 1, "expected one manual incident")
    path = INCIDENTS + "/" + str(uuid.UUID(ids[0]))
    closed = site.api("manager", path)
    require(closed["status"] == "CLOSED" and closed["closedBy"] == closed["owner"] == uid
            and closed["revision"] == 4 and len(closed["evidenceRefs"]) == 1, "closure readback")
    verdict = site.api("manager", path + "/verdict")
    require(verdict == closed["humanVerdict"] and verdict["decidedBy"] == uid
            and verdict["snapshotKind"] == "RECORDED" and verdict["consideredEvidenceCount"] == 1,
            "human verdict readback")
    runs = site.api("manager", path + "/investigations")
    require(len(runs) == 1 and runs[0]["synthetic"] and runs[0]["status"] == "SUCCEEDED"
            and runs[0]["adapterProviderId"] == FIXTURE and runs[0]["review"]["reviewedBy"] == uid
            and not runs[0]["review"]["isHumanVerdict"] and runs[0]["usage"]["queries"] == 0
            and runs[0]["usage"]["costMicros"] == 0, "synthetic review readback")
    for address, expected in ((INCIDENTS + "/" + queue, ["INCIDENT_CLAIMED", "INCIDENT_RELEASED"]), (path, AUDIT)):
        timeline = site.api("manager", address + "/timeline")
        require(not timeline["truncated"] and sorted(item["eventType"] for item in timeline["items"]) == sorted(expected)
                and all(item["actorId"] == uid and item["result"] == "ACCEPTED" for item in timeline["items"]),
                "timeline audit mismatch")
    require(site.sql("""
        SELECT (SELECT count(*) FROM kernel.investigation_runs),
               (SELECT count(*) FROM kernel.audit_events WHERE subject_type='INCIDENT'),
               (SELECT count(*) FROM kernel.audit_events WHERE event_type='INVESTIGATION_STARTED'
                AND details->>'synthetic'='true' AND details->>'adapterKind'='TEST_FIXTURE'),
               (SELECT count(*) FROM kernel.audit_events WHERE event_type='INVESTIGATION_REVIEWED'
                AND details->>'affectsHumanVerdict'='false');
    """) == "1|9|1|1", "unexpected audit or run count")
    report("U2-audit", accepted=9, manualRevisions=4, queueRevisions=3,
           syntheticRuns=1, queries=0, jobs=0, modelCalls=0)
    site.member("manager", ws, add=False)
    for suffix in ("", "/evidence", "/timeline", "/investigations"):
        site.api("manager", path + suffix, 404, "INCIDENT_NOT_FOUND")
    site.member("manager", ws)
    require(site.api("manager", path) == closed, "restored scope changed the record")
    isolated(site)
    report("U2-scope", denied=4, restored=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kernel", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--shots", type=Path, help="new directory outside the repository")
    mode.add_argument("--handover", action="store_true", help="operator claim and owner transfer without screenshots")
    args = parser.parse_args()
    require(os.geteuid() != 0, "run unprivileged")
    args.kernel = args.kernel.resolve(strict=True)
    args.console_dist = ROOT / "apps/platform-console/dist"
    args.ops_web_dist = ROOT / "apps/ops-web/dist"
    require(args.kernel.is_file() and os.access(args.kernel, os.X_OK), "missing local Kernel executable")
    for dist in (args.console_dist, args.ops_web_dist):
        entry = dist / "index.html"
        require(entry.resolve(strict=True) == entry and entry.is_file(), "missing local Zeus build")
    paths = [Path("/tmp")]
    if args.shots:
        require(not args.shots.is_symlink(), "invalid output directory")
        args.shots = args.shots.resolve()
        require(not args.shots.is_relative_to(ROOT) and not args.shots.exists() and args.shots.parent.is_dir(),
                "choose a new external directory")
        paths.append(args.shots.parent)
    require(all(shutil.disk_usage(path).free >= 512 * MIB for path in paths),
            "insufficient space")
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    tmp = Path(subprocess.check_output(["mktemp", "-d", "/tmp/ow-zeus-XXXXXXXX"], text=True).strip()).resolve()
    site = Site(args, tmp)
    try:
        report("U2-local", kernel=digest(args.kernel), opsHtml=digest(args.ops_web_dist / "index.html"))
        ws, queue = seed(site)
        if args.shots:
            args.shots.mkdir(mode=0o700)
        browser(site, queue, ws)
        if args.handover:
            verify_handover(site, ws, queue)
        else:
            verify(site, ws, queue)
    finally:
        site.close()
    report("U2-handover-accepted" if args.handover else "U2-local-accepted",
           deployment=False, syntheticAdapter=True, cleanup=True)


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        # Never propagate raw errors, response bodies, URLs, identity data or local paths.
        frames = traceback.extract_tb(error.__traceback__)
        report("U2-failed", reason=type(error).__name__, line=next(
            (frame.lineno for frame in reversed(frames) if frame.filename == __file__), 0))
        sys.exit(1)
