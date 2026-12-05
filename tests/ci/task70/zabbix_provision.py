#!/usr/bin/env python3
"""Provision a real Zabbix 7.0 instance for the TASK-70 golden path.

This script only uses the Zabbix JSON-RPC API. It creates:

  * a non-expiring API token for the default Super Admin, because the plugin
    authenticates with ``Authorization: Bearer`` and has no session support;
  * a host and a numeric trapper item;
  * a trigger on the last value;
  * a controlled baseline followed by a saturation value.

The trapper item is intentional. It makes the fault *observable* in a real
Zabbix server without pretending that a host CPU meter was read. The run record
therefore labels the source as a controlled telemetry drill, not a physical CPU
fault. ``history.get`` is a real Zabbix response and the problem event id comes
from Zabbix's own trigger engine.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path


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
            {"jsonrpc": "2.0", "method": method, "params": params if params is not None else {}, "id": self.serial}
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
            detail = raw.decode("utf-8", "replace")
            raise ZabbixError(f"{method}: HTTP {error.code}: {detail}") from error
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


def get_or_create_host_group(client: Client, token: str, name: str) -> str:
    rows = client.call("hostgroup.get", {"filter": {"name": [name]}, "output": ["groupid"]}, token)
    if rows:
        return str(rows[0]["groupid"])
    return first_id(client.call("hostgroup.create", {"name": name}, token), "groupids")


def discover_frontend_address(client: Client, token: str) -> str | None:
    """Return the address Zabbix observes for history.push, before the real item exists.

    Zabbix checks the trapper allow-list against the FRONTEND process that
    executes history.push, not against the client calling the API. That address
    differs between Docker Desktop (host bridge) and Linux CI (Compose network).
    A one-value probe item with an empty allow-list accepts the push, and the
    frontend audit entry names the observed source address. The probe is
    deleted immediately and the address is used only for the isolated TASK-70
    item; it does not widen a product listener.
    """
    stamp = int(time.time() * 1000)
    host = f"task70-address-probe-{stamp}"
    group_id = get_or_create_host_group(client, token, "OpsWeave TASK-70")
    host_id = get_or_create_host(client, token, host, group_id)
    try:
        probe = client.call(
            "item.create",
            {
                "hostid": host_id,
                "name": "TASK-70 address probe",
                "key_": f"task70.address.probe.{stamp}",
                "type": 2,
                "value_type": 3,
                "delay": "0",
                # Deliberately unrestricted ONLY for this throwaway probe: the
                # address to discover is the frontend's, which differs between
                # Linux and Docker Desktop. The host and item are deleted in the
                # finally block; the real item uses the discovered address.
                "trapper_hosts": "",
            },
            token,
        )
        item_id = first_id(probe, "itemids")
        # The push itself may name the observed address in its row error. After
        # the row is accepted, the frontend's history-sync audit entry names the
        # source address; wait for the configuration syncer and for that row.
        last = None
        for _ in range(30):
            started = int(time.time_ns())
            pushed = client.call(
                "history.push",
                [
                    {
                        "itemid": item_id,
                        "value": "1",
                        "clock": started // 1_000_000_000,
                        "ns": started % 1_000_000_000,
                    }
                ],
                token,
            )
            rows = pushed.get("data") if isinstance(pushed, dict) else None
            last = rows[0].get("error") if rows else None
            if not last:
                # `history.push` is accepted before the value is written. Wait until
                # the history-sync audit row produced by THIS push appears; matching
                # only "history.processed" could return the address of an earlier
                # probe, which is exactly the stale-evidence mistake the caller is
                # meant to avoid.
                earliest = started // 1_000_000_000 - 1
                for _ in range(30):
                    audits = client.call(
                        "auditlog.get",
                        {
                            "output": ["ip", "clock", "details", "action", "resourcetype", "resourceid"],
                            "time_from": earliest,
                            "sortfield": ["clock", "auditid"],
                            "sortorder": "DESC",
                            "limit": 40,
                        },
                        token,
                    )
                    for row in audits or []:
                        details = str(row.get("details") or "")
                        address = str(row.get("ip") or "").strip()
                        if (
                            address
                            and address not in ("127.0.0.1", "::1")
                            and "history.processed" in details
                            and int(row.get("clock") or 0) >= started // 1_000_000_000
                        ):
                            return address
                    time.sleep(1)
                break
            time.sleep(1)
        if last:
            raise ZabbixError(f"the unrestricted address probe was refused: {last}")
        return None
    finally:
        try:
            client.call("item.delete", [item_id], token)
        except (UnboundLocalError, ZabbixError):
            pass
        try:
            client.call("host.delete", [host_id], token)
        except ZabbixError:
            pass


def first_id(result, key: str) -> str:
    if not isinstance(result, dict):
        raise ZabbixError(f"expected an object containing {key}, got {result!r}")
    values = result.get(key)
    if not values:
        raise ZabbixError(f"response contained no {key}: {result!r}")
    return str(values[0])


def get_or_create_host(client: Client, token: str, host: str, group_id: str) -> str:
    rows = client.call("host.get", {"filter": {"host": [host]}, "output": ["hostid"]}, token)
    if rows:
        return str(rows[0]["hostid"])
    result = client.call(
        "host.create",
        {
            "host": host,
            "name": host,
            "groups": [{"groupid": group_id}],
            "interfaces": [
                {
                    "type": 1,
                    "main": 1,
                    "useip": 1,
                    "ip": "127.0.0.1",
                    "dns": "",
                    "port": "10050",
                }
            ],
            "description": "TASK-70 controlled telemetry drill host",
        },
        token,
    )
    return first_id(result, "hostids")


def get_or_create_item(
    client: Client,
    token: str,
    host_id: str,
    key: str,
    name: str,
    trapper_host: str,
    observed_frontend: str | None,
) -> str:
    rows = client.call(
        "item.get",
        {"hostids": [host_id], "filter": {"key_": [key]}, "output": ["itemid"]},
        token,
    )
    # `history.push` is executed by the frontend process. Docker Desktop makes
    # that frontend reach the server through the host bridge, so the observed
    # source address is not always the web container's address. The list is
    # test-only and local to the isolated Compose network; it does not widen any
    # product listener.
    allowed = ",".join(
        dict.fromkeys([trapper_host, "127.0.0.1", "172.17.0.1", "192.168.65.1", "172.25.0.1"])
    )
    if observed_frontend:
        allowed = f"{allowed},{observed_frontend}"
    if rows:
        item_id = str(rows[0]["itemid"])
        client.call("item.update", {"itemid": item_id, "trapper_hosts": allowed}, token)
        return item_id
    result = client.call(
        "item.create",
        {
            "hostid": host_id,
            "name": name,
            "key_": key,
            "type": 2,  # Zabbix trapper
            "value_type": 3,  # unsigned integer; history.get defaults to history=3
            "delay": "0",
            "units": "%",
            "trapper_hosts": allowed,
            "description": "TASK-70 controlled CPU saturation telemetry",
        },
        token,
    )
    return first_id(result, "itemids")


def get_or_create_trigger(
    client: Client, token: str, host: str, key: str, description: str
) -> str:
    rows = client.call(
        "trigger.get",
        {"filter": {"description": [description]}, "output": ["triggerid"]},
        token,
    )
    if rows:
        return str(rows[0]["triggerid"])
    expression = f"last(/{host}/{key})>=90"
    result = client.call(
        "trigger.create",
        {
            "description": description,
            "expression": expression,
            "priority": 4,
            "comments": "TASK-70: the controlled saturation crosses 90 percent",
        },
        token,
    )
    return first_id(result, "triggerids")


def push_history(
    client: Client, token: str, item_id: str, value: int, clock: int, deadline_seconds: int = 180
) -> None:
    """Push one trapper value, waiting for the configuration cache to know the item.

    A fresh Zabbix instance acknowledges `history.push` before the configuration
    syncer has loaded a newly created item. The first response can therefore say
    "Client IP is not in item's allowed hosts list" even though the item is valid.
    The API's per-row error is the authority; retrying a short window is the
    documented startup behaviour, not a way to hide a wrong credential.
    """
    deadline = time.monotonic() + deadline_seconds
    last = None
    while time.monotonic() < deadline:
        result = client.call(
            "history.push",
            [{"itemid": item_id, "value": str(value), "clock": clock}],
            token,
        )
        rows = result.get("data") if isinstance(result, dict) else None
        errors = [row.get("error") for row in (rows or []) if row.get("error")]
        if not errors:
            return
        last = errors
        time.sleep(2)
    raise ZabbixError(f"history.push kept refusing {item_id}: {last}")


def wait_for_history(
    client: Client, token: str, item_id: str, time_from: int, deadline_seconds: int = 30
):
    deadline = time.monotonic() + deadline_seconds
    while time.monotonic() < deadline:
        rows = client.call(
            "history.get",
            {
                "history": 3,
                "itemids": [item_id],
                "time_from": time_from,
                "time_till": int(time.time()) + 5,
                "output": "extend",
                "sortfield": "clock",
                "sortorder": "ASC",
                "limit": 50,
            },
            token,
        )
        if isinstance(rows, list) and rows:
            try:
                if max(int(row["value"]) for row in rows) >= 90:
                    return rows
            except (KeyError, TypeError, ValueError):
                pass
        time.sleep(2)
    raise ZabbixError(f"real Zabbix history.get returned no rows for {item_id}")


def wait_for_problem(client: Client, token: str, trigger_id: str, deadline_seconds: int = 240):
    deadline = time.monotonic() + deadline_seconds
    last = None
    while time.monotonic() < deadline:
        try:
            events = client.call(
                "event.get",
                {
                    "objectids": [trigger_id],
                    "source": 0,
                    "object": 0,
                    "value": 1,
                    "sortfield": ["clock", "eventid"],
                    "sortorder": "DESC",
                    "output": "extend",
                    "limit": 1,
                },
                token,
            )
            if events:
                return events[0]
        except ZabbixError as error:
            last = error
        time.sleep(2)
    raise ZabbixError(f"the real Zabbix trigger produced no problem event within {deadline_seconds}s: {last}")


def create_recovery(
    client: Client, token: str, item_id: str, trigger_id: str, deadline_seconds: int = 120
) -> dict:
    """Push a non-saturating value and wait for Zabbix's own RECOVERY event.

    This is the automatic-ingestion E2E's recovery injector. It writes only to
    Zabbix; the Kernel must observe the recovery through the same bounded poll.
    """
    now = int(datetime.now(timezone.utc).timestamp())
    push_history(client, token, item_id, 10, now)
    deadline = time.monotonic() + deadline_seconds
    last = None
    while time.monotonic() < deadline:
        try:
            events = client.call(
                "event.get",
                {
                    "objectids": [trigger_id],
                    "source": 0,
                    "object": 0,
                    "value": 0,
                    "sortfield": ["clock", "eventid"],
                    "sortorder": "DESC",
                    "output": "extend",
                    "limit": 1,
                },
                token,
            )
            if events:
                return events[0]
        except ZabbixError as error:
            last = error
        time.sleep(2)
    raise ZabbixError(f"the real Zabbix trigger produced no recovery event within {deadline_seconds}s: {last}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url", required=True, help="e.g. http://127.0.0.1:18090/api_jsonrpc.php")
    parser.add_argument("--admin-user", default="Admin")
    parser.add_argument("--admin-password", default="zabbix")
    parser.add_argument("--host-name", required=True)
    parser.add_argument("--trapper-host", required=True, help="IP of the zabbix-web container as seen by zabbix-server")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    client = Client(args.base_url)
    version = wait_for_api(client)

    # A session token is only used to create and generate the API token. The
    # plugin never receives it.
    session = client.call(
        "user.login", {"username": args.admin_user, "password": args.admin_password}
    )
    if not isinstance(session, str) or not session:
        raise ZabbixError("user.login returned no session token")
    me = client.call("user.get", {"output": ["userid", "username"]}, session)
    if not me:
        raise ZabbixError("user.get returned no admin user")
    admin_id = str(me[0]["userid"])

    group_id = get_or_create_host_group(client, session, "OpsWeave TASK-70")
    observed_frontend = discover_frontend_address(client, session)
    host_id = get_or_create_host(client, session, args.host_name, group_id)
    item_key = "task70_cpu_saturation"
    item_id = get_or_create_item(
        client,
        session,
        host_id,
        item_key,
        "TASK-70 CPU saturation",
        args.trapper_host,
        observed_frontend,
    )
    trigger_id = get_or_create_trigger(
        client, session, args.host_name, item_key, f"TASK-70 CPU saturation on {args.host_name}"
    )

    # Generate an API token for the plugin. `token.create` and `token.generate`
    # are deliberately separate in Zabbix; a created but ungenerated token is
    # unusable and is not accepted as a substitute.
    token_name = f"task70-{args.host_name}"
    existing_tokens = client.call(
        "token.get",
        {"filter": {"name": [token_name], "userid": admin_id}, "output": ["tokenid"]},
        session,
    )
    if existing_tokens:
        token_id = str(existing_tokens[0]["tokenid"])
    else:
        token_result = client.call(
            "token.create",
            {"name": token_name, "userid": admin_id, "status": 0},
            session,
        )
        token_id = first_id(token_result, "tokenids")
    try:
        generated = client.call("token.generate", [token_id], session)
    except ZabbixError:
        # Zabbix accepts both the array form and a single object depending on
        # the API minor version. Try the object form before failing.
        generated = client.call("token.generate", {"tokenid": token_id}, session)
    entry = generated[0] if isinstance(generated, list) and generated else generated
    if isinstance(entry, str):
        api_token = entry
    elif isinstance(entry, dict):
        api_token = str(entry.get("token") or "")
    else:
        api_token = ""
    if not api_token:
        raise ZabbixError(f"token.generate returned no token: {generated!r}")

    # Verify the exact credential the plugin will use, before handing it over.
    hosts = client.call("host.get", {"filter": {"host": [args.host_name]}, "output": ["hostid"]}, api_token)
    if not hosts or str(hosts[0]["hostid"]) != host_id:
        raise ZabbixError("the generated API token cannot read the provisioned host")

    now = datetime.now(timezone.utc).replace(microsecond=0)
    baseline = int((now - timedelta(seconds=240)).timestamp())
    fault_at = int((now - timedelta(seconds=60)).timestamp())
    for index, value in enumerate((12, 18, 21, 19)):
        push_history(client, api_token, item_id, value, baseline + index * 30)
    for index, value in enumerate((91, 96, 97)):
        push_history(client, api_token, item_id, value, fault_at + index * 10)

    problem = wait_for_problem(client, api_token, trigger_id)
    history = wait_for_history(client, api_token, item_id, fault_at - 300)
    if not isinstance(history, list) or not history:
        raise ZabbixError(f"real Zabbix history.get returned no rows: {history!r}")
    if max(int(row["value"]) for row in history) < 90:
        raise ZabbixError("real Zabbix history does not contain the controlled saturation")

    doc = {
        "schema": "opsweave.task70.real-zabbix-provision/v1",
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "apiVersion": version,
        "apiToken": api_token,
        "hostId": host_id,
        "hostName": args.host_name,
        "itemId": item_id,
        "itemKey": item_key,
        "triggerId": trigger_id,
        "eventId": str(problem["eventid"]),
        "eventClock": int(problem["clock"]),
        "faultInjectedAt": datetime.fromtimestamp(fault_at, timezone.utc).isoformat().replace("+00:00", "Z"),
        "faultMode": "CONTROLLED_TRAPPER_TELEMETRY",
        "history": history,
    }
    Path(args.out).write_text(json.dumps(doc, indent=2, sort_keys=True))
    Path(args.out).chmod(0o600)
    # Never print the token. The caller reads it from the mode-0600 file.
    print(
        json.dumps(
            {
                "apiVersion": version,
                "hostId": host_id,
                "itemId": item_id,
                "triggerId": trigger_id,
                "eventId": str(problem["eventid"]),
                "historyRows": len(history),
            },
            sort_keys=True,
        )
    )
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except ZabbixError as error:
        print(f"TASK-70 Zabbix provisioning failed: {error}", file=sys.stderr)
        raise SystemExit(2)
