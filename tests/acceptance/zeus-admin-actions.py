#!/usr/bin/env python3
"""Exercise account lifecycle on a fresh local Kernel and private PostgreSQL.

Run unprivileged after building the Zeus console. Only the Kernel executable
is an input. No URLs, existing databases, login credentials or captures.
"""
import argparse
import json
import os
from pathlib import Path
import re
import runpy
import signal
import subprocess
import sys

LOCAL = runpy.run_path(str(Path(__file__).with_name("cluster-observation-local.py")))
ROOT, Site, report, digest = (LOCAL[k] for k in ("ROOT", "Site", "report", "digest"))


def exercise(site):
    site.init_db()
    site.start("off", bootstrap=True)
    if site.sql("SHOW data_directory") != str(site.root / "pg") or site.sql("""
        SELECT count(*), count(*) FILTER (WHERE id='00000000-0000-4000-8000-0000000000a1'
            AND role='viewer' AND email='automation@opsweave.invalid' AND password_hash='!'),
            count(*) FILTER (WHERE role='admin' AND NOT disabled
            AND email='manager@example.invalid'), (SELECT count(*) FROM kernel.sessions),
            (SELECT count(*) FROM kernel.nodes), (SELECT count(*) FROM kernel.node_enrollment_tokens)
          FROM kernel.users;
    """) != "2|1|1|0|0|0":
        raise RuntimeError("expected a fresh private installation")

    # Site generates both secrets in memory. Send them only over the child
    # process's stdin, never as arguments, environment variables or files.
    request = dict(origin=site.url, admin=site.users["manager"], viewer=site.users["viewer"])
    cache = "Library/Caches" if sys.platform == "darwin" else ".cache"
    browsers = os.environ.get("PLAYWRIGHT_BROWSERS_PATH", str(Path.home() / cache / "ms-playwright"))
    result = subprocess.run(
        ["node", str(ROOT / "tests/acceptance/zeus-admin-actions.mjs")],
        env=dict(site.env, PLAYWRIGHT_BROWSERS_PATH=browsers), cwd=site.root,
        input=json.dumps(request), text=True, capture_output=True, timeout=180,
    )
    if result.returncode or result.stdout.strip() != "admin-actions-ok":
        # Never forward assertion messages, traces, local paths or HTTP data.
        stage = re.fullmatch(r"admin-actions-failed ([a-z-]{1,32}) ([0-9]{1,3})", result.stdout.strip())
        report("admin-actions-failure", stage=stage[1] if stage else "browser",
               status=int(stage[2]) if stage else 0)
        raise RuntimeError("account lifecycle failed")

    # Count every account change, not just the expected subset. A pre-send
    # abort must leave no event; each lost reply must leave exactly one.
    # Correlate actor and subject without projecting identifiers or payloads.
    counts = site.sql("""
        WITH changes AS (
            SELECT e.event_type, e.details->>'disabled' AS disabled
              FROM kernel.audit_events e
              JOIN kernel.users a ON e.actor_id = a.id::text
              JOIN kernel.users u ON e.subject_id = u.id::text
             WHERE e.actor_type='USER' AND e.subject_type='user' AND e.result='CONFIRMED'
               AND a.role='admin' AND a.email='manager@example.invalid' AND NOT a.disabled
               AND u.role='viewer' AND u.email='viewer@example.invalid' AND NOT u.disabled
        )
        SELECT (SELECT count(*) FROM kernel.users),
               (SELECT count(*) FROM kernel.sessions),
               (SELECT count(*) FROM kernel.nodes),
               (SELECT count(*) FROM kernel.node_enrollment_tokens),
               (SELECT count(*) FROM kernel.audit_events WHERE event_type IN ('user.created','user.updated')),
               count(*) FILTER (WHERE event_type='user.created'),
               count(*) FILTER (WHERE event_type='user.updated' AND disabled='true'),
               count(*) FILTER (WHERE event_type='user.updated' AND disabled='false')
          FROM changes;
    """)
    if counts != "3|0|0|0|5|1|2|2":
        raise RuntimeError("account or audit readback failed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kernel", required=True, type=Path)
    args = parser.parse_args()
    if os.geteuid() == 0:
        parser.error("run unprivileged")
    args.kernel = args.kernel.resolve(strict=True)
    args.console_dist = ROOT / "apps/platform-console/dist"
    args.ops_web_dist = None
    if not args.kernel.is_file() or not os.access(args.kernel, os.X_OK):
        parser.error("expected a local Kernel executable")
    if not (args.console_dist / "index.html").is_file():
        parser.error("build the Zeus console first")
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    tmp = subprocess.check_output(["mktemp", "-d", "/tmp/ow-admin-XXXXXXXX"], text=True).strip()
    site = Site(args, Path(tmp).resolve())
    try:
        report("admin-actions", kernel=digest(args.kernel), consoleHtml=digest(args.console_dist / "index.html"))
        exercise(site)
    finally:
        site.close()
    report("admin-actions-passed", created=1, disabled=2, restored=2, confirmedAudits=5,
           droppedResponses=2, abortedBeforeDelivery=1, faultReadbacks=3, automaticResubmissions=0,
           unchangedSession=200, revokedSession=401, disabledLogin=401, oldSessionAfterRestore=401,
           viewerUsers=403, identitySwitch=True,
           remainingSessions=0, nodes=0, enrollmentTokens=0)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (Exception, KeyboardInterrupt) as error:
        report("admin-actions-stopped", error=type(error).__name__)
        sys.exit(1)
