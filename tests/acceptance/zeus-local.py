#!/usr/bin/env python3
"""Run Zeus applications against one disposable Kernel/PG installation.

Build both applications with pnpm build:web before running. No remote
endpoints, proxy configuration, user credentials or existing DB are accepted.
Studio mode requires only the Zeus console and uses synthetic read-only
Catalog metadata with the real design API. The separate Studio job mode
also submits and cancels one queued job without a worker. Rollback mode tests both apps
on each build, read-only unless --rollback-write exercises a disposable viewer.
Platform-only mode requires a Kernel built without business-ops and only
the two console builds.
No mode exercises OCI.
"""
import argparse
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import signal
import subprocess
import sys
import threading

LOCAL = runpy.run_path(str(Path(__file__).with_name("cluster-observation-local.py")))
ROOT, Site, report, digest = (LOCAL[k] for k in ("ROOT", "Site", "report", "digest"))


def exercise(site):
    (site.root / "origin").write_text(site.url)
    out = site.root / "browser"
    out.mkdir(exist_ok=True)
    user = site.users["manager"]
    env = dict(site.env, OPSWEAVE_URL=site.url,
               OPSWEAVE_TEST_EMAIL=user["email"], OPSWEAVE_TEST_PASSWORD=user["password"],
               OPSWEAVE_ZEUS_FIXTURE_DIR=str(site.root), OPSWEAVE_ZEUS_OUT=str(out),
               PLAYWRIGHT_BROWSERS_PATH=str(LOCAL_BROWSERS), CI="true")
    result = subprocess.run(
        ["node", str(ROOT / "node_modules/@playwright/test/cli.js"), "test",
         "--config=playwright.ops-live.config.ts", "ops-zeus-session.spec.ts", "--workers=1"],
        env=env, cwd=ROOT / "tests/ui", text=True, capture_output=True, timeout=420)
    passed = re.search(r"\b(\d+) passed\b", result.stdout)
    errors = sorted(set(re.findall(r"ops-zeus-session.spec.ts:(\d+):", result.stdout)))
    count = int(passed[1]) if passed else 0
    ok = result.returncode == 0 and count == 8 and not re.search(r"\d+ skipped", result.stdout)
    report("session", build="zeus", passed=count, ok=ok,
           errorLines=[] if ok else errors, opsHtml=digest(site.args.ops_web_dist / "index.html"))
    if not ok:
        # Emit only error categories. Playwright's raw output can contain account data.
        report("browser-failure", kind=[name for name in
               ("Timeout", "Error", "not found", "could not", "Executable", "Expected", "failed")
               if name in result.stdout + result.stderr])
        raise RuntimeError("browser suite failed")


def browser_matrix(site, out, workspace):
    site.args.ops_web_dist = ROOT / "apps/ops-web/dist"
    site.start("off", bootstrap=True)
    site.login("manager")
    if workspace:
        site.sql("""INSERT INTO kernel.application_grants (application_id, user_id)
                  SELECT 'opsweave.ops', id FROM kernel.users WHERE email='manager@example.invalid'
                  ON CONFLICT DO NOTHING""")
    viewer = site.users["viewer"]
    site.api("manager", "/api/v1/users", method="POST",
             data={**viewer, "displayName": "Console Viewer", "role": "viewer"})
    request = dict(origin=site.url, admin=site.users["manager"], viewer=viewer, output=str(out), workspace=workspace)
    result = subprocess.run(
        ["node", str(ROOT / "tests/acceptance/zeus-console.mjs")], cwd=ROOT, text=True,
        input=json.dumps(request), timeout=600, capture_output=True,
        env=dict(site.env, PLAYWRIGHT_BROWSERS_PATH=str(LOCAL_BROWSERS)))
    for line in result.stdout.splitlines():
        if line.startswith('{"event":"console-'):
            row = json.loads(line)
            report(row.pop("event"), **row)
    if result.returncode or not (out / "geometry.json").is_file():
        raise RuntimeError("console matrix failed")


def catalog_fixture(site, server, instance_id, token):
    """Populate only the disposable database, following the Gateway routing test seed."""
    node, package, deployment, revision, registration = (LOCAL["new_id"]() for _ in range(5))
    template = json.loads((ROOT / "plugins/data-catalog/manifest.template.json").read_text())
    template.pop("frontend", None)
    template["publisher"] = "studio-fixture"
    if template["id"] != "opsweave.data-catalog" or template["backend"]["apiPrefix"] != "/api/data-catalog":
        raise RuntimeError("unexpected Catalog contract")
    manifest = json.dumps(template).encode().hex()
    # This is a routing fixture only. No package is installed through the UI and
    # no signature is attested. Never point a provider at a supplied address.
    site.sql(f"""
        BEGIN;
        INSERT INTO kernel.trusted_publishers (publisher_id,public_key_hex,fingerprint,trust_state)
          VALUES ('studio-fixture','00','fixture','TRUSTED');
        INSERT INTO kernel.nodes (id,name,control_token_hash,data_token,os,arch,status,last_seen_at,data_endpoint)
          VALUES ('{node}','studio-fixture','not-enrollable','{token}','linux','amd64','READY',now(),
                  'http://127.0.0.1:{server.server_port}');
        INSERT INTO kernel.plugin_packages
          (package_id,plugin_id,version,schema_version,publisher,manifest,
           artifact_digest,bundle_digest,payload_digest,status,signature_state)
          VALUES ('{package}','opsweave.data-catalog','0.0.1','1.1','studio-fixture',
                  convert_from(decode('{manifest}','hex'),'UTF8')::jsonb,
                  'fixture','fixture','fixture','INSTALLED','SYNTHETIC');
        INSERT INTO kernel.plugin_deployments
          (id,plugin_id,package_id,version,desired_replicas,generation,placement,resources,status)
          VALUES ('{deployment}','opsweave.data-catalog','{package}','0.0.1',1,1,'{{}}',
                  '{{"cpuMillis":100,"memoryMiB":128}}','ACTIVE');
        INSERT INTO kernel.plugin_instances
          (id,deployment_id,node_id,slot,deployment_generation,desired_action,state,observed_at)
          VALUES ('{instance_id}','{deployment}','{node}',0,1,'START','READY',now());
        INSERT INTO kernel.activation_revisions
          (id,plugin_id,package_id,version,deployment_id,generation,status,policy_digest,activated_at)
          VALUES ('{revision}','opsweave.data-catalog','{package}','0.0.1','{deployment}',1,'ACTIVE','fixture',now());
        INSERT INTO kernel.capability_registrations
          (id,plugin_id,version,revision_id,direction,name,major,api_digest)
          VALUES ('{registration}','opsweave.data-catalog','0.0.1','{revision}','PROVIDES','data.catalog.v1',1,'fixture');
        COMMIT;
    """)


def legacy_bookmarks(site):
    site.args.ops_web_dist = None
    site.start("off", bootstrap=True)
    query = """SELECT (SELECT count(*) FROM kernel.nodes), (SELECT count(*) FROM kernel.plugin_packages),
                      (SELECT count(*) FROM kernel.pipeline_definitions), (SELECT count(*) FROM kernel.pipeline_jobs),
                      (SELECT count(*) FROM kernel.users),
                      (SELECT count(*) FROM kernel.users WHERE role='viewer'
                        AND email='automation@opsweave.invalid' AND password_hash='!'),
                      (SELECT count(*) FROM kernel.users WHERE role='admin' AND NOT disabled
                        AND email='manager@example.invalid'), (SELECT count(*) FROM kernel.sessions);"""
    if site.sql("SHOW data_directory") != str(site.root / "pg") or site.sql(query) != "0|0|0|0|2|1|1|0":
        raise RuntimeError("expected empty fixture")
    (site.root / "origin").write_text(site.url)
    payload = dict(origin=site.url, admin=site.users["manager"], html=digest(site.args.console_dist / "index.html"))
    result = subprocess.run(
        ["node", str(ROOT / "tests/acceptance/zeus-bookmarks.mjs")], cwd=site.root, text=True,
        input=json.dumps(payload), timeout=240, capture_output=True,
        env=dict(site.env, PLAYWRIGHT_BROWSERS_PATH=str(LOCAL_BROWSERS)))
    summary = re.fullmatch(r"verified 19 19 19 ([1-9][0-9]{0,3}) (2) (2)", result.stdout.strip())
    if result.returncode or not summary or site.kernel.poll() is not None:
        stage = re.fullmatch(r"failed ([a-z-]{1,24}) ([0-9]{1,2})", result.stdout.strip())
        report("bookmark-failure", phase=stage[1] if stage else "browser", index=int(stage[2]) if stage else 0)
        raise RuntimeError("bookmark verification failed")
    if site.sql(query) != "0|0|0|0|2|1|1|1":
        raise RuntimeError("unexpected data change")
    report("passed", scope="private bookmarks, empty database", anonymous=19, authenticated=19, refreshed=19,
           requests=int(summary[1]), logins=1, businessWrites=0, lostReplies=int(summary[2]), recoveries=int(summary[3]))


def check_cancelled_job(site):
    # Independent of the browser receipt. Cancellation is an unsuccessful job
    # outcome in the existing audit contract even when the API call succeeded.
    state = site.sql("""
        WITH j AS (
            SELECT q.job_id,q.submitted_by,q.deadline_at FROM kernel.pipeline_jobs q
            JOIN kernel.users u ON u.id=q.submitted_by AND u.role='admin' AND u.email='manager@example.invalid'
            JOIN kernel.business_workspaces w ON w.workspace_id=q.workspace_id AND w.key='studio'
            JOIN kernel.business_workspace_members m ON m.workspace_id=q.workspace_id AND m.user_id=q.submitted_by
            JOIN kernel.pipeline_revisions p ON p.pipeline_id=q.pipeline_id AND p.revision=q.pipeline_revision
                AND p.digest=q.pipeline_digest
            WHERE q.pipeline_id='host-metrics-pipeline' AND q.pipeline_revision=2 AND q.status='CANCELLED'
                AND q.input='{}'::jsonb AND q.current_fence=0 AND q.current_lease_id IS NULL
                AND q.attempts=0 AND q.max_attempts=3 AND q.timeout_seconds=300 AND q.last_error_code IS NULL
        ), e AS (SELECT x.* FROM kernel.pipeline_job_events x JOIN j USING(job_id)),
        a AS (SELECT * FROM kernel.audit_events WHERE event_type='pipeline.job_terminalized')
        SELECT (SELECT count(*) FROM j),(SELECT count(*) FROM e),
          (SELECT count(*) FROM e WHERE event_type='JOB_SUBMITTED' AND from_status IS NULL AND to_status='QUEUED'),
          (SELECT count(*) FROM e WHERE event_type='JOB_CANCELLED' AND from_status='QUEUED'
             AND to_status='CANCELLED' AND fencing_sequence=0 AND details->>'cancelledBy'='API'),
          (SELECT count(*) FROM kernel.pipeline_job_results r JOIN j USING(job_id)
             WHERE status='CANCELLED' AND output='{}'::jsonb AND fencing_sequence=0 AND result_digest IS NULL
               AND lease_id IS NULL AND worker_id IS NULL AND error_code IS NULL AND completed_at<j.deadline_at),
          (SELECT count(*) FROM kernel.pipeline_job_attempts),(SELECT count(*) FROM kernel.pipeline_job_leases),
          (SELECT count(*) FROM kernel.pipeline_job_checkpoints),(SELECT count(*) FROM a),
          (SELECT count(*) FROM a JOIN j ON a.subject_id=j.job_id::text AND a.actor_id=j.submitted_by::text
             WHERE a.actor_type='USER' AND a.subject_type='job' AND a.action='terminalize'
               AND a.result='REJECTED' AND a.details->>'status'='CANCELLED');
    """)
    if state != "1|2|1|1|1|0|0|0|1|1":
        raise RuntimeError("unexpected cancellation record")
    report("job-verified", terminal="CANCELLED", events=2, attempts=0, leases=0, checkpoints=0, terminalAudits=1,
           droppedResponse=site.args.studio_drop)


def studio_matrix(site, out):
    """Real design API + synthetic Catalog metadata. No worker, source or sink."""
    examples = ROOT / "contracts/examples"
    definition = json.loads((examples / "pipeline-definition.json").read_text())
    catalog = json.loads((examples / "schema-catalog.json").read_text())["datasets"][0]
    source, sink = definition["nodes"][0], definition["nodes"][-1]
    if (definition["pipelineId"] != "host-metrics-pipeline" or definition["revision"] != 1
            or source["nodeId"] != "source" or sink["config"]["datasetId"] != catalog["datasetId"]):
        raise RuntimeError("unexpected Studio examples")
    definition["digest"] = ""
    schema = catalog["revisions"][0]
    schema["fields"].sort(key=lambda field: field["name"])
    canonical = json.dumps(schema["fields"], sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    schema["digest"] = "sha256:" + hashlib.sha256(canonical.encode()).hexdigest()
    dataset = dict(datasetId=catalog["datasetId"], name=catalog["name"], schemaRevision=1)
    instance = LOCAL["new_id"]()
    token = secrets.token_hex(32)
    base = f"/internal/v1/proxy/{instance}/api/data-catalog/datasets/{dataset['datasetId']}"
    payloads = {base: json.dumps(dataset).encode(), base + "/schemas": json.dumps([schema]).encode()}
    reads = []

    class Metadata(BaseHTTPRequestHandler):
        timeout = 3

        def log_message(self, *args):
            pass

        def do_GET(self):
            if (self.client_address[0] != "127.0.0.1" or self.path not in payloads
                    or self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}"
                    or not secrets.compare_digest(self.headers.get("Authorization", ""), "Bearer " + token)
                    or self.headers.get("x-opsweave-capability") != "data.catalog.v1:1"
                    or self.headers.get("x-opsweave-workload-plugin-id") != "opsweave.kernel.catalog"
                    or not self.headers.get("x-opsweave-caller-context", "").startswith("oww1.")
                    or "Cookie" in self.headers):
                self.send_error(403)
                return
            reads.append(self.path)
            data = payloads[self.path]
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def send_error(self, code, *args, **kwargs):
            reads.append("rejected")
            super().send_error(code)

    site.args.ops_web_dist = None
    site.env.update(OPSWEAVE_NODE_STALE_SECONDS="660", OPSWEAVE_ALLOW_INSECURE_NODE_TRANSPORT="true")
    site.start("off", bootstrap=True)
    site.login("manager")
    if (site.sql("SHOW data_directory") != str(site.root / "pg")
            or site.sql("SELECT count(*) FROM kernel.nodes") != "0"
            or site.sql("SELECT count(*) FROM kernel.pipeline_definitions") != "0"):
        raise RuntimeError("expected new disposable database")
    workspace = site.api("manager", LOCAL["WORKSPACES"], 201, method="POST",
                         data={"key": "studio", "name": "Studio fixture"})
    site.member("manager", workspace["workspaceId"])
    jobs = int(bool(site.args.studio_job_shots))
    with HTTPServer(("127.0.0.1", 0), Metadata) as server:
        # No source exists. Any regression attempting to read it reaches the
        # same private fixture, which rejects it and fails the read ledger.
        blocked_source = f"http://127.0.0.1:{server.server_port}/forbidden-source"
        source["config"].update(endpoint=blocked_source, timeoutSeconds=15)
        catalog_fixture(site, server, instance, token)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            report("studio-seed", catalog="synthetic-metadata", source="loopback-deny")
            created = site.api("manager", "/api/v1/pipelines", method="POST", data=definition)
            if created["status"] != "PUBLISHED" or created["revision"] != 1:
                raise RuntimeError("unexpected initial revision")
            account = site.users["manager"]
            if site.kernel.poll() is not None:
                raise RuntimeError("local Kernel stopped")
            request = dict(origin=site.url, admin={k: account[k] for k in ("email", "password")},
                           output=str(out), blockedSource=blocked_source,
                           jobWorkspace=workspace["workspaceId"] if jobs else None, drop=site.args.studio_drop)
            result = subprocess.run(
                ["node", str(ROOT / "tests/acceptance/zeus-studio.mjs")], cwd=ROOT, text=True,
                input=json.dumps(request), timeout=600, capture_output=True,
                env=dict(site.env, PLAYWRIGHT_BROWSERS_PATH=str(LOCAL_BROWSERS)))
            if result.returncode or not (out / "geometry.json").is_file():
                # Browser errors can contain login fields or request payloads.
                stage = re.fullmatch(r"studio-failed ([a-z-]{1,32}) ([0-9]{1,3})", result.stdout.strip())
                report("studio-failure", stage=stage[1] if stage else "browser",
                       status=int(stage[2]) if stage else 0)
                raise RuntimeError("studio matrix failed")
        finally:
            server.shutdown()
            thread.join(timeout=5)

    if reads != [base, base + "/schemas"] * 4:
        raise RuntimeError("unexpected metadata reads")
    state = site.sql("""
        SELECT
          (SELECT count(*) FROM kernel.pipeline_jobs),
          (SELECT count(*) FROM kernel.pipeline_drafts WHERE status='PUBLISHED'
            AND base_revision=1 AND published_revision=2 AND version=3),
          (SELECT count(*) FROM kernel.pipeline_revisions WHERE status='PUBLISHED'),
          (SELECT count(DISTINCT event_type) FROM kernel.audit_events
            WHERE event_type IN ('pipeline.created','pipeline.draft_created','pipeline.draft_updated',
                                 'pipeline.draft_published') AND result='ACCEPTED'),
          (SELECT count(*) FROM kernel.audit_events
            WHERE event_type='capability.service_invoke' AND result='ACCEPTED');
    """)
    if state != f"{jobs}|1|2|4|8":
        raise RuntimeError("unexpected jobs, drafts, revisions or audit records")
    detail = site.api("manager", "/api/v1/pipelines/host-metrics-pipeline")
    if (detail["latestRevision"] != 2
            or detail["latest"]["definition"]["nodes"][0]["config"]["timeoutSeconds"] != 17):
        raise RuntimeError("published readback failed")
    if jobs:
        check_cancelled_job(site)
    report("studio-verified", metadataReads=len(reads), sourceReads=0, jobs=jobs, revision=2, auditKinds=4)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kernel", required=True, type=Path)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--workspace-shots", type=Path, help="run the two-candidate workspace matrix")
    modes.add_argument("--console-shots", type=Path,
                        help="run the console matrix only, saving to a new external directory")
    modes.add_argument("--studio-shots", type=Path, help="real design API with synthetic local Catalog metadata")
    modes.add_argument("--legacy-check", action="store_true",
                       help="anonymous and signed-in bookmarks on a private Zeus console")
    modes.add_argument("--studio-job-shots", type=Path, help="Studio plus one queued job and cancellation, no worker")
    parser.add_argument("--studio-drop", choices=("submit", "cancel"), help="drop one completed job write response")
    modes.add_argument("--benchmark", type=Path, help="compare Ops on two private Kernels, export numeric samples")
    modes.add_argument("--history-benchmark", type=Path,
                       help="compare the 1h to 6h history switch on two private Kernels")
    modes.add_argument("--console-benchmark", type=Path,
                       help="compare platform overview cold start and gzip JS on two private Kernels")
    modes.add_argument("--rollback", action="store_true",
                       help="restart both applications A-B-A, keeping existing browser tabs")
    parser.add_argument("--rollback-write", action="store_true",
                        help="with --rollback, drop the reply to one disposable viewer disable operation")
    modes.add_argument("--platform-only", action="store_true",
                       help="console A-B-A and absent Ops boundaries on a --no-default-features Kernel")
    parser.add_argument("--platform-shots", type=Path, help="new external evidence directory for --platform-only")
    for label in ("previous", "current"):
        parser.add_argument(f"--{label}-dir", type=Path, help="external verified Zeus static release directory")
        parser.add_argument(f"--{label}-sha256", help="independently pinned SHA-256 of its zeus-bundle.json")
    args = parser.parse_args()
    if args.rollback_write and not args.rollback:
        parser.error("--rollback-write requires --rollback")
    if args.studio_drop and not args.studio_job_shots:
        parser.error("--studio-drop requires --studio-job-shots")
    if args.studio_job_shots and (args.studio_job_shots.is_symlink() or not args.studio_job_shots.parent.is_dir()):
        parser.error("choose a new external directory under an existing parent")
    args.studio_shots = args.studio_shots or args.studio_job_shots
    switching = args.rollback or args.platform_only
    if args.platform_shots:
        target = args.platform_shots
        if (not args.platform_only or target.is_symlink() or target.exists() or not target.parent.is_dir()
                or target.resolve().is_relative_to(ROOT)):
            parser.error("--platform-shots requires --platform-only and a new directory outside the repository")
        args.platform_shots = target.resolve()
    args.benchmark = args.benchmark or args.history_benchmark or args.console_benchmark
    release = (args.previous_dir, args.current_dir, args.previous_sha256, args.current_sha256)
    if switching or args.benchmark:
        if not all(release) or not all(re.fullmatch(r"[0-9a-f]{64}", sha) for sha in release[2:]):
            parser.error("two pinned Zeus releases required (--previous-dir, --current-dir and both --*-sha256)")
        if args.previous_sha256 == args.current_sha256:
            parser.error("previous and current release digests must differ")
    elif any(arg is not None for arg in release):
        parser.error("alternate builds require --rollback, --platform-only or a benchmark mode")
    if args.benchmark:
        args.benchmark = args.benchmark.resolve()
        if args.benchmark.is_relative_to(ROOT) or args.benchmark.exists() or not args.benchmark.parent.is_dir():
            parser.error("choose a new output directory outside the repository")
    args.kernel = args.kernel.resolve(strict=True)
    args.console_dist = ROOT / "apps/platform-console/dist"
    shots = args.console_shots or args.workspace_shots or args.studio_shots
    if shots:
        shots = shots.resolve()
        if shots.is_relative_to(ROOT) or shots.exists():
            parser.error("choose a new output directory outside the repository")
    args.ops_web_dist = ROOT / "apps/ops-web/dist"
    if os.geteuid() == 0:
        parser.error("run unprivileged")
    required = (args.console_dist,) if args.studio_shots or args.legacy_check else (args.console_dist, args.ops_web_dist)
    for dist in (() if switching or args.benchmark else required):
        if not (dist / "index.html").is_file():
            parser.error("build the selected web applications first")
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    tmp = subprocess.check_output(["mktemp", "-d", "/tmp/ow-zeus-XXXXXXXX"], text=True).strip()
    site = Site(args, Path(tmp).resolve())
    try:
        if switching or args.benchmark:
            mode = "zeus-benchmark.py" if args.benchmark else "zeus-rollback.py"
            runpy.run_path(str(Path(__file__).with_name(mode)))["run"](site, LOCAL, LOCAL_BROWSERS)
            return 0
        report("zeus-local", kernel=digest(args.kernel), consoleHtml=digest(args.console_dist / "index.html"))
        site.init_db()
        if args.legacy_check:
            legacy_bookmarks(site)
            return 0
        if shots:
            shots.mkdir(mode=0o700)
            if args.studio_shots:
                studio_matrix(site, shots)
                scope = "Studio and queued cancellation, synthetic Catalog" if args.studio_job_shots else "Studio with synthetic Catalog"
                report("passed", scope=scope, screenshots=len(json.loads(
                    (shots / "geometry.json").read_text())))
                return 0
            browser_matrix(site, shots, bool(args.workspace_shots))
            report("passed", scope="workspace" if args.workspace_shots else "console",
                   screenshots=len(json.loads((shots / "geometry.json").read_text())),
                   opsHtml=digest(args.ops_web_dist / "index.html"))
            return 0
        site.start("off", bootstrap=True)
        exercise(site)
    except Exception as error:
        report("failed", error=type(error).__name__)
        return 1
    finally:
        site.close()
    report("passed", scope="Zeus Ops session, loopback, no OCI", tests=8)
    return 0


if __name__ == "__main__":
    cache = "Library/Caches" if sys.platform == "darwin" else ".cache"
    LOCAL_BROWSERS = Path(os.environ.get("PLAYWRIGHT_BROWSERS_PATH", Path.home() / cache / "ms-playwright"))
    sys.exit(main())
