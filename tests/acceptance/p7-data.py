"""P7 private PostgreSQL and real Gateway checks on top of the P6 enrollment driver."""
import datetime as dt
import os
import zipfile
import json
import re
import runpy
import subprocess
import time
from pathlib import Path
from urllib.parse import quote

HERE = Path(__file__).parent
P6 = runpy.run_path(str(HERE / "p6-site.py"))
check, API, IDS, port, gateway, detail = (P6[x] for x in ("check", "API", "IDS", "port", "gateway", "detail"))
write = runpy.run_path(str(HERE / "zeus-baseline-plugins-runtime.py"))["write"]
CAT, INT = "data-catalog", "data-integration"
A, B = gateway(CAT), gateway(INT)
GATE = "10.231.77.1"
GRANTS = API + "/capability-grants"
ROLES = {
    CAT: ("plugin_opsweave_data_catalog_role", "plugin_opsweave_data_catalog", "catalog_datasets"),
    INT: ("plugin_opsweave_data_integration_role", "plugin_opsweave_data_integration", "integration_sources")
}


class Test(P6["Site"]):
    def init_db(self, *, max_connections=40):
        self.pg = port()
        self.env.update(PGPORT=str(self.pg))
        self.run("initdb", "-D", "pg", "-U", "postgres", "--auth-local=trust", "--auth-host=reject",
                 "--no-locale", "--encoding=UTF8")
        # Only the control process has access to the 0700 socket directory.
        # The bridge can only reach the loopback SCRAM endpoint for two disposable roles.
        (self.root / "pg/pg_hba.conf").write_text(
            "local postgres postgres trust\n" +
            "".join(f"host postgres {role} 127.0.0.1/32 scram-sha-256\n" for role, _, _ in ROLES.values()) +
            "host all all 0.0.0.0/0 reject\nhost all all ::/0 reject\n")
        self.run("pg_ctl", "-D", "pg", "-l", "pg.log", "-w", "-o",
                 f"-k {self.root} -p {self.pg} -c listen_addresses=127.0.0.1 -c max_connections={max_connections}"
                 " -c password_encryption=scram-sha-256 -c temp_file_limit=16384 -c shared_buffers=16MB"
                 " -c statement_timeout=20000 -c max_wal_size=96MB -c min_wal_size=32MB", "start")
        check(self.sql("SHOW listen_addresses") == "127.0.0.1" and
              self.sql("SELECT count(*) FROM pg_hba_file_rules WHERE error IS NOT NULL") == "0", "private HBA")
        self.run("psql", "-XqAtw", "-h", "127.0.0.1", "-U", "postgres", "-c", "SELECT 1", expected=2)

    def start(self, mode, *, bootstrap=False):
        check(mode == "off" and bootstrap, "bootstrap only")
        manager = self.users["manager"]
        env = dict(self.env,
            OPSWEAVE_BIND=f"127.0.0.1:{self.port}", OPSWEAVE_PUBLIC_URL=self.url,
            OPSWEAVE_PLUGIN_KERNEL_URL=f"http://{GATE}:8421", OPSWEAVE_PLUGIN_DB_HOST=GATE,
            OPSWEAVE_PLUGIN_SOURCE_ALLOWED_HOSTS=GATE, OPSWEAVE_WORKLOAD_TOKEN_SECONDS="70",
            OPSWEAVE_CLUSTER_OBSERVATION_MODE="off", OPSWEAVE_DATA_DIR=str(self.root/"data"),
            DATABASE_URL=f"postgres://postgres@{quote(str(self.root), safe='')}/postgres?sslmode=disable&port={self.pg}",
            OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL=manager["email"], OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD=manager["password"],
            OPSWEAVE_WEB_DIST=str(self.args.console_dist), OPSWEAVE_OPS_WEB_DIST=str(self.args.ops_web_dist),
            RUST_LOG="info,sqlx=warn")
        log = self.root/"kernel.log"
        with log.open("xb") as out:
            self.kernel = subprocess.Popen([self.args.kernel], cwd=self.root, env=env, stdout=out,
                                           stderr=subprocess.STDOUT)
        deadline = time.monotonic()+40
        while time.monotonic()<deadline:
            check(self.kernel.poll() is None, "data kernel startup")
            if b"OpsWeave Kernel listening" in log.read_bytes() and self.request("/readyz")[0]==200:
                return
            time.sleep(.2)
        raise RuntimeError("private kernel timeout")

    def setup(self):
        super().setup()
        self.workspaces = []
        for name,actor in [("first","manager"),("second","viewer")]:
            ws = self.api("manager", API+"/business-workspaces", 201, method="POST",
                          data={"key":"p7-"+name,"name":"P7 "+name})["workspaceId"]
            self.member(actor,ws)
            self.workspaces.append(ws)
        self.ws, self.other = self.workspaces
        self.emit("workspaces", primary=self.ws, secondary=self.other)

    def issue(self, expires=None):
        grant = dict(name="data.catalog.v1", major=1, consumerPluginId=IDS[INT],
                     providerPluginId=IDS[CAT], scope=["dataset:read","dataset:write","workspace:"+self.ws])
        if expires:
            grant["expiresAt"] = expires
        result = write(self, GRANTS, grant, status=201)
        check(result["state"]=="ACTIVE" and result["scope"]==grant["scope"], "grant mismatch")
        self.grant_id = result["id"]
        self.emit("grant", grant=self.grant_id, workspace=self.ws, expires=expires)

    def db_proof(self):
        self.stage = "role-isolation"
        for key, (role, schema, table) in ROLES.items():
            _, other_schema, other_table = ROLES[INT if key==CAT else CAT]
            check(self.sql(f"SELECT count(*) FROM pg_stat_activity WHERE usename='{role}' AND client_addr='127.0.0.1'")!="0",
                  "no authenticated connections")
            check(self.sql(f"SELECT NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolbypassrls "
                           f"AND rolpassword LIKE 'SCRAM-SHA-256$%' FROM pg_authid WHERE rolname='{role}'")=="t", "unsafe role")
            check(self.sql(f"BEGIN; SET LOCAL ROLE {role}; SELECT count(*) FROM {schema}.{table}; ROLLBACK;")=="0",
                  "fresh role")
            for stmt in [f"SELECT * FROM {other_schema}.{other_table} LIMIT 0",
                         f"DELETE FROM {other_schema}.{other_table} WHERE FALSE", "SELECT * FROM kernel.users LIMIT 0"]:
                error = self.run("psql","-XqAtw","-v","ON_ERROR_STOP=1",stdin=f"BEGIN; SET LOCAL ROLE {role}; {stmt}; ROLLBACK;",expected=3)
                check("permission denied" in error,"cross-schema access")
            self.run("psql", "-XqAtw", "-h", "127.0.0.1", "-U", role, "-c", "SELECT 1",
                     extra={"PGPASSWORD":"invalid-temporary-password"}, expected=2)
            self.emit("restricted", key=key, scram=True, invalidPasswordRejected=True,
                      foreignRead=False, foreignWrite=False, platformUsers=False)

    def execute(self):
        # The two principals from migrations 0007 and 0010 are unrelated to
        # this experiment. Retire them only in this run's empty local database.
        self.stage = "seed-grants"
        seeds = self.api("manager",GRANTS)
        expected={"00000000-0000-4000-8000-000000000701":"opsweave.kernel.catalog",
                  "00000000-0000-4000-8000-000000001001":"opsweave.pipeline.worker"}
        check(self.sql("SHOW data_directory")==str(self.root/"pg") and
              {g["id"]:g["consumerPluginId"] for g in seeds}==expected and len(seeds)==2 and
              all(g["state"]=="ACTIVE" and g["name"]=="data.catalog.v1" and g["major"]==1 for g in seeds),
              "unexpected baseline grants")
        for grant in expected:
            self.api("manager",GRANTS+"/"+grant,204,method="DELETE")
        check(all(g["state"]=="REVOKED" for g in self.api("manager",GRANTS)),"temporary grant not retired")
        self.emit("isolated-grants",withdrawn=list(expected.values()),status=204,remaining=0)
        self.stage = "database-link"
        self.link.bridge.postgres(self.pg)
        self.link.send(dict(cmd="database"))
        self.link.until("data-ready",12)
        self.enroll(CAT)
        self.deploy(CAT)
        self.issue()
        self.enroll(INT)
        self.deploy(INT)
        self.db_proof()
        self.stage = "dataset"
        self.dataset = write(self, A+"?workspaceId="+self.ws, dict(name="p7-fixture",description="synthetic",
            fields=[dict(name=n,type="string",nullable=False,ordinal=i) for i,n in enumerate(["id","name"])]),status=201)
        self.ds = self.dataset["datasetId"]
        self.item = A+"/"+self.ds
        check(self.api("manager",self.item)["datasetId"]==self.ds,"dataset readback")
        check(not self.api("viewer",A+"?workspaceId="+self.other)["items"],"workspace leak")
        self.api("viewer",self.item,404)
        self.emit("dataset", dataset=self.ds, otherList=0, otherRead=404)
        self.stage = "source"
        self.source = write(self,B+"?workspaceId="+self.ws,dict(name="p7-source",connectorType="http-json",
            endpoint=f"http://{GATE}:8422/synthetic",credential=dict(credentialRef="secret://local/p7",kind="none",maskedHint="local")),status=201)
        self.src = B+"/"+self.source["sourceId"]
        write(self,self.src+"/test",{})
        self.spec_payload=dict(sourceRevision=1,schemaRevision=1,targetDatasetId=self.ds,mappings=[
            dict(sourcePath=n,targetField=n,required=True,errorPolicy="REJECT_RECORD") for n in ["id","name"]])
        self.stage = "spec"
        self.runs = B.removesuffix("sources")+"ingestion-runs"
        if self.args.with_browser:
            spec,result,key = self.browser()
        else:
            spec = write(self,self.src+"/ingestion-specs",self.spec_payload,status=201)["specId"]
            key = "p7-first-0001"
            check(not self.api("manager", self.item+"/records")["items"], "not empty")
            result = write(self,self.path(spec),{},status=202,key=key)
        self.stage = "ingest"
        self.run_path = self.path(spec)
        check(result["status"]=="SUCCEEDED" and result["accepted"]==2, "ingestion")
        # An identical explicit replay is only for the already acknowledged run.
        self.confirm()
        calls = self.data_calls
        check(write(self,self.run_path,{},status=202,key=key)==result, "duplicate")
        alt = dict(self.spec_payload, mappings=[dict(row,castTo="string") for row in self.spec_payload["mappings"]])
        alt_spec = write(self,self.src+"/ingestion-specs",alt,status=201)["specId"]
        check(alt_spec!=spec and write(self,self.path(alt_spec),{},status=409,key=key)["code"]=="IDEMPOTENCY_CONFLICT",
              "idempotency conflict")
        self.confirm()
        check(self.data_calls[1]==calls[1],"catalog replay")
        self.initial = self.snapshot()
        self.emit("ingest",spec=spec,run=result["runId"],receipt=result["receiptId"],
                  replayed=True,secondWrite=False,conflict=409,**self.initial)
        self.permissions()
        self.lifecycle()

    def path(self,spec):
        return B.removesuffix("sources")+"ingestion-specs/"+spec+"/runs"

    def browser(self):
        self.stage = "browser"
        screen = {}
        for row in self.api("manager", API+"/extensions"):
            if row["pluginId"] not in (IDS[CAT], IDS[INT]):
                continue
            key = CAT if row["pluginId"]==IDS[CAT] else INT
            check(row["activationRevision"]==self.records[key]["revision"] and not row["rejections"], "extension")
            route, = [c["path"] for c in row["contributions"] if c["kind"]=="route.page.v1"]
            check(route=="/ext/trusted-team/"+key and row["remoteEntry"]=="frontend/remoteEntry.zeus-v1.js", "asset")
            with zipfile.ZipFile(self.args.dist/(key+"-0.0.1.plugin.zip")) as archive:
                digest = P6["digest"](archive.read(row["remoteEntry"]))[7:]
            screen[key]=dict(asset=row["assetBase"]+"/"+row["remoteEntry"], hash=digest,route="/admin"+route,
                             marker="catalog-page" if key==CAT else "integration-page")
        shots=self.args.shots/(self.link.unit+"-shots")
        shots.mkdir(mode=0o700)
        cfg=dict(screen=screen,origin=self.url,email=self.users["manager"]["email"],
                 password=self.users["manager"]["password"],dataset=self.ds,source=self.source["sourceId"],
                 mappings=self.spec_payload["mappings"],
                 consoleHash=P6["digest"]((self.args.console_dist/"index.html").read_bytes())[7:])
        env=dict(self.env,PLAYWRIGHT_BROWSERS_PATH=os.environ.get("PLAYWRIGHT_BROWSERS_PATH",
            str(Path.home()/"Library/Caches/ms-playwright")))
        p=subprocess.run(["node",HERE.resolve()/"p7-browser.cjs"],input=json.dumps(cfg).encode(),capture_output=True,
                         env=env,cwd=shots,timeout=170)
        if p.returncode:
            try:
                report=json.loads(p.stderr)
                self.emit("browser-failure",stage=report["stage"],type=report["type"],codes=report["codes"],
                          blocked=report["result"]["blocked"])
            except (json.JSONDecodeError,KeyError):
                self.emit("browser-error", hints=[s for s in ["Executable doesn't exist","ENOENT","TimeoutError",
                    "EACCES","ENOENT","Error: Failed to launch"] if s.encode() in p.stderr])
            raise RuntimeError("browser")
        data=json.loads(p.stdout)
        for shot in data["result"]["shots"]:
            check(P6["digest"]((shots/(shot["name"]+".png")).read_bytes())[7:]==shot["sha256"],"screenshot")
        self.browser_ids=data["result"]["after"]
        self.emit("browser",**data["result"],run=data["run"]["runId"],lostRun=data["discarded"]["runId"],
                  lostReceipt=data["discarded"]["receiptId"],readBeforeRetry=True)
        return data["spec"],data["run"],data["runKey"]

    def snapshot(self):
        rows=self.api("manager",self.item+"/records?limit=100")["items"]
        ids=sorted(row["recordId"] for row in rows)
        expected=4 if self.args.with_browser else 2
        check(len(ids)==len(set(ids))==expected and ids==getattr(self,"browser_ids",ids), "record identity")
        check(sorted([(r["id"],r["name"]) for r in rows])==
              sorted([("sample-a","north"),("sample-b","south")]*(expected//2)), "payload drift")
        receipts=sorted(r["receiptId"] for r in self.api("manager",self.runs) if r["status"]=="SUCCEEDED")
        check(len(receipts)==len(set(receipts))==expected//2, "receipts")
        binding=self.sql("""SELECT d.workspace_id,r.record_id,a.receipt_id,a.accepted
            FROM plugin_opsweave_data_catalog.catalog_records r
            JOIN plugin_opsweave_data_catalog.catalog_datasets d USING (dataset_id)
            JOIN plugin_opsweave_data_catalog.catalog_receipts a USING (dataset_id,source_batch_key)
            ORDER BY r.record_id;""")
        verified=[line.split("|") for line in binding.splitlines()]
        check([v[1] for v in verified]==ids and sorted(set(v[2] for v in verified))==receipts and
              all(v[0]==self.ws and v[3]=="2" for v in verified), "database receipt reconciliation")
        check(self.api("manager",B+"?workspaceId="+self.ws)[0]["sourceId"]==self.source["sourceId"], "source")
        self.api("viewer",self.item,404)
        return dict(records=ids,receipts=receipts,workspace=self.ws,
                    payload=P6["digest"](json.dumps(sorted(rows,key=lambda r:r["recordId"]),sort_keys=True).encode()),
                    binding=P6["digest"](binding.encode()))

    def permissions(self):
        self.stage="viewer"
        self.member("viewer",self.ws)
        check(self.api("viewer",self.item+"?workspaceId="+self.ws)["datasetId"]==self.ds,"viewer read")
        write(self,self.run_path+"?workspaceId="+self.ws,{},actor="viewer",status=403)
        self.member("viewer",self.ws,add=False)
        self.api("viewer",self.item+"?workspaceId="+self.ws,403)
        self.stage="dependency"
        denied=write(self,detail(CAT)+"/disable",{},status=409)
        check(denied["code"]=="DEPENDENCY_BLOCKED","dependency")
        self.emit("requests-refused",viewer=403,memberRemoved=403,dependency=409,code=denied["code"])
        self.stage="source-fault"
        def toggle(down):
            self.link.send(dict(cmd="fixture",down=down))
            check(self.link.until("fixture-state",10)["down"] is down,"source")
        toggle(True)
        try:
            error=write(self,self.src+"/test",{},status=422)
            check(error["code"]=="SOURCE_HTTP_ERROR","source error")
            check(self.api("manager",gateway("hello-ops"))["instanceId"]==self.records["hello-ops"]["instanceId"],
                  "unrelated service")
            check(self.snapshot()==self.initial,"fault drift")
        finally:
            toggle(False)
        check(write(self,self.src+"/test",{})["status"]=="OK","source recovery")
        self.emit("temporary-fault",fixture=503,source=422,hello=200,catalog=200,recovered=200)
        self.stage="authorization"
        for action in ["expired","revoked"]:
            if action=="expired":
                until=dt.datetime.now(dt.timezone.utc)+dt.timedelta(seconds=2)
                self.issue(until.isoformat(timespec="milliseconds").replace("+00:00","Z"))
                time.sleep(2.2)
            else:
                self.api("manager",GRANTS+"/"+self.grant_id,204,method="DELETE")
                check(any(g["id"]==self.grant_id and g["state"]=="REVOKED" for g in self.api("manager",GRANTS)), "revocation")
            self.confirm()
            before=self.data_calls[1]
            failed=write(self,self.run_path,{},status=422,key="p7-reject-"+action)
            check(failed["code"]=="CAPABILITY_FORBIDDEN","grant failure")
            self.confirm()
            check(self.data_calls[1]==before and self.snapshot()==self.initial,"grant leak")
            self.emit("authorization",condition=action,status=422,code=failed["code"],catalogPosts=0)
            self.issue()

    def disable(self,key):
        write(self,detail(key)+"/disable",{})
        deadline=time.monotonic()+42
        while True:
            d=self.api("manager",detail(key))
            check(d["state"]=="DISABLED","not disabled")
            if all(i["desiredAction"]=="STOP" and i["state"]=="STOPPED" and not i["containerId"]
                   for dep in d["deployments"] for i in dep["instances"]):
                break
            check(time.monotonic()<deadline,"stop pending")
            time.sleep(.5)
        self.records.pop(key)
        self.confirm()
        before=self.data_calls
        self.api("manager",gateway(key),503,"CAPABILITY_UNAVAILABLE")
        self.confirm()
        check(self.data_calls==before,"stale forwarding")
        self.emit("disabled",key=key,status=503,forwarded=0)

    def lifecycle(self):
        for action in ("resume","reinstall"):
            self.stage=action
            prior=self.records.copy()
            stop=self.disable if action=="resume" else self.uninstall
            stop(INT)
            if action=="resume":
                still_granted=write(self,detail(CAT)+"/disable",{},status=409)
                check(still_granted["code"]=="DEPENDENCY_BLOCKED","active grant must block disable")
                self.emit("grant-block",consumerStopped=True,status=409,code=still_granted["code"])
            self.api("manager",GRANTS+"/"+self.grant_id,204,method="DELETE")
            self.emit("withdraw",grant=self.grant_id,operation=action,status=204)
            stop(CAT)
            for key in [CAT,INT]:
                if key==INT:
                    self.issue()
                self.deploy(key,install=action=="reinstall",reinstall=action=="reinstall")
                check(self.records[key]["generation"]>prior[key]["generation"] and
                      self.records[key]["containerId"]!=prior[key]["containerId"] and
                      self.records[key]["revision"]>prior[key]["revision"],"generation stale")
            view=self.snapshot()
            check(view==self.initial,"retention")
            self.emit("retention",operation=action,**view)
