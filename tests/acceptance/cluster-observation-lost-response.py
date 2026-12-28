"""A5 helper for cluster-observation-local.py --lost-response.

Each CLI signs into a new one-use origin. The relay has exactly three routes
and a fixed upstream, both loopback. It never synthesizes a receipt or a GET.
Errors and evidence exclude credentials, headers, bodies and endpoint details.
"""

from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler
import json
import socket
from socketserver import TCPServer
import subprocess
from threading import Barrier, Thread


def ledger(site):
    # One independent connection and snapshot. The relay checks visibility
    # before closing the client socket, then the caller checks again on exit.
    return json.loads(
        site.sql("""
        SELECT json_build_object(
          'clusters', (SELECT count(*) FROM ops_observe.clusters),
          'configuration', (SELECT json_build_object(
            'workspaceId', workspace_id, 'clusterId', cluster_id, 'revision', revision, 'name', name,
            'targets', (SELECT json_agg(json_build_object(
              'targetId', target_id, 'profileId', profile_id, 'name', name, 'enabled', enabled)
              ORDER BY target_id) FROM ops_observe.targets)) FROM ops_observe.clusters),
          'bindings', (SELECT count(*) FROM ops_observe.bindings),
          'applied', (SELECT json_agg((details->>'revision')::int ORDER BY (details->>'revision')::int)
             FROM kernel.audit_events WHERE event_type='OPS_CLUSTER_APPLIED' AND result='CONFIRMED'),
          'conflicts', (SELECT count(*) FROM kernel.audit_events WHERE event_type='OPS_CLUSTER_REFUSED'
                          AND result='REJECTED' AND details->>'code'='REVISION_CONFLICT'),
          'attempts', (SELECT count(*) FROM ops_observe.attempts));
    """)
    )


def upstream(site, method, path, headers, body):
    # Never follow redirects, accept a client-supplied origin or consult proxies.
    conn = HTTPConnection("127.0.0.1", site.port, timeout=4)
    try:
        conn.request(method, path, body=body, headers=headers)
        response = conn.getresponse()
        return response.status, response.headers, response.read(32769)
    finally:
        conn.close()


def exercise(site, require, report):
    site.init_db()
    site.start("off", bootstrap=True)
    site.login("manager")
    workspace = site.api(
        "manager",
        "/api/v1/business-workspaces",
        201,
        method="POST",
        data={"key": "lost-reply", "name": "Reconciliation"},
    )
    site.ws = workspace["workspaceId"]
    site.member("manager", site.ws)
    site.grant("manager", site.ws)
    site.seed_policy()
    site.start("collect")

    detail = f"/api/v1/apps/opsweave.ops/workspaces/{site.ws}/clusters/{site.cluster}"
    sequence = [("POST", "/api/v1/auth/login"), ("PUT", detail), ("GET", detail + "/configuration")]

    def expected(desired, revision):
        return {
            "workspaceId": site.ws,
            "clusterId": site.cluster,
            "revision": revision,
            "name": desired["name"],
            "targets": desired["targets"],
        }

    def trial(name, desired, revision, conflicts, *, previous=None, contender=None):
        home = site.root / name
        home.mkdir(mode=0o700)
        file = home / "desired.json"
        document = json.dumps(desired)
        file.write_text(document)
        seen = []
        failures = []
        status = None
        competing_status = None
        before_close = None
        readback = None

        class Relay(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def setup(self):
                self.request.settimeout(5)
                super().setup()

            def handle_one_request(self):
                # Protect session material even if the handler encounters an
                # unexpected transport failure. Preserve failures for the caller.
                try:
                    super().handle_one_request()
                except Exception as error:
                    failures.append(error)
                    self.close_connection = True

            def relay(self):
                nonlocal status, competing_status, before_close, readback
                self.close_connection = True
                seen.append((self.command, self.path))
                require(seen == sequence[: len(seen)], "unexpected request or CLI retransmission")
                require(self.headers.get("Host") == host, "unexpected relay origin")
                require("Transfer-Encoding" not in self.headers, "unexpected transfer encoding")
                size = int(self.headers.get("Content-Length", 0))
                require(0 <= size <= 32768, "request size")
                body = self.rfile.read(size)
                require(len(body) == size, "truncated CLI request")
                headers = {
                    key: self.headers[key]
                    for key in ("Authorization", "X-CSRF-Token", "Content-Type")
                    if key in self.headers
                }
                if self.command != "POST":
                    require(
                        headers.get("Authorization", "").startswith("Bearer ")
                        and headers.get("X-CSRF-Token"),
                        "missing CLI session",
                    )
                require(site.kernel.poll() is None, "Kernel unavailable")
                if self.command == "PUT":
                    require(json.loads(body) == desired, "CLI changed desired content")
                    if name == "before-forward":
                        winner = previous
                    else:
                        if contender:
                            # Release an independent authenticated Cookie write
                            # alongside the CLI Bearer write at the same revision.
                            gate = Barrier(2, timeout=3)

                            def compete():
                                gate.wait()
                                return site.request(detail, actor="manager", method="PUT", data=contender)

                            with ThreadPoolExecutor(max_workers=1) as pool:
                                rival = pool.submit(compete)
                                gate.wait()
                                status, _, raw = upstream(site, "PUT", detail, headers, body)
                                competing_status, _, other = rival.result()
                            require(
                                sorted([status, competing_status]) == [200, 409], "expected one CAS winner"
                            )
                            winner = desired if status == 200 else contender
                            conflict = other if status == 200 else raw
                            require(
                                json.loads(conflict)["code"] == "REVISION_CONFLICT", "CAS conflict code"
                            )
                        elif name == "stale":
                            status, _, raw = upstream(site, "PUT", detail, headers, body)
                            require(
                                status == 409 and json.loads(raw)["code"] == "REVISION_CONFLICT",
                                "stale write not refused",
                            )
                            winner = previous
                        else:
                            status, _, raw = upstream(site, "PUT", detail, headers, body)
                            require(status == (201 if revision == 1 else 200), "unexpected write status")
                            winner = desired
                        if status in (200, 201):
                            require(json.loads(raw)["revision"] == revision, "unexpected receipt revision")
                    before_close = ledger(site)
                    require(
                        before_close
                        == {
                            "clusters": 1,
                            "configuration": expected(winner, revision),
                            "bindings": 3,
                            "applied": list(range(1, revision + 1)),
                            "conflicts": conflicts,
                            "attempts": 0,
                        },
                        "committed revision, bindings or audit delta incorrect",
                    )
                    # The complete upstream response has already been consumed.
                    # Do not send even a status line or a header to the CLI.
                    self.connection.shutdown(socket.SHUT_WR)
                    return
                code, response_headers, raw = upstream(site, self.command, self.path, headers, body)
                require(code == 200 and len(raw) <= 32768, "login or readback failed")
                if self.command == "GET":
                    readback = json.loads(raw)
                    require(readback == before_close["configuration"], "GET not equal to committed state")
                self.send_response_only(code)
                self.send_header("Content-Type", "application/json")
                if self.command == "POST":
                    self.send_header("Set-Cookie", response_headers["Set-Cookie"])
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            do_POST = do_PUT = do_GET = relay

        with TCPServer(("127.0.0.1", 0), Relay) as server:
            host = f"127.0.0.1:{server.server_address[1]}"
            env = {"HOME": str(home), "OPSWEAVE_URL": "http://" + host}
            runner = Thread(target=server.serve_forever, args=(0.02,), daemon=True)
            runner.start()
            try:
                manager = site.users["manager"]
                site.run(
                    site.args.opsctl,
                    "login",
                    extra={
                        **env,
                        "OPSWEAVE_LOGIN_EMAIL": manager["email"],
                        "OPSWEAVE_LOGIN_PASSWORD": manager["password"],
                    },
                )
                result = subprocess.run(
                    [
                        site.args.opsctl,
                        "cluster",
                        "apply",
                        "--workspace",
                        site.ws,
                        "--cluster",
                        site.cluster,
                        "--file",
                        file,
                    ],
                    cwd=home,
                    env={**site.env, **env},
                    capture_output=True,
                    timeout=20,
                )
            finally:
                server.shutdown()
                runner.join(timeout=2)
        if failures:
            raise failures[0]
        require(seen == sequence and not runner.is_alive(), "expected one login, PUT and verification GET")
        require(ledger(site) == before_close, "second write or changed audit after lost reply")
        require(file.read_text() == document, "input file changed")
        confirmed = status in (201, 200)
        if confirmed:
            require(
                result.returncode == 0
                and json.loads(result.stdout)
                == {
                    "confirmedBy": "CONFIGURATION_READBACK",
                    "revision": revision,
                    "workspaceId": site.ws,
                    "clusterId": site.cluster,
                },
                "missing readback confirmation or invented receipt",
            )
        else:
            require(
                result.returncode == 5 and not result.stdout and b"WRITE_UNCONFIRMED" in result.stderr,
                "uncommitted write reported as successful",
            )
        site.cli_checks += 1
        report(
            "A5-loss",
            case=name,
            cliPuts=1,
            cliGets=1,
            upstreamStatus=status,
            contenderStatus=competing_status,
            exitCode=result.returncode,
            revision=revision,
            committedAuditRows=len(before_close["applied"]),
            rejectedWrites=conflicts,
            verifiedBeforeClose=True,
            unchangedAfterGet=True,
            bindings=3,
        )
        return readback

    trial("create", site.desired, 1, 0)
    rename = {**site.desired, "expectedRevision": 1, "name": "Renamed"}
    trial("rename", rename, 2, 0)
    # Same IDs, name, count and revision. A single differing flag must prevent
    # a false success, even when the rest looks identical.
    absent = {**rename, "expectedRevision": 2, "targets": [dict(t) for t in rename["targets"]]}
    absent["targets"][1]["enabled"] = False
    trial("before-forward", absent, 2, 0, previous=rename)
    left = {**rename, "expectedRevision": 2, "name": "First"}
    right = {**left, "name": "Second"}
    current = trial("race", left, 3, 1, contender=right)
    trial("stale", {**left, "name": "Stale"}, 3, 2, previous=current)
