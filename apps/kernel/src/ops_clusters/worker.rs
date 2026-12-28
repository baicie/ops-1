//! A row is durable before the single network call. Only a response which still
//! belongs to the same binding, active route and time slot can move a pointer.
use super::{
    dispatch::{self, Claim, Outcome},
    pg::Tx,
    policy::Policy,
    retention, Mode, PROBE,
};
use crate::{
    gateway::{self, PinnedRoute},
    state::AppState,
};
use chrono::{DateTime, Utc};
use sqlx::{Executor, FromRow, PgPool};
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::oneshot,
    task::{JoinHandle, JoinSet},
    time::{self, MissedTickBehavior},
};
use uuid::Uuid;

pub(crate) struct Worker {
    stop: oneshot::Sender<()>,
    task: JoinHandle<()>,
}

impl Worker {
    pub(crate) async fn shutdown(self) {
        let _ = self.stop.send(());
        let mut task = self.task;
        if time::timeout(Duration::from_secs(6), &mut task)
            .await
            .is_err()
        {
            task.abort()
        }
    }
}

impl Mode {
    pub(crate) fn worker(&self, state: &AppState) -> Option<Worker> {
        let Self::Collect(policy, id) = self else {
            return None;
        };
        let (stop, rx) = oneshot::channel();
        // Do not share transport retry or proxy policy with other application
        // clients. A ticket authorizes one dispatch, including on a pooled socket.
        let mut state = state.clone();
        state.http = reqwest::Client::builder()
            .no_proxy()
            .retry(reqwest::retry::never())
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(1))
            .timeout(Duration::from_secs(4))
            .build()
            .map_err(|_| tracing::error!("observation transport unavailable"))
            .ok()?;
        let runner = Runner {
            state,
            policy: policy.clone(),
            run: *id,
        };
        Some(Worker {
            stop,
            task: tokio::spawn(runner.run(rx)),
        })
    }
}

#[derive(Clone)]
pub(super) struct Runner {
    pub state: AppState,
    pub policy: Arc<Policy>,
    pub run: Uuid,
}

type Time = DateTime<Utc>;

async fn begin(pool: &PgPool) -> anyhow::Result<Tx<'_>> {
    let mut tx = pool.begin().await?;
    tx.execute("SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='1s'")
        .await?;
    Ok(tx)
}

#[derive(FromRow)]
struct Fence {
    generation: i64,
    route_epoch: i64,
    route_key: String,
    deadline_at: Time,
    claimed_at: Time,
    seq: i64,
    binding_current: bool,
    route_current: bool,
}

impl Runner {
    async fn run(self, mut stop: oneshot::Receiver<()>) {
        let mut pending = JoinSet::new();
        let mut timer = time::interval(Duration::from_secs(1));
        timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let mut storage_due = time::Instant::now();
        let mut first = true;
        let mut warn_after = time::Instant::now();
        let mut capacity_ok = false;
        loop {
            tokio::select! {
                biased;
                _=&mut stop=>break,
                Some(done)=pending.join_next(), if !pending.is_empty()=>{
                    if !matches!(done,Ok(Ok(()))) && time::Instant::now()>=warn_after{
                        warn_after=time::Instant::now()+Duration::from_secs(60);
                        tracing::warn!("observation settlement failed; no replay");
                    }
                    continue
                }
                _=timer.tick()=>{}
            }
            let tick = async {
                if time::Instant::now() >= storage_due {
                    capacity_ok = false;
                    retention::check(&self.state.db, self.run, first).await?;
                    capacity_ok = true;
                    first = false;
                    storage_due = time::Instant::now() + Duration::from_secs(60);
                }
                if capacity_ok {
                    self.refresh().await?;
                    self.expire().await?;
                    while pending.len() < 4 {
                        let Some(claim) = self.claim().await? else {
                            break;
                        };
                        let runner = self.clone();
                        pending.spawn(async move { runner.execute(claim).await });
                    }
                }
                Ok::<_, anyhow::Error>(())
            };
            tokio::select! {
                biased;
                _=&mut stop=>break,
                result=time::timeout(Duration::from_secs(4),tick)=>{
                    if !matches!(result,Ok(Ok(()))) && time::Instant::now()>=warn_after {
                        tracing::warn!("observation tick unavailable");
                        warn_after=time::Instant::now()+Duration::from_secs(60);
                    }
                }
            }
        }
        while pending.join_next().await.is_some() {}
    }

    // One continuous route window, bounded both by heartbeat and local worker
    // liveness. A reconnect cannot extend an already expired epoch.
    pub async fn refresh(&self) -> anyhow::Result<()> {
        let ws = self.policy.workspace_id;
        let mut tx = begin(&self.state.db).await?;
        let enabled = sqlx::query(
            "SELECT 1 FROM ops_observe.runtime r
           JOIN kernel.applications a ON a.application_id='opsweave.ops'
           WHERE r.run_id=$1 AND a.enabled AND NOT r.paused AND r.capacity_until>clock_timestamp()
           FOR SHARE OF r,a",
        )
        .bind(self.run)
        .fetch_optional(&mut *tx)
        .await?
        .is_some();
        for c in &self.policy.collectors {
            let route = if enabled {
                gateway::pinned_route(&mut tx, &self.state.config, PROBE, c.node_id, true).await?
            } else {
                None
            };
            sqlx::query("UPDATE ops_observe.collectors SET
               route_epoch=route_epoch+CASE WHEN $3::text IS NOT NULL AND
                 (route_key IS DISTINCT FROM $3 OR verified_until<=clock_timestamp()) THEN 1 ELSE 0 END,
               route_key=$3,verified_until=$4,updated_at=clock_timestamp()
               WHERE workspace_id=$1 AND collector_id=$2 AND approved
                 AND EXISTS(SELECT FROM ops_observe.runtime WHERE run_id=$5)")
                .bind(ws).bind(c.collector_id).bind(route.as_ref().map(|r|&r.route_key))
                .bind(route.as_ref().map(|r|r.valid_until)).bind(self.run).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn claim(&self) -> anyhow::Result<Option<Claim>> {
        let mut tx = begin(&self.state.db).await?;
        let found = sqlx::query_as::<_, Claim>(include_str!("claim.sql"))
            .bind(self.policy.workspace_id)
            .bind(self.run)
            .bind(Uuid::new_v4())
            .fetch_optional(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(found)
    }

    async fn execute(&self, claim: Claim) -> anyhow::Result<()> {
        let Some(route) = self.fence(&claim, None).await? else {
            return Ok(());
        };
        let result = dispatch::send(&self.state, &self.policy, &route, &claim).await;
        self.fence(&claim, Some(result)).await?;
        Ok(())
    }

    // Both sides of the RPC re-read authorization and locked runtime rows. Do
    // not log or retry failed calls, including commits with unknown outcomes.
    pub async fn fence(
        &self,
        claim: &Claim,
        outcome: Option<Outcome>,
    ) -> anyhow::Result<Option<PinnedRoute>> {
        let mut tx = begin(&self.state.db).await?;
        let ws = self.policy.workspace_id;
        let Some(collector) = self
            .policy
            .collectors
            .iter()
            .find(|c| c.collector_id == claim.collector_id)
        else {
            return Ok(None);
        };
        let Some(profile) =
            self.policy.profiles.iter().find(|p| {
                p.profile_id == claim.profile_id && p.collector_id == collector.collector_id
            })
        else {
            return Ok(None);
        };
        let active=sqlx::query("SELECT 1 FROM ops_observe.runtime r
            JOIN kernel.applications a ON a.application_id='opsweave.ops'
            WHERE r.run_id=$1 AND NOT r.paused AND r.capacity_until>clock_timestamp() AND a.enabled FOR SHARE OF a,r")
            .bind(self.run).fetch_optional(&mut *tx).await?.is_some();
        let Some(row) = sqlx::query_as::<_, Fence>(include_str!("fence.sql"))
            .bind(ws)
            .bind(claim.target_id)
            .bind(claim.attempt_id)
            .bind(claim.profile_id)
            .bind(claim.collector_id)
            .bind(profile.destination.digest())
            .bind(collector.node_id)
            .fetch_optional(&mut *tx)
            .await?
        else {
            return Ok(None);
        };
        let route =
            gateway::pinned_route(&mut tx, &self.state.config, PROBE, collector.node_id, true)
                .await?;
        let now: Time = sqlx::query_scalar("SELECT clock_timestamp()")
            .fetch_one(&mut *tx)
            .await?;
        let current = active
            && row.route_current
            && row.binding_current
            && row.generation == claim.generation
            && route
                .as_ref()
                .is_some_and(|r| r.route_key == row.route_key && now < r.valid_until);
        if !current
            || now >= row.deadline_at
                && outcome
                    .as_ref()
                    .is_none_or(|r| r.reason != "ATTEMPT_EXPIRED")
        {
            if !active || route.as_ref().is_none_or(|r| r.route_key != row.route_key) {
                sqlx::query(
                    "UPDATE ops_observe.collectors SET route_key=NULL,verified_until=NULL
                   WHERE workspace_id=$1 AND collector_id=$2 AND route_epoch=$3 AND route_key=$4",
                )
                .bind(ws)
                .bind(claim.collector_id)
                .bind(row.route_epoch)
                .bind(&row.route_key)
                .execute(&mut *tx)
                .await?;
            }
            sqlx::query("UPDATE ops_observe.attempts SET phase='DISCARDED',observed_at=$2,reason='STALE_ATTEMPT'
                WHERE attempt_id=$1 AND phase='IN_FLIGHT'")
                .bind(claim.attempt_id).bind(now).execute(&mut *tx).await?;
            tx.commit().await?;
            return Ok(None);
        }
        let Some(mut result) = outcome else {
            tx.commit().await?;
            return Ok(route);
        };
        if result.occurred_at.is_some_and(|t| {
            t < row.claimed_at - chrono::Duration::seconds(1)
                || t > now + chrono::Duration::seconds(1)
        }) {
            result = Outcome::failure("CLOCK_SKEW")
        }
        sqlx::query(
            "UPDATE ops_observe.attempts SET phase='SETTLED',observed_at=$2,occurred_at=$3,
            duration_ms=$4,http_status=$5,reason=$6 WHERE attempt_id=$1 AND phase='IN_FLIGHT'",
        )
        .bind(claim.attempt_id)
        .bind(now)
        .bind(result.occurred_at)
        .bind(result.duration_ms)
        .bind(result.http_status)
        .bind(result.reason)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE ops_observe.targets SET last_attempt_seq=$3,
              last_http_seq=CASE WHEN $4 THEN $3 ELSE last_http_seq END
              WHERE workspace_id=$1 AND target_id=$2 AND binding_generation=$5
                AND (last_attempt_seq IS NULL OR last_attempt_seq<$3)",
        )
        .bind(ws)
        .bind(claim.target_id)
        .bind(row.seq)
        .bind(result.http_status.is_some())
        .bind(row.generation)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(None)
    }

    async fn expire(&self) -> anyhow::Result<()> {
        let due = sqlx::query_as::<_, Claim>(
            "SELECT a.attempt_id,a.target_id,a.generation,a.claimed_at,a.deadline_at,
             t.cluster_id,t.profile_id,p.collector_id
             FROM ops_observe.attempts a JOIN ops_observe.targets t USING(workspace_id,target_id)
             JOIN ops_observe.profiles p USING(workspace_id,profile_id)
             WHERE a.workspace_id=$1 AND a.phase='IN_FLIGHT' AND a.deadline_at<=clock_timestamp()
             ORDER BY a.deadline_at LIMIT 20",
        )
        .bind(self.policy.workspace_id)
        .fetch_all(&self.state.db)
        .await?;
        for c in due {
            self.fence(&c, Some(Outcome::failure("ATTEMPT_EXPIRED")))
                .await?;
        }
        Ok(())
    }
}
