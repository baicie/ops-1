"""Local V8 harness. zeus-local.py --benchmark, --history-benchmark or --console-benchmark NEW_DIR."""
import copy
import json
import math
import os
from pathlib import Path
from contextlib import suppress
import re
import runpy
import shutil
import signal
import statistics
import subprocess
import time

STATIC = runpy.run_path(str(Path(__file__).with_name("zeus-rollback.py")))
check = STATIC["check"]
MIB = STATIC["MIB"]
NODE = "00000000-0000-4000-8000-0000000000b1"
NAME = "ow-zeus-live-node"
BASE = "/api/v1/apps/opsweave.ops/observability"
CONFIG = dict(rounds=20, nodeRounds=20, warmups=3, windowMs=60000, hiddenMs=12000)
HISTORY_CONFIG = dict(rounds=20, warmups=3, fromHours=1, toHours=6, points=6, resolution="raw")
HISTORY_METRIC = "responseToChartCommitMs"
INITIAL_CONSOLE_CONFIG = dict(rounds=20, warmups=3, compression="gzip", viewport=[1440, 900])
CONSOLE_CONFIG = dict(**INITIAL_CONSOLE_CONFIG, maxP95Ratio=1.10)
CONSOLE_GATES = ("coldStartMs", "jsBytesConsole")


def seed(site):
    # A non-enrollable, inactive fixture, never a live collector. Keep the
    # entire history inside the first hour even on a slow browser run.
    check(site.sql(f"""
        DO $$ BEGIN
          IF current_setting('data_directory') <> '{site.root}/pg'
             OR current_setting('listen_addresses') <> '' OR inet_server_addr() IS NOT NULL
             OR EXISTS(SELECT FROM kernel.nodes)
          THEN RAISE EXCEPTION 'Expected a fresh private database'; END IF;
        END $$;
        BEGIN;
        INSERT INTO kernel.application_grants(application_id,user_id)
          SELECT 'opsweave.ops',id FROM kernel.users WHERE email='manager@example.invalid'
          ON CONFLICT DO NOTHING;
        INSERT INTO kernel.nodes (id,name,control_token_hash,data_token,os,arch,status)
          VALUES ('{NODE}','{NAME}',gen_random_uuid()::text,gen_random_uuid()::text,'linux','test','UNKNOWN');
        INSERT INTO kernel.node_resource_samples
          (node_id,generation,observed_at,sampled_at,cpu_utilization,
           memory_used_bytes,memory_total_bytes,cpu_cores,filesystem_used_bytes,filesystem_total_bytes)
          SELECT '{NODE}',1,t,t,0.25,1048576,2097152,2,1048576,4194304
          FROM generate_series(now()-interval '3 minutes',now()-interval '155 seconds',interval '5 seconds') t;
        COMMIT;
        SELECT count(*) FROM kernel.node_resource_samples;
    """) == "6")


def preflight(site):
    check(site.kernel.poll() is None)
    check(site.sql("""
        SELECT
          (SELECT count(*) FROM kernel.nodes),
          (SELECT count(*) FROM kernel.nodes WHERE data_endpoint IS NULL AND last_seen_at IS NULL),
          (SELECT count(*) FROM kernel.plugin_packages),
          (SELECT count(*) FROM kernel.telemetry_sources),
          (SELECT count(*) FROM kernel.pipeline_jobs),
          (SELECT count(*) FROM kernel.automation_jobs);
    """) == "1|1|0|0|0|0")
    user = site.api("manager", "/api/v1/auth/me")
    check(user["session"]["viaCookie"] and user["user"]["role"] == "admin")
    row = site.api("manager", BASE + "/nodes/" + NODE)
    check(row["name"] == NAME and row["status"] == "UNKNOWN" and row["stale"])
    check(site.api("manager", BASE + "/fleet")["nodes"] == [row])
    history = site.api("manager", BASE + "/nodes/" + NODE + "/history?limit=500&resolution=raw")
    check(len(history) == 6 and all(item["generation"] == 1 for item in history))
    return user["user"]["id"], history


def measure(site, other, root, browsers, bundles, out, report, history=None):
    initial = other is None
    check(set(bundles) == ({"a"} if initial else {"a", "b"}))
    account = site.users["manager"]
    app = "admin" if site.args.console_benchmark else "app"
    env = {k: site.env[k] for k in ("PATH", "HOME", "TMPDIR", "LC_ALL", "TZ", "NO_PROXY")}
    env.update(
        CI="true", PLAYWRIGHT_BROWSERS_PATH=str(browsers.resolve()), OPSWEAVE_ZEUS_OUT=str(out),
        OPSWEAVE_URL=site.url,
        OPSWEAVE_TEST_EMAIL=account["email"], OPSWEAVE_TEST_PASSWORD=account["password"],
        OPSWEAVE_ZEUS_LOCAL_BENCH="1", OPSWEAVE_ZEUS_FIXTURE_USER=account["userId"],
        OPSWEAVE_ZEUS_NODE_ID=NODE, OPSWEAVE_ZEUS_NODE_NAME=NAME,
        OPSWEAVE_ZEUS_ENTRY_A=bundles["a"][app]["module"])
    if initial:
        env["OPSWEAVE_ZEUS_INITIAL_BENCH"] = "1"
    else:
        env.update(OPSWEAVE_BENCH_A_URL=site.url, OPSWEAVE_BENCH_B_URL=other.url,
                   OPSWEAVE_ZEUS_ENTRY_B=bundles["b"][app]["module"])
    config, spec = "playwright.ops-live.config.ts", "ops-zeus-benchmark.spec.ts"
    if site.args.console_benchmark:
        config, spec = "playwright.console-benchmark.config.ts", "console-zeus-benchmark.spec.ts"
        env["OPSWEAVE_ZEUS_CONSOLE_FILES"] = json.dumps({side: bundles[side][app]["files"] for side in bundles})
    elif history is not None:
        config, spec = "playwright.ops-history.config.ts", "ops-zeus-history-benchmark.spec.ts"
        env["OPSWEAVE_ZEUS_HISTORY_TIMES"] = json.dumps([row["observedAt"] for row in history])
    args = ["node", str(root / "node_modules/@playwright/test/cli.js"), "test",
            "--config=" + config, spec, "--workers=1", "--project=chromium"]
    log = site.root / (spec + ".log")
    deadline = time.monotonic() + 600
    with log.open("xb") as stream:
        proc = subprocess.Popen(args, cwd=root / "tests/ui", env=env, stdin=subprocess.DEVNULL,
                                stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            while proc.poll() is None:
                check(site.kernel.poll() is None and (initial or other.kernel.poll() is None))
                check(time.monotonic() < deadline and log.stat().st_size <= 2 * MIB)
                STATIC["budget"](site.root)
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    continue
        finally:
            if proc.poll() is None:
                with suppress(ProcessLookupError):
                    os.killpg(proc.pid, signal.SIGTERM)
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    with suppress(ProcessLookupError):
                        os.killpg(proc.pid, signal.SIGKILL)
                    proc.wait(timeout=5)
    check(log.stat().st_size <= 2 * MIB)
    raw = log.read_text(errors="ignore")
    ok = proc.returncode == 0 and re.findall(r"\b(\d+) passed\b", raw) == ["1"]
    ok = ok and not re.search(r"\b\d+ (?:skipped|failed|flaky|timed out)\b", raw)
    if not ok:
        report("benchmark-failure", causes=sorted(set(re.findall(r"\[bench\.failure\] ([ab]/[0-9]{1,4}/[A-Z0-9_]{3,60})", raw)))[:12],
               lines=sorted(set(re.findall(re.escape(spec) + r":(\d+):", raw))))
    return ok


def version(value):
    check(isinstance(value, str) and re.fullmatch(r"v?\d+\.\d+\.\d+(?:\.\d+)?", value))
    return value


def sanitize(raw, *, initial=False):
    """Build an allowlisted result, independently recomputing the five p95 gates."""
    check(raw["fixture"] == "private-postgresql-offline-node" and raw["config"] == CONFIG)
    check(re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", raw["generatedAt"]))
    check(raw.get("initial", False) is initial)
    sides = ("a",) if initial else ("a", "b")
    for source in (raw["metrics"], raw["coldStartSamples"], raw.get("nodeWarmups", {}), raw["nodeTransferSamples"],
                   raw["windows"]["fleet"], raw["windows"]["node"], raw["hidden"]):
        check(set(source) == set(sides))
    result = dict(config=CONFIG, browser=version(raw["browser"]), node=version(raw["node"]),
                  generatedAt=raw["generatedAt"], metrics={}, windows={}, hidden={})
    check(re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", raw["startedAt"]))
    check(raw["startedAt"] <= raw["generatedAt"])
    result["startedAt"] = raw["startedAt"]
    failures = []
    for side in sides:
        warmups = raw["nodeWarmups"][side]
        check(len(warmups) == CONFIG["warmups"])
        validated = result.setdefault("nodeWarmups", {})[side] = []
        for i, warm in enumerate(warmups, 1):
            check(type(warm["round"]) is int and warm["round"] == i and warm["ok"] is True)
            validated.append(dict(round=i, ok=True))
        metrics = result["metrics"][side] = {}
        for key, fields in (("coldStartSamples", ("coldStartMs", "responseToCommitMs", "jsBytesFleet")),
                            ("nodeTransferSamples", ("coldStartMs", "jsBytesNode"))):
            samples = raw[key][side]
            check(len(samples) == 20)
            rows = result.setdefault(key, {})[side] = []
            for i, sample in enumerate(samples, 1):
                check(type(sample["round"]) is int and sample["round"] == i and sample["ok"] is True)
                row = {"round": i, "ok": True}
                for field in fields:
                    value = sample[field]
                    check(type(value) in (int, float) and math.isfinite(value) and 0 < value <= 64 * MIB)
                    row[field] = value
                if key == "nodeTransferSamples":
                    phases = row["phases"] = {}
                    last = 0
                    for name in ("entryEndMs", "authStartMs", "authEndMs", "requestStartMs", "responseEndMs"):
                        value = sample.get("phases", {}).get(name)
                        check(type(value) in (int, float) and math.isfinite(value) and 0 < value <= row["coldStartMs"])
                        phases[name] = value
                        check(value >= last)
                        last = value
                rows.append(row)
            for field in fields:
                name = "nodeColdStartMs" if key == "nodeTransferSamples" and field == "coldStartMs" else field
                values = sorted(row[field] for row in rows)
                metric = dict(n=len(values), median=statistics.median(values), p95=values[18],
                              min=values[0], max=values[-1])
                check(metric == raw["metrics"][side][name])
                metrics[name] = metric
                if side == "b" and metric["p95"] > 1.10 * result["metrics"]["a"][name]["p95"]:
                    failures.append(name)
        for page, limits in (("fleet", {"fleet": 13}), ("node", {"node": 7, "instances": 7, "audit": 1, "history": 1})):
            counts = result["windows"].setdefault(page, {})[side] = {}
            source = raw["windows"][page][side]
            for key, upper in limits.items():
                count = source[key]
                check(type(count) is int and count >= 1)
                counts[key] = count
                if count > upper:
                    failures.append(key)
            check(sum(counts.values()) == source["totalOps"] and source["otherOps"] == 0)
            # At least one successful refresh must follow the initial read.
            check(counts[page] > 1 and (page != "node" or counts["instances"] > 1))
        hidden = raw["hidden"][side]
        added, resumed = hidden["hiddenNewRequests"], hidden["resumedRequests"]
        check(type(added) is int and added >= 0 and type(resumed) is int and resumed > 0)
        result["hidden"][side] = dict(hiddenNewRequests=added, resumedRequests=resumed)
        if added:
            failures.append("hidden")
    return result, failures


def interleaved(raw, config, page, stages, *, initial):
    """Reject omitted or reordered attempts, preserving every failed round without raw error text."""
    check(raw["fixture"] == "private-postgresql-offline-node" and raw["config"] == config)
    check(raw.get("initial", False) is initial)
    for key in ("startedAt", "generatedAt"):
        check(re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", raw[key]))
    check(raw["startedAt"] <= raw["generatedAt"])
    rows, failures, measured = [], [], []
    result = dict(config=config, browser=version(raw["browser"]), node=version(raw["node"]),
                  startedAt=raw["startedAt"], generatedAt=raw["generatedAt"], page=page,
                  samples=rows, metrics={})
    warmups, rounds = config["warmups"], config["rounds"]
    width = 1 if initial else 2
    check(len(raw["samples"]) == (warmups + rounds) * width)
    for index, sample in enumerate(raw["samples"]):
        warmup = index < warmups * width
        number = index // width + 1 - (0 if warmup else warmups)
        side = "a" if initial else ("ab" if number % 2 else "ba")[index % 2]
        check(sample["side"] == side and sample["warmup"] is warmup and type(sample["round"]) is int
              and sample["round"] == number and type(sample["ok"]) is bool)
        row = dict(side=side, warmup=warmup, round=number, ok=sample["ok"])
        rows.append(row)
        if sample["ok"]:
            measured.append((row, sample))
        else:
            check(sample["stage"] in stages)
            row["stage"] = sample["stage"]
            failures.append("warmup" if warmup else "incomplete")
    return result, failures, measured


def summarize(result, fields, *, initial):
    rounds = result["config"]["rounds"]
    for side in (("a",) if initial else ("a", "b")):
        metrics = result["metrics"][side] = {}
        for field in fields:
            values = sorted(row[field] for row in result["samples"]
                            if row["side"] == side and not row["warmup"] and row["ok"])
            metric = metrics[field] = dict(n=len(values))
            if len(values) == rounds:
                metric.update(median=statistics.median(values), p95=values[math.ceil(rounds * 0.95) - 1],
                              min=values[0], max=values[-1])


def sanitize_history(raw, *, initial=False):
    """Rebuild the gate from unrounded browser timestamps."""
    result, failures, measured = interleaved(raw, HISTORY_CONFIG, "observability/node/history",
        ("CONTEXT", "AUTH", "BASELINE", "SWITCH", "CHART", "VERIFY", "CLOSE"), initial=initial)
    for row, sample in measured:
        previous = 0
        for field in ("clickMs", "requestMs", "responseEndMs", "chartCommitMs"):
            value = sample[field]
            check(type(value) in (int, float) and math.isfinite(value) and previous <= value <= 600000)
            previous = row[field] = value
        duration = row["chartCommitMs"] - row["responseEndMs"]
        check(row["clickMs"] > 0 and duration > 0)
        row[HISTORY_METRIC] = duration
    summarize(result, [HISTORY_METRIC], initial=initial)
    if not initial and not failures:
        a, b = (result["metrics"][side][HISTORY_METRIC]["p95"] for side in ("a", "b"))
        result["p95Ratio"] = b / a
        if b > a * 1.10:
            failures.append(HISTORY_METRIC)
    return result, sorted(set(failures))


def sanitize_console(raw, *, initial=False):
    result, failures, measured = interleaved(raw, INITIAL_CONSOLE_CONFIG if initial else CONSOLE_CONFIG,
        "/admin/overview",
        ("CONTEXT", "AUTH", "NAVIGATION", "OVERVIEW", "SCRIPTS", "TIMING", "CLOSE"), initial=initial)
    for row, sample in measured:
        previous = 0
        for field in ("firstOverviewStartMs", "firstOverviewEndMs", "coldStartMs"):
            value = sample[field]
            check(type(value) in (float, int) and math.isfinite(value) and previous < value <= 600000)
            previous = row[field] = value
        # Both releases share the page read with the shell. The two
        # sub-intervals explain the total without adding separate gates.
        row["firstOverviewWaitMs"] = row["firstOverviewEndMs"] - row["firstOverviewStartMs"]
        row["firstOverviewToReadyMs"] = row["coldStartMs"] - row["firstOverviewEndMs"]
        for field in ("jsBytesConsole", "gzipBodyBytes", "scripts", "overviewReads"):
            value = sample[field]
            check(type(value) is int and 0 < value <= 64 * MIB)
            row[field] = value
        check(row["scripts"] <= 256 and row["gzipBodyBytes"] <= row["jsBytesConsole"])
        check(row["overviewReads"] == 1)
        check(sample["compatibilityRequests"] == 0 and type(sample["compatibilityRequests"]) is int)
        row["compatibilityRequests"] = 0
    summarize(result, (*CONSOLE_GATES, "gzipBodyBytes", "firstOverviewWaitMs", "firstOverviewToReadyMs"),
              initial=initial)
    if not initial and not failures:
        result["p95Ratio"] = {}
        for key in CONSOLE_GATES:
            a, b = (result["metrics"][side][key]["p95"] for side in ("a", "b"))
            result["p95Ratio"][key] = b / a
            if b > a * CONSOLE_CONFIG["maxP95Ratio"]:
                failures.append(key)
    return result, sorted(set(failures))


def changed_apps(bundles):
    """A paired benchmark can include a byte-identical control application.

    Both runtime bundles have already passed pin, file and graph verification.
    At least one application must change. Keep rollback identity and collision
    checks for every changed application, without claiming a rollback rehearsal.
    """
    check(set(bundles) == {"a", "b"} and set(bundles["a"]) == set(bundles["b"]) == {"admin", "app"})
    changed = sorted(app for app in bundles["a"] if bundles["a"][app] != bundles["b"][app])
    check(changed)
    STATIC["require_distinct"]({side: {app: build[app] for app in changed} for side, build in bundles.items()})
    return changed


def run(site, local, browsers):
    root, report, digest = local["ROOT"], local["report"], local["digest"]
    check(site.root.parent == Path("/tmp").resolve() and re.fullmatch(r"ow-zeus-\w{8}", site.root.name))
    check(site.root.stat().st_mode & 0o077 == 0 and shutil.disk_usage(site.root).free >= 768 * MIB)
    check(not site.args.benchmark.exists() and not site.args.benchmark.is_relative_to(root))
    kernel = digest(site.args.kernel)
    lock = digest(root / "pnpm-lock.yaml")
    records = STATIC["releases"](site.args, root, site.root)
    bundles = STATIC["snapshot_records"](site, root, report, records)
    report("benchmark-apps", changed=changed_apps(bundles))
    out = site.root / "measure"
    out.mkdir()
    site.init_db(max_connections=40)
    running = []
    try:
        for build in ("a", "b"):
            # Each process has its own port, mounts, Popen handle and log.
            # Only the original Site owns init_db/close for the shared socket.
            target = site if build == "a" else local["Site"](copy.copy(site.args), site.root)
            running.append(target)
            check(target.url == f"http://127.0.0.1:{target.port}")
            check(build == "a" or target.port != site.port)
            STATIC["verify_files"](site, build, bundles, kernel, digest)
            target.args.console_dist = STATIC["dist"](site, build, "admin")
            target.args.ops_web_dist = STATIC["dist"](site, build, "app")
            target.start("off", bootstrap=build == "a", log_name="kernel.log" if build == "a" else "kernel-b.log")
            if build == "a":
                seed(site)
                site.login("manager")
                expected = preflight(site)
            else:
                # Same session must resolve to the same user and exactly the same rows.
                target.cookies["manager"] = site.cookies["manager"]
                check(preflight(target) == expected)
            report("benchmark-ready", build=build, **STATIC["static_checks"](target, build, bundles, {}))
        report("benchmark-start", kernel=kernel, lock=lock, evidence="private-kernel-synthetic-node")
        history = expected[1] if site.args.history_benchmark else None
        ok = measure(site, running[1], root, browsers, bundles, out, report, history)
        for build, target in zip(("a", "b"), running):
            check(preflight(target) == expected)
            STATIC["verify_files"](site, build, bundles, kernel, digest)
        check(digest(root / "pnpm-lock.yaml") == lock)
    finally:
        try:
            if len(running) == 2:
                running[1].stop()
        finally:
            site.stop()
    check(all(target.kernel.poll() is not None for target in running))
    app, path, validate = "app", out / "ops-zeus-benchmark.json", sanitize
    if site.args.console_benchmark:
        app, path, validate = "admin", out / "console-zeus-benchmark.json", sanitize_console
    elif history is not None:
        path, validate = out / "ops-zeus-history-benchmark.json", sanitize_history
    check(not path.is_symlink() and path.is_file() and path.stat().st_size < MIB)
    result, failures = validate(json.loads(path.read_text()))
    vite = {side: version(bundles[side][app]["vite"]) for side in ("a", "b")}
    release_locks = {side: bundles[side][app]["lock"] for side in ("a", "b")}
    pinned = json.loads((root / "package.json").read_text())["packageManager"]
    result.update(kernel=kernel, lock=lock, fixture="private-kernel-synthetic-node", passed=ok and not failures,
                  lockedVite=vite, releaseLocks=release_locks, pinnedPnpm=version(pinned.removeprefix("pnpm@")),
                  trees={side: bundles[side][app]["tree"] for side in ("a", "b")}, failedGates=failures)
    site.args.benchmark.mkdir(mode=0o700)
    with (site.args.benchmark / path.name).open("x") as export:
        json.dump(result, export, indent=2, allow_nan=False)
    if site.args.console_benchmark:
        report("console-benchmark-measured", metrics=result["metrics"], failedGates=failures)
        check(result["passed"])
        report("passed", scope="local console V8 overview cold start and gzip JS, synthetic offline node")
        return
    if history is not None:
        report("history-benchmark-measured", metrics=result["metrics"], failedGates=failures)
        check(result["passed"])
        report("passed", scope="local Ops V8 history 1h to 6h responseEnd to chart commit, synthetic offline node")
        return
    report("benchmark-measured", metrics=result["metrics"], windows=result["windows"],
           hidden=result["hidden"], failedGates=failures)
    check(result["passed"])
    report("passed", scope="local Ops V8 metrics, synthetic offline node, simulated visibility")
