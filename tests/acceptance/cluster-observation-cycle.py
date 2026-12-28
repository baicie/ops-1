"""Local A1/A2/A3 companion for cluster-observation-faults.py --cycle.
Run after building both web apps and installing the Playwright browser.
All clocked slots are scheduled by the worker. The separate edge cases
explicitly accelerate the next test slot in the disposable database.
"""

import json
import os
from pathlib import Path
import subprocess
import socket
import ssl
import sys
import time
import uuid

HERE = Path(__file__).resolve().parent
UI = HERE.parent / "ui"


def browser(s, require):
    user = s.users["reader"]
    env = {k: os.environ[k] for k in ("PATH", "HOME", "PLAYWRIGHT_BROWSERS_PATH") if k in os.environ}
    env.update(
        TMPDIR=str(s.root),
        OPSWEAVE_URL=s.url,
        OPSWEAVE_TEST_EMAIL=user["email"],
        OPSWEAVE_TEST_PASSWORD=user["password"],
        OPS_CLUSTER_WORKSPACE_ID=s.ws,
        OPS_CLUSTER_ID=s.cluster,
        OPS_CLUSTER_VISUAL_OUT=str(s.root),
        OPS_CLUSTER_PHASE="first-results",
        OPS_CLUSTER_TEMPLATE_RECEIPT=str(s.root / "template-receipt.json"),
        OPS_CLUSTER_CREATE_RECEIPT=str(s.root / "create-receipt.json"),
        OPSWEAVE_CLUSTER_REAL="1",
    )
    result = subprocess.run(
        [UI / "node_modules/.bin/playwright", "test", "--config=cluster-real.config.ts"],
        env=env,
        cwd=UI,
        timeout=200,
        capture_output=True,
    )
    require(result.returncode == 0, "browser run failed")
    # A skipped test must not count as a real session.
    runs = list(s.root.glob("cluster-live-*/evidence.json"))
    require(len(runs) == 1, "missing browser receipt")
    evidence = json.loads(runs[0].read_text())
    require(evidence["phase"] == "first-results", "wrong browser phase")
    return evidence["timing"]


def register(s, require, report):
    # Only the public names and pre-approved references come from the fixture.
    # All four identifying UUIDs and the clock start must come from this run.
    form = s.root / "desired.json"
    receipt = s.run(s.args.opsctl, "cluster", "template", "--file", form)
    (s.root / "template-receipt.json").write_text(receipt)
    issued = json.loads(receipt)
    draft = json.loads(form.read_text())
    s.cluster = str(uuid.UUID(issued["clusterId"]))
    s.detail = s.detail.rsplit("/", 1)[0] + "/" + s.cluster
    require(
        draft["expectedRevision"] == 0 and draft["name"] == "" and len(draft["targets"]) == 3,
        "new three-row template required",
    )
    require([t["targetId"] for t in draft["targets"]] == issued["targetIds"], "template IDs")
    report("template", startedAt=issued["startedAt"], fill="automated-fixture")
    draft["name"] = s.desired["name"]
    for target, approved in zip(draft["targets"], s.desired["targets"], strict=True):
        require(not target["name"] and not target["profileId"] and target["enabled"], "blank row")
        target.update(name=approved["name"], profileId=approved["profileId"])
    s.desired = draft
    created = s.cli(draft)
    require(created["result"] == "CREATED" and created["revision"] == 1, "creation")
    (s.root / "create-receipt.json").write_text(json.dumps(created))
    expected = {
        "workspaceId": s.ws,
        "clusterId": s.cluster,
        "revision": 1,
        "name": draft["name"],
        "targets": draft["targets"],
    }
    require(s.cli() == expected and s.cli(draft)["result"] == "UNCHANGED", "full readback and replay")
    report("registration", created=True, readback=True, replay="UNCHANGED", revision=1)
    return issued["startedAt"]


def run(s, require, report, wait):
    def mode(value):
        (s.root / "mode.new").write_text(value)
        (s.root / "mode.new").replace(s.root / "mode")

    def clocked(seq, status):
        t0 = time.monotonic()
        while time.monotonic() - t0 < 45:
            s.pulse()
            if (
                s.sql(f"SELECT count(*) FROM ops_observe.attempts WHERE seq={seq} AND phase='SETTLED'")
                == "3"
            ):
                break
            time.sleep(2)
        rows = s.sql(f"""SELECT phase,reason,http_status FROM ops_observe.attempts
                       WHERE seq={seq} ORDER BY target_id""").splitlines()
        if [row.split("|")[-1] for row in rows] != [str(status), "200", "204"]:
            report("slot-mismatch", seq=seq, results=rows)
            require(False, "three HTTP results")
        v = s.api("reader", s.detail)
        require(v["cluster"]["state"] == ("HEALTHY" if status == 200 else "UNHEALTHY"), "cluster state")
        require([t["lastHttp"]["httpStatus"] for t in v["targets"]] == [status, 200, 204], "history")
        report(
            "slot",
            seq=seq,
            http=[status, 200, 204],
            state=v["cluster"]["state"],
            waitMs=round(1000 * (time.monotonic() - t0)),
        )

    s.stage = "A1-local"
    require(s.api("reader", s.detail.rsplit("/", 1)[0])["items"] == [], "empty workspace")
    s.pulse()
    t0 = time.monotonic()
    started = register(s, require, report)
    clocked(1, 200)
    timing = browser(s, require)
    closed = time.monotonic()
    require(
        timing["startedAt"] == started
        and 0 <= timing["elapsedMs"] <= 900000
        and [sample["httpStatus"] for sample in timing["samples"]] == [200, 200, 204],
        "first visible HTTP evidence",
    )
    report("browser-exited", fromBeforeTemplateMs=round((closed - t0) * 1000), timing=timing)
    # No browser or browser polling for at least two minutes. The database
    # and the three TLS server counters independently witness each slot.
    s.stage = "A2-local"
    mode("failure")
    clocked(2, 503)
    clocked(3, 503)
    mode("normal")
    clocked(4, 200)
    clocked(5, 200)
    while time.monotonic() - closed < 120 or time.monotonic() - t0 < 129:
        s.pulse()
        time.sleep(1)
    events = s.events()
    hits = [events.count("hit-" + alias) for alias in ("orders", "search", "login")]
    require(hits == [5, 5, 5] and events.count("rpc") == 15, "target counts")
    require(s.sql("SELECT count(*) FROM kernel.telemetry_events") == "0", "unexpected events")
    require(s.sql("SELECT count(*) FROM kernel.incident_evidence") == "0", "unexpected evidence")
    start, end = s.sql("""SELECT min(scheduled_at),max(scheduled_at)+interval '1 millisecond'
        FROM ops_observe.attempts""").split("|")
    raw = s.run(
        "psql",
        "-XqAtw",
        "-v",
        "ON_ERROR_STOP=1",
        "-v",
        "ws=" + s.ws,
        "-v",
        "start=" + start,
        "-v",
        "end=" + end,
        "-f",
        HERE / "cluster-observation-budget.sql",
    )
    diagnostic = json.loads(
        s.run(sys.executable, "-I", "-B", HERE / "cluster-observation-budget.py", "diagnostic", stdin=raw)
    )
    summary = diagnostic["summary"]
    require(summary["expected"] == summary["http"] == 15 and not summary["blocked"], "slot accounting")
    report("without-browser", seconds=round(time.monotonic() - closed, 2), hits=hits, diagnostic=diagnostic)

    # Edge cases use accelerated due times. Never mix their slots with
    # the clocked evidence above or with any resource benchmark.
    s.stage = "A2b-local"
    scenarios = [
        ("redirect", "HTTP_STATUS", 302, "UNHEALTHY"),
        ("body", "HTTP_OK", 200, "HEALTHY"),
        ("headers", "PROTOCOL_ERROR", None, "PARTIAL"),
        ("timeout", "TIMEOUT", None, "PARTIAL"),
        ("tls", "TLS_ERROR", None, "PARTIAL"),
        ("unavailable", "PROBE_UNAVAILABLE", None, "PARTIAL"),
        ("failure", "HTTP_STATUS", 503, "UNHEALTHY"),
    ]
    for seq, (phase, reason, status, state) in enumerate(scenarios, 6):
        s.stage = "A2b-local-" + phase
        s.pulse()
        mode(phase)
        hits = s.events().count("hit-orders")
        s.sql("UPDATE ops_observe.targets SET next_due_at=clock_timestamp()")
        wait(
            lambda: (
                s.sql(f"SELECT count(*) FROM ops_observe.attempts WHERE seq={seq} AND phase='SETTLED'")
                == "3"
            ),
            phase + " settlement",
        )
        view = s.api("reader", s.detail)
        a, b, c = view["targets"]
        if a["reason"] != reason or a["lastAttempt"]["httpStatus"] != status:
            report("edge-mismatch", mode=phase, reason=a["reason"], state=view["cluster"]["state"])
            require(False, phase + " reason")
        require(view["cluster"]["state"] == state, phase + " projection")
        require([t["lastAttempt"]["httpStatus"] for t in (b, c)] == [200, 204], "control services")
        delta = s.events().count("hit-orders") - hits
        require(delta == int(phase not in ("tls", "unavailable")), phase + " extra GET")
        report("edge", mode=phase, reason=reason, status=status, state=state, hits=delta)

    s.stage = "A3-local"
    before = s.api("reader", s.detail)
    previous = [t["lastHttp"] for t in before["targets"]]
    require(previous[0]["httpStatus"] == 503, "prior error")
    arrivals = s.events().count("rpc")
    time.sleep(26)
    gap = s.api("reader", s.detail)
    require(
        [t["lastHttp"] for t in gap["targets"]] == previous
        and gap["cluster"]["state"] == "UNKNOWN"
        and all(t["reason"] == "COLLECTOR_UNAVAILABLE" for t in gap["targets"]),
        "collector gap",
    )
    require(s.events().count("rpc") == arrivals, "outbound during gap")
    # A separate, verified HTTPS GET can still reach A while the scheduled
    # collector is offline. It is outside both the slot and RPC counts.
    host = "orders.example.invalid"
    ctx = ssl.create_default_context(cafile=str(s.root / "cert.pem"))
    with socket.create_connection(("127.0.0.1", s.orders_port), timeout=3) as raw:
        with ctx.wrap_socket(raw, server_hostname=host) as tls:
            tls.sendall(f"GET /health HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n".encode())
            require(tls.makefile("rb").readline(64).startswith(b"HTTP/1.1 503 "), "independent check")
    mode("normal")
    s.gate("after-plugin")
    s.pulse()
    s.live_route()
    waiting = s.api("reader", s.detail)
    # This binding has existed for more than 120 s. The 90 s new-binding
    # grace period cannot start over when only the collector reconnects.
    report(
        "reconnected", state=waiting["cluster"]["state"], reasons=[t["reason"] for t in waiting["targets"]]
    )
    require(
        waiting["cluster"]["state"] == "UNKNOWN"
        and all(t["reason"] == "STALE" for t in waiting["targets"])
        and [t["lastHttp"] for t in waiting["targets"]] == previous,
        "expected stale historical samples",
    )
    s.gate("pass")
    clocked(13, 200)
    recovered = s.api("reader", s.detail)
    require(
        all(
            t["lastHttp"]["observedAt"] > old["observedAt"]
            for t, old in zip(recovered["targets"], previous)
        ),
        "new samples",
    )
    require(s.events().count("rpc") == arrivals + 3, "recovery requests")
    report(
        "restored",
        previousHttp=[503, 200, 204],
        disconnected="UNKNOWN",
        independentHttp=503,
        reconnected="UNKNOWN",
        fresh="HEALTHY",
        recoveryRpc=3,
    )
