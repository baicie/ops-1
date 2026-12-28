#!/usr/bin/env python3
"""Recompute public P8.3/Z4 evidence, optionally from both private receipts."""
from datetime import datetime, timezone
from hashlib import sha256
import json
import math
from pathlib import Path
import re
import runpy
import sys

HERE = Path(__file__).resolve().parent
P3 = runpy.run_path(str(HERE / "p3-history-replay.py"))
MODEL = P3["MODEL"]
require, millis, canonical = (P3[k] for k in ("require", "millis", "canonical"))
read, decode = (MODEL[k] for k in ("read_bytes", "decode"))
PUBLIC = P3["SOURCE"].with_name("p678-history-acceptance.json")
PIN = "41571b0e2ee4d96fdc9c212b0dd5851297dbaac6f8caa776c78beada83eee8aa"
SIGNED_SET = "db4215921116f21f894a0a1a440f3d970c61274ac39baa3022d22ecbb2ef188b"
PREVIOUS = "332869b48a35fccf992ec0ef61c57c1995b1fa8bbaf918a264b80e96a23fc748"
C7_PIN = "97cd64a1018a4bf2e09594d43e9ed61c9cf67ffbf471da9d54ab8cbbb31607ef"
C6_PIN = "c16765ec6b39905694abb0d59f1f539dbde413ad60e9fd047c8c2ac98a2ea663"
BUNDLE = "f5946ff0b65d718d8d43c0eac7edf4872bffde4eba5f9ad2b870cde903e50df6"
SCRIPTS = ("p3-history-replay.py", "p3-history-preview.py", "p3-history-preview.mjs",
           "cluster-observation-session.py", "cluster-observation-local.py", "http-incident-replay.py",
           "zeus-baseline-plugin-ui.py", "zeus-baseline-plugin-ui.cjs", "zeus-baseline-plugins-runtime.py",
           "zeus-signed-plugins.py", "zeus-rollback.py")
WINDOWS = [1, 6, 24]


def digest(data):
    return sha256(data).hexdigest()


def utc(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def projection(offset):
    rows, provenance = P3["load"]()
    result = P3["report"]()
    require(type(offset) is int and result["passed"] and result["legacyPassed"])
    require(result["recorded"]["incidents"] == [])
    entries = []
    for row, step in zip(rows, result["recorded"]["steps"]):
        require(row == {k: step[k] for k in row})
        entries.append({"id": f"P3-S{row['seq']:02d}", **row, "decision": step["actual"],
                        "shifted": {k: utc(millis(row[k]) + offset) for k in P3["CLOCKS"]}})
    raw = (canonical(result) + "\n").encode()
    return {"id": "P8.3-C9", **provenance, "shiftMs": offset, "attempts": entries,
            "windows": WINDOWS, "pageSize": 2, "offlineSha256": digest(raw), "pending": 0,
            "legacyPassed": True, "fixturesSha256": result["fixturesSha256"],
            "simulations": len(result["simulated"]),
            "steps": sum(len(case["steps"]) for case in result["simulated"].values())}


def stats(windows, limits):
    require(len(windows) == 3)
    summaries = []
    for hours, window in zip(WINDOWS, windows):
        pages = math.ceil(hours * 120 / 25)
        expected = {"hours": hours, "samples": hours * 120, "pages": pages, "pageSize": 25,
                    "boundaries": ["BINDING_CHANGED", "ROUTE_CHANGED", "GAP"], "timeouts": 1}
        require(all(window[k] == value for k, value in expected.items()))
        first, switch = window["firstMs"], window["switchMs"]
        require((first is None) == (hours != 1) and (switch is None) == (hours == 1))
        more, reads = window["nextMs"], window["requestMs"]
        require(len(more) == pages - 1 and len(reads) == pages)
        require(all(type(t) in (int, float) and 0 < t < 12000 for t in [first or switch, *more, *reads]))
        require(max(reads) <= 2000)
        summaries.append({"hours": hours, "samples": hours * 120, "pages": pages, "firstMs": first,
                          "switchMs": switch, "nextP95Ms": sorted(more)[math.ceil(len(more) * .95) - 1],
                          "maxRequestMs": max(reads)})
    require(limits["maxRequestMs"] == max(v["maxRequestMs"] for v in summaries))
    require(0 < limits["browserPeak61s"] < 60 and limits["readCount"] >= limits["historyReads"] == 155)
    require(limits["delayedStatus"] == 200 and limits["resurfaced"] is False)
    return summaries


def derive(history, offline):
    events = [decode(line) for line in history.splitlines()]
    require(30 <= len(events) <= 128 and events[0]["event"] == "history-local" and events[-1]["event"] == "passed")
    times = [millis(r["at"]) for r in events]
    elapsed = [r["elapsedMs"] for r in events]
    require(times == sorted(times) and elapsed == sorted(elapsed) and 0 < elapsed[-1] <= 600000)
    require(not any("fail" in row["event"] for row in events))

    def all_of(event):
        return [{k: v for k, v in row.items() if k not in ("at", "elapsedMs", "event")}
                for row in events if row["event"] == event]

    def one(event):
        result, = all_of(event)
        return result

    local = one("history-local")
    require(local.pop("liveProbe") is False)
    require(set(local) == {"opsHtml", "consoleHtml", "opsTree", "consoleTree", "kernel", "opsctl"})
    require(all(re.fullmatch("[a-f0-9]{64}", v) for v in local.values()))
    db, browser = one("database-ready"), one("browser-login")
    require(db["transport"] == "private-unix-socket" and browser["renderer"] == "zeus")
    require([r["mode"] for r in all_of("ready")] == ["off", "collect", "read", "read", "read"])
    require(one("passed") == {"scope": "P8.3-Z4", "renderer": "zeus", "apiChecks": 54})
    require(one("cleanup") == {"privateRootGone": True})
    require(one("history-disabled") == {"oldDetail": True, "samplesRetained": 2884})
    require([e["event"] for e in events[-3:]] == ["history-disabled", "cleanup", "passed"])
    require(one("p3-guard") == {"anonymous": 401, "nonMember": 404, "limitExceeded": 400, "wrongTarget": 400})
    p4 = one("p3-readback")
    p5 = one("p5-offline")
    replay = projection(p4["shiftMs"])
    require(digest(offline) == replay["offlineSha256"] and decode(offline) == P3["report"]())
    for key in ("source", "sourceSha256", "samplesSha256"):
        require(p4[key] == p5[key] == replay[key])
    require(all(p5[k] == replay[k] for k in ("offlineSha256", "legacyPassed", "pending", "simulations", "steps")))
    require(p5["decisions"] == [row["decision"] for row in replay["attempts"]])
    require(p4["liveProbe"] is False and p4["pageSize"] == 2)
    for checked in (p4, one("p3-browser")):
        require(checked["samples"] == 4 and checked["windows"] == WINDOWS and checked["clocksVerified"] is True)
    latest = millis(replay["attempts"][-1]["shifted"]["observedAt"])
    require(times[0] <= latest + 60000 <= times[-1])
    require(one("z4-empty") == {"samples": 0} and one("z4-revoked") == {"history": 403})
    require(all_of("access")[-1] == {"actor": "reader", "action": "revoke"})
    windows, limits = all_of("z4-window"), one("z4-limits")
    require(0 < sum(row["ms"] for row in all_of("z4-wait")) <= limits["waitMs"] < elapsed[-1])
    return {
        "format": "opsweave-history-acceptance-v1", "candidate": "C9", "releaseApproval": False,
        "liveProbe": False, "startedAt": events[0]["at"], "completedAt": events[-1]["at"],
        "previousManifestSha256": PREVIOUS, "historySha256": digest(history), "bundleSha256": BUNDLE, "inputs": local,
        "scripts": {name: digest(read(HERE / name)) for name in SCRIPTS},
        "database": db, "browser": browser, "apiChecks": one("passed")["apiChecks"],
        "replay": replay, "guard": one("p3-guard"),
        "benchmark": {"id": "Z4-C9", "syntheticRows": 2880, "windows": windows, "limits": limits,
                      "summary": stats(windows, limits), "emptyRows": 0, "revoked": 403},
        "disabled": one("history-disabled"), "cleanup": one("cleanup"),
    }


def plugin_assets():
    raw = read(PUBLIC.with_name("p6-signed-set.json"))
    require(digest(raw) == SIGNED_SET)
    entries = decode(raw)["bundles"]
    require(set(entries) == {"data-catalog", "data-integration", "hello-ops"})
    result = {}
    for name, package in sorted(entries.items()):
        manifest = package["manifest"]
        front = manifest["frontend"]
        index = package["assetIndex"].encode()
        require("sha256:" + digest(index) == front["assetIndexDigest"])
        asset, = decode(index)["assets"]
        require(asset["path"] == front["remoteEntry"] == "frontend/remoteEntry.zeus-v1.js")
        require(asset["sha256"] == front["remoteEntryDigest"])
        result[name] = {"id": manifest["id"], "p6Version": manifest["version"],
                        "bytes": asset["size"], "jsDigest": asset["sha256"]}
    return result


def verify_plugins(data, raw=None):
    """Bind bytes from the local protocol fixture, not the live OCI backend."""
    reference = plugin_assets()
    if raw is None:
        saved = data["pluginUi"]
        require(saved["signedSetSha256"] == SIGNED_SET and saved["actualOCI"] is False)
        require(saved["bundleSha256"] == BUNDLE and saved["protocolFixture"] is True)
        require(set(saved["assets"]) == set(reference))
        for name, row in reference.items():
            asset = saved["assets"][name]
            require(all(asset[k] == v for k, v in row.items()))
            require(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+-u5\.fixture", asset["localVersion"]))
        return saved

    lines = [decode(line) for line in raw.splitlines()]
    # This runner reports "passed" after Site.close() has returned.
    require(20 <= len(lines) <= 100 and [r["event"] for r in lines[-2:]] == ["plugin-ui-images", "passed"])
    require(not any("fail" in r["event"] for r in lines))
    times = [millis(r["at"]) for r in lines]
    require(times == sorted(times) and 0 < times[-1] - times[0] <= 600000)

    def events(name):
        return [r for r in lines if r["event"] == name]

    start, = events("plugin-ui-start")
    for key in ("kernel", "opsctl"):
        require(start[key] == data["inputs"][key])
    require(start["protocolFixture"] is True and start["actualOCI"] is False)
    snapshots = events("baseline-snapshot")
    require(len(snapshots) == 2 and {s["app"] for s in snapshots} == {"app", "admin"})
    for row in snapshots:
        require(row["reportSha256"] == BUNDLE and row["build"] == "a")
        prefix = "ops" if row["app"] == "app" else "console"
        require(row["tree"] == data["inputs"][prefix + "Tree"] == digest(canonical(row["files"]).encode()))
        require(row["files"][f"/{row['app']}/index.html"] == data["inputs"][prefix + "Html"])

    signed, active = events("U5-offline-signed"), events("active")
    require(len(signed) == len(active) == 3)
    assets = {}
    for name, expected in reference.items():
        package, = [x for x in signed if x["plugin"] == expected["id"]]
        live, = [x for x in active if x["name"] == name]
        require(package["version"] == live["version"] and live["generation"] > 0 and live["resumed"] is False)
        require(all(package[k] == expected[k] for k in ("jsDigest", "bytes")))
        assets[name] = {**expected, "localVersion": live["version"]}
    for event in ("hello", "catalog", "integration"):
        result, = events("plugin-ui-" + event)
        require(result["assetMatch"] is True)
    verified, = events("plugin-ui-verified")
    require(verified["matchedScripts"] == 3 and verified["confirmedPosts"] == 5)
    require(verified["offOriginOrUnexpected"] == verified["pageErrors"] == 0)
    require(verified["restoreRead"] is True and verified["screenshots"] == 40)
    require(verified["revokedStatus"] == 400 and verified["reason"] == "WORKSPACE_REQUIRED")
    revoked, = events("revoked-scripts")
    publisher, = events("plugin-ui-publisher")
    require(revoked["denied404"] == publisher["recovered"] == publisher["denied"] == 3)
    require(publisher["deniedRequests"] == 0 and publisher["unchangedWrites"] == 5)
    matrix = events("plugin-ui-matrix")
    require(len(matrix) == 12 and all(row["verifiedAssets"] == 3 for row in matrix))
    require({(row["width"], row["theme"], row["lang"]) for row in matrix}
            == {(w, t, l) for w in (390, 1024, 1440) for t in ("light", "dark") for l in ("en", "zh-CN")})
    images, = events("plugin-ui-images")
    require(images["verified"] == 40 and images["maxOverflow"] == 0)
    require(verified["listSha256"] == images["listSha256"])
    return {"protocolFixture": True, "actualOCI": False, "signedSetSha256": SIGNED_SET,
            "bundleSha256": BUNDLE, "logSha256": digest(raw), "imagesSha256": images["listSha256"],
            "assets": assets}


def verify(history=None, offline=None, plugins=None):
    raw = read(PUBLIC)
    require(digest(raw) == PIN)
    data = decode(raw)
    archive = []
    for candidate, expected in (("c6", C6_PIN), ("c7", C7_PIN), ("c8", PREVIOUS)):
        content = read(PUBLIC.with_name(f"p678-history-{candidate}.json"))
        require(digest(content) == expected)
        record = decode(content)
        require(record["candidate"] == candidate.upper())
        require(record["replay"]["samplesSha256"] == data["replay"]["samplesSha256"])
        if archive:
            require(record["previousManifestSha256"] == archive[-1][1])
        archive.append((record, expected))
    prior, pin = archive[-1]
    require(data["previousManifestSha256"] == pin and prior["bundleSha256"] != BUNDLE)
    require(prior["pluginUi"]["assets"] == data["pluginUi"]["assets"])
    require(prior["pluginUi"]["logSha256"] != data["pluginUi"]["logSha256"])
    require(prior["inputs"]["consoleTree"] == data["inputs"]["consoleTree"])
    require(prior["inputs"]["opsTree"] != data["inputs"]["opsTree"])
    require(data["bundleSha256"] == BUNDLE and data["scripts"] == {n: digest(read(HERE / n)) for n in SCRIPTS})
    replay, benchmark = data["replay"], data["benchmark"]
    require(replay == projection(replay["shiftMs"]))
    require(benchmark["summary"] == stats(benchmark["windows"], benchmark["limits"]))
    verify_plugins(data)
    require((history is None) == (offline is None) and (plugins is None or history is not None))
    if plugins is not None:
        require(digest(plugins) == data["pluginUi"]["logSha256"])
        require(verify_plugins(data, plugins) == data["pluginUi"])
    if history is not None:
        require(digest(history) == data["historySha256"] and digest(offline) == replay["offlineSha256"])
        require({**derive(history, offline), "pluginUi": data["pluginUi"]} == data)
    return {"verified": [replay["id"], benchmark["id"]], "privateFilesChecked": history is not None,
            "pluginLogChecked": plugins is not None, "pluginLogSha256": data["pluginUi"]["logSha256"],
            "manifestSha256": PIN, "historySha256": data["historySha256"], "offlineSha256": replay["offlineSha256"],
            "samplesSha256": replay["samplesSha256"], "pending": replay["pending"], "summary": benchmark["summary"]}


def main(args):
    try:
        flags = ["--history", "--offline", "--plugin-ui"]
        require(len(args) in (0, 4, 6) and args[::2] == flags[:len(args) // 2])
        output = verify(*(read(Path(arg)) for arg in args[1::2]))
    except (OSError, ValueError, TypeError, KeyError, IndexError, OverflowError, RecursionError, AttributeError):
        print('{"error":"INVALID_HISTORY_EVIDENCE"}')
        return 2
    print(canonical(output))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
