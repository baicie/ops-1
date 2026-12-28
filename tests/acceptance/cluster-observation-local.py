#!/usr/bin/env python3
r"""Real Ops sessions over loopback. Requires Python 3.10+, PG tools, Kernel with
business-ops and opsctl. Both binaries must already be built. No Docker, existing
database, published user accounts or network targets are required or accepted.

From the checkout, run:
  python3 tests/acceptance/cluster-observation-local.py \
      --kernel target/debug/opsweave-kernel --opsctl target/debug/opsctl

For A5 add --lost-response. A one-use loopback relay drops the complete PUT
response and the real CLI must reconcile against Kernel, including conflicts.

To exercise a built UI add --ops-web-dist apps/ops-web/dist
--console-dist apps/platform-console/dist --serve-seconds 1800. Only this mode
creates a private temporary access.json with base URL and disposable logins.
Use a fresh browser context (cookies are shared between ports). Do not publish
that file or the runtime directory. Stop with Ctrl-C or create STOP in that
directory. Resources are removed on exit. stdout is a sanitized JSONL report.

The single offline node has no data endpoint, plugin, route or sample. UNKNOWN
is required. This checks real configuration and permissions, not a live probe.
"""

import argparse
import datetime as dt
import hashlib
import http.client
import json
import os
from pathlib import Path
import runpy
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import time
from urllib.parse import quote
import uuid

ROOT = Path(__file__).resolve().parents[2]
API = "/api/v1"
WORKSPACES = API + "/business-workspaces"
OPS = API + "/apps/opsweave.ops/workspaces"
START = time.monotonic()
ROLES = {
    "manager": "admin",
    "reader": "operator",
    "viewer": "viewer",
    "outsider": "viewer",
    "platform": "admin",
    "no-grant": "viewer",
    "empty": "viewer",
    "downgraded": "admin",
}


def report(event, **data):
    now = dt.datetime.now(dt.timezone.utc).isoformat(timespec="milliseconds")
    print(
        json.dumps(
            {
                "at": now.replace("+00:00", "Z"),
                "elapsedMs": int((time.monotonic() - START) * 1000),
                "event": event,
                **data,
            }
        ),
        flush=True,
    )


class Failure(Exception):
    pass


def require(condition, name):
    if not condition:
        raise Failure(name)


def new_id():
    return str(uuid.uuid4())


def digest(path):
    value = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            value.update(block)
    return value.hexdigest()


class Site:
    def __init__(self, args, root):
        self.args = args
        self.root = root
        self.kernel = None
        self.api_checks = 0
        self.cli_checks = 0
        self.cookies = {}
        self.users = {
            role: {"email": role + "@example.invalid", "password": secrets.token_urlsafe(24)}
            for role in ROLES
        }
        # Neither libpq nor dotenvy may fall back to ambient credentials.
        (root / ".env").touch()
        self.env = {
            "HOME": str(root),
            "TMPDIR": str(root),
            "PATH": os.environ["PATH"],
            "PGHOST": str(root),
            "PGUSER": "postgres",
            "PGDATABASE": "postgres",
            "PGPORT": "5432",
            "PGPASSFILE": str(root / "unused"),
            "PGCONNECT_TIMEOUT": "5",
            "PGCLIENTENCODING": "UTF8",
            "LC_ALL": "C",
            "TZ": "UTC",
            "TOKIO_WORKER_THREADS": "2",
            "NO_PROXY": "*",
        }
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        self.url = f"http://127.0.0.1:{self.port}"

    def run(self, *cmd, extra=None, expected=0, stdin=None):
        result = subprocess.run(
            cmd,
            cwd=self.root,
            env={**self.env, **(extra or {})},
            input=stdin,
            text=True,
            capture_output=True,
            timeout=60,
        )
        require(
            result.returncode == expected,
            f"{Path(cmd[0]).name} exit {result.returncode}, expected {expected}",
        )
        return result.stderr.strip() if expected else result.stdout.strip()

    def sql(self, query):
        return self.run("psql", "-XqAtw", "-v", "ON_ERROR_STOP=1", stdin=query)

    def init_db(self, *, max_connections=24):
        # V8 alone needs two SQLx pools (16 each) on the same private socket.
        require(max_connections in (24, 40), "unexpected test connection budget")
        self.run(
            "initdb",
            "-D",
            "pg",
            "-U",
            self.env["PGUSER"],
            "--auth-local=trust",
            "--auth-host=reject",
            "--no-locale",
            "--encoding=UTF8",
        )
        self.run(
            "pg_ctl",
            "-D",
            "pg",
            "-l",
            "pg.log",
            "-w",
            "-o",
            f"-c listen_addresses='' -k {self.root} -c max_connections={max_connections}",
            "start",
        )
        require(
            self.sql("SELECT inet_server_addr() IS NULL AND current_setting('listen_addresses')='';")
            == "t",
            "PostgreSQL must use only the private Unix socket",
        )
        report(
            "database-ready", transport="private-unix-socket", version=self.sql("SHOW server_version_num;")
        )

    def stop(self):
        if self.kernel and self.kernel.poll() is None:
            self.kernel.terminate()
            try:
                self.kernel.wait(timeout=15)
            except subprocess.TimeoutExpired:
                self.kernel.kill()
                self.kernel.wait(timeout=5)
                raise Failure("Kernel graceful shutdown timed out")

    def close(self):
        try:
            self.stop()
        finally:
            if (self.root / "pg/postmaster.pid").exists():
                self.run("pg_ctl", "-D", "pg", "-m", "fast", "-w", "stop")
            self.run(
                "bash",
                ROOT / "scripts/ci/workspace-safety.sh",
                "check-remove",
                self.root,
                "--owned",
                self.root,
                extra={"WORKSPACE_ROOT": str(self.root.parent)},
            )
            shutil.rmtree(self.root)

    def start(self, mode, *, bootstrap=False, invalid=False, log_name="kernel.log"):
        require(log_name in ("kernel.log", "kernel-b.log"), "unexpected test log name")
        self.stop()
        env = {
            **self.env,
            "OPSWEAVE_BIND": f"127.0.0.1:{self.port}",
            "OPSWEAVE_PUBLIC_URL": self.url,
            "OPSWEAVE_PLUGIN_KERNEL_URL": self.url,
            "OPSWEAVE_CLUSTER_OBSERVATION_MODE": mode,
            "DATABASE_URL": f"postgres://postgres@{quote(str(self.root), safe='')}/postgres?sslmode=disable",
            "OPSWEAVE_DATA_DIR": str(self.root / "data"),
            "RUST_LOG": "info,sqlx=warn",
        }
        if bootstrap:
            manager = self.users["manager"]
            env.update(
                OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL=manager["email"],
                OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD=manager["password"],
            )
        if mode == "collect":
            env["OPSWEAVE_HTTP_PROBE_POLICY_FILE"] = str(
                self.root / ("absent" if invalid else "policy.json")
            )
        if self.args.console_dist:
            env["OPSWEAVE_WEB_DIST"] = str(self.args.console_dist)
        if self.args.ops_web_dist:
            env["OPSWEAVE_OPS_WEB_DIST"] = str(self.args.ops_web_dist)
        report("starting", mode=mode, invalidPolicy=invalid)
        log = self.root / log_name
        with log.open("wb") as output:
            self.kernel = subprocess.Popen(
                [self.args.kernel], cwd=self.root, env=env, stdout=output, stderr=subprocess.STDOUT
            )
        deadline = time.monotonic() + 75
        while time.monotonic() < deadline:
            if self.kernel.poll() is not None:
                # Never include arbitrary error text or environment values.
                hints = [
                    "connect to PostgreSQL",
                    "run kernel migrations",
                    "bind 127.0.0.1",
                    "bootstrap admin",
                    "panic",
                    "permission denied",
                ]
                log_text = log.read_text(errors="ignore")
                hint = next((x for x in hints if x in log_text), "startup")
                raise Failure("Kernel exited during " + hint)
            # Don't probe the selected ephemeral port until our own process bound it.
            if b"OpsWeave Kernel listening" in log.read_bytes():
                try:
                    status, _, _ = self.request("/readyz", timeout=1)
                    if status == 200:
                        report("ready", mode=mode)
                        return
                except (OSError, http.client.HTTPException):
                    pass
            time.sleep(0.2)
        raise Failure("Kernel did not become ready")

    def request(self, path, *, actor=None, method="GET", data=None, csrf=True, timeout=15, bearer=None):
        require(self.kernel.poll() is None, "Kernel is not running")
        headers = {}
        if bearer:
            headers["Authorization"] = "Bearer " + bearer
        if actor:
            cookie, token = self.cookies[actor]
            headers["Cookie"] = cookie
            if csrf:
                headers["X-CSRF-Token"] = token
        body = None
        if data is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(data).encode()
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            conn.request(method, path, body=body, headers=headers)
            response = conn.getresponse()
            payload = response.read(1048577)
            require(len(payload) <= 1048576, "response exceeds limit")
            return response.status, response.headers, payload
        finally:
            conn.close()

    def api(self, actor, path, status=200, code=None, **options):
        result, headers, raw = self.request(path, actor=actor, **options)
        if path.startswith(OPS):
            require(headers.get("cache-control") == "private, no-store", "cluster caching policy")
        require(
            result == status,
            f"{actor} {options.get('method', 'GET')} {path}: HTTP {result}, expected {status}",
        )
        body = json.loads(raw) if raw else None
        if code:
            require(body.get("code") == code, f"expected {code}")
        if path.startswith(OPS) and result >= 400:
            self.no_business_data(body)
        self.api_checks += 1
        return body

    def login(self, actor):
        user = self.users[actor]
        credentials = {"email": user["email"], "password": user["password"]}
        status, headers, raw = self.request(API + "/auth/login", method="POST", data=credentials)
        require(status == 200, actor + " login failed")
        cookie = headers.get("set-cookie", "").split(";")[0]
        require(cookie.startswith("opsweave_session=") and len(cookie) > 20, "session cookie")
        self.cookies[actor] = (cookie, json.loads(raw)["csrfToken"])
        me = self.api(actor, API + "/auth/me")
        require(me["user"]["email"] == user["email"] and me["session"]["viaCookie"], actor + " identity")
        require(me["user"]["role"] == ROLES[actor], actor + " role")
        user["userId"] = me["user"]["id"]

    def member(self, actor, ws, add=True):
        uid = self.users[actor]["userId"]
        path = f"{WORKSPACES}/{ws}/members"
        if add:
            self.api("manager", path, 201, method="POST", data={"userId": uid})
        else:
            self.api("manager", path + "/" + uid, 204, method="DELETE")

    def grant(self, actor, ws, *, revoke=None):
        op = new_id()
        verb = "grant-manage" if ROLES[actor] == "admin" else "grant-read"
        cmd = [
            ROOT / "scripts/ops-cluster-grant.sh",
            "revoke" if revoke else verb,
            "--workspace",
            ws,
            "--user",
            self.users[actor]["userId"],
            "--approval",
            "LOCAL-1",
            "--operation",
            op,
        ]
        cmd += ["--grant-operation", revoke] if revoke else ["--allow-new-grant"]
        preview = json.loads(self.run(*cmd))
        require(
            preview["status"] == "PREVIEW" and preview["memberWorkspaces"] == [ws], "grant scope preview"
        )
        receipt = json.loads(self.run(*cmd, "--apply", preview["confirmation"]))
        require(receipt["status"] == "CONFIRMED", "grant confirmation")
        apps = self.api(actor, API + "/applications")["applications"]
        permissions = [app["permissions"] for app in apps if app["applicationId"] == "opsweave.ops"]
        expected = ["clusters.read", "clusters.manage"] if verb == "grant-manage" else ["clusters.read"]
        after = ([] if preview["removesEntry"] else [[]]) if revoke else [expected]
        require(permissions == after, "same-session application permissions")
        report("access", actor=actor, action="revoke" if revoke else verb)
        return op

    def cli(self, desired=None, *, exit_code=0):
        cmd = [
            self.args.opsctl,
            "cluster",
            "apply" if desired else "get-config",
            "--workspace",
            self.ws,
            "--cluster",
            self.cluster,
        ]
        if desired:
            path = self.root / "desired.json"
            path.write_text(json.dumps(desired))
            cmd.extend(["--file", path])
        out = self.run(*cmd, expected=exit_code, extra={"OPSWEAVE_URL": self.url})
        self.cli_checks += 1
        return out if exit_code else json.loads(out)

    def seed(self):
        self.start("off", bootstrap=True)
        self.login("manager")
        for role in ROLES:
            if role == "manager":
                continue
            self.api(
                "manager",
                API + "/users",
                method="POST",
                data={**self.users[role], "displayName": role, "role": ROLES[role]},
            )
            self.login(role)
        manager = self.users["manager"]
        self.run(
            self.args.opsctl,
            "--url",
            self.url,
            "login",
            extra={
                "OPSWEAVE_LOGIN_EMAIL": manager["email"],
                "OPSWEAVE_LOGIN_PASSWORD": manager["password"],
            },
        )
        report("login", cookieSessions=len(self.cookies), cliSessions=1)
        self.ws, self.other = [
            self.api("manager", WORKSPACES, 201, method="POST", data={"key": key, "name": name})[
                "workspaceId"
            ]
            for key, name in [("pilot", "Pilot"), ("other", "Other")]
        ]
        for actor in self.users:
            if actor != "platform":
                self.member(actor, self.other if actor == "outsider" else self.ws)
            memberships = [w["workspaceId"] for w in self.api(actor, WORKSPACES) if w["member"]]
            expected = [] if actor == "platform" else [self.other if actor == "outsider" else self.ws]
            require(memberships == expected, actor + " workspace membership")
        # Historical empty entries are a valid upgrade state. The deployment
        # tool intentionally does not create these or remove them on revoke.
        for actor in ("reader", "empty"):
            uid = uuid.UUID(self.users[actor]["userId"])
            self.sql(
                f"INSERT INTO kernel.application_grants(application_id,user_id) VALUES ('opsweave.ops','{uid}');"
            )
        self.seed_policy()

    def seed_policy(self):
        fixtures = json.loads((ROOT / "contracts/examples/cluster-observation-v1.json").read_text())[
            "valid"
        ]
        self.cluster = fixtures["Configuration"]["clusterId"]
        self.desired = fixtures["ApplyCluster"]
        policy = fixtures["Policy"]
        policy["workspaceId"] = self.ws
        # Policy validation rejects TEST-NET. These inert profile values have
        # no route. No Node process, plugin, heartbeat or data endpoint exists.
        for profile in policy["profiles"]:
            profile["destination"]["ipv4"] = "10.80.0.3"
        policy_file = self.root / "policy.json"
        policy_file.write_text(json.dumps(policy))
        policy_file.chmod(0o400)
        node = uuid.UUID(policy["collectors"][0]["nodeId"])
        self.node_token = secrets.token_hex(32)
        self.sql(f"""INSERT INTO kernel.nodes(id,name,control_token_hash,data_token,os,arch,status)
                   VALUES ('{node}','offline',gen_random_uuid()::text,'{self.node_token}',
                           'linux','test','UNKNOWN');""")
        require(
            self.sql("SELECT count(*) FROM kernel.nodes WHERE data_endpoint IS NOT NULL;") == "0",
            "fixture must have no endpoint",
        )

    def no_business_data(self, body):
        forbidden = [
            self.ws,
            self.other,
            self.cluster,
            "profileId",
            "destination",
            "10.80.0.3",
            self.desired["name"],
            "Pilot services",
            self.node_token,
        ]
        for target in self.desired["targets"]:
            forbidden.extend((target["targetId"], target["profileId"], target["name"]))
        text = json.dumps(body, ensure_ascii=False)
        require(not any(value in text for value in forbidden), "business details in error or audit")

    def check_access(self, actor, label, read, manage, **options):
        """Exercise each endpoint independently with the same live session."""

        def status(code):
            return {None: 200, "UNAUTHENTICATED": 401, "CLUSTER_NOT_FOUND": 404}.get(code, 403)

        base = f"{OPS}/{self.ws}/clusters"
        detail = f"{base}/{self.cluster}"
        listing = self.api(actor, base, status(read), read, **options)
        view = self.api(actor, detail, status(read), read, **options)
        config = self.api(actor, detail + "/configuration", status(manage), manage, **options)
        put = self.api(actor, detail, status(manage), manage, method="PUT", data=self.desired, **options)
        if read is None:
            require(listing["items"] == [view["cluster"]] and len(view["targets"]) == 3, label + " list")
            text = json.dumps([listing, view])
            hidden = ("profileId", "destination", "nodeId", "ticket", "error", "://", "10.80.0.3")
            require(not any(key in text for key in hidden), label + " private field in public view")
        if manage is None:
            require(
                config["targets"] == self.desired["targets"] and put["result"] == "UNCHANGED",
                label + " configuration readback",
            )
        report(
            "A4-http",
            case=label,
            list=status(read),
            detail=status(read),
            configuration=status(manage),
            put=status(manage),
            readCode=read,
            manageCode=manage,
        )

    def matrix(self):
        denied = "APPLICATION_FORBIDDEN"
        no_verb = "APPLICATION_PERMISSION_FORBIDDEN"
        missing = "CLUSTER_NOT_FOUND"
        unauth = "UNAUTHENTICATED"
        self.check_access(None, "anonymous", unauth, unauth)
        self.check_access(None, "offline-node-data-token", unauth, unauth, bearer=self.node_token)
        self.check_access("manager", "M", None, None)
        self.check_access("reader", "R", None, "FORBIDDEN")
        self.grant("viewer", self.ws)
        self.check_access("viewer", "V", None, "FORBIDDEN")
        self.check_access("no-grant", "N", denied, denied)
        self.check_access("empty", "E", no_verb, no_verb)
        self.check_access("outsider", "X", missing, "FORBIDDEN")
        self.api("outsider", f"{OPS}/{self.other}/clusters/{self.cluster}", 404, missing)
        self.check_access("platform", "P-no-grant", denied, denied)
        # The tool requires membership before a grant, so take away that
        # membership immediately afterwards. Both verbs must be insufficient.
        self.member("platform", self.other)
        self.grant("platform", self.other)
        self.member("platform", self.other, add=False)
        require(not any(w["member"] for w in self.api("platform", WORKSPACES)), "P must have no membership")
        self.check_access("platform", "P-no-membership", missing, missing)
        self.grant("downgraded", self.ws)
        uid = self.users["downgraded"]["userId"]
        self.api("manager", f"{API}/users/{uid}", method="PATCH", data={"role": "viewer"})
        require(self.api("downgraded", API + "/auth/me")["user"]["role"] == "viewer", "role change")
        permissions = self.api("downgraded", API + "/applications")["applications"]
        require(
            any(
                app["applicationId"] == "opsweave.ops" and "clusters.manage" in app["permissions"]
                for app in permissions
            ),
            "role downgrade must still carry manage",
        )
        self.check_access("downgraded", "viewer-with-manage", None, "FORBIDDEN")

    def revoke_reader(self, read):
        actor = "reader"
        uid = uuid.UUID(self.users[actor]["userId"])
        self.member(actor, self.ws, add=False)
        self.check_access(actor, "R-member-removed", "CLUSTER_NOT_FOUND", "FORBIDDEN")
        self.member(actor, self.ws)
        self.check_access(actor, "R-member-restored", None, "FORBIDDEN")
        self.grant(actor, self.ws, revoke=read)
        code = "APPLICATION_PERMISSION_FORBIDDEN"
        self.check_access(actor, "R-verb-removed", code, code)
        # Only the original empty fixture is left. Simulate its platform-side
        # removal without teaching the grant tool to delete a prior grant.
        removed = self.sql(f"""DELETE FROM kernel.application_grants WHERE user_id='{uid}'
            AND application_id='opsweave.ops' AND permissions='{{}}' RETURNING user_id;""")
        require(removed == str(uid), "expected one legacy empty grant")
        code = "APPLICATION_FORBIDDEN"
        self.check_access(actor, "R-entry-removed", code, code)
        self.grant(actor, self.ws)
        self.check_access(actor, "R-entry-restored", None, "FORBIDDEN")
        unauth = "UNAUTHENTICATED"
        path = f"{API}/users/{uid}"
        self.api("manager", path, method="PATCH", data={"disabled": True})
        self.check_access(actor, "R-disabled", unauth, unauth)
        self.api("manager", path, method="PATCH", data={"disabled": False})
        self.api(actor, API + "/auth/me", 401, unauth)
        self.login(actor)
        self.check_access(actor, "R-fresh-login", None, "FORBIDDEN")
        self.sql(f"UPDATE kernel.sessions SET expires_at=now()-interval '1 second' WHERE user_id='{uid}';")
        self.check_access(actor, "R-expired", unauth, unauth)
        self.login(actor)

    def audit_privacy(self):
        # Scope the privacy check to cluster events. Workspace administration
        # events legitimately contain the identifier of the managed workspace.
        audit = API + "/audit?limit=200"
        events = self.api("platform", audit)["events"]
        rows = [e for e in events if e["eventType"].startswith("OPS_CLUSTER_")]
        self.no_business_data(rows)
        require(sum(e["eventType"] == "OPS_CLUSTER_APPLIED" for e in rows) == 3, "admin audit visibility")
        require(sum(e["eventType"] == "OPS_CLUSTER_ACCESS" for e in rows) == 10, "grant audit visibility")
        for row in rows:
            if row["eventType"] == "OPS_CLUSTER_APPLIED":
                require(set(row["details"]) == {"revision", "targets"}, "configuration audit shape")
            if row["eventType"] == "OPS_CLUSTER_REFUSED":
                require(set(row["details"]) == {"code"}, "denial audit shape")
        for role in ("reader", "viewer"):
            require(not self.api(role, audit + "&subjectType=OPS_CONFIGURATION")["events"], "audit scope")
        report("A4-audit", clusterEvents=len(rows), adminChecked=True, nonAdminHidden=True)

    def test(self):
        self.init_db()
        self.seed()
        base = f"{OPS}/{self.ws}/clusters"
        detail = f"{base}/{self.cluster}"
        config = f"{detail}/configuration"
        manager, reader, outsider = "manager", "reader", "outsider"
        self.api(None, base, 401, "UNAUTHENTICATED")
        self.api(manager, base, 403, "APPLICATION_FORBIDDEN")
        manage = self.grant(manager, self.ws)
        read = self.grant(reader, self.ws)
        self.grant(outsider, self.other)
        self.api(reader, base, 404, "OBSERVATION_DISABLED")
        require(self.sql("SELECT to_regnamespace('ops_observe') IS NULL;") == "t", "off mode migrated")
        self.start("read")
        require(self.api(reader, base)["items"] == [], "empty cluster list")
        self.api(manager, detail, 409, "OBSERVATION_READ_ONLY", method="PUT", data=self.desired)
        report("off-read", unauthenticated=401, noGrant=403, disabled=404, readOnly=409)
        self.start("collect")
        require(
            self.api(outsider, f"{OPS}/{self.other}/clusters")["items"] == [],
            "outsider must have independent access to the other workspace",
        )
        self.api(manager, detail, 403, "CSRF_FAILED", method="PUT", data=self.desired, csrf=False)
        self.api(reader, detail, 403, "FORBIDDEN", method="PUT", data=self.desired)
        self.api(reader, config, 403, "FORBIDDEN")
        for result in ("CREATED", "UNCHANGED"):
            receipt = self.cli(self.desired)
            require(receipt["result"] == result and receipt["revision"] == 1, result)
            report("apply", result=result, revision=1)
        initial = self.cli()
        require(
            initial == self.api(manager, config) and initial["targets"] == self.desired["targets"],
            "complete readback",
        )
        for role, path in [
            (manager, detail.replace(self.ws, self.other)),
            (outsider, base),
            (outsider, detail),
        ]:
            self.api(role, path, 404, "CLUSTER_NOT_FOUND")
        self.api(
            manager,
            detail.replace(self.ws, self.other),
            404,
            "CLUSTER_NOT_FOUND",
            method="PUT",
            data=self.desired,
        )
        report("boundaries", csrf=403, readerWrite=403, readerConfig=403, crossWorkspace=404)
        self.matrix()
        stale = {**self.desired, "name": "Stale"}
        conflict = self.cli(stale, exit_code=4)
        require("REVISION_CONFLICT" in conflict and "revision=1" in conflict, "conflict readback")
        missing = {**self.desired, "expectedRevision": 1, "targets": self.desired["targets"][:2]}
        require("TARGET_OMITTED" in self.cli(missing, exit_code=4), "omitted target")
        unapproved = {
            **self.desired,
            "expectedRevision": 1,
            "targets": [dict(t) for t in self.desired["targets"]],
        }
        unapproved["targets"][1]["profileId"] = new_id()
        require("PROFILE_NOT_APPROVED" in self.cli(unapproved, exit_code=3), "unapproved profile")
        # A separate cookie write must also produce a precise HTTP rejection.
        unapproved["targets"][1]["profileId"] = new_id()
        self.api(manager, detail, 422, "PROFILE_NOT_APPROVED", method="PUT", data=unapproved)
        require(initial == self.cli(), "conflicts must keep the complete previous configuration")
        update = {**self.desired, "name": "Pilot services", "expectedRevision": 1}
        update["targets"] = [dict(t) for t in self.desired["targets"]]
        update["targets"][0]["enabled"] = False
        require(self.cli(update)["revision"] == 2, "rename and disable")
        view = self.api(reader, detail)
        require(
            view["cluster"]["counts"]["disabled"] == 1 and view["targets"][0]["state"] == "DISABLED",
            "disabled projection",
        )
        restored = {**self.desired, "expectedRevision": 2}
        require(self.cli(restored)["revision"] == 3, "restore")
        require(self.cli() == {**initial, "revision": 3}, "restored full set")
        report("revisions", conflict=409, omitted=409, unapproved=422, disabled=2, restored=3)
        self.revoke_reader(read)
        self.grant(manager, self.ws, revoke=manage)
        require("APPLICATION_FORBIDDEN" in self.cli(exit_code=3), "CLI revoked")
        self.api(manager, detail, 403, "APPLICATION_FORBIDDEN", method="PUT", data=self.desired)
        self.grant(manager, self.ws)
        require(self.cli()["revision"] == 3, "CLI restored")
        report(
            "same-session-revocation",
            membership=404,
            verb=403,
            entry=403,
            disabled=401,
            managerCli=3,
            recovered=True,
        )
        self.audit_privacy()
        self.start("collect", invalid=True)
        self.api(reader, detail, 503, "OBSERVATION_UNAVAILABLE")
        self.start("read")
        require(
            all(t["reason"] == "COLLECTION_PAUSED" for t in self.api(reader, detail)["targets"]),
            "read mode must pause",
        )
        self.start("collect")
        view = self.api(reader, detail)
        require(self.cli() == {**initial, "revision": 3}, "restart readback")
        require(
            view["cluster"]["state"] == "UNKNOWN"
            and len(view["targets"]) == 3
            and all(
                t["reason"] == "COLLECTOR_UNAVAILABLE"
                and t["lastAttempt"] is None
                and t["lastHttp"] is None
                for t in view["targets"]
            ),
            "offline state without invented samples",
        )
        require(
            not any(k in json.dumps(view) for k in ("profileId", "nodeId", "destination", "ticket")),
            "public detail leaks configuration",
        )
        require(self.sql("SELECT count(*) FROM ops_observe.attempts;") == "0", "no probe attempts")
        require(
            self.sql(
                "SELECT count(*) FROM kernel.audit_events WHERE event_type='OPS_CLUSTER_APPLIED' AND result='CONFIRMED';"
            )
            == "3",
            "exactly three changes in audit",
        )
        require(
            self.sql("SELECT count(*) FROM kernel.audit_events WHERE event_type='OPS_CLUSTER_ACCESS';")
            == "10",
            "all ten grant changes audited",
        )
        refused = self.sql("""SELECT count(*) FROM kernel.audit_events WHERE event_type='OPS_CLUSTER_REFUSED'
                           AND result='REJECTED' AND details->>'code' IN
                           ('REVISION_CONFLICT','TARGET_OMITTED','PROFILE_NOT_APPROVED');""")
        require(refused == "4", "no missing or retried configuration refusals")
        report(
            "restart",
            invalidPolicy=503,
            read="COLLECTION_PAUSED",
            recovered="UNKNOWN",
            offlineTargets=3,
            attempts=0,
            configurationChanges=3,
            accessChanges=10,
        )
        if self.args.ops_web_dist:
            code, _, html = self.request("/app")
            require(
                code == 200 and html == (self.args.ops_web_dist / "index.html").read_bytes(),
                "Ops Web shell",
            )
            report("ops-web-shell", status=200)

    def serve(self):
        access = self.root / "access.json"
        access.write_text(
            json.dumps(
                {
                    "origin": self.url,
                    "workspaceId": self.ws,
                    "otherWorkspaceId": self.other,
                    "clusterId": self.cluster,
                    "accounts": self.users,
                }
            )
        )
        report("serving", origin=self.url, privateAccessFile=str(access), seconds=self.args.serve_seconds)
        deadline = time.monotonic() + self.args.serve_seconds
        while time.monotonic() < deadline and not (self.root / "STOP").exists():
            require(self.kernel.poll() is None, "Kernel exited while serving")
            time.sleep(0.5)


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--kernel", type=Path, required=True)
    parser.add_argument("--opsctl", type=Path, required=True)
    parser.add_argument("--ops-web-dist", type=Path)
    parser.add_argument("--console-dist", type=Path)
    parser.add_argument("--serve-seconds", type=int, default=0)
    parser.add_argument("--lost-response", action="store_true", help="Run the isolated A5 loss scenarios")
    args = parser.parse_args()
    for field, path in vars(args).items():
        if isinstance(path, Path):
            path = path.resolve(strict=True)
            if field.endswith("_dist"):
                require((path / "index.html").is_file(), f"{field} must contain index.html")
            else:
                require(path.is_file() and os.access(path, os.X_OK), f"{field} must be executable")
            setattr(args, field, path)
    require(0 <= args.serve_seconds <= 7200, "serve-seconds must be between 0 and 7200")
    require(not (args.lost_response and args.serve_seconds), "A5 runs without a persistent site")
    for tool in ("initdb", "pg_ctl", "psql", "mktemp", "bash"):
        require(shutil.which(tool), f"{tool} is required")
    os.umask(0o077)
    tmp = subprocess.check_output(["mktemp", "-d", "/tmp/ops-local.XXXXXXXX"], text=True).strip()
    site = Site(args, Path(tmp).resolve())
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        report("binaries", kernelSha256=digest(args.kernel), opsctlSha256=digest(args.opsctl))
        if args.lost_response:
            scenario = Path(__file__).with_name("cluster-observation-lost-response.py")
            runpy.run_path(str(scenario))["exercise"](site, require, report)
        else:
            site.test()
        report(
            "passed",
            scope="local-lost-response" if args.lost_response else "local-session-and-configuration",
            liveProbe=False,
            apiChecks=site.api_checks,
            cliChecks=site.cli_checks,
        )
        if args.serve_seconds:
            site.serve()
    finally:
        site.close()
        report("cleanup")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
    except Exception as error:
        report("failed", reason=str(error) if isinstance(error, Failure) else type(error).__name__)
        sys.exit(1)
