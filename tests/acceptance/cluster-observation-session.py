#!/usr/bin/env python3
"""A4: real local browser sessions against an isolated kernel and socket-only PG.

Build both web apps and install the existing tests/ui Playwright dependency and
Chromium. Run with --kernel PATH --opsctl PATH. No existing server, credentials,
browser profile or database is accepted. Retain stdout as redacted JSON lines.
"""

import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import runpy
import select
import signal
import subprocess
import sys
import uuid

HERE = Path(__file__).resolve().parent
LOCAL = runpy.run_path(str(HERE / "cluster-observation-local.py"))
Site, report, require = (LOCAL[k] for k in ("Site", "report", "require"))


class SessionSite(Site):
    stage = "setup"

    def setup(self):
        self.init_db()
        self.seed()
        self.grant("manager", self.ws)
        self.read = self.grant("reader", self.ws)
        self.grant("outsider", self.other)
        # No runnable collector, plugin or data endpoint. Turn collection off
        # before the browser starts. All three verdicts must remain unknown.
        self.start("collect")
        require(self.cli(self.desired)["result"] == "CREATED", "create")
        self.start("read")
        self.member("reader", self.other)
        self.detail = f"{LOCAL['OPS']}/{self.ws}/clusters/{self.cluster}"
        self.uid = uuid.UUID(self.users["reader"]["userId"])
        self.actor_path = f"{LOCAL['API']}/users/{self.uid}"
        require(len(self.api("reader", self.detail)["targets"]) == 3, "seed detail")

    def replay(self):
        """Project the four P0–P2 outcomes into the local read-only preview."""
        self.stage = "history-seed"
        source = LOCAL["ROOT"] / "docs/design/ops-web-zeus/p012-acceptance.json"
        rows = json.loads(source.read_text())["service"]["settled"]
        require([(r["seq"], r["code"], r["reason"]) for r in rows] == [
            (1, 200, "HTTP_OK"), (2, 503, "HTTP_STATUS"), (3, None, "TIMEOUT"), (4, 200, "HTTP_OK"),
        ], "source trace")
        target = uuid.UUID(self.api("reader", self.detail)["targets"][0]["targetId"])
        self.replay_target = str(target)
        self.history_path = f"{self.detail}/targets/{target}/history"
        self.api("reader", self.history_path, 404, "OBSERVATION_DISABLED")
        self.env.update(OPSWEAVE_ENVIRONMENT="DEVELOPMENT", OPSWEAVE_CLUSTER_HISTORY_PREVIEW="1")
        self.start("read")
        require(not self.api("reader", self.history_path)["items"], "isolated ledger")
        # Only integers reach VALUES. Shift both clocks by the same amount.
        anchor = datetime.fromisoformat(rows[-1]["observedAt"].replace("Z", "+00:00"))

        def age(value):
            delta = anchor - datetime.fromisoformat(value.replace("Z", "+00:00"))
            return 60000 + round(delta.total_seconds() * 1000)

        values = []
        for i, row in enumerate(rows, 1):
            values.append(f"({i},{age(row['observedAt'])},{age(row['occurredAt'])},"
                          f"{int(row['durationMs'])},{int(row['code'] or 0)})")
        self.sql(f"""WITH samples(seq,received,occurred,duration,code) AS (VALUES {','.join(values)}),
            slots AS (SELECT *,now()-interval '1 second'*(60+30*(4-seq)+4) AS slot FROM samples)
            INSERT INTO ops_observe.attempts(workspace_id,target_id,seq,attempt_id,generation,
              route_epoch,route_key,collector_name,scheduled_at,claimed_at,deadline_at,
              phase,observed_at,occurred_at,reason,duration_ms,http_status)
            SELECT '{uuid.UUID(self.ws)}','{target}',seq,gen_random_uuid(),1,1,'replay','Probe',
              slot,slot,slot+interval '6 seconds','SETTLED',now()-received*interval '1 millisecond',
              now()-occurred*interval '1 millisecond',
              CASE code WHEN 503 THEN 'HTTP_STATUS' WHEN 200 THEN 'HTTP_OK' ELSE 'TIMEOUT' END,
              duration,nullif(code,0) FROM slots;""")
        self.replayed = []
        for hours in [1, 6, 24]:
            path = f"{self.history_path}?hours={hours}&limit=2"
            first = self.api("reader", path)
            last = self.api("reader", path + "&cursor=" + first["nextCursor"])
            require(first["asOf"] == last["asOf"] and last["nextCursor"] is None, "stable pages")
            items = first["items"] + last["items"]
            observations = [item["observation"] for item in items]
            require(len(items) == 4 and not any(i["olderBoundary"] for i in items), "sequence")
            keys = ("httpStatus", "reason", "durationMs")
            require([[o[k] for k in keys] for o in observations] == [
                [r["code"], r["reason"], r["durationMs"]] for r in reversed(rows)
            ], "replay mismatch")
            if not self.replayed:
                self.replayed = observations
            require(observations == self.replayed, "window mismatch")
        report("history-replay", source=LOCAL["digest"](source), shifted=True, liveProbe=False,
               windows=[1, 6, 24], pageSize=2, samples=4)

    def end_replay(self):
        self.stage = "history-off"
        del self.env["OPSWEAVE_CLUSTER_HISTORY_PREVIEW"]
        self.start("read")
        self.api("reader", self.history_path, 404, "OBSERVATION_DISABLED")
        detail = self.api("reader", self.detail)
        require(len(detail["targets"]) == 3 and "historyEnabled" not in detail, "legacy detail")
        require(self.sql("SELECT count(*) FROM ops_observe.attempts;") == "4", "preserved ledger")
        report("history-disabled", originalDetail=True, samplesRetained=4)

    def change(self, action):
        if action == "single":
            self.member("reader", self.other, add=False)
        elif action == "remove-member":
            self.member("reader", self.ws, add=False)
        elif action == "restore-member":
            self.member("reader", self.ws)
        elif action == "remove-verb":
            self.grant("reader", self.ws, revoke=self.read)
        elif action == "remove-entry":
            # Only remove the seeded empty entry after its verb was revoked.
            removed = self.sql(f"""DELETE FROM kernel.application_grants WHERE user_id='{self.uid}'
                AND application_id='opsweave.ops' AND permissions='{{}}' RETURNING user_id;""")
            require(removed == str(self.uid), "legacy empty grant")
        elif action == "restore-entry":
            self.grant("reader", self.ws)
        elif action in ("disable", "enable"):
            self.api("manager", self.actor_path, method="PATCH", data={"disabled": action == "disable"})
        elif action == "expire":
            self.sql(f"UPDATE kernel.sessions SET expires_at=now()-interval '1 second' WHERE user_id='{self.uid}';")
        elif action == "verify":
            self.login("reader")
            config = self.api("manager", self.detail + "/configuration")
            require(config["revision"] == 1 and config["targets"] == self.desired["targets"], "unchanged config")
            report("configuration-readback", unchanged=True, targets=3)
            audit = LOCAL["API"] + "/audit?limit=200"
            events = self.api("platform", audit)["events"]
            rows = [row for row in events if row["eventType"].startswith("OPS_CLUSTER_")]
            self.no_business_data(rows)
            applied = sum(row["eventType"] == "OPS_CLUSTER_APPLIED" for row in rows)
            access = sum(row["eventType"] == "OPS_CLUSTER_ACCESS" for row in rows)
            require(applied == 1 and access == 5, "audit counts")
            for actor in ("reader", "viewer"):
                entries = self.api(actor, audit + "&subjectType=OPS_CONFIGURATION")["events"]
                require(not entries, "operator audit isolation")
            report("audit", configurationEvents=applied, grantEvents=access, nonAdminHidden=True)
        else:
            raise LOCAL["Failure"]("unknown driver step")

    def browser(self):
        env = dict(self.env)
        # Preserve only the browser binary location, not the user's profile.
        default = "Library/Caches/ms-playwright" if sys.platform == "darwin" else ".cache/ms-playwright"
        env["PLAYWRIGHT_BROWSERS_PATH"] = os.environ.get("PLAYWRIGHT_BROWSERS_PATH", str(Path.home() / default))
        self.stage = "launch"
        child = subprocess.Popen(
            ["node", HERE / "cluster-observation-session.mjs"],
            cwd=self.root, env=env, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )

        def send(payload):
            child.stdin.write(json.dumps(payload) + "\n")
            child.stdin.flush()

        try:
            send({
                "url": self.url, "workspace": self.ws, "other": self.other, "cluster": self.cluster,
                "historyShots": str(self.args.history_shots) if self.args.history_shots else None,
                "replayTarget": getattr(self, "replay_target", None),
                "history": getattr(self, "replayed", []),
                "html": LOCAL["digest"](self.args.ops_web_dist / "index.html"),
                "users": {key: self.users[key] for key in ("reader", "outsider")},
            })
            while True:
                require(select.select([child.stdout], [], [], 65)[0], "driver timeout")
                line = child.stdout.readline()
                require(line and len(line) < 1024, "missing browser event")
                msg = json.loads(line)
                if set(msg) == {"action"}:
                    self.stage = msg["action"]
                    self.change(self.stage)
                elif "event" in msg:
                    event = msg.pop("event")
                    report(event, **msg)
                    if event == "browser-passed":
                        child.stdin.close()
                        break
                    require(event != "browser-failed", "browser failure")
                send({"ok": True})
            require(child.wait(timeout=12) == 0, "driver exit")
        finally:
            child.stdin.close()
            if child.poll() is None:
                try:
                    child.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=5)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kernel", type=Path, required=True)
    parser.add_argument("--opsctl", type=Path, required=True)
    parser.add_argument("--history-replay", action="store_true",
                        help="shift the four recorded observations into the isolated preview")
    parser.add_argument("--history-shots", type=Path,
                        help="new private directory outside the repository for four isolated history cards")
    args = parser.parse_args()
    if args.history_shots:
        if not args.history_replay:
            parser.error("history cards require isolated replay")
        dest = args.history_shots
        parent = dest.parent.resolve(strict=True)
        if (not dest.name or dest.name in {".", ".."} or parent.is_relative_to(LOCAL["ROOT"])
                or parent.stat().st_uid != os.getuid() or parent.stat().st_mode & 0o077):
            parser.error("provide a private parent directory outside the repository")
        args.history_shots = parent / dest.name
        args.history_shots.mkdir(mode=0o700)
    args.kernel = args.kernel.resolve(strict=True)
    args.opsctl = args.opsctl.resolve(strict=True)
    args.console_dist = LOCAL["ROOT"] / "apps/platform-console" / "dist"
    args.ops_web_dist = LOCAL["ROOT"] / "apps/ops-web" / "dist"
    require(os.geteuid() != 0, "run without root privileges")
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    root = subprocess.check_output(["mktemp", "-d", "/tmp/ow-session.XXXXXXXX"], text=True).strip()
    site = SessionSite(args, Path(root).resolve())
    try:
        digest = LOCAL["digest"]
        report("local-session", kernel=digest(args.kernel), opsctl=digest(args.opsctl),
               opsHtml=digest(args.ops_web_dist / "index.html"),
               consoleHtml=digest(args.console_dist / "index.html"), liveProbe=False)
        site.setup()
        if args.history_replay:
            site.replay()
        site.browser()
        if args.history_replay:
            site.end_replay()
        report("passed", scope="A4-local-browser", renderer="zeus", apiChecks=site.api_checks)
    except Exception as error:
        report("failed", stage=site.stage, error=type(error).__name__)
        return 1
    finally:
        site.close()
        report("cleanup")
    return 0


if __name__ == "__main__":
    sys.exit(main())
