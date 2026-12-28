"""Storage pressure in the disposable database only. Synthetic rows and
timestamps exercise retention thresholds, never HTTP coverage or B1 throughput.
"""

import time


def run(s, require, report, wait):
    s.stage = "storage-capacity"
    s.stop()
    before = s.events()
    # Keep the sole real target and its last HTTP pointer. Place 64,999
    # synthetic failures ahead of it at an intentionally accelerated cadence.
    s.sql("""
      WITH input AS (
        SELECT a.*,n,now() - (65002-n)*interval '1 second' AS stamp
        FROM ops_observe.attempts a CROSS JOIN generate_series(2,65000) n WHERE seq=1
      )
      INSERT INTO ops_observe.attempts(workspace_id,target_id,seq,attempt_id,generation,
            route_epoch,route_key,collector_name,scheduled_at,claimed_at,deadline_at,phase,
            observed_at,reason)
        SELECT workspace_id,target_id,n,gen_random_uuid(),generation,route_epoch,route_key,
            collector_name,stamp,stamp,stamp+interval '6 seconds','DISCARDED',stamp,'RESTART'
        FROM input;
      UPDATE ops_observe.targets SET next_seq=65001,next_due_at=clock_timestamp();
    """)

    def restart(expected, paused):
        s.pulse()
        s.start("collect")
        wait(
            lambda: s.sql("SELECT capacity_until > now() FROM ops_observe.runtime") == "t",
            "capacity check did not complete",
        )
        count, size, stopped = s.sql("""
          SELECT (SELECT count(*) FROM ops_observe.attempts),
            (SELECT sum(pg_total_relation_size(oid)) FROM pg_class
             WHERE relnamespace='ops_observe'::regnamespace AND relkind='r'),paused
          FROM ops_observe.runtime
        """).split("|")
        require(int(count) == expected and (stopped == "t") == paused, "threshold or batch size")
        require(s.pointers() == "1|1" and s.status(1) == "SETTLED|HTTP_OK", "protected history lost")
        if paused:
            time.sleep(1.25)
            require(s.view()["state"] == "UNKNOWN", "paused collector looks healthy")
        require(s.events() == before, "early dispatch")
        report("storage-check", rows=int(count), schemaBytes=int(size), paused=paused, protected=True)

    restart(65000, True)
    s.stop()
    # Expire 5,001 disposable rows plus the protected first HTTP sample.
    # Use the normal worker cleanup only. No manual deletions or flag changes.
    s.sql("""
      UPDATE ops_observe.attempts SET
        scheduled_at=scheduled_at-interval '26 hours', claimed_at=claimed_at-interval '26 hours',
        deadline_at=deadline_at-interval '26 hours', observed_at=observed_at-interval '26 hours',
        occurred_at=occurred_at-interval '26 hours' WHERE seq<=5002
    """)
    for count in (63000, 61000):
        restart(count, True)
        s.stop()
    s.sql("UPDATE ops_observe.targets SET next_due_at=clock_timestamp()+interval '60 seconds'")
    restart(59999, False)
    require(s.due("pass") == 65001, "unexpected sequence")
    s.settled(65001)
    require(s.events()[len(before) :] == ["rpc", "hit-orders", "forwarded"], "recovery burst")
    report("storage-recovered", syntheticRows=64999, expiredRemoved=5001, newRequests=1)
