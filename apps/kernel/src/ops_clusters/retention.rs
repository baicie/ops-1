use super::pg::Tx;
use sqlx::PgPool;
use uuid::Uuid;

const MIB: i64 = 1024 * 1024;
fn paused(rows: i64, bytes: i64, was_paused: bool, manual_start: bool) -> bool {
    rows >= 65_000
        || bytes >= 128 * MIB
        || (was_paused && !(manual_start && rows < 60_000 && bytes < 112 * MIB))
}

async fn prune(tx: &mut Tx<'_>) -> Result<(), sqlx::Error> {
    for _ in 0..4 {
        let result=sqlx::query("WITH expired AS (
            SELECT a.attempt_id FROM ops_observe.attempts a
            JOIN ops_observe.targets t USING(workspace_id,target_id)
            WHERE a.observed_at<now()-interval '24 hours' AND a.phase<>'IN_FLIGHT'
              AND a.seq IS DISTINCT FROM t.last_attempt_seq AND a.seq IS DISTINCT FROM t.last_http_seq
            ORDER BY a.observed_at,a.attempt_id LIMIT 500 FOR UPDATE OF a SKIP LOCKED
          ) DELETE FROM ops_observe.attempts a USING expired e WHERE a.attempt_id=e.attempt_id")
            .execute(&mut **tx).await?;
        if result.rows_affected() < 500 {
            break;
        }
    }
    Ok(())
}

pub(super) async fn check(pool: &PgPool, run: Uuid, manual_start: bool) -> anyhow::Result<()> {
    let mut tx = pool.begin().await?;
    sqlx::query("SET LOCAL statement_timeout='2s'")
        .execute(&mut *tx)
        .await?;
    let previous: bool =
        sqlx::query_scalar("SELECT paused FROM ops_observe.runtime WHERE run_id=$1 FOR UPDATE")
            .bind(run)
            .fetch_one(&mut *tx)
            .await?;
    prune(&mut tx).await?;
    let (rows, bytes): (i64, i64) = sqlx::query_as(
        "SELECT
        (SELECT count(*) FROM ops_observe.attempts),
        (SELECT sum(pg_total_relation_size(oid))::bigint FROM pg_class
           WHERE relnamespace='ops_observe'::regnamespace AND relkind='r')",
    )
    .fetch_one(&mut *tx)
    .await?;
    let stop = paused(rows, bytes, previous, manual_start);
    if rows >= 60_000 || stop {
        tracing::warn!(
            rows,
            bytes,
            paused = stop,
            "cluster observation storage budget"
        )
    }
    sqlx::query("UPDATE ops_observe.runtime SET paused=$2,capacity_until=clock_timestamp()+interval '65 seconds' WHERE run_id=$1")
        .bind(run).bind(stop).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

#[test]
fn storage_stop_requires_low_water_and_administrative_restart() {
    assert!(paused(65_000, 0, false, false));
    assert!(paused(1, 128 * MIB, false, true));
    assert!(paused(59_999, 111 * MIB, true, false));
    assert!(paused(60_000, 110 * MIB, true, true));
    assert!(!paused(59_999, 111 * MIB, true, true));
}
