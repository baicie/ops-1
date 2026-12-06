"""Minimal Zabbix JSON-RPC client used by the TASK-84 acceptance harness.

This is deliberately test tooling: it uses the isolated stack's admin session to
create a passive agent host, then queries `history.get`. It does not teach the
Kernel or the product Zabbix plugin any new protocol.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone


class ZabbixError(RuntimeError):
    pass


class Client:
    def __init__(self, endpoint: str, timeout: float = 20.0) -> None:
        self.endpoint = endpoint
        self.timeout = timeout
        self.serial = 0

    def call(self, method: str, params=None, token: str | None = None):
        self.serial += 1
        body = json.dumps(
            {
                "jsonrpc": "2.0",
                "method": method,
                "params": params if params is not None else {},
                "id": self.serial,
            }
        ).encode()
        headers = {"content-type": "application/json-rpc", "accept": "application/json"}
        if token:
            headers["authorization"] = f"Bearer {token}"
        request = urllib.request.Request(self.endpoint, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                raw = response.read()
        except urllib.error.HTTPError as error:
            raw = error.read()
            raise ZabbixError(f"{method}: HTTP {error.code}: {raw[:300]!r}") from error
        except urllib.error.URLError as error:
            raise ZabbixError(f"{method}: endpoint unreachable: {error.reason}") from error
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError as error:
            raise ZabbixError(f"{method}: response was not JSON: {raw[:300]!r}") from error
        if parsed.get("error"):
            raise ZabbixError(f"{method}: {json.dumps(parsed['error'], sort_keys=True)}")
        return parsed.get("result")


def wait_for_api(client: Client, deadline_seconds: int = 180) -> str:
    deadline = time.monotonic() + deadline_seconds
    last = None
    while time.monotonic() < deadline:
        try:
            version = client.call("apiinfo.version")
            if isinstance(version, str) and version:
                return version
        except ZabbixError as error:
            last = error
        time.sleep(2)
    raise ZabbixError(f"Zabbix API did not answer within {deadline_seconds}s: {last}")


def first_id(result, key: str) -> str:
    if not isinstance(result, dict) or not result.get(key):
        raise ZabbixError(f"response contained no {key}: {result!r}")
    return str(result[key][0])


def get_or_create_host_group(client: Client, token: str, name: str) -> str:
    rows = client.call("hostgroup.get", {"filter": {"name": [name]}, "output": ["groupid"]}, token)
    if rows:
        return str(rows[0]["groupid"])
    return first_id(client.call("hostgroup.create", {"name": name}, token), "groupids")


def create_host(client: Client, token: str, host: str, group_id: str, agent_ip: str) -> str:
    result = client.call(
        "host.create",
        {
            "host": host,
            "name": host,
            "groups": [{"groupid": group_id}],
            "interfaces": [
                {
                    "type": 1,  # Zabbix agent
                    "main": 1,
                    "useip": 1,
                    "ip": agent_ip,
                    "dns": "",
                    "port": "10050",
                }
            ],
            "description": "TASK-84 isolated physical CPU-contention workload",
        },
        token,
    )
    return first_id(result, "hostids")


def get_interface_id(client: Client, token: str, host_id: str) -> str:
    rows = client.call("hostinterface.get", {"hostids": [host_id], "output": ["interfaceid"]}, token)
    if not rows:
        raise ZabbixError("the TASK-84 host has no agent interface")
    return str(rows[0]["interfaceid"])


def create_item(
    client: Client,
    token: str,
    host_id: str,
    interface_id: str,
    key: str,
    name: str,
    units: str = "",
) -> str:
    result = client.call(
        "item.create",
        {
            "hostid": host_id,
            "interfaceid": interface_id,
            "name": name,
            "key_": key,
            "type": 0,  # Zabbix agent, passive
            "value_type": 3,  # unsigned integer counters
            "delay": "1s",
            "history": "1d",
            "trends": "0",
            "units": units,
            "description": "TASK-84 cgroup counter collected by the passive Zabbix Agent",
        },
        token,
    )
    return first_id(result, "itemids")


def create_api_token(client: Client, token: str, user_id: str, name: str) -> str:
    existing = client.call("token.get", {"filter": {"name": [name], "userid": user_id}, "output": ["tokenid"]}, token)
    if existing:
        token_id = str(existing[0]["tokenid"])
    else:
        token_id = first_id(client.call("token.create", {"name": name, "userid": user_id, "status": 0}, token), "tokenids")
    generated = client.call("token.generate", [token_id], token)
    entry = generated[0] if isinstance(generated, list) and generated else generated
    value = entry.get("token") if isinstance(entry, dict) else entry
    if not value:
        raise ZabbixError(f"token.generate returned no token: {generated!r}")
    return str(value)


def item_rows(client: Client, token: str, host_id: str) -> list[dict]:
    return client.call(
        "item.get",
        {
            "hostids": [host_id],
            "output": ["itemid", "key_", "state", "error", "lastclock", "lastvalue"],
        },
        token,
    ) or []


def history_rows(
    client: Client,
    token: str,
    item_id: str,
    time_from: int,
    time_till: int,
    limit: int = 5000,
) -> list[dict]:
    rows = client.call(
        "history.get",
        {
            "history": 3,
            "itemids": [item_id],
            "time_from": time_from,
            "time_till": time_till,
            "output": "extend",
            "sortfield": "clock",
            "sortorder": "ASC",
            "limit": limit,
        },
        token,
    )
    return rows if isinstance(rows, list) else []


def observed_at(row: dict) -> str:
    stamp = datetime.fromtimestamp(int(row["clock"]), timezone.utc)
    nanoseconds = int(row.get("ns") or 0)
    if nanoseconds:
        stamp += timedelta(microseconds=nanoseconds // 1000)
    return stamp.isoformat().replace("+00:00", "Z")


def fetch_series(
    client: Client,
    token: str,
    item_ids: dict[str, str],
    time_from: int,
    time_till: int,
) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    for key, item_id in item_ids.items():
        rows = history_rows(client, token, item_id, time_from, time_till)
        out[key] = [
            {
                "occurredAt": observed_at(row),
                "value": row.get("value"),
                "ns": row.get("ns"),
                "clock": row.get("clock"),
            }
            for row in rows
        ]
    return out
