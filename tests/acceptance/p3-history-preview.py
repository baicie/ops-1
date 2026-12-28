#!/usr/bin/env python3
"""P8.3 + Z4 in a disposable private database and loopback-only Kernel."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import runpy
import select
import signal
import subprocess
import sys
import uuid

HERE = Path(__file__).resolve().parent
P3 = runpy.run_path(str(HERE / "p3-history-replay.py"))
SESSION = runpy.run_path(str(HERE / "cluster-observation-session.py"))
LOCAL = SESSION["LOCAL"]
digest, report, require = (LOCAL[k] for k in ("digest", "report", "require"))
millis = P3["millis"]


def tree(root, prefix):
    # Same path map and canonical order as verifyPerformanceTrees in the
    # historical Zeus checks. The manifest alone cannot attest served bytes.
    files = {prefix + "index.html": digest(root / "index.html")}
    assets = root / "assets"
    require(assets.is_dir() and not assets.is_symlink(), "assets")
    for entry in assets.iterdir():
        require(entry.is_file() and not entry.is_symlink()
                and re.fullmatch("[a-zA-Z0-9._-]+", entry.name), "asset")
        files[prefix + "assets/" + entry.name] = digest(entry)
    require(len(files) > 1, "missing assets")
    return sha256(P3["canonical"](files).encode()).hexdigest()


def app_trees(args):
    return {"opsTree": tree(args.ops_web_dist, "/app/"), "consoleTree": tree(args.console_dist, "/admin/")}


class HistorySite(SESSION["SessionSite"]):
    def prepare(self):
        self.stage = "verify-p3"
        self.rows, self.source = P3["load"]()
        offline = P3["report"]()
        require(offline["passed"] and all(offline[k] == v for k, v in self.source.items()), "offline replay")
        projected = [{key: step[key] for key in original}
                     for original, step in zip(self.rows, offline["recorded"]["steps"])]
        require(projected == self.rows and len(offline["recorded"]["steps"]) == len(self.rows), "shared samples")
        cases = offline["simulated"]
        report("p5-offline", **self.source, offlineSha256=sha256((P3["canonical"](offline) + "\n").encode()).hexdigest(),
               decisions=[step["actual"] for step in offline["recorded"]["steps"]],
               pending=len(offline["recorded"]["incidents"]), legacyPassed=offline["legacyPassed"],
               simulations=len(cases), steps=sum(len(c["steps"]) for c in cases.values()))
        self.setup()
        self.change("single")
        self.stage = "disabled"
        self.targets = [str(uuid.UUID(t["targetId"])) for t in self.api("manager", self.detail)["targets"]]
        self.history = [f"{self.detail}/targets/{target}/history" for target in self.targets]
        self.api("manager", self.history[0], 404, "OBSERVATION_DISABLED")
        self.env.update(OPSWEAVE_ENVIRONMENT="DEVELOPMENT", OPSWEAVE_CLUSTER_HISTORY_PREVIEW="1")
        self.start("read")
        require(self.sql("SELECT count(*) FROM ops_observe.attempts") == "0", "empty ledger")

    def replay(self):
        self.stage = "shift-p3"
        source = self.rows
        # All clocks use one integer millisecond offset. Never compare clocks
        # from different machines to infer scheduling or processing latency.
        self.shift = int(self.sql("SELECT floor(extract(epoch FROM now()) * 1000)::bigint")) \
            - 60000 - millis(source[-1]["observedAt"])
        values = []
        for row in source:
            clocks = [millis(row[k]) + self.shift for k in P3["CLOCKS"]]
            fields = [row["seq"], *clocks, row["durationMs"], row["code"] or 0]
            require(all(type(x) is int for x in fields), "seed values")
            values.append("(" + ",".join(map(str, fields)) + ")")
        self.sql(f"""WITH samples(seq,slot,claim,deadline,received,occurred,duration,code)
            AS (VALUES {','.join(values)})
            INSERT INTO ops_observe.attempts(workspace_id,target_id,seq,attempt_id,generation,
              route_epoch,route_key,collector_name,scheduled_at,claimed_at,deadline_at,
              phase,observed_at,occurred_at,reason,duration_ms,http_status)
            SELECT '{uuid.UUID(self.ws)}','{self.targets[0]}',seq,gen_random_uuid(),1,1,'p3','Probe',
              to_timestamp(slot/1000.0),to_timestamp(claim/1000.0),to_timestamp(deadline/1000.0),
              'SETTLED',to_timestamp(received/1000.0),to_timestamp(occurred/1000.0),
              CASE code WHEN 503 THEN 'HTTP_STATUS' WHEN 200 THEN 'HTTP_OK' ELSE 'TIMEOUT' END,
              duration,nullif(code,0) FROM samples""")
        self.stage = "read-p3"
        self.observations = []
        for hours in (1, 6, 24):
            path = f"{self.history[0]}?hours={hours}&limit=2"
            first = self.api("manager", path)
            cursor = first["nextCursor"]
            last = self.api("manager", path + "&cursor=" + cursor)
            require(first["asOf"] == last["asOf"] and last["nextCursor"] is None, "snapshot")
            for page in (first, last):
                require(page["targetId"] == self.targets[0] and page["workspaceId"] == self.ws
                        and page["clusterId"] == self.cluster and page["hours"] == hours
                        and millis(page["asOf"]) - millis(page["from"]) == hours * 3600000
                        and len(page["items"]) == 2, "scope")
            items = first["items"] + last["items"]
            observations = [item["observation"] for item in items]
            require(not any(item["olderBoundary"] for item in items), "discontinuous")
            for sample, row in zip(observations, reversed(source)):
                require((sample["httpStatus"], sample["reason"], sample["durationMs"],
                         sample["bindingGeneration"]) == (row["code"], row["reason"], row["durationMs"], 1),
                        "value mismatch")
                for key in ("observedAt", "occurredAt"):
                    require(millis(sample[key]) - self.shift == millis(row[key]), "clock mismatch")
            if not self.observations:
                self.observations = observations
            require(self.observations == observations, "window mismatch")
        report("p3-readback", **self.source, shiftMs=self.shift, liveProbe=False, pageSize=2,
               samples=4, windows=[1, 6, 24], clocksVerified=True)
        self.stage = "access"
        self.api(None, self.history[0], 401, "UNAUTHENTICATED")
        self.api("outsider", self.history[0], 404, "CLUSTER_NOT_FOUND")
        self.api("manager", self.history[0] + "?limit=101", 400, "HISTORY_QUERY_INVALID")
        self.api("manager", self.history[1] + "?hours=24&limit=2&cursor=" + cursor,
                 400, "HISTORY_CURSOR_INVALID")
        report("p3-guard", anonymous=401, nonMember=404, limitExceeded=400, wrongTarget=400)

    def seed_large(self):
        # 2,880 observations. Descending offsets 24/49 are page ends.
        # Offset 72 precedes a missing sequence. No source row is edited.
        ws, target = uuid.UUID(self.ws), self.targets[1]
        where = f"workspace_id='{ws}' AND target_id='{target}'"
        self.sql(f"""BEGIN;
            UPDATE ops_observe.bindings SET valid_from=now()-interval '25 hours',
              valid_to=now()-interval '12 minutes 20 seconds' WHERE {where} AND generation=1;
            INSERT INTO ops_observe.bindings(workspace_id,target_id,generation,profile_id,enabled,valid_from)
              SELECT workspace_id,target_id,2,profile_id,enabled,valid_to
              FROM ops_observe.bindings WHERE {where} AND generation=1;
            UPDATE ops_observe.targets SET binding_generation=2, next_seq=2882 WHERE {where};
            WITH samples AS (SELECT n, date_trunc('milliseconds',now())-interval '5 seconds'
              - n*interval '30 seconds' AS received FROM generate_series(0,2879) n)
            INSERT INTO ops_observe.attempts(workspace_id,target_id,seq,attempt_id,generation,
              route_epoch,route_key,collector_name,scheduled_at,claimed_at,deadline_at,
              phase,observed_at,occurred_at,reason,duration_ms,http_status)
            SELECT '{ws}','{target}',2881-n-(n>=73)::int,gen_random_uuid(),CASE WHEN n<25 THEN 2 ELSE 1 END,
              CASE WHEN n BETWEEN 25 AND 49 THEN 2 ELSE 1 END,'local','Probe',
              received-interval '4 seconds',received-interval '3 seconds',received+interval '3 seconds',
              'SETTLED',received,received-interval '1 millisecond',
              CASE n WHEN 10 THEN 'TIMEOUT' WHEN 11 THEN 'HTTP_STATUS' ELSE 'HTTP_OK' END,
              CASE n WHEN 10 THEN 3000 ELSE 5 END,CASE n WHEN 10 THEN NULL WHEN 11 THEN 503 ELSE 200 END
              FROM samples;
            COMMIT;""")
        data = self.sql(f"""SELECT count(*),extract(epoch from max(observed_at))*1000
                        FROM ops_observe.attempts WHERE {where}""").split("|")
        require(data[0] == "2880", "sample count")
        return int(float(data[1]))

    def browser(self):
        self.stage = "browser"
        default = "Library/Caches/ms-playwright" if sys.platform == "darwin" else ".cache/ms-playwright"
        cache = os.environ.get("PLAYWRIGHT_BROWSERS_PATH", str(Path.home() / default))
        child = subprocess.Popen(
            ["node", HERE / "p3-history-preview.mjs"], cwd=self.root,
            env={**self.env, "PLAYWRIGHT_BROWSERS_PATH": cache}, text=True,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )

        def send(payload):
            child.stdin.write(json.dumps(payload) + "\n")
            child.stdin.flush()

        try:
            send({"url": self.url, "workspace": self.ws, "cluster": self.cluster, "targets": self.targets,
                  "observations": self.observations, "user": self.users["reader"],
                  "html": digest(self.args.ops_web_dist / "index.html")})
            actions = iter(("seed", "revoke", "passed"))
            while True:
                require(select.select([child.stdout], [], [], 90)[0], "browser timeout")
                line = child.stdout.readline(8192)
                require(line and len(line) < 8192, "browser output")
                msg = json.loads(line)
                reply = {"ok": True}
                if "action" in msg:
                    action = msg["action"]
                    require(action == next(actions), "unexpected action")
                    self.stage = action
                    if action == "seed":
                        reply["anchor"] = self.seed_large()
                    elif action == "revoke":
                        self.change("remove-verb")
                        self.api("reader", self.history[1], 403, "APPLICATION_PERMISSION_FORBIDDEN")
                        report("z4-revoked", history=403)
                    elif action == "passed":
                        break
                else:
                    event = msg.pop("event")
                    report(event, **msg)
                    require(event != "browser-failed", "browser failure")
                send(reply)
            require(child.wait(timeout=12) == 0, "driver exit")
        finally:
            child.stdin.close()
            if child.poll() is None:
                try:
                    child.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=5)

    def check_disabled(self):
        self.stage = "disabled"
        del self.env["OPSWEAVE_CLUSTER_HISTORY_PREVIEW"]
        self.start("read")
        self.api("manager", self.history[0], 404, "OBSERVATION_DISABLED")
        detail = self.api("manager", self.detail)
        require(len(detail["targets"]) == 3 and "historyEnabled" not in detail, "old detail")
        require(self.sql("SELECT count(*) FROM ops_observe.attempts") == "2884", "preserved ledger")
        report("history-disabled", oldDetail=True, samplesRetained=2884)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kernel", type=Path, required=True)
    parser.add_argument("--opsctl", type=Path, required=True)
    parser.add_argument("--site", type=Path, required=True, help="parent of ops-web and platform-console")
    args = parser.parse_args()
    args.kernel = args.kernel.resolve(strict=True)
    args.opsctl = args.opsctl.resolve(strict=True)
    args.console_dist = (args.site / "platform-console").resolve(strict=True)
    args.ops_web_dist = (args.site / "ops-web").resolve(strict=True)
    require(os.geteuid() != 0, "unprivileged user required")
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    root = subprocess.check_output(["mktemp", "-d", "/tmp/ow-history.XXXXXXXX"], text=True).strip()
    site = HistorySite(args, Path(root).resolve())
    try:
        inputs = {"kernel": digest(args.kernel), "opsctl": digest(args.opsctl), **app_trees(args)}
        report("history-local", **inputs,
               opsHtml=digest(args.ops_web_dist / "index.html"),
               consoleHtml=digest(args.console_dist / "index.html"), liveProbe=False)
        site.prepare()
        site.replay()
        site.browser()
        site.check_disabled()
        require(inputs == {"kernel": digest(args.kernel), "opsctl": digest(args.opsctl), **app_trees(args)},
                "input drift")
    except Exception as error:
        report("failed", stage=site.stage, error=type(error).__name__)
        return 1
    finally:
        site.close()
        report("cleanup", privateRootGone=not site.root.exists())
    report("passed", scope="P8.3-Z4", renderer="zeus", apiChecks=site.api_checks)
    return 0


if __name__ == "__main__":
    sys.exit(main())
