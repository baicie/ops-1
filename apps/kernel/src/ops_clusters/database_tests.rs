use super::*;
use axum::{
    body::{to_bytes, Body},
    http::Request,
    Extension, Router,
};
use serde_json::{json, Value};
use tower::ServiceExt;

async fn call(
    app: &Router,
    uri: &str,
    session: &str,
    payload: Option<&Value>,
    csrf: bool,
) -> (u16, Value) {
    send(app, uri, session, payload, csrf, false).await
}

async fn send(
    app: &Router,
    uri: &str,
    session: &str,
    payload: Option<&Value>,
    csrf: bool,
    history_preview: bool,
) -> (u16, Value) {
    let mut builder = Request::builder()
        .method(if payload.is_some() { "PUT" } else { "GET" })
        .uri(uri)
        .header("cookie", format!("opsweave_session={session}"))
        .header("content-type", "application/json");
    if history_preview {
        builder = builder.header("x-opsweave-history-preview", "1");
    }
    if csrf {
        builder = builder.header("x-csrf-token", "cluster-test")
    }
    let reply = app
        .clone()
        .oneshot(
            builder
                .body(Body::from(
                    payload.map(Value::to_string).unwrap_or_default(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(reply.headers()["cache-control"], "private, no-store");
    let status = reply.status().as_u16();
    (
        status,
        serde_json::from_slice(&to_bytes(reply.into_body(), 65536).await.unwrap()).unwrap(),
    )
}

#[tokio::test]
async fn role_scope_idempotence_and_concurrent_revisions() {
    let Some(pool) = crate::applications::database_tests::test_pool().await else {
        return;
    };
    let mut config = crate::config::Config::from_env();
    config.database_url = std::env::var("OPSWEAVE_TEST_DATABASE_URL").unwrap();
    config.environment = crate::config::Environment::Development;
    config.bind = "127.0.0.1:0".to_owned();
    let state = AppState::new(config, pool.clone(), vec![0; 32]).unwrap();
    let ws = Uuid::new_v4();
    let id = Uuid::new_v4();
    let user = Uuid::new_v4();
    let node = Uuid::new_v4();
    let col = Uuid::new_v4();
    let session = Uuid::new_v4().to_string();
    sqlx::query("WITH org AS (INSERT INTO kernel.business_workspaces(workspace_id,key,name)
            VALUES($1,'c-'||$1::uuid::text,'Pilot') RETURNING workspace_id),
        actor AS (INSERT INTO kernel.users(id,email,display_name,password_hash,role)
            VALUES($2,$2::uuid::text || '@example.invalid','Pilot','test','admin') RETURNING id),
        auth AS (INSERT INTO kernel.sessions(id,user_id,token_hash,csrf_token,expires_at)
             SELECT gen_random_uuid(),id,$3,'cluster-test',now()+interval '1 hour' FROM actor),
        node AS (INSERT INTO kernel.nodes(id,name,control_token_hash,data_token,os,arch,status)
             VALUES($4,$4::uuid::text,$4::uuid::text,'test','linux','test','READY'))
        INSERT INTO kernel.business_workspace_members(workspace_id,user_id) SELECT workspace_id,id FROM org CROSS JOIN actor")
        .bind(ws).bind(user).bind(crate::auth::hash_token(&session)).bind(node).execute(&pool).await.unwrap();
    let p1 = Uuid::new_v4();
    let p2 = Uuid::new_v4();
    let target = Uuid::new_v4();
    let policy = json!({"version":1,"workspaceId":ws,"collectors":[{"collectorId":col,"nodeId":node,"name":"Probe"}],
       "profiles":[{"collectorId":col,"profileId":p1,"destination":{"host":"a.example.invalid","ipv4":"10.0.0.5","port":443,"path":"/health","tls":"VERIFY"}},
                   {"collectorId":col,"profileId":p2,"destination":{"host":"b.example.invalid","ipv4":"10.0.0.6","port":443,"path":"/health","tls":"VERIFY"}}]});
    let policy = serde_json::from_value::<Policy>(policy).unwrap();
    let mode = Mode::init(&state, Some(policy)).await.unwrap();
    let base = crate::routes::build(state.clone());
    let app = base.clone().layer(Extension(mode.clone()));
    let uri = format!("/api/v1/apps/opsweave.ops/workspaces/{ws}/clusters");
    let detail = format!("{uri}/{id}");
    let cfg = format!("{detail}/configuration");
    let req = json!({"expectedRevision":0,"name":"API","targets":[
        {"name":"Orders","enabled":true,"targetId":target,"profileId":p1},
        {"name":"Search","enabled":true,"targetId":Uuid::new_v4(),"profileId":p2}]});
    assert_eq!(call(&app, &uri, "invalid", None, false).await.0, 401);
    assert_eq!(
        call(&app, &uri, &session, None, false).await.1["code"],
        "APPLICATION_FORBIDDEN"
    );
    sqlx::query("INSERT INTO kernel.application_grants(application_id,user_id,permissions) VALUES('opsweave.ops',$1,'{}')").bind(user).execute(&pool).await.unwrap();
    assert_eq!(
        call(&app, &uri, &session, None, false).await.1["code"],
        "APPLICATION_PERMISSION_FORBIDDEN"
    );
    let grant = |perms: &'static str| {
        sqlx::query("UPDATE kernel.application_grants SET permissions=string_to_array($2,',') WHERE user_id=$1 AND application_id='opsweave.ops'").bind(user).bind(perms).execute(&pool)
    };
    grant("clusters.read").await.unwrap();
    assert_eq!(call(&app, &cfg, &session, None, false).await.0, 403);
    assert_eq!(
        call(&app, &uri, &session, None, false).await.1["items"],
        json!([])
    );
    assert_eq!(
        call(
            &app,
            &uri.replace(&ws.to_string(), &id.to_string()),
            &session,
            None,
            false
        )
        .await
        .0,
        404
    );
    grant("clusters.read,clusters.manage").await.unwrap();
    assert_eq!(
        call(&app, &detail, &session, Some(&req), false).await.1["code"],
        "CSRF_FAILED"
    );
    let read = base.clone().layer(Extension(Mode::Read));
    assert_eq!(
        call(&base, &uri, &session, None, false).await.1["code"],
        "OBSERVATION_DISABLED"
    );
    assert_eq!(
        call(&read, &detail, &session, Some(&req), true).await.1["code"],
        "OBSERVATION_READ_ONLY"
    );
    let created = call(&app, &detail, &session, Some(&req), true).await;
    assert_eq!(created.0, 201, "{created:?}");
    assert_eq!(
        call(&app, &detail, &session, Some(&req), true).await.1["result"],
        "UNCHANGED"
    );
    assert_eq!(
        call(&app, &cfg, &session, None, false).await.1["revision"],
        1
    );
    let snapshot = call(&app, &detail, &session, None, false).await.1;
    assert_eq!(snapshot["cluster"]["state"], "UNKNOWN", "{snapshot}");
    assert!(!snapshot.to_string().contains("profileId"));
    assert_eq!(
        call(&read, &detail, &session, None, false).await.1["targets"][0]["reason"],
        "COLLECTION_PAUSED"
    );
    let mut a = req.clone();
    a["expectedRevision"] = json!(1);
    a["targets"].as_array_mut().unwrap().pop();
    assert_eq!(
        call(&app, &detail, &session, Some(&a), true).await.1["code"],
        "TARGET_OMITTED"
    );
    a = req.clone();
    a["expectedRevision"] = json!(1);
    a["name"] = json!("Renamed");
    let mut b = a.clone();
    b["name"] = json!("Other");
    let (ra, rb) = tokio::join!(
        call(&app, &detail, &session, Some(&a), true),
        call(&app, &detail, &session, Some(&b), true)
    );
    let mut codes = [ra.0, rb.0];
    codes.sort();
    assert_eq!(codes, [200, 409]);
    b["expectedRevision"] = json!(2);
    b["targets"][0]["profileId"] = json!(p2);
    b["targets"][1]["profileId"] = json!(p1);
    assert_eq!(
        call(&app, &detail, &session, Some(&b), true).await.1["revision"],
        3
    );
    assert_eq!(
        call(&app, &detail, &session, None, false).await.1["targets"][0]["bindingGeneration"],
        2
    );
    let Mode::Collect(policy, run) = mode else {
        unreachable!()
    };
    let preview = read.clone().layer(Extension(history::Preview));
    // Even with server opt-in, preview must not be usable on a non-local bind.
    // This router is only exercised via ServiceExt, with no TCP listener.
    let mut external = state.clone();
    Arc::make_mut(&mut external.config).bind = "0.0.0.0:8080".to_owned();
    let external = crate::routes::build(external)
        .layer(Extension(Mode::Read))
        .layer(Extension(history::Preview));
    let runner = worker::Runner { state, policy, run };
    exercise_scheduler(&runner, &app, &session, &detail, target).await;
    grant("clusters.read").await.unwrap();
    let endpoint = format!("{detail}/targets/{target}/history");
    assert_eq!(
        call(&external, &endpoint, &session, None, false).await.1["code"],
        "OBSERVATION_DISABLED"
    );
    assert!(send(&external, &detail, &session, None, false, true)
        .await
        .1
        .get("historyEnabled")
        .is_none());
    let scope = history::Scope {
        user,
        workspace: ws,
        cluster: id,
        target,
    };
    exercise_history_window(&runner, scope).await;
    let next = exercise_history(&runner, &preview, &session, &detail, &endpoint, target).await;
    // A still-valid continuation grants neither workspace access nor read permission.
    assert_eq!(call(&preview, &next, &session, None, false).await.0, 200);
    sqlx::query(
        "DELETE FROM kernel.business_workspace_members WHERE workspace_id=$1 AND user_id=$2",
    )
    .bind(ws)
    .bind(user)
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(call(&preview, &next, &session, None, false).await.0, 404);
    sqlx::query(
        "INSERT INTO kernel.business_workspace_members(workspace_id,user_id) VALUES ($1,$2)",
    )
    .bind(ws)
    .bind(user)
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(call(&preview, &next, &session, None, false).await.0, 200);
    grant("clusters.manage").await.unwrap();
    assert_eq!(call(&preview, &next, &session, None, false).await.0, 403);
    assert_eq!(call(&app, &detail, &session, None, false).await.0, 403);
    let leaks:bool=sqlx::query_scalar("SELECT EXISTS(SELECT FROM kernel.audit_events WHERE actor_id=$1 AND (details::text LIKE '%Orders%' OR details::text LIKE '%profileId%'))").bind(user.to_string()).fetch_one(&pool).await.unwrap();
    assert!(!leaks);
    // Only fixture rows in the isolated database; no application delete path.
    let mut tx = pool.begin().await.unwrap();
    for table in [
        "attempts",
        "bindings",
        "targets",
        "clusters",
        "profiles",
        "collectors",
    ] {
        sqlx::query(&format!(
            "DELETE FROM ops_observe.{table} WHERE workspace_id=$1"
        ))
        .bind(ws)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    sqlx::query("DELETE FROM kernel.nodes WHERE id=$1")
        .bind(node)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("DELETE FROM kernel.business_workspaces WHERE workspace_id=$1")
        .bind(ws)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("DELETE FROM kernel.users WHERE id=$1")
        .bind(user)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

// Use a real route graph, but never make a network call from the DB test.
async fn exercise_scheduler(
    runner: &worker::Runner,
    app: &Router,
    session: &str,
    uri: &str,
    target: Uuid,
) {
    use dispatch::Outcome;
    let pool = &runner.state.db;
    let node = runner.policy.collectors[0].node_id;
    let ws = runner.policy.workspace_id;
    let package = Uuid::new_v4();
    // Each test owns its package and the isolated test DB's sole pilot activation.
    sqlx::query("WITH publisher AS (
        INSERT INTO kernel.trusted_publishers(publisher_id,public_key_hex,fingerprint,trust_state)
        VALUES ($1::uuid::text,'00','00','TRUSTED') RETURNING publisher_id),
      pkg AS (INSERT INTO kernel.plugin_packages(package_id,plugin_id,version,schema_version,publisher,manifest,
        artifact_digest,bundle_digest,payload_digest,status,signature_state)
        SELECT $1,$2,'0.0.1','1.1',publisher_id,'{}',publisher_id,publisher_id,publisher_id,'INSTALLED','VERIFIED'
        FROM publisher RETURNING package_id),
      dep AS (INSERT INTO kernel.plugin_deployments(id,plugin_id,package_id,version,desired_replicas,generation,placement,resources,status)
        SELECT $1,$2,package_id,'0.0.1',1,1,'{\"nodeSelector\":{\"purpose\":\"pilot\"}}','{}','ACTIVE' FROM pkg RETURNING id),
      rev AS (INSERT INTO kernel.activation_revisions(id,plugin_id,package_id,version,deployment_id,generation,status,policy_digest,activated_at)
        SELECT $1,$2,$1,'0.0.1',id,1,'ACTIVE','test',now() FROM dep),
      inst AS (INSERT INTO kernel.plugin_instances(id,deployment_id,node_id,slot,deployment_generation,desired_action,state)
        SELECT $1,id,$3,0,1,'START','READY' FROM dep)
      UPDATE kernel.nodes SET labels='{\"purpose\":\"pilot\"}',data_endpoint='https://127.0.0.1:9105',generation=1,last_seen_at=clock_timestamp()
        WHERE id=$3").bind(package).bind(PROBE).bind(node).execute(pool).await.unwrap();
    retention::check(pool, runner.run, true).await.unwrap();
    for invalid in [
        "desired_replicas=2",
        "generation=2",
        "placement='{}'",
        "placement='{\"nodeSelector\":{\"purpose\":\"other\"}}'",
    ] {
        let mut tx = pool.begin().await.unwrap();
        sqlx::query(&format!(
            "UPDATE kernel.plugin_deployments SET {invalid} WHERE id=$1"
        ))
        .bind(package)
        .execute(&mut *tx)
        .await
        .unwrap();
        assert!(
            crate::gateway::pinned_route(&mut tx, &runner.state.config, PROBE, node, true)
                .await
                .unwrap()
                .is_none(),
            "{invalid}"
        );
        tx.rollback().await.unwrap();
    }
    runner.refresh().await.unwrap();
    let view = || async {
        let (status, data) = call(app, uri, session, None, false).await;
        assert_eq!(status, 200, "{data}");
        data["targets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["targetId"] == json!(target))
            .unwrap()
            .clone()
    };
    let due = || async {
        sqlx::query("UPDATE ops_observe.targets SET next_due_at=CASE WHEN target_id=$2
            THEN clock_timestamp() ELSE clock_timestamp()+interval '1 hour' END WHERE workspace_id=$1")
            .bind(ws).bind(target).execute(pool).await.unwrap();
    };
    let reply = |code| {
        Some(Outcome {
            reason: if code == 200 {
                "HTTP_OK"
            } else {
                "HTTP_STATUS"
            },
            occurred_at: Some(chrono::Utc::now()),
            duration_ms: Some(3),
            http_status: Some(code),
        })
    };
    assert_eq!(view().await["state"], "NO_DATA");
    due().await;
    let (a, b) = tokio::join!(runner.claim(), runner.claim());
    let c = a.unwrap().xor(b.unwrap()).expect("one claimant");
    assert!(runner.fence(&c, None).await.unwrap().is_some());
    runner.fence(&c, reply(503)).await.unwrap();
    let err = view().await;
    assert_eq!(err["state"], "UNHEALTHY", "{err}");
    runner.fence(&c, reply(200)).await.unwrap();
    assert_eq!(view().await, err);
    due().await;
    let c = runner.claim().await.unwrap().unwrap();
    runner
        .fence(&c, Some(Outcome::failure("PROBE_UNAVAILABLE")))
        .await
        .unwrap();
    let gap = view().await;
    assert_eq!(gap["state"], "UNKNOWN");
    assert_eq!(gap["lastHttp"]["httpStatus"], 503);
    assert_eq!(gap["lastAttempt"]["reason"], "PROBE_UNAVAILABLE");
    due().await;
    let c = runner.claim().await.unwrap().unwrap();
    let trust = |value: &'static str| {
        sqlx::query("UPDATE kernel.trusted_publishers SET trust_state=$2 WHERE publisher_id=$1")
            .bind(package.to_string())
            .bind(value)
            .execute(pool)
    };
    trust("REVOKED").await.unwrap();
    assert_eq!(view().await["reason"], "COLLECTOR_UNAVAILABLE");
    runner.refresh().await.unwrap();
    trust("TRUSTED").await.unwrap();
    runner.refresh().await.unwrap();
    runner.fence(&c, reply(200)).await.unwrap();
    let awaiting = view().await;
    assert_eq!(awaiting["state"], "NO_DATA");
    assert_eq!(awaiting["lastHttp"]["httpStatus"], 503);
    due().await;
    let c = runner.claim().await.unwrap().unwrap();
    runner.fence(&c, reply(200)).await.unwrap();
    assert_eq!(view().await["state"], "HEALTHY");
    sqlx::query(
        "UPDATE ops_observe.attempts SET observed_at=now()-interval '25 hours'
        WHERE workspace_id=$1 AND phase<>'IN_FLIGHT'",
    )
    .bind(ws)
    .execute(pool)
    .await
    .unwrap();
    retention::check(pool, runner.run, false).await.unwrap();
    assert_eq!(view().await["reason"], "STALE");
    let left: i64 =
        sqlx::query_scalar("SELECT count(*) FROM ops_observe.attempts WHERE workspace_id=$1")
            .bind(ws)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(left, 1);
    due().await;
    let c = runner.claim().await.unwrap().unwrap();
    pg::activate(pool, &runner.policy, Uuid::new_v4())
        .await
        .unwrap();
    runner.fence(&c, reply(503)).await.unwrap();
    assert!(runner.claim().await.unwrap().is_none());
    assert_eq!(view().await["lastHttp"]["httpStatus"], 200);
    let reason: String =
        sqlx::query_scalar("SELECT reason FROM ops_observe.attempts WHERE attempt_id=$1")
            .bind(c.attempt_id)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(reason, "RESTART");
    for (table, column) in [
        ("plugin_instances", "id"),
        ("activation_revisions", "id"),
        ("plugin_deployments", "id"),
        ("plugin_packages", "package_id"),
    ] {
        sqlx::query(&format!("DELETE FROM kernel.{table} WHERE {column}=$1"))
            .bind(package)
            .execute(pool)
            .await
            .unwrap();
    }
    sqlx::query("DELETE FROM kernel.trusted_publishers WHERE publisher_id=$1")
        .bind(package.to_string())
        .execute(pool)
        .await
        .unwrap();
}

// Same isolated database and authorized session as the real scheduler test.
// The scheduler has already retained one out-of-window HTTP fact and discarded
// a reply after restart. Neither belongs in this target's history.
async fn exercise_history(
    runner: &worker::Runner,
    preview: &Router,
    session: &str,
    detail: &str,
    endpoint: &str,
    target: Uuid,
) -> String {
    let ws = runner.policy.workspace_id;
    let pool = &runner.state.db;
    let get = async |uri: &str| call(preview, uri, session, None, false).await;
    assert!(get(detail).await.1.get("historyEnabled").is_none());
    assert_eq!(
        send(preview, detail, session, None, false, true).await.1["historyEnabled"],
        true
    );
    assert_eq!(call(preview, endpoint, "invalid", None, false).await.0, 401);
    let wrong = endpoint.replace(&ws.to_string(), &Uuid::new_v4().to_string());
    assert_eq!(get(&wrong).await.0, 404);
    let wrong = endpoint.replace(&target.to_string(), &Uuid::new_v4().to_string());
    assert_eq!(get(&wrong).await.0, 404);
    let full_day = format!("{endpoint}?hours=24");
    let (status, empty) = get(&full_day).await;
    assert_eq!(status, 200, "{empty}");
    assert_eq!(empty["items"], json!([]));
    assert_eq!(empty["nextCursor"], Value::Null);
    assert_eq!(
        get(&format!("{endpoint}?hours=25")).await.1["code"],
        "HISTORY_QUERY_INVALID"
    );

    // A day-old row, a six-hour row and a short outage. Deliberately skip a
    // scheduled slot and switch route and binding on separate boundaries.
    sqlx::query("WITH source(seq, age_s, gen, epoch, code) AS (VALUES
          (1000, 86300, 1, 1, 200), (1001, 7200, 1, 1, 503),
          (1002, 180, 2, 2, 200), (1003, 120, 2, 2, 503),
          (1004, 90, 2, 2, NULL), (1005, 60, 2, 3, 200)
        ), samples AS (SELECT *,now()-age_s*interval '1 second' AS slot FROM source)
        INSERT INTO ops_observe.attempts(workspace_id,target_id,seq,attempt_id,generation,
          route_epoch,route_key,collector_name,scheduled_at,claimed_at,deadline_at,
          phase,observed_at,occurred_at,reason,duration_ms,http_status)
        SELECT $1,$2,seq,gen_random_uuid(),gen,epoch,'private-route','Probe',slot,slot,slot+interval '6 seconds',
          'SETTLED',slot+interval '3 seconds',slot,
          CASE code WHEN 503 THEN 'HTTP_STATUS' WHEN 200 THEN 'HTTP_OK' ELSE 'TIMEOUT' END,
          CASE WHEN code IS NULL THEN 3000 ELSE 20 END, code FROM samples")
        .bind(ws).bind(target).execute(pool).await.unwrap();

    let page_one = format!("{endpoint}?limit=2");
    let (status, first) = get(&page_one).await;
    assert_eq!(status, 200, "{first}");
    assert_eq!(first["hours"], 1);
    assert_eq!(first["items"].as_array().unwrap().len(), 2);
    assert_eq!(first["items"][0]["observation"]["httpStatus"], 200);
    assert_eq!(first["items"][0]["olderBoundary"], "ROUTE_CHANGED");
    assert_eq!(first["items"][1]["observation"]["httpStatus"], Value::Null);
    assert_eq!(first["items"][1]["observation"]["reason"], "TIMEOUT");
    assert_eq!(first["items"][1]["olderBoundary"], Value::Null);
    assert!(!first.to_string().contains("private-route"));
    let token = first["nextCursor"].as_str().unwrap();
    assert_eq!(token.len(), 75);
    let next = format!("{page_one}&cursor={token}");
    let stale = format!("{next}&hours=6");
    assert_eq!(get(&stale).await.1["code"], "HISTORY_CURSOR_INVALID");
    assert_eq!(
        get(&format!("{next}a")).await.1["code"],
        "HISTORY_CURSOR_INVALID"
    );

    // Newer facts arriving between pages must not move the anchor.
    sqlx::query("INSERT INTO ops_observe.attempts(workspace_id,target_id,seq,attempt_id,generation,
          route_epoch,route_key,collector_name,scheduled_at,claimed_at,deadline_at,
          phase,observed_at,occurred_at,reason,duration_ms,http_status)
        VALUES ($1,$2,1006,gen_random_uuid(),2,3,'private-route','Probe',now()-interval '1 second',
          now(),now()+interval '6 seconds','SETTLED',now()-interval '1 second',now()-interval '1 second',
          'HTTP_OK',30,200)")
        .bind(ws).bind(target).execute(pool).await.unwrap();
    let second = get(&next).await.1;
    assert_eq!(first["asOf"], second["asOf"]);
    assert_eq!(second["items"].as_array().unwrap().len(), 2);
    assert_eq!(second["items"][0]["observation"]["httpStatus"], 503);
    assert_eq!(second["items"][0]["olderBoundary"], "GAP");
    assert_eq!(second["items"][1]["observation"]["httpStatus"], 200);
    assert_eq!(second["nextCursor"], Value::Null);
    assert_eq!(get(&next).await.1, second);
    assert_eq!(
        get(&format!("{endpoint}?hours=6")).await.1["items"]
            .as_array()
            .unwrap()
            .len(),
        6
    );
    let day = get(&full_day).await.1;
    assert_eq!(day["items"].as_array().unwrap().len(), 7);
    assert_eq!(day["items"][4]["olderBoundary"], "BINDING_CHANGED");
    let third = get(&format!("{endpoint}?limit=1")).await.1;
    assert_eq!(third["items"][0]["olderBoundary"], "GAP");
    // Simulate retention affecting the last unread row.
    sqlx::query(
        "DELETE FROM ops_observe.attempts WHERE workspace_id=$1 AND target_id=$2 AND seq=1002",
    )
    .bind(ws)
    .bind(target)
    .execute(pool)
    .await
    .unwrap();
    assert_eq!(get(&next).await.1["code"], "HISTORY_CURSOR_INVALID");
    let fresh = get(&page_one).await.1;
    format!(
        "{page_one}&cursor={}",
        fresh["nextCursor"].as_str().unwrap()
    )
}

// Use the same transaction clock for fixture creation and the query. A row
// with the same displayed millisecond as "from" must be excluded even if PG
// retained more fractional digits. A future sample and an open attempt are
// excluded too. The other 119 attempts span two pages at the default limit.
async fn exercise_history_window(runner: &worker::Runner, scope: history::Scope) {
    let mut tx = runner.state.db.begin().await.unwrap();
    sqlx::query("WITH slots AS (
        SELECT n, date_trunc('milliseconds', now()) - (120 - n) * interval '30 seconds' AS slot
        FROM generate_series(0,121) AS n
    )
    INSERT INTO ops_observe.attempts(workspace_id,target_id,seq,attempt_id,generation,
          route_epoch,route_key,collector_name,scheduled_at,claimed_at,deadline_at,
          phase,observed_at,occurred_at,reason,duration_ms,http_status)
    SELECT $1,$2,2000+n,gen_random_uuid(),2,1,'private-route','Probe',slot,slot,slot+interval '6 seconds',
           CASE WHEN n=120 THEN 'IN_FLIGHT' ELSE 'SETTLED' END,
           CASE WHEN n!=120 THEN slot+interval '999 microseconds' END,
           CASE WHEN n!=120 THEN slot END,
           CASE WHEN n!=120 THEN 'HTTP_OK' END,
           CASE WHEN n!=120 THEN n END,
           CASE WHEN n!=120 THEN 200 END
    FROM slots")
        .bind(scope.workspace).bind(scope.target).execute(&mut *tx).await.unwrap();
    let key = &runner.state.cursor_secret;
    let first = history::read(&mut tx, key, scope, "").await.unwrap();
    let cursor = first["nextCursor"].as_str().unwrap();
    let second = history::read(&mut tx, key, scope, &format!("cursor={cursor}"))
        .await
        .unwrap();
    assert_eq!(first["asOf"], second["asOf"]);
    assert!(second["nextCursor"].is_null());
    let head = first["items"].as_array().unwrap();
    let tail = second["items"].as_array().unwrap();
    assert_eq!((head.len(), tail.len()), (100, 19));
    for (index, item) in head.iter().chain(tail).enumerate() {
        assert_eq!(item["observation"]["durationMs"], 119 - index);
        assert!(item["olderBoundary"].is_null());
    }
    tx.rollback().await.unwrap();
}
