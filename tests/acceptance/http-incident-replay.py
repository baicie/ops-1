"""Offline P5 policy model. Read the frozen trace and local fixtures, emit one JSON report."""
from dataclasses import dataclass, field
from hashlib import sha256
import json
from pathlib import Path
import re
import sys

HERE = Path(__file__).resolve()
BASE = HERE.parents[2] / "docs/design/ops-web-zeus/p012-acceptance.json"
CASES = HERE.with_suffix(".json")
LIMIT = 128 * 1024
OPERATORS = ("a", "b")


def require(ok):
    if not ok:
        raise ValueError("INVALID_REPLAY_INPUT")


def unique(pairs):
    values = dict(pairs)
    require(len(values) == len(pairs))
    return values


def read_bytes(path):
    require(path.is_file() and not path.is_symlink())
    with path.open("rb") as f:
        data = f.read(LIMIT + 1)
    require(len(data) <= LIMIT)
    return data


def decode(data):
    require(len(data) <= LIMIT)
    return json.loads(data.decode("utf-8"), object_pairs_hook=unique)


def read_json(path):
    return decode(read_bytes(path))


def positive(value):
    require(type(value) is int and 0 < value < 2 ** 53)
    return value


@dataclass
class Series:
    # A series belongs to one binding and rule. It survives a route change.
    seen: dict = field(default_factory=dict)
    seq: int = 0
    slot: int = 0
    alert: str | None = None
    current: int | None = None
    awaiting_recovery: bool = False
    prior_failed: bool = False

    def gap(self):
        self.prior_failed = False
        if self.alert:
            self.alert = "unconfirmed"


class Replay:
    def __init__(self):
        self.series = {}
        self.routes = {}
        self.incidents = []
        self.workspaces = {}
        self.closed_keys = {}
        self.members = {(actor, "w1") for actor in OPERATORS}

    def apply(self, step):
        op = step.get("op", "sample")
        workspace = step.get("workspace", "w1")
        target = step.get("target", "t1")
        require(workspace in ("w1", "w2") and target in ("t1", "t2"))
        if op in ("revoke", "restore"):
            require(step.keys() <= {"op", "actor", "workspace"} and step.get("actor") in OPERATORS)
            pair = (step["actor"], workspace)
            if op == "revoke":
                self.members.discard(pair)
                return {"decision": "REVOKED"}
            self.members.add(pair)
            return {"decision": "RESTORED"}
        if op in ("read", "claim", "verdict", "close"):
            return {"decision": self.operator(op, step)}

        scope = (workspace, target)
        generation, route = self.routes.get(scope, (1, 1))
        if op in ("gap", "reroute", "rebind"):
            require(step.keys() <= {"op", "workspace", "target"})
            for key, series in self.series.items():
                if key[:3] == (*scope, generation):
                    series.gap()
            if op == "rebind":
                self.routes[scope] = (generation + 1, 1)
                return {"decision": "REBOUND"}
            if op == "reroute":
                self.routes[scope] = (generation, route + 1)
                return {"decision": "REROUTED"}
            return {"decision": "GAP"}

        require(op == "sample" and step.keys() <= {
            "op", "workspace", "target", "generation", "route", "rule", "seq", "result", "slot", "age"})
        seq = positive(step.get("seq"))
        slot = positive(step.get("slot", seq))
        age = step.get("age", 0)
        result = step.get("result")
        rule = step.get("rule", "r1")
        require(type(age) is int and 0 <= age < 2 ** 53 and rule in ("r1", "r2"))
        require((type(result) is int and 200 <= result <= 599) or result in ("TIMEOUT", "TLS_ERROR"))
        received_generation = positive(step.get("generation", 1))
        received_route = positive(step.get("route", 1))
        if received_generation != generation:
            return {"decision": "OLD_BINDING"}
        if received_route != route:
            return {"decision": "OLD_ROUTE"}

        key = (*scope, generation, rule)
        series = self.series.setdefault(key, Series())
        if seq in series.seen:
            return {"decision": "DUPLICATE" if series.seen[seq] == (slot, result, route) else "CONFLICT"}
        if seq <= series.seq or slot <= series.slot:
            return {"decision": "LATE"}
        series.seen[seq] = (slot, result, route)
        if seq != series.seq + 1 or slot != series.slot + 1:
            series.gap()
        series.seq, series.slot = seq, slot
        decision = self.settle(series, workspace, result, age)
        return {"decision": decision, "alert": series.alert,
                "incident": series.current if decision in ("OPEN", "ATTACHED", "RECOVERED") else None}

    def settle(self, series, workspace, result, age):
        if age >= 90 or isinstance(result, str):
            series.gap()
            return "UNCONFIRMED" if series.alert else "UNKNOWN"
        if result < 300:
            previous = series.alert
            series.prior_failed = False
            series.alert = None
            if series.awaiting_recovery:
                self.incidents[series.current - 1]["recoveries"].append(series.seq)
                series.awaiting_recovery = False
                return "RECOVERED"
            return "CLEAR" if previous else "HEALTHY"

        series.alert = "active"
        if not series.prior_failed:
            series.prior_failed = True
            return "ALERT"
        series.awaiting_recovery = True
        if series.current and self.incidents[series.current - 1]["status"] != "CLOSED":
            return "ATTACHED"
        self.incidents.append({"opened": series.seq, "owner": None, "status": "OPEN", "revision": 1,
                               "recoveries": [], "recurrenceOf": series.current})
        series.current = len(self.incidents)
        self.workspaces[series.current] = workspace
        return "OPEN"

    def operator(self, op, step):
        expected = {"op", "actor", "incident"}
        if op in ("claim", "close"):
            expected.add("revision")
            positive(step.get("revision"))
        if op == "close":
            expected.add("key")
            require(step.get("key") in ("k1", "k2"))
        require(step.keys() == expected)
        actor, number = step["actor"], positive(step["incident"])
        require(actor in (*OPERATORS, "guest", "viewer"))
        if actor == "guest":
            return "UNAUTHENTICATED"
        if actor == "viewer":
            return "FORBIDDEN"
        if (actor, self.workspaces.get(number)) not in self.members:
            return "NOT_FOUND"
        row = self.incidents[number - 1]
        if op == "claim":
            if row["status"] != "OPEN":
                return "CLAIM_UNAVAILABLE"
            if row["owner"]:
                return "CLAIM_REPLAY" if row["owner"] == actor else "CLAIM_TAKEN"
            if step["revision"] != row["revision"]:
                return "CLAIM_CONFLICT"
            row["owner"] = actor
            row["revision"] += 1
            return "CLAIMED"
        if row["owner"] != actor:
            return "NOT_FOUND"
        if op == "read":
            return "READ"
        if op == "verdict":
            # Only the simulated INCONCLUSIVE verdict is allowed without evidence.
            if row["status"] != "OPEN":
                return "VERDICT_UNAVAILABLE"
            row["status"] = "CONCLUDED"
            row["revision"] += 1
            return "CONCLUDED"
        if row["status"] == "CLOSED":
            return "CLOSE_REPLAY" if step["key"] == self.closed_keys[number] else "ALREADY_CLOSED"
        if row["status"] != "CONCLUDED":
            return "REQUIRES_CONCLUDED"
        if step["revision"] != row["revision"]:
            return "VERSION_CONFLICT"
        # An operator can close before recovery. Never write a later recovery to a
        # closed record or treat the pre-closure failure as part of a new streak.
        for series in self.series.values():
            if series.current == number:
                series.prior_failed = False
                series.awaiting_recovery = False
        self.closed_keys[number] = step["key"]
        row["status"] = "CLOSED"
        row["revision"] += 1
        return "CLOSED"


def recorded(receipt=None):
    baseline = read_json(BASE)
    trace = baseline["service"]
    pin = baseline["runs"]["single-service"]["sha256"]
    require(re.fullmatch("[a-f0-9]{64}", pin) and baseline["runs"]["single-service"]["status"] == "passed")
    if receipt is not None:
        data = read_bytes(receipt)
        require(sha256(data).hexdigest() == pin)
        events = decode(data)["events"]
        for event in ("settled", "ui"):
            require([e for e in events if e["event"] == event] == trace[event])
    require([(s["code"], s["reason"]) for s in trace["settled"]] == [
        (200, "HTTP_OK"), (503, "HTTP_STATUS"), (None, "TIMEOUT"), (200, "HTTP_OK")])
    require([s["alert"] for s in trace["ui"]] == [None, "active", "unconfirmed", None])
    replay = Replay()
    steps = []
    for seq, (sample, ui) in enumerate(zip(trace["settled"], trace["ui"]), 1):
        require(sample["seq"] == ui["seq"] == seq)
        for timestamp in (sample["occurredAt"], sample["observedAt"]):
            require(re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", timestamp))
        value = sample["code"] if sample["code"] is not None else sample["reason"]
        outcome = replay.apply({"seq": seq, "result": value})
        steps.append({"seq": seq, "code": sample["code"], "reason": sample["reason"],
                      "observedAt": sample["observedAt"], "occurredAt": sample["occurredAt"],
                      "expected": ui["alert"], "actual": outcome["alert"],
                      "passed": ui["alert"] == outcome["alert"]})
    return {"passed": not replay.incidents and all(s["passed"] for s in steps),
            "source": "P012_SINGLE_SERVICE", "receiptSha256": pin, "receiptVerified": receipt is not None,
            "steps": steps, "incidents": replay.incidents}


def simulate(case):
    require(set(case) == {"steps", "incidents"} and 1 <= len(case["steps"]) <= 64)
    replay = Replay()
    steps = []
    for spec in case["steps"]:
        args = spec.copy()
        expected = args.pop("expect")
        require(re.fullmatch("[A-Z_]{1,32}", expected))
        actual = replay.apply(args)
        decision = actual.pop("decision")
        steps.append({"input": args, "expected": expected, "actual": decision,
                      "passed": decision == expected, **actual})
    expected = case["incidents"]
    require(isinstance(expected, list) and len(expected) <= len(steps))
    for number, row in enumerate(expected, 1):
        require(row.keys() == {"opened", "status", "revision", "owner", "recoveries", "recurrenceOf"})
        positive(row["opened"])
        positive(row["revision"])
        require(row["status"] in ("OPEN", "CONCLUDED", "CLOSED") and row["owner"] in (*OPERATORS, None))
        require(row["recurrenceOf"] is None or positive(row["recurrenceOf"]) < number)
        require(isinstance(row["recoveries"], list) and len(row["recoveries"]) <= len(steps))
        for seq in row["recoveries"]:
            positive(seq)
    return {"passed": replay.incidents == expected and all(s["passed"] for s in steps),
            "steps": steps, "actual": replay.incidents, "expected": expected}


def report(receipt=None):
    observed = recorded(receipt)
    raw = read_bytes(CASES)
    cases = decode(raw)
    require(1 <= len(cases) <= 32 and all(re.fullmatch("[a-z-]{1,64}", k) for k in cases))
    simulated = {name: simulate(case) for name, case in cases.items()}
    return {"scope": "OFFLINE_REPLAY", "version": 1, "fixturesSha256": sha256(raw).hexdigest(),
            "passed": observed["passed"] and all(c["passed"] for c in simulated.values()),
            "recorded": observed, "simulated": simulated}


def main(args):
    try:
        require(not args or (len(args) == 2 and args[0] == "--receipt"))
        data = report(Path(args[1]) if args else None)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
        print('{"error":"INVALID_REPLAY_INPUT"}')
        return 2
    print(json.dumps(data, sort_keys=True, separators=(",", ":")))
    return 0 if data["passed"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
