#!/usr/bin/env python3
"""Create a genuinely new Zabbix PROBLEM event for an already-provisioned trigger.

This is the automatic-ingestion E2E's fault injector. It writes only to Zabbix,
never to the Kernel: it pushes a non-saturating value, then the saturating value
that crosses the trigger expression, and waits for Zabbix's own event engine to
produce the event. The Kernel must discover it through its bounded poller.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from datetime import datetime, timezone

sys.path.insert(0, str(__file__.rsplit("/", 1)[0] + "/../task70"))
from zabbix_provision import Client, ZabbixError, push_history, wait_for_problem  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--token", required=True)
    parser.add_argument("--item-id", required=True)
    parser.add_argument("--trigger-id", required=True)
    args = parser.parse_args()

    client = Client(args.base_url)
    now = int(datetime.now(timezone.utc).timestamp())
    # A Zabbix trigger fires on a threshold crossing. Pushing 97 again would not
    # create a second event; a low sample resets the state first.
    push_history(client, args.token, args.item_id, 10, now - 30)
    time.sleep(3)
    push_history(client, args.token, args.item_id, 97, now)
    try:
        problem = wait_for_problem(client, args.token, args.trigger_id)
    except ZabbixError as error:
        print(json.dumps({"outcome": "FAILED", "detail": str(error)}))
        return 1
    print(
        json.dumps(
            {
                "outcome": "OK",
                "eventId": str(problem["eventid"]),
                "triggerId": args.trigger_id,
                "clock": int(problem["clock"]),
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
