use super::policy::Policy;
use sqlx::{Connection, Executor, PgConnection, PgPool, Postgres, Transaction};
use uuid::Uuid;

pub(super) type Tx<'a> = Transaction<'a, Postgres>;

// Session-level locks and search_path must never leak back to the shared pool.
pub(super) async fn migrate(url: &str) -> anyhow::Result<()> {
    let mut db = PgConnection::connect(url).await?;
    db.execute("SET lock_timeout='5s'; SET statement_timeout='30s'; SET search_path=ops_observe")
        .await?;
    db.execute("SELECT pg_advisory_lock(1331120945, 1)").await?;
    db.execute("CREATE SCHEMA IF NOT EXISTS ops_observe")
        .await?;
    let ok:bool=sqlx::query_scalar(
        "SELECT current_schema()='ops_observe' AND nspowner = current_user::regrole
           AND NOT EXISTS (SELECT FROM aclexplode(coalesce(nspacl,acldefault('n',nspowner))) a
                            WHERE a.grantee <> nspowner AND a.privilege_type='CREATE')
           AND NOT EXISTS (SELECT FROM pg_class c WHERE c.relnamespace=n.oid AND c.relowner<>n.nspowner)
           FROM pg_namespace n WHERE nspname='ops_observe'").fetch_one(&mut db).await?;
    anyhow::ensure!(ok, "untrusted observation schema");
    sqlx::migrate!("./ops-migrations").run(&mut db).await?;
    let own: bool = sqlx::query_scalar(
        "SELECT to_regclass('_sqlx_migrations') IS NOT NULL AND
        to_regclass('_sqlx_migrations')=to_regclass('ops_observe._sqlx_migrations')",
    )
    .fetch_one(&mut db)
    .await?;
    anyhow::ensure!(own, "wrong observation ledger");
    db.close().await?;
    Ok(())
}

pub(super) async fn lock_config(tx: &mut Tx<'_>) -> Result<(), sqlx::Error> {
    tx.execute("SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='2s'")
        .await?;
    tx.execute("SELECT pg_advisory_xact_lock(1331120945, 2)")
        .await?;
    Ok(())
}

// Never resolve an endpoint from the database. An immutable policy supplies the
// live address, while these rows only remember identity and revocation.
pub(super) async fn activate(pool: &PgPool, policy: &Policy, run: Uuid) -> anyhow::Result<()> {
    let mut tx = pool.begin().await?;
    lock_config(&mut tx).await?;
    let ws = policy.workspace_id;
    let endpoints: Vec<String> = sqlx::query_scalar(
        "SELECT data_endpoint FROM kernel.nodes WHERE data_endpoint IS NOT NULL",
    )
    .fetch_all(&mut *tx)
    .await?;
    anyhow::ensure!(
        !policy
            .profiles
            .iter()
            .any(|p| endpoints.iter().any(|u| p.destination.overlaps(u))),
        "management address"
    );
    sqlx::query(
        "INSERT INTO ops_observe.runtime(run_id) VALUES($1) ON CONFLICT(singleton)
      DO UPDATE SET run_id=excluded.run_id,capacity_until=NULL",
    )
    .bind(run)
    .execute(&mut *tx)
    .await?;
    tx.execute("UPDATE ops_observe.collectors SET approved=false,route_key=NULL,verified_until=NULL,updated_at=now() WHERE approved;
        UPDATE ops_observe.profiles SET approved=false,updated_at=now() WHERE approved;
        UPDATE ops_observe.attempts SET phase='DISCARDED',reason='RESTART',observed_at=clock_timestamp() WHERE phase='IN_FLIGHT'").await?;
    for c in &policy.collectors {
        let changed=sqlx::query("INSERT INTO ops_observe.collectors AS c(workspace_id,collector_id,name,node_id)
            VALUES ($1,$2,$3,$4) ON CONFLICT(workspace_id,collector_id)
            DO UPDATE SET approved=true,name=excluded.name,updated_at=now() WHERE c.node_id=excluded.node_id")
            .bind(ws).bind(c.collector_id).bind(&c.name).bind(c.node_id).execute(&mut *tx).await?;
        anyhow::ensure!(changed.rows_affected() == 1, "POLICY_ID_REUSED");
    }
    for p in &policy.profiles {
        let changed=sqlx::query("INSERT INTO ops_observe.profiles AS p(workspace_id,profile_id,collector_id,destination_digest)
          VALUES($1,$2,$3,$4) ON CONFLICT(workspace_id,profile_id)
          DO UPDATE SET approved=true,updated_at=now()
          WHERE p.collector_id=excluded.collector_id AND p.destination_digest=excluded.destination_digest")
          .bind(ws).bind(p.profile_id).bind(p.collector_id).bind(p.destination.digest()).execute(&mut *tx).await?;
        anyhow::ensure!(changed.rows_affected() == 1, "POLICY_ID_REUSED");
    }
    tx.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn parallel_ledger_bootstrap_is_idempotent_and_leaves_platform_intact() {
        let Some(pool) = crate::applications::database_tests::test_pool().await else {
            return;
        };
        let url = std::env::var("OPSWEAVE_TEST_DATABASE_URL").unwrap();
        let ledger = "SELECT version,checksum FROM public._sqlx_migrations ORDER BY version";
        let before: Vec<(i64, Vec<u8>)> = sqlx::query_as(ledger).fetch_all(&pool).await.unwrap();
        assert!(!before.is_empty());
        let (a, b) = tokio::join!(migrate(&url), migrate(&url));
        a.unwrap();
        b.unwrap();
        crate::db::migrate(&pool).await.unwrap();
        let after: Vec<(i64, Vec<u8>)> = sqlx::query_as(ledger).fetch_all(&pool).await.unwrap();
        assert_eq!(before, after);
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM ops_observe._sqlx_migrations WHERE success AND version=1",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(count, 1);
    }
}
