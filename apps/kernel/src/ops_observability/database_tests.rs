use super::*;
use axum::extract::{Path, Query};
use serde_json::{json, Value};
use uuid::Uuid;

// One real PG fixture exercises the projections together. A STOP/READY row is
// deliberate: a stop request does not imply the runtime has already stopped.
#[tokio::test]
async fn ops_views_agree_on_start_rows_and_bound_history_by_observation() {
    let Some(db) = crate::applications::database_tests::test_pool().await else {
        return;
    };
    let id = Uuid::new_v4();
    sqlx::query(
        r#"WITH account AS (
            INSERT INTO kernel.users (id,email,display_name,password_hash,role)
              VALUES ($1,$1::uuid::text || '@example.invalid','Ops reader','x','viewer') RETURNING id
        ), access AS (
            INSERT INTO kernel.application_grants (user_id,application_id)
              SELECT id,'opsweave.ops' FROM account
        ), node AS (
            INSERT INTO kernel.nodes (id,name,control_token_hash,data_token,os,arch,status)
              VALUES ($1,$1::uuid::text,'fixture','fixture','linux','test','READY') RETURNING id
        ), package AS (
            INSERT INTO kernel.plugin_packages (package_id,plugin_id,version,schema_version,publisher,
              manifest,artifact_digest,bundle_digest,payload_digest,status,signature_state)
              VALUES ($1,$1::uuid::text,'1.0.0','1.1','fixture','{}','test',$1::uuid::text,'test','INSTALLED','VERIFIED')
              RETURNING package_id,plugin_id
        ), deployment AS (
            INSERT INTO kernel.plugin_deployments (id,plugin_id,package_id,version,desired_replicas,generation,placement,resources,status)
              SELECT $1,plugin_id,package_id,'1.0.0',1,1,'{}','{}','READY' FROM package RETURNING id
        )
        INSERT INTO kernel.plugin_instances (id,deployment_id,node_id,slot,deployment_generation,desired_action,state)
          SELECT gen_random_uuid(),deployment.id,node.id,slot,1,action,'READY'
          FROM deployment CROSS JOIN node CROSS JOIN (VALUES (0,'START'),(1,'STOP')) AS v(slot,action)"#,
    ).bind(id).execute(&db).await.unwrap();
    sqlx::query(
        r#"INSERT INTO kernel.node_resource_samples (node_id,generation,observed_at,sampled_at,cpu_utilization)
           SELECT $1,gen,t,t - interval '1 day',cpu FROM
           (VALUES (0,1,0.99),(1,1,0.2),(2,1,0.4),(3,2,NULL),(4,2,0.98)) v(i,gen,cpu)
           CROSS JOIN LATERAL (SELECT '2026-01-01 00:00Z'::timestamptz+i*interval '1 minute' AS t) samples"#,
    ).bind(id).execute(&db).await.unwrap();

    let app = AppState::new(crate::config::Config::from_env(), db.clone(), vec![0; 32]).unwrap();
    let auth = AuthUser {
        user_id: id,
        email: format!("{id}@example.invalid"),
        display_name: "Ops reader".into(),
        role: opsweave_contracts::Role::Viewer,
        session_id: Uuid::new_v4(),
        csrf_token: String::new(),
        via_cookie: false,
    };
    let records = fleet(State(app.clone()), auth.clone()).await.unwrap().0;
    let summary = records.nodes.into_iter().find(|r| r.id == id).unwrap();
    let detail = node_detail(State(app.clone()), auth.clone(), Path(id))
        .await
        .unwrap()
        .0;
    let rows = node_instances(State(app.clone()), auth.clone(), Path(id))
        .await
        .unwrap()
        .0;
    assert_eq!(rows.len(), 1);
    for view in [summary, detail] {
        assert_eq!((view.instances_ready, view.instances_total), (1, 1));
    }
    let query = |resolution: &str, from: &str, to: &str| {
        let q =
            serde_json::from_value(json!({"resolution":resolution,"from":from,"to":to})).unwrap();
        node_history(State(app.clone()), auth.clone(), Path(id), Ok(Query(q)))
    };
    let start = "2026-01-01T00:01:00Z";
    let end = "2026-01-01T00:03:00Z";
    let raw = serde_json::to_value(query("raw", start, end).await.unwrap().0).unwrap();
    assert_eq!(raw.as_array().unwrap().len(), 3);
    assert_eq!(raw[0]["observedAt"], end);
    assert_eq!(raw[2]["observedAt"], start);
    assert_eq!(raw[0]["sampledAt"], "2025-12-31T00:03:00Z");
    assert_eq!(raw[0]["generation"], 2);
    assert!(raw[0]["cpuUtilization"].is_null());
    let buckets: Value = serde_json::to_value(query("hour", start, end).await.unwrap().0).unwrap();
    assert_eq!(buckets.as_array().unwrap().len(), 2);
    assert_eq!(buckets[0]["generation"], 2);
    assert!(buckets[0]["cpuUtilization"].is_null());
    assert_eq!(buckets[1]["generation"], 1);
    assert!((buckets[1]["cpuUtilization"].as_f64().unwrap() - 0.3).abs() < 1e-6);
    assert!(query("raw", "2026-01-01T00:10:00Z", "2026-01-01T00:12:00Z")
        .await
        .unwrap()
        .0
        .is_empty());
    for err in [
        query("bad", start, end).await,
        query("hour", end, start).await,
    ] {
        assert_eq!(err.unwrap_err().code, "INVALID_REQUEST");
    }
    sqlx::query("UPDATE kernel.nodes SET revoked_at=now() WHERE id=$1")
        .bind(id)
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(query("raw", start, end).await.unwrap_err().status, 404);
    for stmt in [
        "DELETE FROM kernel.plugin_deployments WHERE id=$1",
        "DELETE FROM kernel.plugin_packages WHERE package_id=$1",
        "DELETE FROM kernel.nodes WHERE id=$1",
        "DELETE FROM kernel.users WHERE id=$1",
    ] {
        sqlx::query(stmt).bind(id).execute(&db).await.unwrap();
    }
}
