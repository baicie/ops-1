#!/usr/bin/env python3
"""Provision the isolated TASK-84 passive Zabbix Agent host and items.

The returned API token stays in the caller's memory. It is never written to the
evidence directory or printed.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from datetime import datetime, timezone

from zabbix_client import (
    Client,
    ZabbixError,
    create_api_token,
    create_host,
    create_item,
    get_interface_id,
    get_or_create_host_group,
    item_rows,
    wait_for_api,
)


ITEM_SPECS = (
    ("usage_usec", "task84.cgroup.cpu.usage_usec", "TASK-84 cgroup CPU usage", "us"),
    ("nr_periods", "task84.cgroup.cpu.nr_periods", "TASK-84 cgroup CPU periods", ""),
    ("nr_throttled", "task84.cgroup.cpu.nr_throttled", "TASK-84 cgroup CPU throttled periods", ""),
    ("throttled_usec", "task84.cgroup.cpu.throttled_usec", "TASK-84 cgroup CPU throttled time", "us"),
)


def wait_for_passive_agent(
    client: Client,
    token: str,
    host_id: str,
    usage_item_id: str,
    deadline_seconds: int = 180,
) -> list[dict]:
    """Wait until the real passive agent has answered at least one item."""
    deadline = time.monotonic() + deadline_seconds
    last = None
    while time.monotonic() < deadline:
        rows = item_rows(client, token, host_id)
        errors = [row for row in rows if str(row.get("state", "0")) not in ("0", "None")]
        if errors:
            last = errors
        else:
            now = int(time.time())
            try:
                history = client.call(
                    "history.get",
                    {
                        "history": 3,
                        "itemids": [usage_item_id],
                        "time_from": now - 300,
                        "time_till": now + 5,
                        "output": "extend",
                        "limit": 10,
                    },
                    token,
                )
            except ZabbixError as error:
                last = error
                history = []
            if history:
                return rows
        time.sleep(2)
    raise ZabbixError(f"the passive Zabbix Agent produced no usable history within {deadline_seconds}s: {last}")


def provision(base_url: str, host_name: str, agent_ip: str) -> dict:
    client = Client(base_url)
    version = wait_for_api(client)
    session = client.call("user.login", {"username": "Admin", "password": "zabbix"})
    if not isinstance(session, str) or not session:
        raise ZabbixError("Zabbix Admin login failed")
    users = client.call("user.get", {"output": ["userid", "username"]}, session)
    if not users:
        raise ZabbixError("Zabbix user.get returned no admin")
    admin_id = str(users[0]["userid"])
    group_id = get_or_create_host_group(client, session, "OpsWeave TASK-84")
    host_id = create_host(client, session, host_name, group_id, agent_ip)
    interface_id = get_interface_id(client, session, host_id)
    item_ids: dict[str, str] = {}
    for key, item_key, name, units in ITEM_SPECS:
        item_ids[key] = create_item(client, session, host_id, interface_id, item_key, name, units)
    api_token = create_api_token(client, session, admin_id, f"task84-{host_name}")
    rows = wait_for_passive_agent(client, api_token, host_id, item_ids["usage_usec"])
    return {
        "apiVersion": version,
        "apiToken": api_token,
        "hostId": host_id,
        "hostName": host_name,
        "interfaceId": interface_id,
        "itemIds": item_ids,
        "itemKeys": {key: item_key for key, item_key, _name, _units in ITEM_SPECS},
        "items": [
            {
                "key": row.get("key_"),
                "itemId": row.get("itemid"),
                "state": row.get("state"),
                "error": row.get("error"),
                "lastclock": row.get("lastclock"),
                "lastvalue": row.get("lastvalue"),
            }
            for row in rows
        ],
        "provisionedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    }


def public_view(result: dict) -> dict:
    return {key: value for key, value in result.items() if key != "apiToken"}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url", required=True, help="e.g. http://127.0.0.1:18094/api_jsonrpc.php")
    parser.add_argument("--host-name", required=True)
    parser.add_argument("--agent-ip", required=True)
    args = parser.parse_args()
    try:
        result = provision(args.base_url, args.host_name, args.agent_ip)
    except ZabbixError as error:
        print(f"TASK-84 provisioning failed: {error}", file=sys.stderr)
        return 2
    print(json.dumps(public_view(result), sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
