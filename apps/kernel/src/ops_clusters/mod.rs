//! Optional Ops application. Disabled by default, without a platform schema change.
mod apply;
#[cfg(test)]
mod database_tests;
mod dispatch;
mod history;
mod http;
mod pg;
mod policy;
mod projection;
mod retention;
mod worker;

use crate::error::AppError;
pub(crate) use http::routes;
const PROBE: &str = "opsweave.http-probe";

fn missing() -> AppError {
    AppError::new(
        axum::http::StatusCode::NOT_FOUND,
        "CLUSTER_NOT_FOUND",
        "cluster not found",
    )
}

fn unavailable() -> AppError {
    AppError::unavailable("OBSERVATION_UNAVAILABLE", "cluster observation unavailable")
}

use crate::state::AppState;
use policy::Policy;
use std::{env, path::PathBuf, sync::Arc, time::Duration};
use uuid::Uuid;

#[derive(Clone, Default)]
pub(crate) enum Mode {
    #[default]
    Off,
    Unavailable,
    Read,
    Collect(Arc<Policy>, Uuid),
}

impl Mode {
    pub(crate) async fn start(state: &AppState) -> Self {
        let mode = env::var("OPSWEAVE_CLUSTER_OBSERVATION_MODE");
        let result = match mode.as_deref() {
            Err(env::VarError::NotPresent) | Ok("off") => return Self::Off,
            Ok("read") => Self::init(state, None).await,
            Ok("collect") => {
                let path = PathBuf::from(
                    env::var_os("OPSWEAVE_HTTP_PROBE_POLICY_FILE").unwrap_or_default(),
                );
                match Policy::read(&path, &state.config) {
                    Ok(policy) => Self::init(state, Some(policy)).await,
                    Err(code) => Err(code),
                }
            }
            _ => Err("OBSERVATION_MODE_INVALID"),
        };
        result.unwrap_or_else(|code| {
            tracing::error!(code, "cluster observation unavailable");
            Self::Unavailable
        })
    }

    async fn init(state: &AppState, policy: Option<Policy>) -> Result<Self, &'static str> {
        tokio::time::timeout(
            Duration::from_secs(40),
            pg::migrate(&state.config.database_url),
        )
        .await
        .map_err(|_| "MIGRATION_TIMEOUT")?
        .map_err(|_| "MIGRATION_FAILED")?;
        let Some(policy) = policy else {
            return Ok(Self::Read);
        };
        let run = Uuid::new_v4();
        pg::activate(&state.db, &policy, run).await.map_err(|e| {
            if e.to_string() == "POLICY_ID_REUSED" {
                "POLICY_ID_REUSED"
            } else {
                "POLICY_SYNC_FAILED"
            }
        })?;
        Ok(Self::Collect(Arc::new(policy), run))
    }
}
