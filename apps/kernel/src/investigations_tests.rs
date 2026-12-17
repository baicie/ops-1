mod tests {
    use super::*;
    use chrono::Timelike;
    use sqlx::postgres::PgConnectOptions;

    const REQUIRE_DATABASE_ENV: &str = "OPSWEAVE_REQUIRE_TEST_DATABASE";

    fn database_required() -> bool {
        match std::env::var(REQUIRE_DATABASE_ENV) {
            Err(std::env::VarError::NotPresent) => false,
            Err(std::env::VarError::NotUnicode(_)) => {
                panic!("{REQUIRE_DATABASE_ENV} is set but is not valid UTF-8")
            }
            Ok(value) => match value.trim().to_ascii_lowercase().as_str() {
                "" | "0" | "false" | "no" => false,
                "1" | "true" | "yes" => true,
                other => panic!(
                    "{REQUIRE_DATABASE_ENV} is set to {other:?}: use 1 to require the DB-backed tests"
                ),
            },
        }
    }

    async fn test_pool() -> Option<PgPool> {
        let url = match std::env::var("OPSWEAVE_TEST_DATABASE_URL") {
            Ok(url) => url,
            Err(std::env::VarError::NotPresent) => {
                if database_required() {
                    panic!(
                        "{REQUIRE_DATABASE_ENV} is set but OPSWEAVE_TEST_DATABASE_URL is unset: \
                         skipping these tests would count as a failure"
                    );
                }
                eprintln!(
                    "skip: OPSWEAVE_TEST_DATABASE_URL is unset and {REQUIRE_DATABASE_ENV} is not 1"
                );
                return None;
            }
            Err(std::env::VarError::NotUnicode(_)) => {
                panic!("OPSWEAVE_TEST_DATABASE_URL is set but is not valid UTF-8")
            }
        };
        let options: PgConnectOptions = url.parse().unwrap_or_else(|error| {
            panic!("OPSWEAVE_TEST_DATABASE_URL is not a PostgreSQL URL: {error}")
        });
        let pool = PgPool::connect_with(options)
            .await
            .unwrap_or_else(|error| panic!("cannot connect to the test database: {error}"));
        crate::db::migrate(&pool)
            .await
            .unwrap_or_else(|error| panic!("the test database rejected the migrations: {error:#}"));
        Some(pool)
    }

    async fn seed_user(pool: &PgPool, role: &str) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.users (id,email,display_name,password_hash,role)
             VALUES ($1,$2,$3,'not-a-real-hash',$4)",
        )
        .bind(id)
        .bind(format!("investigation-test-{id}@example.invalid"))
        .bind(format!("investigation test {role}"))
        .bind(role)
        .execute(pool)
        .await
        .unwrap();
        // Since D5 an account reads a business row only through workspace membership, and
        // a tool call re-reads that membership per call. A fixture without this row would
        // be proving the tool refuses everything, which is not what these tests are about.
        join_workspace(pool, crate::scope::legacy_workspace(), id).await;
        id
    }

    async fn join_workspace(pool: &PgPool, workspace: Uuid, user: Uuid) {
        sqlx::query(
            "INSERT INTO kernel.business_workspace_members (workspace_id,user_id)
             VALUES ($1,$2) ON CONFLICT DO NOTHING",
        )
        .bind(workspace)
        .bind(user)
        .execute(pool)
        .await
        .unwrap();
    }

    async fn seed_incident(
        pool: &PgPool,
        owner: Uuid,
        related_entity: Option<&str>,
        started_at: DateTime<Utc>,
    ) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.incidents
                 (incident_id,title,severity,status,source,related_entity,started_at,owner,
                  workspace_id)
             VALUES ($1,$2,'MAJOR','OPEN','MANUAL',$3,$4,$5,$6)",
        )
        .bind(id)
        .bind(format!("investigation test incident {id}"))
        .bind(related_entity)
        .bind(started_at)
        .bind(owner)
        .bind(crate::scope::legacy_workspace())
        .execute(pool)
        .await
        .unwrap();
        id
    }

    async fn seed_evidence(
        pool: &PgPool,
        incident_id: Uuid,
        collected_at: DateTime<Utc>,
        kind: &str,
        source: &str,
        verified_trust: &str,
    ) -> Uuid {
        let id = Uuid::new_v4();
        let (method, verified_at, verifier) = match verified_trust {
            "SOURCE_ATTESTED" => (
                "SOURCE_ADAPTER",
                Some(collected_at),
                Some("test-adapter".to_string()),
            ),
            "OPERATOR_ASSERTED" => ("OPERATOR_IDENTITY", Some(collected_at), None),
            _ => ("NONE", None, None),
        };
        sqlx::query(
            "INSERT INTO kernel.incident_evidence
                 (evidence_id, incident_id, kind, source, collected_at, content_ref,
                  claimed_trust, verified_trust, verification_method, verified_at, verifier_identity)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        )
        .bind(id)
        .bind(incident_id)
        .bind(kind)
        .bind(source)
        .bind(collected_at)
        .bind(format!("test-ref-{id}"))
        .bind(verified_trust)
        .bind(verified_trust)
        .bind(method)
        .bind(verified_at)
        .bind(verifier)
        .execute(pool)
        .await
        .unwrap();
        id
    }

    async fn seed_run(pool: &PgPool, incident_id: Uuid, scope_user: Uuid) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.investigation_runs
                 (run_id, incident_id, idempotency_key, status, provider_id, adapter_kind,
                  scope_user_id, requested_by, max_steps, max_tool_calls, tool_timeout_ms,
                  max_retries, token_budget, deadline_at)
             VALUES ($1,$2,$3,'RUNNING','test-fixture-v1','TEST_FIXTURE',$4,$4,8,12,2000,1,20000,now() + interval '30 seconds')",
        )
        .bind(id)
        .bind(incident_id)
        .bind(format!("test-key-{id}"))
        .bind(scope_user)
        .execute(pool)
        .await
        .unwrap();
        id
    }

    fn test_state(pool: &PgPool) -> crate::state::AppState {
        crate::state::AppState::new(
            crate::config::Config::from_env(),
            pool.clone(),
            b"task76-test-cursor".to_vec(),
        )
        .expect("test AppState")
    }

    async fn seed_hypothesis(pool: &PgPool, run_id: Uuid) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.investigation_hypotheses
                 (hypothesis_id, run_id, ordinal, statement, stance, confidence, reasoning,
                  adapter_kind)
             VALUES ($1,$2,1,'a test hypothesis about the record','SUPPORTED','LOW',
                     'a test reasoning sentence','TEST_FIXTURE')",
        )
        .bind(id)
        .bind(run_id)
        .execute(pool)
        .await
        .unwrap();
        id
    }

    /// Order matters, and the order is a fact about the schema rather than a test
    /// detail: a citation of an evidence row is ON DELETE RESTRICT (as the 0017 verdict
    /// snapshot is), so an incident cannot be deleted while a hypothesis still cites its
    /// evidence. Deleting the runs first cascades hypotheses and citations away, which is
    /// what lets the incident go.
    async fn cleanup(pool: &PgPool, users: &[Uuid]) {
        for user in users {
            let _ = sqlx::query(
                "DELETE FROM kernel.investigation_runs
                  WHERE scope_user_id=$1 OR requested_by=$1
                     OR incident_id IN (SELECT incident_id FROM kernel.incidents WHERE owner=$1)",
            )
            .bind(user)
            .execute(pool)
            .await;
            let _ = sqlx::query("DELETE FROM kernel.incidents WHERE owner=$1")
                .bind(user)
                .execute(pool)
                .await;
            let _ = sqlx::query("DELETE FROM kernel.users WHERE id=$1")
                .bind(user)
                .execute(pool)
                .await;
        }
    }

    // -----------------------------------------------------------------------
    // E4: the three protocol cases, from three states of real data.
    // -----------------------------------------------------------------------

    fn transcript_with(
        incident_started: DateTime<Utc>,
        rows: &[(Uuid, DateTime<Utc>, &str)],
    ) -> Transcript {
        Transcript {
            incident: Some(json!({
                "incidentId": Uuid::new_v4(),
                "title": "a test incident",
                "startedAt": incident_started,
            })),
            evidence: rows
                .iter()
                .map(|(id, collected, trust)| {
                    json!({
                        "evidenceId": id,
                        "kind": "LOG_EXCERPT",
                        "collectedAt": collected,
                        "verifiedTrust": trust,
                    })
                })
                .collect(),
            ..Default::default()
        }
    }

    #[test]
    fn an_observation_is_the_same_only_when_its_meaning_is_the_same() {
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let arguments_a = json!({ "incidentId": first, "limit": 2 });
        let arguments_b = json!({ "limit": 2, "incidentId": first });
        let same = ObservationFingerprint::success(
            TOOL_LIST_EVIDENCE,
            &arguments_a,
            "digest-a",
            &[first],
        );
        let reordered = ObservationFingerprint::success(
            TOOL_LIST_EVIDENCE,
            &arguments_b,
            "digest-a",
            &[first],
        );
        assert_eq!(
            same, reordered,
            "JSON object key order is not a new query"
        );
        assert_ne!(
            same,
            ObservationFingerprint::success(
                TOOL_LIST_EVIDENCE,
                &arguments_a,
                "digest-b",
                &[first],
            ),
            "a new result is progress even when the call is the same"
        );
        assert_ne!(
            same,
            ObservationFingerprint::success(
                TOOL_LIST_EVIDENCE,
                &arguments_a,
                "digest-a",
                &[first, second],
            ),
            "new evidence is progress even when the payload digest is unchanged"
        );
    }

    #[test]
    fn repeated_observations_stop_only_inside_one_evidence_epoch() {
        let evidence = Uuid::new_v4();
        let arguments = json!({ "incidentId": Uuid::new_v4() });
        let first = ObservationFingerprint::success(
            TOOL_GET_INCIDENT,
            &arguments,
            "same-result",
            &[evidence],
        );
        let mut observed = HashSet::new();
        let mut evidence_seen = HashSet::new();
        assert!(observation_adds_information(
            &mut observed,
            &mut evidence_seen,
            first.clone(),
            &[evidence],
        ));
        assert!(
            !observation_adds_information(
                &mut observed,
                &mut evidence_seen,
                first.clone(),
                &[evidence],
            ),
            "the same observation with no new evidence is not progress"
        );

        let new_evidence = Uuid::new_v4();
        let next = ObservationFingerprint::success(
            TOOL_GET_INCIDENT,
            &arguments,
            "next-result",
            &[evidence, new_evidence],
        );
        assert!(observation_adds_information(
            &mut observed,
            &mut evidence_seen,
            next,
            &[evidence, new_evidence],
        ));
        assert!(
            observation_adds_information(
                &mut observed,
                &mut evidence_seen,
                first,
                &[evidence],
            ),
            "new evidence starts a new epoch, so an earlier read may be meaningful again"
        );
    }

    #[test]
    fn a_repeated_failure_is_also_no_progress() {
        let arguments = json!({});
        let first = ObservationFingerprint::failure(
            TOOL_GET_RELATED,
            &arguments,
            "REFUSED",
            "SOURCE_UNAVAILABLE",
        );
        let mut observed = HashSet::new();
        let mut evidence_seen = HashSet::new();
        assert!(observation_adds_information(
            &mut observed,
            &mut evidence_seen,
            first.clone(),
            &[],
        ));
        assert!(!observation_adds_information(
            &mut observed,
            &mut evidence_seen,
            first,
            &[],
        ));
        assert!(observation_adds_information(
            &mut observed,
            &mut evidence_seen,
            ObservationFingerprint::failure(
                TOOL_GET_RELATED,
                &arguments,
                "TIMEOUT",
                "TOOL_TIMEOUT",
            ),
            &[],
        ));
    }

    #[test]
    fn the_fixture_is_deterministic() {
        let started = DateTime::parse_from_rfc3339("2026-10-01T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let rows = [(
            Uuid::new_v4(),
            started + ChronoDuration::minutes(5),
            "OPERATOR_ASSERTED",
        )];
        let a = transcript_with(started, &rows);
        let b = transcript_with(started, &rows);
        let first = fixture_hypothesis(&a);
        let second = fixture_hypothesis(&b);
        assert_eq!(first.stance, second.stance);
        assert_eq!(first.statement, second.statement);
        assert_eq!(first.supporting, second.supporting);
        assert_eq!(first.confidence, second.confidence);
    }

    #[test]
    fn max_queries_is_a_first_class_budget_with_the_database_ceiling() {
        let payload = StartInvestigationRequest {
            idempotency_key: "a-test-key-for-budget-0001".to_string(),
            provider_id: None,
            max_steps: None,
            max_tool_calls: None,
            max_queries: Some(10),
            tool_timeout_ms: None,
            max_retries: None,
            token_budget: None,
            deadline_seconds: None,
            scenario: None,
            probe_incident_id: None,
            probe_evidence_id: None,
        };
        let budget = Budget::from_request(&payload).expect("10 is inside 1..=50");
        assert_eq!(budget.max_queries, 10);
        let too_many = StartInvestigationRequest { max_queries: Some(51), ..payload };
        let failure = match Budget::from_request(&too_many) {
            Ok(_) => panic!("51 is outside the database CHECK and must be refused"),
            Err(failure) => failure,
        };
        assert_eq!(failure.code, "INVESTIGATION_LIMIT_INVALID");
    }

    #[test]
    fn reading_evidence_once_makes_its_content_visible_to_the_next_turn() {
        let evidence_id = Uuid::new_v4();
        let mut transcript = Transcript::default();
        transcript.absorb_invocation(
            TOOL_READ_EVIDENCE,
            "OK",
            Some(&json!({
                "evidenceId": evidence_id,
                "kind": "METRIC_SNAPSHOT",
                "source": "zabbix:test",
                "collectedAt": "2026-12-06T00:00:00Z",
                "verifiedTrust": "SOURCE_ATTESTED",
                "contentStatus": "STORED",
                "content": {
                    "body": "cpu 97",
                    "truncated": false,
                    "sha256": "a".repeat(64),
                    "bytes": 7,
                },
            })),
        );
        assert_eq!(transcript.evidence.len(), 1);
        assert_eq!(
            transcript.evidence[0]["evidenceId"],
            json!(evidence_id),
            "the read row must be remembered by its real id"
        );
        assert_eq!(
            transcript.evidence[0]["content"]["body"], "cpu 97",
            "the content the tool already returned must travel with the row"
        );
        // A second identical read must not duplicate the row.
        transcript.absorb_invocation(
            TOOL_READ_EVIDENCE,
            "OK",
            Some(&json!({
                "evidenceId": evidence_id,
                "kind": "METRIC_SNAPSHOT",
                "source": "zabbix:test",
                "collectedAt": "2026-12-06T00:00:00Z",
                "verifiedTrust": "SOURCE_ATTESTED",
                "contentStatus": "STORED",
                "content": { "body": "cpu 97" },
            })),
        );
        assert_eq!(transcript.evidence.len(), 1);
    }

    #[test]
    fn a_query_result_is_visible_with_its_evidence_ref_and_not_as_zero() {
        let evidence_id = Uuid::new_v4();
        let mut transcript = Transcript::default();
        transcript.absorb_invocation(
            TOOL_QUERY_METRICS,
            "OK",
            Some(&json!({
                "queryId": Uuid::new_v4(),
                "sourceRef": Uuid::new_v4(),
                "queryFingerprint": format!("sha256:{}", "b".repeat(64)),
                "outcome": "VERIFIED",
                "evidenceRef": evidence_id,
                "observedAt": "2026-12-06T00:00:00Z",
                "verification": {
                    "evidenceVerifiedTrust": "SOURCE_ATTESTED",
                    "evidenceContentStatus": "STORED",
                },
                "series": [{
                    "metricRef": "50741",
                    "status": "OBSERVED",
                    "outcome": "VERIFIED",
                    "points": [{ "observedAt": "2026-12-06T00:00:00Z", "value": 0 }],
                }],
                "observations": [],
                "warnings": [],
                "truncation": { "truncated": false, "reason": null },
            })),
        );
        assert_eq!(transcript.evidence.len(), 1);
        let row = &transcript.evidence[0];
        assert_eq!(row["evidenceId"], json!(evidence_id));
        assert_eq!(row["kind"], "QUERY_RESULT");
        assert_eq!(
            row["queryResult"]["series"][0]["points"][0]["value"], 0,
            "a real observed zero must survive the projection as zero"
        );
        assert_eq!(row["verifiedTrust"], "SOURCE_ATTESTED");
    }

    #[test]
    fn a_full_transcript_reports_how_many_evidence_rows_it_omitted() {
        let mut transcript = Transcript::default();
        for _ in 0..TRANSCRIPT_EVIDENCE_MAX_ROWS {
            let evidence_id = Uuid::new_v4();
            transcript.absorb_invocation(
                TOOL_READ_EVIDENCE,
                "OK",
                Some(&json!({
                    "evidenceId": evidence_id,
                    "kind": "METRIC_SNAPSHOT",
                    "source": "zabbix:test",
                    "collectedAt": "2026-12-06T00:00:00Z",
                    "verifiedTrust": "SOURCE_ATTESTED",
                    "contentStatus": "STORED",
                })),
            );
        }
        let extra = Uuid::new_v4();
        transcript.absorb_invocation(
            TOOL_READ_EVIDENCE,
            "OK",
            Some(&json!({
                "evidenceId": extra,
                "kind": "METRIC_SNAPSHOT",
                "source": "zabbix:test",
                "collectedAt": "2026-12-06T00:00:00Z",
                "verifiedTrust": "SOURCE_ATTESTED",
                "contentStatus": "STORED",
            })),
        );
        assert_eq!(transcript.evidence.len(), TRANSCRIPT_EVIDENCE_MAX_ROWS);
        assert_eq!(transcript.evidence_omitted, 1);
    }

    /// D3: the model protocol, against the closed vocabularies it claims to enforce.
    ///
    /// `parse_model_decision` decides what a model is allowed to have said before any of it
    /// touches a row. It had no test of its own - the acceptance script drives the FIXTURE, so
    /// every assertion about a real model's shape was an assertion about code no run had taken.
    /// These are pure: no database, no network, no credential.
    mod model_protocol {
        use super::super::*;

        fn final_with(hypotheses: Value) -> Value {
            json!({ "action": "FINAL", "hypotheses": hypotheses })
        }

        fn hypothesis(stance: &str, confidence: &str) -> Value {
            json!({
                "statement": "a statement long enough to be stored",
                "stance": stance,
                "confidence": confidence,
                "reasoning": "because the rows say so",
            })
        }

        #[test]
        fn valid_final_is_accepted_and_keeps_what_the_model_said() {
            let decision =
                parse_model_decision(&final_with(json!([hypothesis("SUPPORTED", "HIGH")])))
                    .expect("a well-formed FINAL is accepted");
            let ModelDecision::Final { hypotheses } = decision else {
                panic!("a FINAL action must parse to Final");
            };
            assert_eq!(hypotheses.len(), 1);
            assert_eq!(hypotheses[0].stance, "SUPPORTED");
            assert_eq!(hypotheses[0].confidence, "HIGH");
            assert_eq!(hypotheses[0].reasoning, "because the rows say so");
        }

        #[test]
        fn invalid_json_shape_is_refused_with_a_stable_code() {
            for body in [
                json!({}),
                json!({ "action": "THINK" }),
                json!({ "action": "FINAL" }),
                json!({ "action": "FINAL", "hypotheses": "not an array" }),
                json!({ "action": "TOOL_CALL" }),
                json!("a bare string"),
            ] {
                let failure =
                    parse_model_decision(&body).expect_err(&format!("{body} must be refused"));
                assert_eq!(failure.code, "MODEL_RESPONSE_INVALID", "for {body}");
            }
        }

        #[test]
        fn a_stance_or_confidence_outside_the_closed_set_is_refused_not_coerced() {
            // The property that matters: the answer is refused, never mapped to the nearest
            // legal value. A coerced stance would put words in the model's mouth.
            for (stance, confidence) in [
                ("CONFIRMED", "HIGH"), // the human verdict's vocabulary
                ("SUPPORTED", "CERTAIN"),
                ("PROBABLY", "HIGH"),
                ("", ""),
            ] {
                let failure =
                    parse_model_decision(&final_with(json!([hypothesis(stance, confidence)])))
                        .expect_err(&format!("{stance}/{confidence} must be refused"));
                assert_eq!(failure.code, "MODEL_RESPONSE_INVALID");
                assert!(
                    failure.message.contains("STANCES")
                        || failure.message.contains("stance must be"),
                    "the message names the closed set, got: {}",
                    failure.message
                );
            }
        }

        #[test]
        fn an_empty_hypothesis_array_parses_and_is_the_callers_problem() {
            // The parser is not where silence is refused - it reports faithfully that the model
            // said FINAL with nothing. `final_answer_outcome` is what turns that into FAILED,
            // and keeping the two apart is what lets the run record the model's actual answer.
            let decision =
                parse_model_decision(&final_with(json!([]))).expect("an empty FINAL parses");
            let ModelDecision::Final { hypotheses } = decision else {
                panic!("expected Final");
            };
            assert!(hypotheses.is_empty());
        }

        #[test]
        fn more_hypotheses_than_the_cap_are_truncated_not_refused() {
            let many: Vec<Value> = (0..TOOL_HYPOTHESIS_MAX + 3)
                .map(|_| hypothesis("UNCERTAIN", "LOW"))
                .collect();
            let decision =
                parse_model_decision(&final_with(json!(many))).expect("over-cap truncates");
            let ModelDecision::Final { hypotheses } = decision else {
                panic!("expected Final");
            };
            assert_eq!(hypotheses.len(), TOOL_HYPOTHESIS_MAX);
        }

        #[test]
        fn citations_are_parsed_as_uuids_and_junk_is_dropped_not_guessed() {
            let mut item = hypothesis("SUPPORTED", "MEDIUM");
            let real = Uuid::new_v4();
            item["supportingEvidence"] = json!([real.to_string(), "not-a-uuid", 42]);
            item["contradictingEvidence"] = json!(["also-not-a-uuid"]);
            let ModelDecision::Final { hypotheses } =
                parse_model_decision(&final_with(json!([item]))).expect("parses")
            else {
                panic!("expected Final");
            };
            assert_eq!(
                hypotheses[0].supporting,
                vec![real],
                "only the parseable id survives"
            );
            assert!(hypotheses[0].contradicting.is_empty());
        }

        #[test]
        fn a_tool_call_may_be_anything_and_the_executor_is_what_refuses_it() {
            // Deliberate split: the parser does not own the tool allowlist. A name outside
            // TOOL_NAMES parses, and `execute_tool` refuses it with PRE_PREDICATE_TOOL_ALLOWLIST
            // before any query - measured in the acceptance script (S4/S8) and in
            // `a_tool_the_investigator_invented_is_not_in_the_catalogue`. Naming that here keeps
            // a future reader from adding a second allowlist to this function.
            let decision = parse_model_decision(&json!({
                "action": "TOOL_CALL",
                "tool": "run_shell",
                "arguments": { "cmd": "rm -rf /" },
            }))
            .expect("the parser accepts the shape");
            let ModelDecision::ToolCall { tool, .. } = decision else {
                panic!("expected ToolCall");
            };
            assert_eq!(tool, "run_shell");
            assert!(
                !TOOL_NAMES.contains(&tool.as_str()),
                "and it is not in the catalogue"
            );
        }

        #[test]
        fn arguments_default_to_an_empty_object() {
            let ModelDecision::ToolCall { arguments, .. } =
                parse_model_decision(&json!({ "action": "TOOL_CALL", "tool": "get_incident" }))
                    .expect("parses")
            else {
                panic!("expected ToolCall");
            };
            assert_eq!(arguments, json!({}));
        }

        #[test]
        fn declare_hypothesis_is_strict_and_keeps_the_kernel_id_boundary() {
            let body = json!({
                "action": "DECLARE_HYPOTHESIS",
                "hypothesis": {
                    "statement": "a first hypothesis before any gap",
                    "stance": "UNCERTAIN",
                    "confidence": "LOW",
                    "reasoning": "the record has not yet supplied the observation",
                    "uncertainty": "the metric observation is missing",
                    "gapCodes": ["NO_EVIDENCE_ROWS"],
                    "supportingEvidence": [],
                    "contradictingEvidence": []
                }
            });
            let ModelDecision::DeclareHypothesis { hypothesis } =
                parse_model_decision(&body).expect("a valid first hypothesis parses")
            else {
                panic!("expected DeclareHypothesis");
            };
            assert_eq!(hypothesis.stance, "UNCERTAIN");
            assert_eq!(hypothesis.gap_codes, vec!["NO_EVIDENCE_ROWS"]);

            for bad in [
                json!({ "action": "DECLARE_HYPOTHESIS" }),
                json!({
                    "action": "DECLARE_HYPOTHESIS",
                    "hypothesis": {
                        "statement": "a statement long enough",
                        "stance": "CONFIRMED",
                        "confidence": "HIGH",
                        "reasoning": "a verdict word is not a hypothesis"
                    }
                }),
                json!({
                    "action": "DECLARE_HYPOTHESIS",
                    "hypothesis": {
                        "statement": "a statement long enough",
                        "stance": "UNCERTAIN",
                        "confidence": "LOW",
                        "reasoning": "missing uncertainty and gap"
                    }
                }),
            ] {
                let failure = parse_model_decision(&bad).expect_err("must be refused");
                assert_eq!(failure.code, "MODEL_RESPONSE_INVALID");
            }
        }
    }

    /// D1: a FINAL answer that states nothing is not a successful diagnosis.
    ///
    /// The four cases the brief names, as four rows of one table, because they are one
    /// decision seen from four sides and a separate test per row would let three pass while
    /// the fourth regressed.
    #[test]
    fn a_final_answer_is_judged_by_what_it_stated_and_what_it_read() {
        // (hypotheses stored, a read failed, expected status, whether a reason is required)
        let cases: [(i64, bool, &str, bool); 4] = [
            // A normal conclusion on clean reads.
            (1, false, "SUCCEEDED", false),
            // A conclusion that had to stand on a read that was refused or failed.
            (1, true, "PARTIAL", true),
            // The defect this closes: silent FINAL with clean reads used to be SUCCEEDED.
            (0, false, "FAILED", true),
            // Silent FINAL over failed reads is still FAILED: there is nothing to be partial
            // about. PARTIAL means "here is a conclusion, it is incomplete", and a run with no
            // conclusion has none to qualify.
            (0, true, "FAILED", true),
        ];
        for (written, any_failed, status, needs_detail) in cases {
            let (actual, detail) = final_answer_outcome(written, any_failed);
            assert_eq!(
                actual, status,
                "{written} hypothesis(es), any_failed={any_failed}: got {actual}, expected {status}"
            );
            assert_eq!(
                detail.is_some(),
                needs_detail,
                "{status}: the detail sentence must be present exactly when the run did not simply answer"
            );
            if let Some(detail) = detail {
                assert!(
                    detail.chars().count() >= 4,
                    "the schema requires a detail of at least 4 characters"
                );
            }
        }
    }

    /// A run with no evidence is NOT the silent case: it states an UNCERTAIN hypothesis, which
    /// is a real conclusion about the record. This keeps a future reader from "fixing" the test
    /// above by requiring evidence for every run.
    #[test]
    fn no_evidence_still_counts_as_a_stated_hypothesis() {
        let started = Utc::now();
        let stated = fixture_hypothesis(&transcript_with(started, &[]));
        assert_eq!(stated.stance, "UNCERTAIN");
        // `written_hypotheses` counts rows, and a row was written: the run is not silent.
        let (status, _) = final_answer_outcome(1, false);
        assert_eq!(status, "SUCCEEDED");
    }

    #[test]
    fn no_evidence_is_uncertainty_with_a_gap_and_no_citation() {
        let started = Utc::now();
        let transcript = transcript_with(started, &[]);
        let hypothesis = fixture_hypothesis(&transcript);
        assert_eq!(hypothesis.stance, "UNCERTAIN");
        assert_eq!(hypothesis.confidence, "LOW");
        assert!(hypothesis.supporting.is_empty());
        assert!(hypothesis.contradicting.is_empty());
        assert_eq!(hypothesis.gap_codes, vec!["NO_EVIDENCE_ROWS".to_string()]);
        assert!(hypothesis
            .uncertainty
            .as_deref()
            .unwrap()
            .contains("neither the timing nor the cause"));
    }

    #[test]
    fn a_refused_read_is_uncertainty_that_names_the_refusal() {
        let started = Utc::now();
        let mut transcript = transcript_with(started, &[]);
        transcript.refused = true;
        let hypothesis = fixture_hypothesis(&transcript);
        assert_eq!(hypothesis.stance, "UNCERTAIN");
        assert_eq!(hypothesis.gap_codes, vec!["TOOL_REFUSED".to_string()]);
    }

    #[test]
    fn a_row_collected_before_the_start_is_cited_as_a_contradiction() {
        let started = DateTime::parse_from_rfc3339("2026-10-01T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let early = Uuid::new_v4();
        let late = Uuid::new_v4();
        let rows = [
            (
                early,
                started - ChronoDuration::hours(2),
                "OPERATOR_ASSERTED",
            ),
            (
                late,
                started + ChronoDuration::minutes(3),
                "OPERATOR_ASSERTED",
            ),
        ];
        let hypothesis = fixture_hypothesis(&transcript_with(started, &rows));
        assert_eq!(hypothesis.stance, "CONFLICTED");
        assert_eq!(hypothesis.contradicting, vec![early]);
        assert_eq!(hypothesis.supporting, vec![late]);
        assert_eq!(
            hypothesis.gap_codes,
            vec!["EVIDENCE_PREDATES_INCIDENT".to_string()]
        );
    }

    #[test]
    fn rows_at_or_after_the_start_support_without_claiming_a_verdict() {
        let started = Utc::now();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let rows = [
            (first, started, "OPERATOR_ASSERTED"),
            (
                second,
                started + ChronoDuration::minutes(1),
                "SOURCE_ATTESTED",
            ),
        ];
        let hypothesis = fixture_hypothesis(&transcript_with(started, &rows));
        assert_eq!(hypothesis.stance, "SUPPORTED");
        assert_eq!(hypothesis.confidence, "HIGH");
        assert_eq!(hypothesis.supporting, vec![first, second]);
        assert!(hypothesis.contradicting.is_empty());
        assert!(hypothesis.gap_codes.is_empty());
        // The words a human verdict uses are not reachable from a hypothesis.
        for verdict_word in ["CONFIRMED", "REFUTED", "INCONCLUSIVE"] {
            assert_ne!(hypothesis.stance, verdict_word);
        }
    }

    #[test]
    fn unverified_rows_lower_confidence_and_are_named() {
        let started = Utc::now();
        let row = Uuid::new_v4();
        let hypothesis =
            fixture_hypothesis(&transcript_with(started, &[(row, started, "UNVERIFIED")]));
        assert_eq!(hypothesis.stance, "SUPPORTED");
        assert_eq!(hypothesis.confidence, "MEDIUM");
        assert_eq!(
            hypothesis.gap_codes,
            vec!["EVIDENCE_UNVERIFIED".to_string()]
        );
    }

    // -----------------------------------------------------------------------
    // G12 H (P1): the scope of an investigation is the run's incident, not the caller's
    // reach.
    //
    // The defect these close: the five tools authorized a foreign incidentId against the
    // CALLER's read predicate, so an account that could read incident C could make a run
    // about incident A read C. Nothing refused that until the citation guard did, and the
    // guard's refusal arrived as 500 INTERNAL. One account that owns both incidents is the
    // only shape that can tell the two rules apart: for that account the predicate below
    // would allow every read, so only the run's own scope stands in the way.
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn every_tool_refuses_an_incident_the_run_is_not_about() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "admin").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let mine = seed_incident(&pool, owner, Some("entity-mine"), started).await;
        let other = seed_incident(&pool, owner, Some("entity-other"), started).await;
        let other_evidence =
            seed_evidence(&pool, other, started, "LOG_EXCERPT", "agent", "UNVERIFIED").await;
        let scope = ToolScope {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
            run_id: Uuid::new_v4(),
            incident_id: mine,
            scope_user_id: owner,
        };
        let sources = vec!["incident_index".to_string()];

        // Positive controls first: the run's own incident reads whether the id is omitted
        // or restated, so the refusals below are about scope and not about a broken
        // fixture or a blanket refusal of the argument.
        for arguments in [json!({}), json!({ "incidentId": mine })] {
            let own = execute_tool(&pool, &sources, scope, TOOL_GET_INCIDENT, &arguments)
                .await
                .expect("the run's own incident must read");
            assert_eq!(own.predicate, PREDICATE_INCIDENT_READ);
        }

        let attempts: Vec<(&str, Value)> = vec![
            (TOOL_GET_INCIDENT, json!({ "incidentId": other })),
            (TOOL_LIST_EVIDENCE, json!({ "incidentId": other })),
            (
                TOOL_READ_EVIDENCE,
                json!({ "incidentId": other, "evidenceId": other_evidence }),
            ),
            (TOOL_GET_TIMELINE, json!({ "incidentId": other })),
            (
                TOOL_GET_RELATED,
                json!({ "incidentId": other, "sourceId": "incident_index" }),
            ),
        ];
        assert_eq!(attempts.len(), 5, "all five tools must be covered");
        for (tool, arguments) in attempts {
            let failure = execute_tool(&pool, &sources, scope, tool, &arguments)
                .await
                .err()
                .unwrap_or_else(|| {
                    panic!("{tool} read an incident this investigation is not about")
                });
            assert_eq!(
                failure.outcome, "REFUSED",
                "{tool} must be refused, not broken"
            );
            // The stable code the HTTP path reports instead of a 500, and the layer that
            // refused it. Both are asserted here so neither can drift alone.
            assert_eq!(
                failure.code, "INCIDENT_OUT_OF_SCOPE",
                "{tool} must carry the stable scope code"
            );
            assert_eq!(
                failure.gate, PREDICATE_RUN_INCIDENT_SCOPE,
                "{tool} must name the layer that refused it"
            );
        }

        cleanup(&pool, &[owner]).await;
    }

    // -----------------------------------------------------------------------
    // G12 H (P2): a refused invocation records the layer that refused it.
    //
    // The column was NULL for every non-OK row, so the panel could show the error code and
    // never the layer. Each gate below is a place in this file that actually decided; none
    // of them is invented, and the one layer that is genuinely a predicate answering is
    // asserted through a read the caller is no longer allowed to do.
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn every_refusal_names_the_layer_that_refused_it() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let successor = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let mine = seed_incident(&pool, owner, None, started).await;
        let other = seed_incident(&pool, owner, None, started).await;
        let scope = ToolScope {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
            run_id: Uuid::new_v4(),
            incident_id: mine,
            scope_user_id: owner,
        };

        let cases: Vec<(&str, Value, &str, &str)> = vec![
            (
                "run_shell",
                json!({}),
                GATE_PRE_TOOL_ALLOWLIST,
                "TOOL_NOT_AVAILABLE",
            ),
            (
                TOOL_GET_INCIDENT,
                json!({ "incidentId": "not-a-uuid" }),
                GATE_PRE_ARGUMENT,
                "TOOL_ARGUMENT_INVALID",
            ),
            (
                TOOL_GET_INCIDENT,
                json!({ "incidentId": other }),
                PREDICATE_RUN_INCIDENT_SCOPE,
                "INCIDENT_OUT_OF_SCOPE",
            ),
            (
                TOOL_GET_RELATED,
                json!({ "sourceId": "incident_index" }),
                GATE_SOURCE_CONFIGURATION,
                "SOURCE_UNAVAILABLE",
            ),
        ];
        for (tool, arguments, gate, code) in cases {
            let failure = execute_tool(&pool, &[], scope, tool, &arguments)
                .await
                .err()
                .unwrap_or_else(|| panic!("{tool} must refuse {code}"));
            assert_eq!(failure.code, code, "{tool} must keep its own stable code");
            assert_eq!(failure.gate, gate, "{code} must name its own layer");
        }

        // The scope account itself cannot be resolved: refused before any predicate runs.
        let unresolvable = ToolScope {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
            run_id: Uuid::new_v4(),
            incident_id: mine,
            scope_user_id: Uuid::new_v4(),
        };
        let failure = execute_tool(&pool, &[], unresolvable, TOOL_GET_INCIDENT, &json!({}))
            .await
            .expect_err("an account that does not exist must not read");
        assert_eq!(failure.gate, GATE_PRE_SCOPE_IDENTITY);

        // And the case that IS a predicate answering: the run's own incident handed to
        // somebody else. The code is the HTTP read's own (not yours and not there are one
        // answer) and the gate is the predicate that said so.
        sqlx::query("UPDATE kernel.incidents SET owner=$2 WHERE incident_id=$1")
            .bind(mine)
            .bind(successor)
            .execute(&pool)
            .await
            .unwrap();
        let failure = execute_tool(&pool, &[], scope, TOOL_GET_INCIDENT, &json!({}))
            .await
            .expect_err("a handed-over incident must not read");
        assert_eq!(failure.code, "INCIDENT_NOT_FOUND");
        assert_eq!(failure.gate, PREDICATE_INCIDENT_READ);

        cleanup(&pool, &[owner, successor]).await;
    }

    // -----------------------------------------------------------------------
    // G12 H (P1), the residual half: the guard's refusal is a definite code, not a 500.
    //
    // The tool layer now makes this unreachable through a read, but a real model can name
    // an evidence id it never read. That used to arrive as one '?', which the HTTP layer
    // reported as 500 INTERNAL and which left the run RUNNING with nobody to finish it.
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn a_citation_the_database_refuses_is_a_named_refusal_and_writes_nothing() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let foreign_incident = seed_incident(&pool, owner, None, started).await;
        let foreign = seed_evidence(
            &pool,
            foreign_incident,
            started,
            "LOG_EXCERPT",
            "agent",
            "UNVERIFIED",
        )
        .await;
        let run = seed_run(&pool, incident, owner).await;
        let proposed = ProposedHypothesis {
            statement: "a conclusion that cites a row from another incident".to_string(),
            stance: "SUPPORTED".to_string(),
            confidence: "LOW".to_string(),
            reasoning: "the reasoning is not what is under test here".to_string(),
            uncertainty: None,
            gap_codes: Vec::new(),
            supporting: vec![foreign],
            contradicting: Vec::new(),
        };
        let refusal = record_hypothesis(&pool, run, 1, "TEST_FIXTURE", &proposed, &HashMap::new())
            .await
            .expect_err("the guard must refuse this citation");
        match refusal {
            HypothesisRefusal::CitationOutOfScope { evidence_id } => {
                assert_eq!(
                    evidence_id, foreign,
                    "the refusal names the citation it refused"
                )
            }
            HypothesisRefusal::Internal(error) => {
                panic!("a guard refusal must not arrive as an internal error: {error:?}")
            }
        }
        // The whole hypothesis rolled back with the citation: no half-written conclusion.
        let written: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM kernel.investigation_hypotheses WHERE run_id=$1",
        )
        .bind(run)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(written, 0, "a refused hypothesis must leave no row behind");

        cleanup(&pool, &[owner]).await;
    }

    // -----------------------------------------------------------------------
    // The closed vocabulary is in the database, not only in this file, so a future caller
    // cannot write a predicate string it made up (G12 H, P2: no invented predicates).
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn the_recorded_gate_vocabulary_matches_the_schema() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let definition: String = sqlx::query_scalar(
            "SELECT pg_get_constraintdef(oid) FROM pg_constraint
              WHERE conname='investigation_invocation_predicate_vocabulary_check'",
        )
        .fetch_one(&pool)
        .await
        .expect("migration 0023 must have created the vocabulary constraint");
        for gate in GATE_VOCABULARY {
            assert!(
                definition.contains(gate),
                "the schema must accept {gate}: {definition}"
            );
        }
        // And a value outside the list is refused by the database itself.
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let error = sqlx::query(
            "INSERT INTO kernel.investigation_tool_invocations
                 (invocation_id, run_id, sequence, attempt, tool_name, arguments, outcome,
                  error_code, authorization_predicate, started_at, finished_at, duration_ms)
             VALUES ($1,$2,1,1,'get_incident','{}'::jsonb,'OK',NULL,'A_PREDICATE_I_INVENTED',
                     now(), now(), 1)",
        )
        .bind(Uuid::new_v4())
        .bind(run)
        .execute(&pool)
        .await
        .expect_err("an invented predicate name must be refused by the schema");
        assert!(
            error
                .to_string()
                .contains("investigation_invocation_predicate_vocabulary_check")
                || error.to_string().contains("check constraint"),
            "expected the vocabulary check, got: {error}"
        );

        cleanup(&pool, &[owner]).await;
    }
    // -----------------------------------------------------------------------
    // E3: the per-tool timeout fires instead of hanging.
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn a_tool_that_exceeds_its_timeout_is_reported_as_a_timeout() {
        let outcome = run_bounded(Duration::from_millis(20), async {
            tokio::time::sleep(Duration::from_secs(5)).await;
            Ok::<u8, ToolFailure>(1)
        })
        .await;
        let failure = outcome.expect_err("a slow read must not succeed");
        assert_eq!(failure.outcome, "TIMEOUT");
        assert_eq!(failure.code, "TOOL_TIMEOUT");
    }

    #[tokio::test]
    async fn a_fast_tool_passes_through_its_bound() {
        let outcome = run_bounded(Duration::from_secs(5), async { Ok::<u8, ToolFailure>(7) }).await;
        assert_eq!(outcome.ok(), Some(7));
    }

    #[test]
    fn truncation_cuts_characters_and_never_splits_one() {
        let body = "ab\u{1f600}cd";
        let (kept, truncated) = truncate_chars(body, 4);
        assert_eq!(kept, "ab\u{1f600}c");
        assert!(truncated);
        let (whole, nothing_dropped) = truncate_chars(body, 10);
        assert_eq!(whole, body);
        assert!(!nothing_dropped);
    }

    #[test]
    fn a_tool_the_investigator_invented_is_not_in_the_catalogue() {
        assert!(!TOOL_NAMES.contains(&"run_shell"));
        assert!(!TOOL_NAMES.contains(&"sql"));
        assert!(!TOOL_NAMES.contains(&"http_get"));
        assert_eq!(TOOL_NAMES.len(), 5);
        let catalog = tool_catalog();
        let names: Vec<&str> = catalog
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool.get("name").and_then(Value::as_str).unwrap())
            .collect();
        assert_eq!(names.len(), TOOL_NAMES.len());
        for name in TOOL_NAMES {
            assert!(names.contains(name), "the catalogue must publish {name}");
        }
    }

    // -----------------------------------------------------------------------
    // E2: the tool layer refuses every read of an incident another operator owns.
    //
    // One test over all five tools, because a per-tool test would let a new tool be
    // added without this refusal ever being asked of it.
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn every_tool_refuses_an_incident_another_operator_owns() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let stranger = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let mine = seed_incident(&pool, owner, Some("entity-mine"), started).await;
        let theirs = seed_incident(&pool, stranger, Some("entity-theirs"), started).await;
        let their_evidence =
            seed_evidence(&pool, theirs, started, "LOG_EXCERPT", "agent", "UNVERIFIED").await;
        let scope = ToolScope {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
            run_id: Uuid::new_v4(),
            incident_id: mine,
            scope_user_id: owner,
        };
        let sources = vec!["incident_index".to_string()];

        // Positive control first: the tools must work on the incident the run owns, or
        // the refusals below would only prove that everything fails.
        let own = execute_tool(&pool, &sources, scope, TOOL_GET_INCIDENT, &json!({}))
            .await
            .expect("reading its own incident must work");
        assert_eq!(own.predicate, PREDICATE_INCIDENT_READ);

        let attempts: Vec<(&str, Value)> = vec![
            (TOOL_GET_INCIDENT, json!({ "incidentId": theirs })),
            (TOOL_LIST_EVIDENCE, json!({ "incidentId": theirs })),
            (
                TOOL_READ_EVIDENCE,
                json!({ "incidentId": theirs, "evidenceId": their_evidence }),
            ),
            (TOOL_GET_TIMELINE, json!({ "incidentId": theirs })),
            (
                TOOL_GET_RELATED,
                json!({ "incidentId": theirs, "sourceId": "incident_index" }),
            ),
        ];
        assert_eq!(attempts.len(), 5, "all five tools must be covered");
        for (tool, arguments) in attempts {
            let result = execute_tool(&pool, &sources, scope, tool, &arguments).await;
            let failure = result.err().unwrap_or_else(|| {
                panic!("{tool} read an incident another operator owns and did not refuse")
            });
            assert_eq!(
                failure.outcome, "REFUSED",
                "{tool} must be refused, not broken"
            );
            // G12 H (P1) moved this refusal EARLIER, not away: another operator's incident
            // is, first of all, an incident this run is not about, so the run's own scope
            // refuses it before the read predicate is asked. The specific refusal below is
            // asserted in every_refusal_names_the_layer_that_refused_it; here the point is
            // that no tool reaches the row.
            assert_eq!(
                failure.code, "INCIDENT_OUT_OF_SCOPE",
                "{tool} must refuse with the stable scope code, before any row is read"
            );
        }

        cleanup(&pool, &[owner, stranger]).await;
    }

    #[tokio::test]
    async fn an_evidence_id_from_another_incident_is_refused_even_with_the_right_incident() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let mine = seed_incident(&pool, owner, None, started).await;
        let other = seed_incident(&pool, owner, None, started).await;
        let other_evidence =
            seed_evidence(&pool, other, started, "LOG_EXCERPT", "agent", "UNVERIFIED").await;
        let scope = ToolScope {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
            run_id: Uuid::new_v4(),
            incident_id: mine,
            scope_user_id: owner,
        };
        let failure = execute_tool(
            &pool,
            &[],
            scope,
            TOOL_READ_EVIDENCE,
            &json!({ "incidentId": mine, "evidenceId": other_evidence }),
        )
        .await
        .expect_err("an evidence id from another incident must not read");
        assert_eq!(failure.code, "EVIDENCE_NOT_FOUND");
        assert_eq!(failure.outcome, "REFUSED");

        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_handover_mid_run_takes_the_next_read_away() {
        let Some(pool) = test_pool().await else {
            return;
        };
        // The scope account is re-read on every call, and the incident predicate is
        // applied again on every call. A handover between two calls is the cheapest way
        // to prove both at once: nothing about the run changes, and the second read is
        // refused.
        let owner = seed_user(&pool, "operator").await;
        let successor = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let scope = ToolScope {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
            run_id: Uuid::new_v4(),
            incident_id: incident,
            scope_user_id: owner,
        };
        execute_tool(&pool, &[], scope, TOOL_GET_INCIDENT, &json!({}))
            .await
            .expect("the first read must work");
        sqlx::query("UPDATE kernel.incidents SET owner=$2 WHERE incident_id=$1")
            .bind(incident)
            .bind(successor)
            .execute(&pool)
            .await
            .unwrap();
        let failure = execute_tool(&pool, &[], scope, TOOL_GET_INCIDENT, &json!({}))
            .await
            .expect_err("after the handover the former owner must not read it");
        assert_eq!(failure.code, "INCIDENT_NOT_FOUND");

        cleanup(&pool, &[owner, successor]).await;
    }

    /// The D5 counterpart of the handover test above: membership, not ownership, is what
    /// the next tool call answers with.
    ///
    /// A run's `scope_user_id` is fixed for its lifetime, but what that account may
    /// READ is not: `scope_caller` re-resolves the workspace set from the database at
    /// the instant of each call. So a membership revoked while a run is in flight takes the
    /// next read away, and nothing about the run has to be reloaded or cancelled for that
    /// to happen.
    #[tokio::test]
    async fn a_membership_revocation_mid_run_takes_the_next_read_away() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let scope = ToolScope {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
            run_id: Uuid::new_v4(),
            incident_id: incident,
            scope_user_id: owner,
        };
        execute_tool(&pool, &[], scope, TOOL_GET_INCIDENT, &json!({}))
            .await
            .expect("the first read must work");
        // Exactly what DELETE /api/v1/business-workspaces/{id}/members/{user} writes.
        sqlx::query("DELETE FROM kernel.business_workspace_members WHERE user_id=$1")
            .bind(owner)
            .execute(&pool)
            .await
            .unwrap();
        let failure = execute_tool(&pool, &[], scope, TOOL_GET_INCIDENT, &json!({}))
            .await
            .expect_err("after the revocation the next read must be refused");
        // The same 404 the HTTP route gives: "not yours" and "not there" are one answer.
        assert_eq!(failure.code, "INCIDENT_NOT_FOUND");

        cleanup(&pool, &[owner]).await;
    }

    /// An account that is a member of no workspace reads no business row through a tool,
    /// whatever its role - the case a viewer without a grant is in, and the reason the
    /// empty list is explained by a count rather than by silence.
    #[tokio::test]
    async fn a_tool_call_from_an_account_in_no_workspace_reads_nothing() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        sqlx::query("DELETE FROM kernel.business_workspace_members WHERE user_id=$1")
            .bind(owner)
            .execute(&pool)
            .await
            .unwrap();
        let scope = ToolScope {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
            run_id: Uuid::new_v4(),
            incident_id: incident,
            scope_user_id: owner,
        };
        let failure = execute_tool(&pool, &[], scope, TOOL_GET_INCIDENT, &json!({}))
            .await
            .expect_err("no membership means no readable business row");
        assert_eq!(failure.code, "INCIDENT_NOT_FOUND");

        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn the_related_context_source_must_be_authorised_before_anything_is_read() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, Some("shared-entity"), started).await;
        let scope = ToolScope {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
            run_id: Uuid::new_v4(),
            incident_id: incident,
            scope_user_id: owner,
        };
        // Nothing configured: the shipped posture.
        let failure = execute_tool(
            &pool,
            &[],
            scope,
            TOOL_GET_RELATED,
            &json!({ "sourceId": "incident_index" }),
        )
        .await
        .expect_err("an unauthorised source must refuse rather than answer an empty page");
        assert_eq!(failure.code, "SOURCE_UNAVAILABLE");
        assert_eq!(failure.outcome, "REFUSED");

        // Configured: it reads, and it reads only through the incident predicate.
        let sources = vec!["incident_index".to_string()];
        let outcome = execute_tool(
            &pool,
            &sources,
            scope,
            TOOL_GET_RELATED,
            &json!({ "sourceId": "incident_index" }),
        )
        .await
        .expect("an authorised source must read");
        assert_eq!(outcome.predicate, PREDICATE_INCIDENT_READ);
        assert_eq!(outcome.payload["relatedEntity"], json!("shared-entity"));

        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn the_incident_index_narrows_the_scope_and_never_widens_it() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let stranger = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        // Same relatedEntity, three incidents, two owners. The tool must return the two
        // the caller may read and neither of the stranger's.
        let mine = seed_incident(&pool, owner, Some("shared-component"), started).await;
        let peer = seed_incident(&pool, owner, Some("shared-component"), started).await;
        let theirs = seed_incident(&pool, stranger, Some("shared-component"), started).await;
        let sources = vec!["incident_index".to_string()];
        let scope = ToolScope {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
            run_id: Uuid::new_v4(),
            incident_id: mine,
            scope_user_id: owner,
        };
        let outcome = execute_tool(
            &pool,
            &sources,
            scope,
            TOOL_GET_RELATED,
            &json!({ "sourceId": "incident_index" }),
        )
        .await
        .expect("an authorised source must read");
        let ids: Vec<String> = outcome.payload["items"]
            .as_array()
            .expect("items must be an array")
            .iter()
            .filter_map(|item| item.get("incidentId").and_then(Value::as_str))
            .map(str::to_string)
            .collect();
        assert!(
            ids.contains(&mine.to_string()),
            "the incident itself must be in its own index page"
        );
        assert!(
            ids.contains(&peer.to_string()),
            "a peer incident of the same owner must be visible"
        );
        assert!(
            !ids.contains(&theirs.to_string()),
            "another operator's incident must not be reachable through the index"
        );
        cleanup(&pool, &[owner, stranger]).await;
    }

    #[tokio::test]
    async fn an_unknown_scope_account_cannot_be_substituted() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let failure = scope_caller(&pool, Uuid::new_v4())
            .await
            .expect_err("an account that does not exist must not become a caller");
        assert_eq!(failure.code, "SCOPE_IDENTITY_UNAVAILABLE");
        assert_eq!(failure.outcome, "REFUSED");
    }

    // -----------------------------------------------------------------------
    // The schema's own guarantees. These are the ones a handler cannot forget,
    // because they are enforced by the database the handler writes to.
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn a_hypothesis_cannot_cite_evidence_from_another_incident() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let other = seed_incident(&pool, owner, None, started).await;
        let foreign_evidence =
            seed_evidence(&pool, other, started, "LOG_EXCERPT", "agent", "UNVERIFIED").await;
        let run = seed_run(&pool, incident, owner).await;
        let hypothesis = seed_hypothesis(&pool, run).await;
        let error = sqlx::query(
            "INSERT INTO kernel.investigation_hypothesis_evidence
                 (hypothesis_id, evidence_id, role) VALUES ($1,$2,'SUPPORTING')",
        )
        .bind(hypothesis)
        .bind(foreign_evidence)
        .execute(&pool)
        .await
        .expect_err("the database must refuse a citation of another incident's evidence");
        assert!(
            error.to_string().contains("cannot cite"),
            "expected the citation guard, got: {error}"
        );

        // And the same row, cited for the incident it belongs to, is accepted.
        sqlx::query("DELETE FROM kernel.incidents WHERE incident_id=$1")
            .bind(other)
            .execute(&pool)
            .await
            .unwrap();
        let own_evidence = seed_evidence(
            &pool,
            incident,
            started,
            "OPERATOR_NOTE",
            "operator",
            "UNVERIFIED",
        )
        .await;
        sqlx::query(
            "INSERT INTO kernel.investigation_hypothesis_evidence
                 (hypothesis_id, evidence_id, role) VALUES ($1,$2,'SUPPORTING')",
        )
        .bind(hypothesis)
        .bind(own_evidence)
        .execute(&pool)
        .await
        .expect("the incident's own evidence must be citable");

        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_hypothesis_cannot_speak_the_verdict_vocabulary() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        for verdict_word in ["CONFIRMED", "REFUTED", "INCONCLUSIVE"] {
            let error = sqlx::query(
                "INSERT INTO kernel.investigation_hypotheses
                     (hypothesis_id, run_id, ordinal, statement, stance, confidence, reasoning,
                      adapter_kind)
                 VALUES ($1,$2,9,'a hypothesis that claims to be a verdict',$3,'LOW',
                         'this must be refused','TEST_FIXTURE')",
            )
            .bind(Uuid::new_v4())
            .bind(run)
            .bind(verdict_word)
            .execute(&pool)
            .await
            .err()
            .unwrap_or_else(|| panic!("{verdict_word} must not be a hypothesis stance"));
            assert!(
                error
                    .to_string()
                    .contains("investigation_hypotheses_stance_check")
                    || error.to_string().contains("check constraint"),
                "expected the stance CHECK constraint, got: {error}"
            );
        }
        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn an_uncertain_hypothesis_must_say_what_is_missing() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let error = sqlx::query(
            "INSERT INTO kernel.investigation_hypotheses
                 (hypothesis_id, run_id, ordinal, statement, stance, confidence, reasoning,
                  adapter_kind)
             VALUES ($1,$2,2,'a hypothesis with no gap declared','UNCERTAIN','LOW',
                     'this must be refused','TEST_FIXTURE')",
        )
        .bind(Uuid::new_v4())
        .bind(run)
        .execute(&pool)
        .await
        .expect_err("UNCERTAIN without a gap code must be refused");
        assert!(
            error
                .to_string()
                .contains("investigation_uncertain_has_gap_check")
                || error.to_string().contains("check constraint"),
            "expected the gap CHECK constraint, got: {error}"
        );
        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_run_cannot_be_relabelled_as_a_different_adapter() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        sqlx::query(
            "INSERT INTO kernel.investigation_model_providers
                 (provider_id, kind, display_name, credential_env_var, base_url, model_id, enabled)
             VALUES ('http-openai-compatible-v1','HTTP_OPENAI_COMPATIBLE','test provider',
                     'OPSWEAVE_TEST_MODEL_KEY','https://provider.invalid','test-model',true)
             ON CONFLICT (provider_id) DO NOTHING",
        )
        .execute(&pool)
        .await
        .unwrap();
        let error = sqlx::query(
            "UPDATE kernel.investigation_runs SET provider_id='http-openai-compatible-v1' WHERE run_id=$1",
        )
        .bind(run)
        .execute(&pool)
        .await
        .expect_err("a run must not be able to claim a provider whose kind it does not match");
        assert!(
            error
                .to_string()
                .contains("which is not what that provider is"),
            "expected the adapter guard, got: {error}"
        );
        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_human_review_of_an_investigation_creates_no_verdict() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        sqlx::query(
            "INSERT INTO kernel.investigation_human_reviews (run_id, decision, note, reviewed_by)
             VALUES ($1,'ACCEPTED','the reasoning is usable for triage',$2)",
        )
        .bind(run)
        .bind(owner)
        .execute(&pool)
        .await
        .expect("a review is recordable");
        let verdicts: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM kernel.incident_verdicts WHERE incident_id=$1",
        )
        .bind(incident)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(verdicts, 0, "a review must not become a verdict");
        let status: String =
            sqlx::query_scalar("SELECT status FROM kernel.incidents WHERE incident_id=$1")
                .bind(incident)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(status, "OPEN", "a review must not move the incident either");
        // The review's vocabulary cannot express a verdict, and vice versa.
        let error = sqlx::query(
            "INSERT INTO kernel.investigation_human_reviews (run_id, decision, note, reviewed_by)
             VALUES ($1,'CONFIRMED','this is a verdict word and must be refused',$2)",
        )
        .bind(run)
        .bind(owner)
        .execute(&pool)
        .await
        .expect_err("CONFIRMED must not be a review decision");
        assert!(
            error.to_string().contains("decision_check")
                || error.to_string().contains("check constraint"),
            "expected the decision CHECK constraint, got: {error}"
        );
        cleanup(&pool, &[owner]).await;
    }

    /// G12 F (P1-3): "no UPDATE path" was a statement about the handler, and 0020 wrote
    /// it as if it were a statement about the table - an UPDATE ... SET decision changed
    /// a human's review. Migration 0021 makes it a statement about the table.
    #[tokio::test]
    async fn a_human_review_cannot_be_rewritten_in_place() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        sqlx::query(
            "INSERT INTO kernel.investigation_human_reviews (run_id, decision, note, reviewed_by)
             VALUES ($1,'ACCEPTED','the reasoning is usable for triage',$2)",
        )
        .bind(run)
        .bind(owner)
        .execute(&pool)
        .await
        .expect("a first review is recordable");

        let rewrite = sqlx::query(
            "UPDATE kernel.investigation_human_reviews SET decision='REJECTED' WHERE run_id=$1",
        )
        .bind(run)
        .execute(&pool)
        .await
        .expect_err("a review is write-once: the database must refuse the rewrite");
        let message = rewrite.to_string();
        assert!(
            message.contains("write-once") || message.contains("restrict"),
            "expected the immutability trigger, got: {message}"
        );

        let decision: String = sqlx::query_scalar(
            "SELECT decision FROM kernel.investigation_human_reviews WHERE run_id=$1",
        )
        .bind(run)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            decision, "ACCEPTED",
            "the review that was written is the one that stands"
        );

        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_token_budget_overrun_is_recorded_as_a_measurement_not_clamped() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        sqlx::query(
            "UPDATE kernel.investigation_runs
                SET token_budget=200, prompt_tokens=180, completion_tokens=60, tokens_used=240
              WHERE run_id=$1",
        )
        .bind(run)
        .execute(&pool)
        .await
        .expect("a spend past the budget is storable: it is a measurement, not a promise");
        let recorded: i64 =
            sqlx::query_scalar("SELECT tokens_used FROM kernel.investigation_runs WHERE run_id=$1")
                .bind(run)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(recorded, 240);
        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn stopped_no_progress_is_a_valid_terminal_state_and_unknown_reasons_are_not() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;

        sqlx::query(
            "UPDATE kernel.investigation_runs
                SET status='STOPPED', stop_reason='NO_PROGRESS', finished_at=clock_timestamp()
              WHERE run_id=$1",
        )
        .bind(run)
        .execute(&pool)
        .await
        .expect("STOPPED/NO_PROGRESS is a deliberate terminal state");
        let recorded: (String, String) = sqlx::query_as(
            "SELECT status, stop_reason FROM kernel.investigation_runs WHERE run_id=$1",
        )
        .bind(run)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(recorded.0, "STOPPED");
        assert_eq!(recorded.1, "NO_PROGRESS");

        let invented = sqlx::query(
            "UPDATE kernel.investigation_runs SET stop_reason='MADE_UP' WHERE run_id=$1",
        )
        .bind(run)
        .execute(&pool)
        .await
        .expect_err("the terminal vocabulary is closed");
        assert!(
            invented.to_string().contains("stop_reason_check")
                || invented.to_string().contains("check constraint"),
            "expected the stop-reason CHECK constraint, got: {invented}"
        );

        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_late_cancellation_is_observed_before_a_final_answer_is_written() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        sqlx::query(
            "UPDATE kernel.investigation_runs
                SET cancel_requested_at=clock_timestamp(), cancel_requested_by=$2
              WHERE run_id=$1",
        )
        .bind(run)
        .bind(owner)
        .execute(&pool)
        .await
        .expect("an operator can request cancellation");
        assert!(
            cancel_requested(&pool, run).await.unwrap(),
            "the post-provider cancellation check must see the request"
        );
        let hypotheses: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM kernel.investigation_hypotheses WHERE run_id=$1",
        )
        .bind(run)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            hypotheses, 0,
            "the cancellation path must not leave a late hypothesis"
        );
        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn query_metrics_is_a_recordable_invocation_tool() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let invocation = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.investigation_tool_invocations
                 (invocation_id, run_id, sequence, attempt, tool_name, arguments, outcome,
                  authorization_predicate, started_at, finished_at, duration_ms)
             VALUES ($1,$2,1,1,'query_metrics','{}'::jsonb,'OK',
                     'PRE_PREDICATE_ARGUMENT',now(),now(),1)",
        )
        .bind(invocation)
        .bind(run)
        .execute(&pool)
        .await
        .expect("the executable query_metrics tool must be a recordable tool");
        let stored: String = sqlx::query_scalar(
            "SELECT tool_name FROM kernel.investigation_tool_invocations WHERE invocation_id=$1",
        )
        .bind(invocation)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(stored, "query_metrics");

        let invented = sqlx::query(
            "INSERT INTO kernel.investigation_tool_invocations
                 (invocation_id, run_id, sequence, attempt, tool_name, arguments, outcome,
                  authorization_predicate, started_at, finished_at, duration_ms)
             VALUES ($1,$2,2,1,'run_shell_as_root','{}'::jsonb,'OK','PRE_PREDICATE_ARGUMENT',
                     now(),now(),1)",
        )
        .bind(Uuid::new_v4())
        .bind(run)
        .execute(&pool)
        .await
        .expect_err("the vocabulary is closed; adding query_metrics did not make it open");
        assert!(
            invented.to_string().contains("tool_name_check")
                || invented.to_string().contains("check constraint"),
            "expected the tool-name CHECK constraint, got: {invented}"
        );

        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_query_naming_a_peer_run_is_refused_without_spending_its_budget() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run_a = seed_run(&pool, incident, owner).await;
        let run_b = seed_run(&pool, incident, owner).await;
        let scope_a = ToolScope {
            run_id: run_a,
            incident_id: incident,
            scope_user_id: owner,
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
        };
        let arguments = json!({
            "investigationRunId": run_b,
            "incidentId": incident,
            "sourceRef": Uuid::new_v4(),
            "metricRefs": ["50741"],
            "from": started.to_rfc3339(),
            "to": (started + ChronoDuration::minutes(5)).to_rfc3339(),
            "purpose": "read the controlled sample"
        });
        let failure = execute_tool_with(
            None,
            &pool,
            &[],
            true,
            scope_a,
            TOOL_QUERY_METRICS,
            &arguments,
        )
        .await
        .expect_err("Run A may not name Run B");
        assert_eq!(failure.code, "QUERY_RUN_ID_MISMATCH");
        assert_eq!(failure.outcome, "REFUSED");

        let (queries_a, outbound_a): (i32, i32) = sqlx::query_as(
            "SELECT queries_used, outbound_calls_used FROM kernel.investigation_runs WHERE run_id=$1",
        )
        .bind(run_a)
        .fetch_one(&pool)
        .await
        .unwrap();
        let (queries_b, outbound_b): (i32, i32) = sqlx::query_as(
            "SELECT queries_used, outbound_calls_used FROM kernel.investigation_runs WHERE run_id=$1",
        )
        .bind(run_b)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!((queries_a, outbound_a), (0, 0));
        assert_eq!(
            (queries_b, outbound_b),
            (0, 0),
            "a refused cross-run query must not consume the named run's budget"
        );
        let evidence: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM kernel.incident_evidence WHERE incident_id=$1",
        )
        .bind(incident)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(evidence, 0, "a refused query must not write Evidence");

        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_mixed_metric_ref_array_is_refused_before_any_budget_or_plugin() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let scope = ToolScope {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
            run_id: run,
            incident_id: incident,
            scope_user_id: owner,
        };
        let arguments = json!({
            "investigationRunId": run,
            "incidentId": incident,
            "sourceRef": Uuid::new_v4(),
            "metricRefs": ["50741", 42],
            "from": started.to_rfc3339(),
            "to": (started + ChronoDuration::minutes(5)).to_rfc3339(),
            "purpose": "mixed references must not be silently dropped"
        });

        let failure = execute_tool_with(
            None,
            &pool,
            &[],
            true,
            scope,
            TOOL_QUERY_METRICS,
            &arguments,
        )
        .await
        .expect_err("a mixed metricRefs array is not a valid typed intent");
        assert_eq!(failure.code, "TOOL_ARGUMENT_INVALID");
        let (queries, outbound): (i32, i32) = sqlx::query_as(
            "SELECT queries_used, outbound_calls_used FROM kernel.investigation_runs WHERE run_id=$1",
        )
        .bind(run)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!((queries, outbound), (0, 0));

        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_query_intent_over_i32_or_with_unknown_fields_is_refused() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let scope = ToolScope {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
            run_id: run,
            incident_id: incident,
            scope_user_id: owner,
        };
        for arguments in [
            json!({
                "investigationRunId": run,
                "sourceRef": Uuid::new_v4(),
                "metricRefs": ["50741"],
                "from": started.to_rfc3339(),
                "to": (started + ChronoDuration::minutes(5)).to_rfc3339(),
                "purpose": "oversized point limit",
                "maxPoints": 9_000_000_000_i64
            }),
            json!({
                "investigationRunId": run,
                "sourceRef": Uuid::new_v4(),
                "metricRefs": ["50741"],
                "from": started.to_rfc3339(),
                "to": (started + ChronoDuration::minutes(5)).to_rfc3339(),
                "purpose": "unknown field",
                "sql": "select * from users"
            }),
        ] {
            let failure = execute_tool_with(
                None,
                &pool,
                &[],
                true,
                scope,
                TOOL_QUERY_METRICS,
                &arguments,
            )
            .await
            .expect_err("the strict intent parser refuses the invalid shape");
            assert_eq!(failure.code, "TOOL_ARGUMENT_INVALID");
        }

        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_query_cannot_use_a_source_from_another_workspace_even_when_the_user_belongs_to_both() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let other_workspace = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.business_workspaces (workspace_id,key,name)
             VALUES ($1,$2,'TASK-76 other workspace')",
        )
        .bind(other_workspace)
        .bind(format!("task76-{}", other_workspace))
        .execute(&pool)
        .await
        .unwrap();
        join_workspace(&pool, other_workspace, owner).await;
        let source = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.telemetry_sources
                 (source_id,workspace_id,plugin_id,secret_ref,endpoint,tls_policy,state,
                  automation_metric_hosts)
             VALUES ($1,$2,'zabbix-source','secretref:zabbix/main','http://127.0.0.1:18090','VERIFY','READY','{\"50741\":\"10684\"}'::jsonb)",
        )
        .bind(source)
        .bind(other_workspace)
        .execute(&pool)
        .await
        .unwrap();
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let scope = ToolScope {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
            run_id: run,
            incident_id: incident,
            scope_user_id: owner,
        };
        let state = test_state(&pool);
        let failure = execute_tool_with(
            Some(&state),
            &pool,
            &[],
            true,
            scope,
            TOOL_QUERY_METRICS,
            &json!({
                "incidentId": incident,
                "investigationRunId": run,
                "sourceRef": source,
                "entityRefs": [{"entityType": "HOST", "nativeId": "10684"}],
                "metricRefs": ["50741"],
                "from": started.to_rfc3339(),
                "to": (started + ChronoDuration::minutes(5)).to_rfc3339(),
                "purpose": "cross-workspace metric read"
            }),
        )
        .await
        .expect_err("general membership in workspace B does not widen incident A's source scope");
        assert!(
            matches!(failure.code, "QUERY_FAILED" | "QUERY_FORBIDDEN"),
            "unexpected refusal code {}",
            failure.code
        );
        let (queries, outbound): (i32, i32) = sqlx::query_as(
            "SELECT queries_used, outbound_calls_used FROM kernel.investigation_runs WHERE run_id=$1",
        )
        .bind(run)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!((queries, outbound), (0, 0));
        cleanup(&pool, &[owner]).await;
        let _ = sqlx::query("DELETE FROM kernel.business_workspaces WHERE workspace_id=$1")
            .bind(other_workspace)
            .execute(&pool)
            .await;
    }

    #[tokio::test]
    async fn a_query_cannot_name_an_item_outside_the_trusted_binding_or_another_host() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let source = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.telemetry_sources
                 (source_id,workspace_id,plugin_id,secret_ref,endpoint,tls_policy,state,
                  automation_metric_hosts)
             VALUES ($1,$2,'zabbix-source','secretref:zabbix/main','http://127.0.0.1:18090','VERIFY','READY','{\"50741\":\"10684\"}'::jsonb)",
        )
        .bind(source)
        .bind(crate::scope::legacy_workspace())
        .execute(&pool)
        .await
        .unwrap();
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let scope = ToolScope {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
            run_id: run,
            incident_id: incident,
            scope_user_id: owner,
        };
        let state = test_state(&pool);
        let base = json!({
            "incidentId": incident,
            "investigationRunId": run,
            "sourceRef": source,
            "entityRefs": [{"entityType": "HOST", "nativeId": "10684"}],
            "from": started.to_rfc3339(),
            "to": (started + ChronoDuration::minutes(5)).to_rfc3339(),
            "purpose": "trusted metric binding"
        });
        for (metric, entity) in [
            ("99999", "10684"),
            ("50741", "99999"),
        ] {
            let mut arguments = base.clone();
            arguments["metricRefs"] = json!([metric]);
            arguments["entityRefs"] = json!([{"entityType": "HOST", "nativeId": entity}]);
            let failure = execute_tool_with(
                Some(&state),
                &pool,
                &[],
                true,
                scope,
                TOOL_QUERY_METRICS,
                &arguments,
            )
            .await
            .expect_err("the model cannot widen item or host authorization");
            assert!(
                matches!(failure.code, "QUERY_FAILED" | "QUERY_FORBIDDEN"),
                "unexpected refusal code {}",
                failure.code
            );
        }
        cleanup(&pool, &[owner]).await;
        let _ = sqlx::query("DELETE FROM kernel.telemetry_sources WHERE source_id=$1")
            .bind(source)
            .execute(&pool)
            .await;
    }

    #[tokio::test]
    async fn an_explicit_gap_is_declared_open_and_can_receive_a_bound_query() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let gap = record_declared_gap(
            &pool,
            run,
            &ProposedGap {
                hypothesis_id: None,
                required_signal: "METRIC".to_string(),
                entity_refs: vec![crate::telemetry_query::EntityRef {
                    entity_type: "HOST".to_string(),
                    native_id: "10684".to_string(),
                }],
                time_from: Some(started),
                time_to: Some(started + ChronoDuration::minutes(10)),
                reason_code: "CPU_SATURATION_OBSERVATION".to_string(),
                priority: 2,
            },
            0,
            &HashMap::new(),
            0,
        )
        .await
        .unwrap();
        assert_eq!(gap.status, "OPEN");
        assert!(mark_gap_querying(&pool, run, gap.gap_id).await.unwrap());
        let status: String =
            sqlx::query_scalar("SELECT status FROM kernel.investigation_evidence_gaps WHERE gap_id=$1")
                .bind(gap.gap_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(status, "QUERYING");

        let invocation = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.investigation_tool_invocations
                 (invocation_id, run_id, sequence, attempt, tool_name, arguments, outcome,
                  authorization_predicate, started_at, finished_at, duration_ms)
             VALUES ($1,$2,1,1,'query_metrics','{}'::jsonb,'OK','QUERY_SCOPE_PREDICATE',
                     now(),now(),1)",
        )
        .bind(invocation)
        .bind(run)
        .execute(&pool)
        .await
        .unwrap();
        bind_invocation_to_gap(
            &pool,
            run,
            1,
            1,
            Some(gap.gap_id),
            None,
            Some(&QueryOutcomeBinding {
                query_id: Uuid::new_v4(),
                fingerprint: format!("sha256:{}", "a".repeat(64)),
                gap_id: Some(gap.gap_id),
                hypothesis_id: None,
            }),
        )
        .await
        .unwrap();
        let bound_gap: Option<Uuid> = sqlx::query_scalar(
            "SELECT gap_id FROM kernel.investigation_tool_invocations WHERE invocation_id=$1",
        )
        .bind(invocation)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(bound_gap, Some(gap.gap_id));
        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_first_hypothesis_can_exist_before_a_gap_and_survive_a_revision() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let first = record_hypothesis(
            &pool,
            run,
            1,
            ADAPTER_TEST_FIXTURE,
            &ProposedHypothesis {
                statement: "the record may explain the saturation without a query".to_string(),
                stance: "UNCERTAIN".to_string(),
                confidence: "LOW".to_string(),
                reasoning: "the initial evidence list has not yet acquired the metric".to_string(),
                uncertainty: Some("the metric observation is missing".to_string()),
                gap_codes: vec!["NO_EVIDENCE_ROWS".to_string()],
                supporting: Vec::new(),
                contradicting: Vec::new(),
            },
            &HashMap::new(),
        )
        .await
        .expect("a first hypothesis is written before FINAL");

        let gap = record_declared_gap(
            &pool,
            run,
            &ProposedGap {
                hypothesis_id: Some(first),
                required_signal: "METRIC".to_string(),
                entity_refs: vec![crate::telemetry_query::EntityRef {
                    entity_type: "HOST".to_string(),
                    native_id: "10684".to_string(),
                }],
                time_from: Some(started),
                time_to: Some(started + ChronoDuration::minutes(10)),
                reason_code: "CPU_SATURATION_OBSERVATION".to_string(),
                priority: 1,
            },
            1,
            &HashMap::from([(first, (1, None))]),
            0,
        )
        .await
        .unwrap();
        assert_eq!(gap.hypothesis_id, Some(first));
        assert_eq!(gap.status, "OPEN");

        let revision = record_hypothesis_revision(
            &pool,
            run,
            2,
            ADAPTER_TEST_FIXTURE,
            &ProposedHypothesis {
                statement: "the observation changed the conclusion after the first gap".to_string(),
                stance: "SUPPORTED".to_string(),
                confidence: "MEDIUM".to_string(),
                reasoning: "the second statement remains a new row, not an overwrite".to_string(),
                uncertainty: None,
                gap_codes: Vec::new(),
                supporting: Vec::new(),
                contradicting: Vec::new(),
            },
            &HashMap::new(),
            2,
            Some(first),
            Some("the observation changed the conclusion"),
        )
        .await
        .unwrap();
        let rows = load_hypotheses(&pool, run).await.unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1].previous_revision_id, Some(first));
        assert_eq!(rows[1].revision, 2);
        assert_eq!(rows[1].hypothesis_id, revision);

        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn an_explicit_gap_resolves_only_on_attested_matching_evidence() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        // PostgreSQL stores timestamptz at microsecond precision and discards a
        // sub-microsecond remainder. The query and evidence arguments carry this
        // instant as RFC 3339 text, and a text parser must compare at the same
        // precision as the stored gap row. A nanosecond-preserving comparison leaves
        // the parsed window one fraction short, so a covering query is called
        // inconclusive on kernels whose clock has finer-than-microsecond resolution.
        let started = (Utc::now() - ChronoDuration::hours(1))
            .with_nanosecond(123)
            .unwrap();
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let gap = record_declared_gap(
            &pool,
            run,
            &ProposedGap {
                hypothesis_id: None,
                required_signal: "METRIC".to_string(),
                entity_refs: vec![crate::telemetry_query::EntityRef {
                    entity_type: "HOST".to_string(),
                    native_id: "10684".to_string(),
                }],
                time_from: Some(started),
                time_to: Some(started + ChronoDuration::minutes(10)),
                reason_code: "CPU_SATURATION_OBSERVATION".to_string(),
                priority: 2,
            },
            0,
            &HashMap::new(),
            0,
        )
        .await
        .unwrap();
        let invocation = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.investigation_tool_invocations
                 (invocation_id, run_id, sequence, attempt, tool_name, arguments, outcome,
                  authorization_predicate, evidence_refs, started_at, finished_at, duration_ms)
             VALUES ($1,$2,1,1,'query_metrics',$3::jsonb,'OK','QUERY_SCOPE_PREDICATE',
                     '[]'::jsonb,now(),now(),1)",
        )
        .bind(invocation)
        .bind(run)
        .bind(json!({
            "from": started.to_rfc3339(),
            "to": (started + ChronoDuration::minutes(10)).to_rfc3339(),
            "entityRefs": [{"entityType": "HOST", "nativeId": "10684"}]
        }))
        .execute(&pool)
        .await
        .unwrap();
        let evidence = seed_evidence(
            &pool,
            incident,
            started + ChronoDuration::minutes(5),
            "METRIC_SNAPSHOT",
            "zabbix:test",
            "SOURCE_ATTESTED",
        )
        .await;
        let body = json!({
            "schemaVersion": "telemetry-source-query/v1",
            "outcome": "OK",
            "series": [{
                "metricRef": "50741",
                "entityRef": {"entityType": "HOST", "nativeId": "10684"},
                "outcome": "OK",
                "labels": {},
                "points": [{
                    "observedAt": (started + ChronoDuration::minutes(1)).to_rfc3339(),
                    "value": 96,
                    "absenceReason": null
                }]
            }],
            "requestedMetricRefs": ["50741"],
            "answeredMetricRefs": ["50741"],
            "effectiveTimeRange": {
                "from": started.to_rfc3339(),
                "to": (started + ChronoDuration::minutes(10)).to_rfc3339()
            },
            "limits": {"maxSeries": 1, "maxPoints": 100, "maxBytes": 65536},
            "truncation": {"truncated": false, "reason": null},
            "warnings": [],
            "observedAt": (started + ChronoDuration::minutes(5)).to_rfc3339()
        });
        sqlx::query(
            "INSERT INTO kernel.incident_evidence_content
               (evidence_id,content_type,body,content_bytes,sha256)
             VALUES ($1,'application/json',$2,$3,$4)",
        )
        .bind(evidence)
        .bind(body.to_string().as_bytes())
        .bind(body.to_string().len() as i32)
        .bind(sha256_hex(body.to_string().as_bytes()))
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE kernel.investigation_tool_invocations SET evidence_refs=$2::jsonb WHERE invocation_id=$1")
            .bind(invocation)
            .bind(json!([evidence]).to_string())
            .execute(&pool)
            .await
            .unwrap();
        let resolution = resolve_gap_from_invocation(&pool, run, incident, gap.gap_id, invocation)
            .await
            .unwrap();
        assert_eq!(resolution.status, "RESOLVED");
        assert_eq!(resolution.evidence_ids, vec![evidence]);
        persist_gap_resolution(&pool, run, gap.gap_id, Some(invocation), &resolution)
            .await
            .unwrap();
        let status: String =
            sqlx::query_scalar("SELECT status FROM kernel.investigation_evidence_gaps WHERE gap_id=$1")
                .bind(gap.gap_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(status, "RESOLVED");
        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_gap_does_not_resolve_on_wrong_entity_or_missing_samples() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let gap = record_declared_gap(
            &pool,
            run,
            &ProposedGap {
                hypothesis_id: None,
                required_signal: "METRIC".to_string(),
                entity_refs: vec![crate::telemetry_query::EntityRef {
                    entity_type: "HOST".to_string(),
                    native_id: "10684".to_string(),
                }],
                time_from: Some(started),
                time_to: Some(started + ChronoDuration::minutes(10)),
                reason_code: "CPU_SATURATION_OBSERVATION".to_string(),
                priority: 2,
            },
            0,
            &HashMap::new(),
            0,
        )
        .await
        .unwrap();
        for (sequence, (entity, samples)) in [
            ("99999", json!([96])),
            ("10684", json!([])),
        ]
        .into_iter()
        .enumerate()
        {
            let invocation = Uuid::new_v4();
            sqlx::query(
                "INSERT INTO kernel.investigation_tool_invocations
                     (invocation_id, run_id, sequence, attempt, tool_name, arguments, outcome,
                      authorization_predicate, started_at, finished_at, duration_ms)
                 VALUES ($1,$2,$3,1,'query_metrics',$4::jsonb,'OK','QUERY_SCOPE_PREDICATE',
                         now(),now(),1)",
            )
            .bind(invocation)
            .bind(run)
            .bind(sequence as i32 + 1)
            .bind(json!({
                "from": started.to_rfc3339(),
                "to": (started + ChronoDuration::minutes(10)).to_rfc3339(),
                "entityRefs": [{"entityType": "HOST", "nativeId": entity}]
            }))
            .execute(&pool)
            .await
            .unwrap();
            let evidence = seed_evidence(
                &pool,
                incident,
                started + ChronoDuration::minutes(5),
                "METRIC_SNAPSHOT",
                "zabbix:test",
                "SOURCE_ATTESTED",
            )
            .await;
            let points = samples
                .as_array()
                .into_iter()
                .flatten()
                .enumerate()
                .map(|(index, value)| {
                    json!({
                        "observedAt": (started + ChronoDuration::minutes(index as i64 + 1))
                            .to_rfc3339(),
                        "value": value,
                        "absenceReason": null
                    })
                })
                .collect::<Vec<_>>();
            let body = json!({
                "schemaVersion": "telemetry-source-query/v1",
                "outcome": "OK",
                "series": [{
                    "metricRef": "50741",
                    "entityRef": {"entityType": "HOST", "nativeId": entity},
                    "outcome": "OK",
                    "labels": {},
                    "points": points
                }],
                "requestedMetricRefs": ["50741"],
                "answeredMetricRefs": ["50741"],
                "effectiveTimeRange": {
                    "from": started.to_rfc3339(),
                    "to": (started + ChronoDuration::minutes(10)).to_rfc3339()
                },
                "limits": {"maxSeries": 1, "maxPoints": 100, "maxBytes": 65536},
                "truncation": {"truncated": false, "reason": null},
                "warnings": [],
                "observedAt": (started + ChronoDuration::minutes(5)).to_rfc3339()
            });
            sqlx::query(
                "INSERT INTO kernel.incident_evidence_content
                     (evidence_id,content_type,body,content_bytes,sha256)
                 VALUES ($1,'application/json',$2,$3,$4)",
            )
            .bind(evidence)
            .bind(body.to_string().as_bytes())
            .bind(body.to_string().len() as i32)
            .bind(sha256_hex(body.to_string().as_bytes()))
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query(
                "UPDATE kernel.investigation_tool_invocations SET evidence_refs=$2::jsonb WHERE invocation_id=$1",
            )
            .bind(invocation)
            .bind(json!([evidence]).to_string())
            .execute(&pool)
            .await
            .unwrap();
            let resolution =
                resolve_gap_from_invocation(&pool, run, incident, gap.gap_id, invocation)
                    .await
                    .unwrap();
            assert_ne!(resolution.status, "RESOLVED");
        }
        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_failed_bound_query_closes_the_gap_as_refused_not_querying() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let gap = record_declared_gap(
            &pool,
            run,
            &ProposedGap {
                hypothesis_id: None,
                required_signal: "METRIC".to_string(),
                entity_refs: vec![crate::telemetry_query::EntityRef {
                    entity_type: "HOST".to_string(),
                    native_id: "10684".to_string(),
                }],
                time_from: Some(started),
                time_to: Some(started + ChronoDuration::minutes(10)),
                reason_code: "CPU_SATURATION_OBSERVATION".to_string(),
                priority: 2,
            },
            0,
            &HashMap::new(),
            0,
        )
        .await
        .unwrap();
        mark_gap_querying(&pool, run, gap.gap_id).await.unwrap();
        let invocation = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.investigation_tool_invocations
                 (invocation_id, run_id, sequence, attempt, tool_name, arguments, outcome,
                  error_code, authorization_predicate, started_at, finished_at, duration_ms)
             VALUES ($1,$2,1,1,'query_metrics','{}'::jsonb,'REFUSED',
                     'QUERY_FORBIDDEN','QUERY_SCOPE_PREDICATE',now(),now(),1)",
        )
        .bind(invocation)
        .bind(run)
        .execute(&pool)
        .await
        .unwrap();
        let resolution = resolve_gap_from_invocation(&pool, run, incident, gap.gap_id, invocation)
            .await
            .unwrap();
        assert_eq!(resolution.status, "REFUSED");
        persist_gap_resolution(&pool, run, gap.gap_id, Some(invocation), &resolution)
            .await
            .unwrap();
        let status: String =
            sqlx::query_scalar("SELECT status FROM kernel.investigation_evidence_gaps WHERE gap_id=$1")
                .bind(gap.gap_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(status, "REFUSED");
        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_hypothesis_revision_keeps_the_previous_row_and_a_walkable_chain() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let first = record_hypothesis(
            &pool,
            run,
            1,
            "TEST_FIXTURE",
            &ProposedHypothesis {
                statement: "The first statement about the record is incomplete".to_string(),
                stance: "SUPPORTED".to_string(),
                confidence: "LOW".to_string(),
                reasoning: "the first reasoning is based on the first read".to_string(),
                uncertainty: None,
                gap_codes: vec!["CPU_SATURATION_OBSERVATION".to_string()],
                supporting: Vec::new(),
                contradicting: Vec::new(),
            },
            &HashMap::new(),
        )
        .await
        .unwrap();
        let second = record_hypothesis_revision(
            &pool,
            run,
            2,
            "TEST_FIXTURE",
            &ProposedHypothesis {
                statement: "The revised statement keeps the newer observation".to_string(),
                stance: "SUPPORTED".to_string(),
                confidence: "MEDIUM".to_string(),
                reasoning: "the revision follows the new evidence".to_string(),
                uncertainty: None,
                gap_codes: Vec::new(),
                supporting: Vec::new(),
                contradicting: Vec::new(),
            },
            &HashMap::new(),
            2,
            Some(first),
            Some("new evidence changed the claim"),
        )
        .await
        .unwrap();
        let rows = load_hypotheses(&pool, run).await.unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].hypothesis_id, first);
        let revised = rows.iter().find(|row| row.hypothesis_id == second).unwrap();
        assert_eq!(revised.revision, 2);
        assert_eq!(revised.previous_revision_id, Some(first));
        assert_eq!(revised.revision_note.as_deref(), Some("new evidence changed the claim"));
        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn query_evidence_cannot_commit_after_the_run_was_cancelled() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        sqlx::query(
            "UPDATE kernel.investigation_runs
                SET cancel_requested_at=clock_timestamp(), cancel_requested_by=$2
              WHERE run_id=$1",
        )
        .bind(run)
        .bind(owner)
        .execute(&pool)
        .await
        .unwrap();
        let state = crate::state::AppState::new(
            crate::config::Config::from_env(),
            pool.clone(),
            b"task77-cancel-fence".to_vec(),
        )
        .unwrap();
        let body = serde_json::json!({
            "kind": "METRIC_SNAPSHOT",
            "source": "zabbix:test",
            "collectedAt": Utc::now(),
            "contentRef": "sha256:cancel-fence",
            "claimedTrust": "UNVERIFIED"
        });
        let failure = crate::incidents::append_investigation_evidence(
            &state,
            run,
            owner,
            incident,
            body,
        )
        .await
        .expect_err("a cancelled run may not commit a late query evidence row");
        assert_eq!(failure.code, "INVESTIGATION_CANCELLED");
        let evidence: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM kernel.incident_evidence WHERE incident_id=$1",
        )
        .bind(incident)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(evidence, 0);
        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_verified_query_is_projected_with_the_trust_and_digest_the_evidence_writer_stored() {
        use crate::telemetry_query::{
            normalize_verified_collection, EntityRef, QuerySpec, VerifiedCollection,
        };
        use hmac::{Hmac, Mac};
        use sha2::Sha256;

        type HmacSha256 = Hmac<Sha256>;
        const ADAPTER_ID: &str = "task78-test-adapter";
        const ADAPTER_SECRET: &str = "task78-test-secret";

        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let collected_at = Utc::now() - ChronoDuration::seconds(5);
        let query_id = Uuid::new_v4();
        let collection_spec = QuerySpec {
            query_id,
            investigation_run_id: run,
            incident_id: incident,
            source_ref: Uuid::new_v4(),
            signal_kind: "METRIC".to_string(),
            entity_refs: vec![EntityRef {
                entity_type: "HOST".to_string(),
                native_id: "10684".to_string(),
            }],
            metric_refs: vec!["50741".to_string()],
            metric_entities: Default::default(),
            from: started,
            to: started + ChronoDuration::minutes(5),
            aggregation: "RAW".to_string(),
            resolution_seconds: 60,
            max_series: 1,
            max_points: 100,
            max_bytes: 65536,
            deadline_ms: 2000,
            purpose: "assert the normalized evidence seam".to_string(),
        };
        let fingerprint = crate::telemetry_query::query_fingerprint(&collection_spec);

        let collection = serde_json::json!({
            "schemaVersion": "telemetry-source-query/v1",
            "collectionId": Uuid::new_v4(),
            "sourceId": Uuid::new_v4(),
            "queryId": query_id,
            "queryFingerprint": fingerprint,
            "outcome": "OK",
            "requestedMetricRefs": ["50741"],
            "answeredMetricRefs": ["50741"],
            "effectiveTimeRange": {
                "from": started.to_rfc3339(),
                "to": (started + ChronoDuration::minutes(5)).to_rfc3339()
            },
            "effectiveResolutionSeconds": 60,
            "effectiveAggregation": "RAW",
            "limits": {"maxSeries": 1, "maxPoints": 100, "maxBytes": 65536},
            "truncation": {"truncated": false, "reason": null},
            "warnings": [],
            "series": [{
                "metricRef": "50741",
                "entityRef": {"entityType": "HOST", "nativeId": "10684"},
                "displayName": "CPU utilization",
                "unit": "%",
                "outcome": "OK",
                "labels": {"node": "web-01"},
                "points": [
                    {"observedAt": (started + ChronoDuration::minutes(1)).to_rfc3339(), "value": 0, "absenceReason": null},
                    {"observedAt": (started + ChronoDuration::minutes(2)).to_rfc3339(), "value": 17.5, "absenceReason": null}
                ]
            }],
            "provenance": {
                "connectorId": "opsweave.zabbix-source",
                "queryTemplateVersion": "zabbix-history/v1"
            },
            "observedAt": collected_at
        });
        let canonical = canonical_json(&collection);
        let body = canonical.to_string();
        let digest = sha256_hex(body.as_bytes());
        let content_ref = format!("sha256:{digest}");
        let workspace = crate::scope::legacy_workspace();
        let issued_at = Utc::now();
        let tuple = crate::incidents::EvidenceTuple {
            incident_id: incident,
            workspace_id: workspace,
            kind: "METRIC_SNAPSHOT",
            source: "zabbix:task78-test",
            collected_at,
            content_ref: &content_ref,
        };
        let payload = crate::incidents::attestation_payload(ADAPTER_ID, &tuple, issued_at).unwrap();
        let mut mac = HmacSha256::new_from_slice(ADAPTER_SECRET.as_bytes()).unwrap();
        mac.update(payload.as_bytes());
        let signature = base64::Engine::encode(
            &base64::engine::general_purpose::URL_SAFE_NO_PAD,
            mac.finalize().into_bytes(),
        );
        let evidence_request = serde_json::json!({
            "kind": "METRIC_SNAPSHOT",
            "source": "zabbix:task78-test",
            "collectedAt": collected_at,
            "contentRef": content_ref,
            "content": {"contentType": "application/json", "body": body},
            "attestation": {
                "adapterId": ADAPTER_ID,
                "workspaceId": workspace,
                "issuedAt": issued_at,
                "signature": signature
            }
        });
        let mut config = crate::config::Config::from_env();
        config
            .evidence_adapters
            .insert(ADAPTER_ID.to_string(), ADAPTER_SECRET.to_string());
        let state = crate::state::AppState::new(config, pool.clone(), b"task78-state".to_vec())
            .expect("test AppState");
        let evidence = crate::incidents::append_investigation_evidence(
            &state,
            run,
            owner,
            incident,
            evidence_request,
        )
        .await
        .expect("the Kernel verifies the adapter's v2 attestation and stores the bytes");
        assert_eq!(evidence.verified_trust, "SOURCE_ATTESTED");
        assert_eq!(evidence.content_status, "STORED");
        assert_eq!(
            evidence.content_sha256.as_deref(),
            Some(digest.as_str()),
            "the digest on the Evidence row is over the exact bytes the writer stored"
        );
        let (_, stored_body, stored_digest) = crate::incidents::read_verified_content(
            &pool,
            incident,
            evidence.evidence_id,
        )
        .await
        .expect("the stored query bytes are readable through the fixity check");
        assert_eq!(stored_digest, digest);
        assert_eq!(
            sha256_hex(&stored_body),
            digest,
            "normalization must read the exact stored payload, not a separate plugin response"
        );

        let spec = collection_spec;
        let stored_collection: serde_json::Value = serde_json::from_slice(&stored_body).unwrap();
        let typed = normalize_verified_collection(VerifiedCollection {
            spec: &spec,
            collection: stored_collection,
            original_payload_digest: content_ref.clone(),
            evidence_ref: evidence.evidence_id,
            evidence_content_status: evidence.content_status.clone(),
            evidence_verified_trust: evidence.verified_trust.clone(),
            source_attestation_ref: Some(ADAPTER_ID.to_string()),
        })
        .expect("the stored, attested collection normalizes");
        assert_eq!(typed.outcome, "VERIFIED");
        assert_eq!(typed.observations, 2);
        assert_eq!(
            typed.series[0].points[0].value,
            Some(0.0),
            "a real zero remains a zero through the evidence seam"
        );
        assert_eq!(
            typed.original_payload_digest.as_deref(),
            Some(content_ref.as_str())
        );
        assert_eq!(
            typed.source_attestation_ref.as_deref(),
            Some(ADAPTER_ID)
        );
        let projection = typed.into_model_projection();
        assert_eq!(projection["evidenceRef"], evidence.evidence_id.to_string());
        assert_eq!(
            projection["verification"]["evidenceVerifiedTrust"],
            "SOURCE_ATTESTED"
        );
        assert_eq!(
            projection["verification"]["originalPayloadDigest"],
            content_ref
        );
        assert!(projection["series"][0]["points"][0].get("raw").is_none());
        assert!(projection["series"][0].get("samples").is_none());
        assert_eq!(projection["citationPolicy"], "CITE_THE_EVIDENCE_REF_ONLY");

        cleanup(&pool, &[owner]).await;
    }

    /// The Kernel transport against a real HTTP connector stub.
    ///
    /// This is not a Docker test. It proves the shipped Kernel path sends the
    /// provider-neutral envelope to `/sources/{id}/query`, accepts the canonical
    /// collection, writes the attested bytes through the shared Evidence writer,
    /// and normalizes the stored bytes. A unit test over the normalizer alone
    /// cannot see a wrong route name or a Zabbix field leaking back into the
    /// request.
    #[tokio::test]
    async fn the_query_transport_sends_the_provider_neutral_request_and_normalizes_the_verified_reply() {
        use axum::routing::post;
        use base64::Engine;
        use hmac::{Hmac, Mac};
        use sha2::Sha256;
        use std::sync::{Arc, Mutex};

        type HmacSha256 = Hmac<Sha256>;
        const ADAPTER_ID: &str = "transport-test-adapter";
        const ADAPTER_SECRET: &str = "transport-test-secret";

        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let workspace = crate::scope::legacy_workspace();
        let started = Utc::now() - ChronoDuration::minutes(10);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let source = Uuid::new_v4();
        let instance = Uuid::new_v4();
        let node = Uuid::new_v4();
        let node_name = format!("transport-test-node-{node}");
        let deployment = Uuid::new_v4();
        let package = Uuid::new_v4();
        let package_digest = format!("sha256:{}", "a".repeat(64));
        let bundle_digest = format!("bundle-{package}");
        let package_version = format!("0.0.1-{}", &package.to_string()[..8]);
        let data_token = "transport-test-node-token";
        let node_http = "http://127.0.0.1:9108";
        sqlx::query(
            "INSERT INTO kernel.telemetry_sources
                 (source_id,workspace_id,plugin_id,secret_ref,endpoint,tls_policy,state,
                  automation_metric_hosts)
             VALUES ($1,$2,'opsweave.prometheus-source','secretref:prom/main',
                     'http://127.0.0.1:19090','TEST_PLAINTEXT','READY','{\"cpu_utilization\":\"web-01\"}'::jsonb)",
        )
        .bind(source)
        .bind(workspace)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO kernel.nodes
                 (id,name,control_token_hash,data_token,generation,os,arch,status,last_seen_at,data_endpoint)
             VALUES ($1,$4,'unused',$2,1,'linux','arm64','READY',now(),$3)",
        )
        .bind(node)
        .bind(data_token)
        .bind(node_http)
        .bind(&node_name)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO kernel.plugin_packages
                 (package_id,plugin_id,version,schema_version,publisher,manifest,
                  artifact_digest,bundle_digest,payload_digest,status,signature_state)
             VALUES ($1,'opsweave.prometheus-source',$5,'1.1','trusted-team','{}'::jsonb,
                     $2,$4,$3,'INSTALLED','VERIFIED')",
        )
        .bind(package)
        .bind(&package_digest)
        .bind(format!("payload-{package}"))
        .bind(&bundle_digest)
        .bind(&package_version)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO kernel.plugin_deployments
                 (id,plugin_id,package_id,version,desired_replicas,generation,placement,resources,status)
             VALUES ($1,'opsweave.prometheus-source',$2,$3,1,1,'{}'::jsonb,'{}'::jsonb,'ACTIVE')",
        )
        .bind(deployment)
        .bind(package)
        .bind(&package_version)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO kernel.plugin_instances
                 (id,deployment_id,node_id,slot,deployment_generation,desired_action,state,
                  container_id,host_port)
             VALUES ($1,$2,$3,0,1,'START','READY','test-container',19090)",
        )
        .bind(instance)
        .bind(deployment)
        .bind(node)
        .execute(&pool)
        .await
        .unwrap();

        let captured = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
        let attestation_capture = captured.clone();
        let counter = Arc::new(Mutex::new(0u64));
        let record = captured.clone();
        let count = counter.clone();
        let app = axum::Router::new()
            .route(
                "/internal/v1/proxy/{instance}/sources/{source}/query",
                post(
                    move |axum::Json(body): axum::Json<serde_json::Value>| {
                        let record = record.clone();
                        async move {
                            record.lock().unwrap().push(body);
                            ([("content-type", "application/json")], serde_json::json!({
                                "collectionId": Uuid::new_v4(),
                                "sourceId": source,
                                "outcome": "OK",
                                "schemaVersion": "telemetry-source-query/v1"
                            }).to_string())
                        }
                    },
                ),
            )
            .route(
                "/internal/v1/proxy/{instance}/collections/{collection}/attestation",
                post(move |axum::Json(body): axum::Json<serde_json::Value>| {
                    let attestation_capture = attestation_capture.clone();
                    let count = count.clone();
                    async move {
                        let mut sequence = count.lock().unwrap();
                        *sequence += 1;
                        let observed = Utc::now() - ChronoDuration::seconds(5);
                        let query_id = attestation_capture.lock().unwrap()[0]
                            .get("queryId")
                            .and_then(Value::as_str)
                            .unwrap()
                            .to_string();
                        let fingerprint = attestation_capture.lock().unwrap()[0]
                            .get("queryFingerprint")
                            .and_then(Value::as_str)
                            .unwrap()
                            .to_string();
                        let collection = serde_json::json!({
                            "schemaVersion": "telemetry-source-query/v1",
                            "sourceId": source,
                            "queryId": query_id,
                            "queryFingerprint": fingerprint,
                            "outcome": "OK",
                            "series": [{
                                "metricRef": "cpu_utilization",
                                "entityRef": {"entityType": "HOST", "nativeId": "web-01"},
                                "displayName": "CPU",
                                "unit": "%",
                                "labels": {"node": "web-01"},
                                "outcome": "OK",
                                "points": [{
                                    "observedAt": (started + ChronoDuration::minutes(1)).to_rfc3339(),
                                    "value": 0,
                                    "absenceReason": null
                                }]
                            }],
                            "requestedMetricRefs": ["cpu_utilization"],
                            "answeredMetricRefs": ["cpu_utilization"],
                            "effectiveTimeRange": {
                                "from": started.to_rfc3339(),
                                "to": (started + ChronoDuration::minutes(5)).to_rfc3339()
                            },
                            "effectiveResolutionSeconds": 60,
                            "effectiveAggregation": "RAW",
                            "limits": {"maxSeries": 4, "maxPoints": 100, "maxBytes": 65536},
                            "truncation": {"truncated": false, "reason": null},
                            "warnings": [],
                            "observedAt": observed.to_rfc3339()
                        });
                        let content = crate::investigations::canonical_json(&collection).to_string();
                        let digest = sha256_hex(content.as_bytes());
                        let content_ref = format!("sha256:{digest}");
                        let incident_id = Uuid::parse_str(
                            body.get("incidentId").and_then(Value::as_str).unwrap(),
                        )
                        .unwrap();
                        let issued_at = Utc::now();
                        let source_ref = format!("prometheus:{source}");
                        let tuple = crate::incidents::EvidenceTuple {
                            incident_id,
                            workspace_id: workspace,
                            kind: "METRIC_SNAPSHOT",
                            source: &source_ref,
                            collected_at: observed,
                            content_ref: &content_ref,
                        };
                        let payload = crate::incidents::attestation_payload(
                            ADAPTER_ID,
                            &tuple,
                            issued_at,
                        )
                        .unwrap();
                        let mut mac = HmacSha256::new_from_slice(ADAPTER_SECRET.as_bytes()).unwrap();
                        mac.update(payload.as_bytes());
                        let signature = base64::engine::general_purpose::URL_SAFE_NO_PAD
                            .encode(mac.finalize().into_bytes());
                        ([("content-type", "application/json")], serde_json::json!({
                            "evidence": {
                                "kind": "METRIC_SNAPSHOT",
                                "source": format!("prometheus:{source}"),
                                "collectedAt": observed,
                                "contentRef": content_ref,
                                "content": {"contentType": "application/json", "body": content},
                                "attestation": {
                                    "adapterId": ADAPTER_ID,
                                    "workspaceId": workspace,
                                    "issuedAt": issued_at,
                                    "signature": signature
                                }
                            },
                            "outcome": "OK"
                        }).to_string())
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            axum::serve(listener, app).await.ok();
        });
        let mut config = crate::config::Config::from_env();
        config.allow_insecure_node_transport = true;
        config.allowed_node_data_hosts = vec!["127.0.0.1".to_string(), "localhost".to_string()];
        config.evidence_adapters.insert(
            ADAPTER_ID.to_string(),
            ADAPTER_SECRET.to_string(),
        );
        let state =
            crate::state::AppState::new(config, pool.clone(), b"transport-test-cursor".to_vec())
                .expect("transport AppState");
        // The route resolver validates the node data endpoint from the stored
        // row, so replace the placeholder with the real ephemeral test address.
        sqlx::query("UPDATE kernel.nodes SET data_endpoint=$2 WHERE id=$1")
            .bind(node)
            .bind(format!("http://{address}"))
            .execute(&pool)
            .await
            .unwrap();
        let spec = crate::telemetry_query::QuerySpec {
            query_id: Uuid::new_v4(),
            investigation_run_id: run,
            incident_id: incident,
            source_ref: source,
            signal_kind: "METRIC".to_string(),
            entity_refs: vec![crate::telemetry_query::EntityRef {
                entity_type: "HOST".to_string(),
                native_id: "web-01".to_string(),
            }],
            metric_refs: vec!["cpu_utilization".to_string()],
            metric_entities: Default::default(),
            from: started,
            to: started + ChronoDuration::minutes(5),
            aggregation: "RAW".to_string(),
            resolution_seconds: 60,
            max_series: 4,
            max_points: 100,
            max_bytes: 65536,
            deadline_ms: 5000,
            purpose: "assert the provider-neutral transport".to_string(),
        };
        let reply = crate::telemetry_query::execute_metric_query(
            &state,
            run,
            incident,
            owner,
            "operator",
            &[workspace],
            &spec,
        )
        .await
        .expect("the Kernel transport reaches the connector and attests the reply");
        assert_eq!(reply["outcome"], "OK");
        assert!(reply["evidence"].is_object());
        let request = captured.lock().unwrap()[0].clone();
        assert_eq!(request["schemaVersion"], "telemetry-source-query/v1");
        assert_eq!(request["metricRefs"][0], "cpu_utilization");
        assert_eq!(request["entityRefs"][0]["nativeId"], "web-01");
        assert!(request.get("itemIds").is_none());
        assert!(request.get("query").is_none());

        let evidence = crate::incidents::append_investigation_evidence(
            &state,
            run,
            owner,
            incident,
            reply["evidence"].clone(),
        )
        .await
        .expect("the shared Evidence writer accepts the connector's v2 attestation");
        assert_eq!(evidence.verified_trust, "SOURCE_ATTESTED");
        let stored: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM kernel.incident_evidence WHERE incident_id=$1 AND kind='METRIC_SNAPSHOT'",
        )
        .bind(incident)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(stored, 1);
        let (_, stored_body, stored_digest) =
            crate::incidents::read_verified_content(&pool, incident, evidence.evidence_id)
                .await
                .expect("the stored Prometheus collection is readable");
        let collection: serde_json::Value = serde_json::from_slice(&stored_body).unwrap();
        let typed = crate::telemetry_query::normalize_verified_collection(
            crate::telemetry_query::VerifiedCollection {
                spec: &spec,
                collection,
                original_payload_digest: format!("sha256:{stored_digest}"),
                evidence_ref: evidence.evidence_id,
                evidence_content_status: evidence.content_status,
                evidence_verified_trust: evidence.verified_trust,
                source_attestation_ref: evidence.verifier_identity,
            },
        )
        .expect("the canonical collection normalizes");
        assert_eq!(typed.observations, 1);
        assert_eq!(typed.series[0].points[0].value, Some(0.0));
        assert_eq!(typed.evidence_ref, Some(evidence.evidence_id));
        handle.abort();
        cleanup(&pool, &[owner]).await;
        let _ = sqlx::query("DELETE FROM kernel.telemetry_sources WHERE source_id=$1")
            .bind(source)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM kernel.plugin_instances WHERE id=$1")
            .bind(instance)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM kernel.plugin_deployments WHERE id=$1")
            .bind(deployment)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM kernel.plugin_packages WHERE package_id=$1")
            .bind(package)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM kernel.nodes WHERE id=$1")
            .bind(node)
            .execute(&pool)
            .await;
    }

    /// A connector can answer a question successfully and still report that the
    /// source was unavailable. That is not a measurement: the KERNEL must not
    /// turn it into Evidence, and no attestation request should be attempted.
    #[tokio::test]
    async fn an_unavailable_source_reply_is_not_attested_or_written_as_evidence() {
        use axum::routing::post;
        use std::sync::{Arc, Mutex};

        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let workspace = crate::scope::legacy_workspace();
        let started = Utc::now() - ChronoDuration::minutes(10);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let source = Uuid::new_v4();
        let instance = Uuid::new_v4();
        let node = Uuid::new_v4();
        let deployment = Uuid::new_v4();
        let package = Uuid::new_v4();
        let package_version = format!("0.0.1-{}", &package.to_string()[..8]);
        let data_token = "transport-test-node-token";
        sqlx::query(
            "INSERT INTO kernel.telemetry_sources
                 (source_id,workspace_id,plugin_id,secret_ref,endpoint,tls_policy,state,
                  automation_metric_hosts)
             VALUES ($1,$2,'opsweave.prometheus-source','secretref:prom/main',
                     'http://127.0.0.1:19090','TEST_PLAINTEXT','READY','{\"cpu_utilization\":\"web-01\"}'::jsonb)",
        )
        .bind(source)
        .bind(workspace)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO kernel.nodes
                 (id,name,control_token_hash,data_token,generation,os,arch,status,last_seen_at,data_endpoint)
             VALUES ($1,$4,'unused',$2,1,'linux','arm64','READY',now(),$3)",
        )
        .bind(node)
        .bind(data_token)
        .bind("http://127.0.0.1:9108")
        .bind(format!("unavailable-test-node-{node}"))
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO kernel.plugin_packages
                 (package_id,plugin_id,version,schema_version,publisher,manifest,
                  artifact_digest,bundle_digest,payload_digest,status,signature_state)
             VALUES ($1,'opsweave.prometheus-source',$5,'1.1','trusted-team','{}'::jsonb,
                     $2,$4,$3,'INSTALLED','VERIFIED')",
        )
        .bind(package)
        .bind(format!("sha256:{}", "a".repeat(64)))
        .bind(format!("payload-{package}"))
        .bind(format!("bundle-{package}"))
        .bind(&package_version)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO kernel.plugin_deployments
                 (id,plugin_id,package_id,version,desired_replicas,generation,placement,resources,status)
             VALUES ($1,'opsweave.prometheus-source',$2,$3,1,1,'{}'::jsonb,'{}'::jsonb,'ACTIVE')",
        )
        .bind(deployment)
        .bind(package)
        .bind(&package_version)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO kernel.plugin_instances
                 (id,deployment_id,node_id,slot,deployment_generation,desired_action,state,
                  container_id,host_port)
             VALUES ($1,$2,$3,0,1,'START','READY','test-container',19090)",
        )
        .bind(instance)
        .bind(deployment)
        .bind(node)
        .execute(&pool)
        .await
        .unwrap();
        let attestations = Arc::new(Mutex::new(0u64));
        let attestation_count = attestations.clone();
        let app = axum::Router::new()
            .route(
                "/internal/v1/proxy/{instance}/sources/{source}/query",
                post(move |axum::Json(_body): axum::Json<serde_json::Value>| async move {
                    ([("content-type", "application/json")], serde_json::json!({
                        "collectionId": Uuid::new_v4(),
                        "sourceId": source,
                        "outcome": "UNAVAILABLE",
                        "schemaVersion": "telemetry-source-query/v1",
                        "series": []
                    }).to_string())
                }),
            )
            .route(
                "/internal/v1/proxy/{instance}/collections/{collection}/attestation",
                post(move || {
                    let count = attestation_count.clone();
                    async move {
                        *count.lock().unwrap() += 1;
                        ([("content-type", "application/json")], "{}")
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            axum::serve(listener, app).await.ok();
        });
        sqlx::query("UPDATE kernel.nodes SET data_endpoint=$2 WHERE id=$1")
            .bind(node)
            .bind(format!("http://{address}"))
            .execute(&pool)
            .await
            .unwrap();
        let mut config = crate::config::Config::from_env();
        config.allow_insecure_node_transport = true;
        config.allowed_node_data_hosts = vec!["127.0.0.1".to_string(), "localhost".to_string()];
        config
            .evidence_adapters
            .insert("prom-main".to_string(), "unused".to_string());
        let state =
            crate::state::AppState::new(config, pool.clone(), b"unavailable-cursor".to_vec())
                .expect("unavailable AppState");
        let spec = crate::telemetry_query::QuerySpec {
            query_id: Uuid::new_v4(),
            investigation_run_id: run,
            incident_id: incident,
            source_ref: source,
            signal_kind: "METRIC".to_string(),
            entity_refs: vec![crate::telemetry_query::EntityRef {
                entity_type: "HOST".to_string(),
                native_id: "web-01".to_string(),
            }],
            metric_refs: vec!["cpu_utilization".to_string()],
            metric_entities: Default::default(),
            from: started,
            to: started + ChronoDuration::minutes(5),
            aggregation: "RAW".to_string(),
            resolution_seconds: 60,
            max_series: 4,
            max_points: 100,
            max_bytes: 65536,
            deadline_ms: 5000,
            purpose: "prove an unavailable source is not evidence".to_string(),
        };
        let reply = crate::telemetry_query::execute_metric_query(
            &state,
            run,
            incident,
            owner,
            "operator",
            &[workspace],
            &spec,
        )
        .await
        .expect("an unavailable source is a reported outcome, not a transport panic");
        assert_eq!(reply["outcome"], "UNAVAILABLE");
        assert!(reply.get("evidence").is_none());
        assert_eq!(*attestations.lock().unwrap(), 0);
        let evidence: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM kernel.incident_evidence WHERE incident_id=$1",
        )
        .bind(incident)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(evidence, 0);
        handle.abort();
        cleanup(&pool, &[owner]).await;
        let _ = sqlx::query("DELETE FROM kernel.telemetry_sources WHERE source_id=$1")
            .bind(source)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM kernel.plugin_instances WHERE id=$1")
            .bind(instance)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM kernel.plugin_deployments WHERE id=$1")
            .bind(deployment)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM kernel.plugin_packages WHERE package_id=$1")
            .bind(package)
            .execute(&pool)
            .await;
        let _ = sqlx::query("DELETE FROM kernel.nodes WHERE id=$1")
            .bind(node)
            .execute(&pool)
            .await;
    }

    // -----------------------------------------------------------------------
    // G12 F (P1-1 / P1-7): a STORED evidence row is actually read, byte for byte.
    //
    // The defect these tests exist for was invisible to CI because nothing ever
    // drove read_evidence at a row that had bytes: the tool declared the bytea
    // column as String, so every such read failed with a libpq decode error while
    // the HTTP read of the same bytes worked. A test that only counts invocations
    // and outcomes cannot see the difference between "the tool ran" and "the tool
    // returned the bytes that were submitted", so this one compares the bytes.
    // -----------------------------------------------------------------------

    /// The fixture the two P1-1 tests share: an incident owned by an operator, one
    /// evidence row whose content is STORED, and the bytes the caller submitted.
    async fn stored_evidence(pool: &PgPool, body: &str) -> (Uuid, Uuid, Uuid) {
        let owner = seed_user(pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(pool, owner, None, started).await;
        let evidence = seed_evidence(
            pool,
            incident,
            started + ChronoDuration::minutes(5),
            "LOG_EXCERPT",
            "g12f-stored",
            "OPERATOR_ASSERTED",
        )
        .await;
        sqlx::query(
            "INSERT INTO kernel.incident_evidence_content
               (evidence_id,content_type,body,content_bytes,sha256)
             VALUES ($1,'text/plain',$2,$3,$4)",
        )
        .bind(evidence)
        .bind(body.as_bytes())
        .bind(body.len() as i32)
        .bind(sha256_hex(body.as_bytes()))
        .execute(pool)
        .await
        .unwrap();
        (owner, incident, evidence)
    }

    #[tokio::test]
    async fn read_evidence_returns_the_bytes_that_were_submitted() {
        const BODY: &str = "node-7 kernel: oom_kill process=cadvisor-x memory=1.9Gi";
        let Some(pool) = test_pool().await else {
            return;
        };
        let (owner, incident, evidence) = stored_evidence(&pool, BODY).await;
        let scope = ToolScope {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
            run_id: Uuid::new_v4(),
            incident_id: incident,
            scope_user_id: owner,
        };

        let outcome = execute_tool(
            &pool,
            &[],
            scope,
            TOOL_READ_EVIDENCE,
            &json!({ "incidentId": incident, "evidenceId": evidence }),
        )
        .await
        .expect("a read of the caller's own STORED content must not fail");

        assert_eq!(outcome.predicate, PREDICATE_EVIDENCE_CONTENT);
        assert_eq!(
            outcome.payload["content"]["body"],
            serde_json::json!(BODY),
            "the bytes the tool returns must be the bytes that were submitted"
        );
        assert_eq!(
            outcome.payload["content"]["bytes"],
            serde_json::json!(BODY.len())
        );
        assert_eq!(
            outcome.payload["content"]["sha256"],
            serde_json::json!(sha256_hex(BODY.as_bytes())),
            "the digest in the payload is recomputed over the bytes in hand"
        );
        assert_eq!(
            outcome.payload["content"]["truncated"],
            serde_json::json!(false)
        );

        cleanup(&pool, &[owner]).await;
    }

    /// The second half of P1-7: a read that FAILS has to reach the hypothesis. The
    /// fixture's own statement of the record must not claim more than it read.
    #[test]
    fn a_failed_read_with_rows_cited_is_named_in_gaps_and_lowers_confidence() {
        let started = Utc::now();
        let row = Uuid::new_v4();
        let mut transcript = transcript_with(
            started,
            &[(row, started + ChronoDuration::minutes(1), "SOURCE_ATTESTED")],
        );
        transcript.failed = true;
        let hypothesis = fixture_hypothesis(&transcript);
        assert!(
            hypothesis.gap_codes.contains(&"TOOL_FAILED".to_string()),
            "a failed read must appear in gapCodes even when other reads returned rows, got {:?}",
            hypothesis.gap_codes
        );
        assert_ne!(
            hypothesis.confidence, "HIGH",
            "a conclusion over a record with a failed read is not a high-confidence one"
        );
        let uncertainty = hypothesis
            .uncertainty
            .as_deref()
            .expect("a run with a failed read must state an uncertainty");
        assert!(
            uncertainty.contains("failed inside the Kernel"),
            "the uncertainty must say a read failed, got: {uncertainty}"
        );
    }

    /// A refusal and a failure can both happen in one run, and both have to survive: the
    /// old code reported one or the other, never both.
    #[test]
    fn a_refused_and_a_failed_read_are_both_reported() {
        let started = Utc::now();
        let row = Uuid::new_v4();
        let mut transcript = transcript_with(started, &[(row, started, "OPERATOR_ASSERTED")]);
        transcript.refused = true;
        transcript.failed = true;
        let hypothesis = fixture_hypothesis(&transcript);
        assert!(hypothesis.gap_codes.contains(&"TOOL_REFUSED".to_string()));
        assert!(hypothesis.gap_codes.contains(&"TOOL_FAILED".to_string()));
    }

    /// G12 F (P1-6): the payload is kept as the exact bytes the digest covers, so a later
    /// reader can recompute the digest instead of believing it. This is the property 0020
    /// only appeared to have.
    #[tokio::test]
    async fn a_recorded_payload_makes_its_digest_recomputable() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let payload = r#"{"content":{"body":"disk full on node-7","bytes":19},"evidenceId":"00000000-0000-0000-0000-000000000001"}"#;
        let digest = sha256_hex(payload.as_bytes());
        let horizon = Utc::now() + ChronoDuration::days(7);
        let started_at = Utc::now();
        record_invocation(
            &pool,
            InvocationRecord {
                run_id: run,
                sequence: 1,
                attempt: 1,
                tool: TOOL_READ_EVIDENCE,
                arguments: &json!({}),
                outcome: "OK",
                error_code: None,
                error_detail: None,
                predicate: Some(PREDICATE_EVIDENCE_CONTENT),
                scope_actor: Some(owner),
                result_body: Some(payload),
                result_bytes: Some(payload.len() as i32),
                result_digest: Some(&digest),
                result_retention: Some(horizon),
                evidence_refs: &[],
                started_at,
                finished_at: started_at,
                duration_ms: 1,
            },
        )
        .await
        .expect("a recorded payload is storable");

        let (stored, stored_digest, stored_horizon): (String, String, Option<DateTime<Utc>>) =
            sqlx::query_as(
                "SELECT result_body, result_digest, result_retention_expires_at
                   FROM kernel.investigation_tool_invocations WHERE run_id=$1",
            )
            .bind(run)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(
            sha256_hex(stored.as_bytes()),
            stored_digest,
            "the digest must be recomputable from what was stored"
        );
        assert_eq!(
            stored, payload,
            "the stored text is the exact bytes that were hashed"
        );
        assert_eq!(
            stored_horizon.map(|value| value.timestamp()),
            Some(horizon.timestamp()),
            "the copy carries the horizon of the content it quotes"
        );

        // And a body without the digest and length that describe it is not a record.
        let orphan = sqlx::query(
            "INSERT INTO kernel.investigation_tool_invocations
               (invocation_id, run_id, sequence, attempt, tool_name, arguments, outcome,
                error_code, authorization_predicate, scope_actor, result_body,
                evidence_refs, started_at, finished_at, duration_ms)
             VALUES ($1,$2,2,1,'read_evidence','{}'::jsonb,'OK',NULL,'P',NULL,'{}','[]'::jsonb,now(),now(),1)",
        )
        .bind(Uuid::new_v4())
        .bind(run)
        .execute(&pool)
        .await
        .expect_err("a retained payload must carry its digest and length");
        assert!(
            orphan.to_string().contains("result_body_check")
                || orphan.to_string().contains("check constraint"),
            "expected the pairing constraint, got: {orphan}"
        );

        cleanup(&pool, &[owner]).await;
    }

    // -----------------------------------------------------------------------
    // TASK-62: gaps, verifications and report snapshots are additive objects,
    // and the database refuses cross-run/cross-incident references.
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn a_gap_can_only_be_resolved_by_evidence_from_its_run_incident() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let other_incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let hypothesis = seed_hypothesis(&pool, run).await;
        let own_evidence = seed_evidence(&pool, incident, started, "LOG_EXCERPT", "test", "UNVERIFIED").await;
        let foreign_evidence =
            seed_evidence(&pool, other_incident, started, "LOG_EXCERPT", "test", "UNVERIFIED").await;

        let good = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.investigation_evidence_gaps
                 (gap_id, run_id, hypothesis_id, required_signal, reason_code, status,
                  resolved_by_evidence_ids)
             VALUES ($1,$2,$3,'metric.cpu.util','NO_EVIDENCE_ROWS','RESOLVED',$4)",
        )
        .bind(good)
        .bind(run)
        .bind(hypothesis)
        .bind(SqlJson(vec![own_evidence]))
        .execute(&pool)
        .await
        .expect("own-incident evidence is a valid resolution");

        let error = sqlx::query(
            "INSERT INTO kernel.investigation_evidence_gaps
                 (gap_id, run_id, hypothesis_id, required_signal, reason_code, status,
                  resolved_by_evidence_ids)
             VALUES ($1,$2,$3,'metric.cpu.util','NO_EVIDENCE_ROWS','RESOLVED',$4)",
        )
        .bind(Uuid::new_v4())
        .bind(run)
        .bind(hypothesis)
        .bind(SqlJson(vec![foreign_evidence]))
        .execute(&pool)
        .await
        .expect_err("evidence from another incident must not resolve a gap");
        assert!(
            error.to_string().contains("outside its run incident"),
            "expected the gap guard, got: {error}"
        );

        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_verification_must_name_an_invocation_from_the_same_run() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let other_run = seed_run(&pool, incident, owner).await;
        let hypothesis = seed_hypothesis(&pool, run).await;
        let evidence = seed_evidence(&pool, incident, started, "LOG_EXCERPT", "test", "UNVERIFIED").await;
        for (sequence, run_id) in [(1_i32, run), (1_i32, other_run)] {
            sqlx::query(
                "INSERT INTO kernel.investigation_tool_invocations
                     (invocation_id, run_id, sequence, attempt, tool_name, arguments, outcome,
                      error_code, authorization_predicate, started_at, finished_at, duration_ms)
                 VALUES ($1,$2,$3,1,'get_incident','{}'::jsonb,'OK',NULL,'INCIDENT_READ_PREDICATE',
                         now(), now(), 1)",
            )
            .bind(Uuid::new_v4())
            .bind(run_id)
            .bind(sequence)
            .execute(&pool)
            .await
            .expect("seed invocation");
        }
        let other_invocation: Uuid = sqlx::query_scalar(
            "SELECT invocation_id FROM kernel.investigation_tool_invocations WHERE run_id=$1",
        )
        .bind(other_run)
        .fetch_one(&pool)
        .await
        .unwrap();

        let error = sqlx::query(
            "INSERT INTO kernel.investigation_verifications
                 (verification_id, run_id, hypothesis_id, invocation_id, question,
                  expected_observation, actual_evidence_refs, result)
             VALUES ($1,$2,$3,$4,'did cpu stay below the threshold?',
                     'cpu below 80 percent',$5,'SUPPORTS')",
        )
        .bind(Uuid::new_v4())
        .bind(run)
        .bind(hypothesis)
        .bind(other_invocation)
        .bind(SqlJson(vec![evidence]))
        .execute(&pool)
        .await
        .expect_err("an invocation from another run must not verify this hypothesis");
        assert!(
            error.to_string().contains("same run"),
            "expected the verification guard, got: {error}"
        );

        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_report_snapshot_is_one_per_run_and_requires_a_digest() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;

        sqlx::query(
            "INSERT INTO kernel.investigation_report_snapshots
                 (snapshot_id, run_id, snapshot, content_digest)
             VALUES ($1,$2,'{\"summary\":\"test\"}'::jsonb,$3)",
        )
        .bind(Uuid::new_v4())
        .bind(run)
        .bind(format!("sha256:{}", "a".repeat(64)))
        .execute(&pool)
        .await
        .expect("a valid snapshot");

        let duplicate = sqlx::query(
            "INSERT INTO kernel.investigation_report_snapshots
                 (snapshot_id, run_id, snapshot, content_digest)
             VALUES ($1,$2,'{\"summary\":\"second\"}'::jsonb,$3)",
        )
        .bind(Uuid::new_v4())
        .bind(run)
        .bind(format!("sha256:{}", "b".repeat(64)))
        .execute(&pool)
        .await
        .expect_err("one report snapshot per run");
        assert!(
            duplicate.to_string().contains("duplicate key")
                || duplicate.to_string().contains("unique"),
            "expected the one-per-run constraint, got: {duplicate}"
        );

        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn query_budget_is_reserved_atomically_and_cannot_be_reset_by_another_call() {
        use crate::telemetry_query::{
            reserve_query_budget, EntityRef, QuerySpec, ReservationError,
        };
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        sqlx::query("UPDATE kernel.investigation_runs SET max_queries=1 WHERE run_id=$1")
            .bind(run)
            .execute(&pool)
            .await
            .unwrap();
        let spec = |id: Uuid| QuerySpec {
            query_id: id,
            investigation_run_id: run,
            incident_id: incident,
            source_ref: Uuid::new_v4(),
            signal_kind: "METRIC".into(),
            entity_refs: vec![EntityRef {
                entity_type: "HOST".into(),
                native_id: "host-1".into(),
            }],
            metric_refs: vec!["item-1".into()],
            metric_entities: Default::default(),
            from: started,
            to: started + ChronoDuration::minutes(5),
            aggregation: "RAW".into(),
            resolution_seconds: 60,
            max_series: 1,
            max_points: 10,
            max_bytes: 1024,
            deadline_ms: 2000,
            purpose: "check cpu".into(),
        };
        reserve_query_budget(&pool, &spec(Uuid::new_v4()))
            .await
            .expect("the first query fits");
        let second = reserve_query_budget(&pool, &spec(Uuid::new_v4())).await;
        assert!(
            matches!(second, Err(ReservationError::BudgetExhausted(_))),
            "the second query must consume the same one-query budget"
        );

        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn max_queries_and_outbound_calls_are_persisted_from_the_request_ceiling() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        // This mirrors the start handler's INSERT rather than calling the handler:
        // the handler needs an authenticated session, while the property under test
        // is that the two DB ceilings are written from the same validated budget.
        let run = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.investigation_runs
                 (run_id, incident_id, idempotency_key, status, provider_id, adapter_kind,
                  scope_user_id, requested_by, max_steps, max_tool_calls, max_queries,
                  max_outbound_calls, tool_timeout_ms, max_retries, token_budget, deadline_at)
             VALUES ($1,$2,$3,'RUNNING','test-fixture-v1','TEST_FIXTURE',$4,$4,8,12,10,10,2000,1,20000,now() + interval '30 seconds')",
        )
        .bind(run)
        .bind(incident)
        .bind(format!("test-key-{run}"))
        .bind(owner)
        .execute(&pool)
        .await
        .unwrap();
        let (max_queries, max_outbound): (i32, i32) = sqlx::query_as(
            "SELECT max_queries, max_outbound_calls FROM kernel.investigation_runs WHERE run_id=$1",
        )
        .bind(run)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(max_queries, 10);
        assert_eq!(
            max_outbound, 10,
            "the outbound ceiling must not be the schema's unrelated default when a request names maxQueries"
        );
        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn entity_identity_is_source_native_and_topology_is_bounded() {
        use crate::entities::{
            bounded_subgraph, declare_relation, resolve_entity, DeclareRelation, ResolveEntity,
        };
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let workspace = crate::scope::legacy_workspace();
        let other_workspace = Uuid::new_v4();
        let fixture = Uuid::new_v4();
        let source_ref = format!("zabbix:source-{fixture}");
        let native_host = format!("host-{fixture}");
        let native_service = format!("checkout-{fixture}");
        sqlx::query(
            "INSERT INTO kernel.business_workspaces (workspace_id,key,name)
             VALUES ($1,$2,'second workspace')",
        )
        .bind(other_workspace)
        .bind(format!("ws-{other_workspace}"))
        .execute(&pool)
        .await
        .unwrap();

        let host_input = ResolveEntity {
            workspace_id: workspace,
            entity_type: "HOST".into(),
            display_name: "zabbix host 1".into(),
            source_ref: source_ref.clone(),
            native_id: native_host.clone(),
            attributes: serde_json::json!({"hostid": native_host.clone()}),
            observed_at: None,
        };
        let first = resolve_entity(&pool, &host_input).await.unwrap();
        let second = resolve_entity(
            &pool,
            &ResolveEntity {
                display_name: "renamed zabbix host".into(),
                observed_at: Some(Utc::now() + ChronoDuration::seconds(1)),
                ..host_input.clone()
            },
        )
        .await
        .unwrap();
        assert_eq!(first.entity_id, second.entity_id, "source-native identity is stable");
        assert_eq!(second.display_name, "renamed zabbix host");

        let other = resolve_entity(
            &pool,
            &ResolveEntity {
                workspace_id: other_workspace,
                ..host_input.clone()
            },
        )
        .await
        .unwrap();
        assert_ne!(
            first.entity_id, other.entity_id,
            "the same nativeId in another workspace is a different entity"
        );

        let service = resolve_entity(
            &pool,
            &ResolveEntity {
                workspace_id: workspace,
                entity_type: "SERVICE".into(),
                display_name: "checkout".into(),
                source_ref: format!("manual-{fixture}"),
                native_id: native_service.clone(),
                attributes: serde_json::json!({}),
                observed_at: None,
            },
        )
        .await
        .unwrap();
        let relation = declare_relation(
            &pool,
            &DeclareRelation {
                workspace_id: workspace,
                source_entity_id: service.entity_id,
                target_entity_id: first.entity_id,
                relation_kind: "RUNS_ON".into(),
                assertion_kind: "DECLARED".into(),
                valid_from: Utc::now() - ChronoDuration::minutes(5),
                valid_to: None,
                observed_at: Utc::now(),
                evidence_ref: None,
                source_ref: "manual".into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(relation.relation_kind, "RUNS_ON");

        let cross = declare_relation(
            &pool,
            &DeclareRelation {
                workspace_id: workspace,
                source_entity_id: service.entity_id,
                target_entity_id: other.entity_id,
                relation_kind: "CALLS".into(),
                assertion_kind: "DECLARED".into(),
                valid_from: Utc::now(),
                valid_to: None,
                observed_at: Utc::now(),
                evidence_ref: None,
                source_ref: "manual".into(),
            },
        )
        .await;
        assert!(cross.is_err(), "a relation cannot cross a workspace boundary");

        let graph = bounded_subgraph(
            &pool,
            workspace,
            first.entity_id,
            Utc::now(),
            Some(1),
            Some(10),
            Some(10),
        )
        .await
        .unwrap();
        assert_eq!(graph.nodes.len(), 2);
        assert_eq!(graph.edges.len(), 1);
        assert!(!graph.truncated);

        cleanup(&pool, &[owner]).await;
        let _ = sqlx::query(
            "DELETE FROM kernel.investigation_entities
              WHERE workspace_id=$1 AND (native_id=$2 OR native_id=$3 OR source_ref LIKE $4)",
        )
        .bind(workspace)
        .bind(&native_host)
        .bind(&native_service)
        .bind(format!("%{fixture}%"))
        .execute(&pool)
        .await;
        let _ = sqlx::query("DELETE FROM kernel.business_workspaces WHERE workspace_id=$1")
            .bind(other_workspace)
            .execute(&pool)
            .await;
    }

    #[tokio::test]
    async fn entity_topology_answers_at_the_requested_instant_not_after_later_relations() {
        use crate::entities::{
            bounded_subgraph, declare_relation, resolve_entity, DeclareRelation, ResolveEntity,
        };
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let workspace = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO kernel.business_workspaces (workspace_id,key,name)
             VALUES ($1,$2,'temporal topology workspace')
             ON CONFLICT (workspace_id) DO NOTHING",
        )
        .bind(workspace)
        .bind(format!("temporal-{workspace}"))
        .execute(&pool)
        .await
        .unwrap();
        let fixture = Uuid::new_v4();
        let source_ref = format!("zabbix:source-{fixture}");
        let service = resolve_entity(
            &pool,
            &ResolveEntity {
                workspace_id: workspace,
                entity_type: "SERVICE".into(),
                display_name: "checkout".into(),
                source_ref: format!("manual-{fixture}"),
                native_id: format!("service-{fixture}"),
                attributes: serde_json::json!({}),
                observed_at: None,
            },
        )
        .await
        .unwrap();
        let host = resolve_entity(
            &pool,
            &ResolveEntity {
                workspace_id: workspace,
                entity_type: "HOST".into(),
                display_name: "web-1".into(),
                source_ref: source_ref.clone(),
                native_id: format!("host-{fixture}"),
                attributes: serde_json::json!({"hostid": format!("host-{fixture}")}),
                observed_at: None,
            },
        )
        .await
        .unwrap();
        let database = resolve_entity(
            &pool,
            &ResolveEntity {
                workspace_id: workspace,
                entity_type: "HOST".into(),
                display_name: "db-1".into(),
                source_ref: source_ref.clone(),
                native_id: format!("db-{fixture}"),
                attributes: serde_json::json!({}),
                observed_at: None,
            },
        )
        .await
        .unwrap();
        let incident_at = Utc::now() - ChronoDuration::minutes(10);
        let relation_before = declare_relation(
            &pool,
            &DeclareRelation {
                workspace_id: workspace,
                source_entity_id: service.entity_id,
                target_entity_id: host.entity_id,
                relation_kind: "RUNS_ON".into(),
                assertion_kind: "DECLARED".into(),
                valid_from: incident_at - ChronoDuration::hours(1),
                valid_to: None,
                observed_at: incident_at - ChronoDuration::hours(1),
                evidence_ref: None,
                source_ref: "cmdb".into(),
            },
        )
        .await
        .unwrap();
        let relation_after = declare_relation(
            &pool,
            &DeclareRelation {
                workspace_id: workspace,
                source_entity_id: host.entity_id,
                target_entity_id: database.entity_id,
                relation_kind: "CALLS".into(),
                assertion_kind: "DECLARED".into(),
                valid_from: incident_at + ChronoDuration::hours(1),
                valid_to: None,
                observed_at: incident_at + ChronoDuration::hours(1),
                evidence_ref: None,
                source_ref: "cmdb-late".into(),
            },
        )
        .await
        .unwrap();
        let closing_relation = declare_relation(
            &pool,
            &DeclareRelation {
                workspace_id: workspace,
                source_entity_id: service.entity_id,
                target_entity_id: database.entity_id,
                relation_kind: "DEPENDS_ON".into(),
                assertion_kind: "DECLARED".into(),
                valid_from: incident_at - ChronoDuration::hours(2),
                valid_to: Some(incident_at - ChronoDuration::minutes(1)),
                observed_at: incident_at - ChronoDuration::hours(2),
                evidence_ref: None,
                source_ref: "cmdb-removed".into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(relation_before.relation_kind, "RUNS_ON");
        assert_eq!(relation_after.relation_kind, "CALLS");
        assert_eq!(closing_relation.relation_kind, "DEPENDS_ON");

        let at_incident = bounded_subgraph(
            &pool,
            workspace,
            service.entity_id,
            incident_at,
            Some(2),
            Some(10),
            Some(10),
        )
        .await
        .unwrap();
        assert_eq!(at_incident.nodes.len(), 2, "only the incident-time host is reachable");
        assert_eq!(at_incident.edges.len(), 1, "a later and a closed relation are absent");
        assert_eq!(at_incident.edges[0].relation_id, relation_before.relation_id);
        assert!(!at_incident.truncated);

        let at_boundary = bounded_subgraph(
            &pool,
            workspace,
            service.entity_id,
            closing_relation.valid_to.unwrap(),
            Some(2),
            Some(10),
            Some(10),
        )
        .await
        .unwrap();
        assert!(
            at_boundary.edges.iter().all(|edge| edge.relation_id != closing_relation.relation_id
                && edge.relation_id != relation_after.relation_id),
            "validTo is exclusive: the relation ended before this instant"
        );
        let _ = relation_before;

        let at_one_second_before_end = bounded_subgraph(
            &pool,
            workspace,
            service.entity_id,
            closing_relation.valid_to.unwrap() - ChronoDuration::seconds(1),
            Some(2),
            Some(10),
            Some(10),
        )
        .await
        .unwrap();
        assert!(
            at_one_second_before_end
                .edges
                .iter()
                .any(|edge| edge.relation_id == closing_relation.relation_id),
            "the relation is present while its validity interval still contains the instant"
        );
        assert!(
            at_one_second_before_end
                .edges
                .iter()
                .all(|edge| edge.relation_id != relation_after.relation_id),
            "a dependency established later remains absent"
        );

        let after = bounded_subgraph(
            &pool,
            workspace,
            service.entity_id,
            incident_at + ChronoDuration::hours(2),
            Some(2),
            Some(10),
            Some(10),
        )
        .await
        .unwrap();
        assert_eq!(
            after.nodes.len(),
            3,
            "after the new dependency was established, the third node is reachable"
        );
        assert!(
            after
                .edges
                .iter()
                .any(|edge| edge.relation_id == relation_after.relation_id)
        );

        let _ = sqlx::query("DELETE FROM kernel.business_workspaces WHERE workspace_id=$1")
            .bind(workspace)
            .execute(&pool)
            .await;
        cleanup(&pool, &[owner]).await;
    }

    // -----------------------------------------------------------------------
    // TASK-66: provider response bound and honest token accounting.
    // -----------------------------------------------------------------------

    #[test]
    fn a_missing_usage_counter_is_unknown_not_zero() {
        assert_eq!(
            usage_from_provider(None, None),
            (0, 0, TokenAccounting::Unknown)
        );
        assert_eq!(
            usage_from_provider(Some(12), None),
            (12, 0, TokenAccounting::Unknown)
        );
        assert_eq!(
            usage_from_provider(None, Some(7)),
            (0, 7, TokenAccounting::Unknown)
        );
        assert_eq!(
            usage_from_provider(Some(12), Some(7)),
            (12, 7, TokenAccounting::Reported)
        );
    }

    #[test]
    fn provider_discovery_marks_only_a_usable_default_and_omits_connection_secrets() {
        let fixture = (
            TEST_FIXTURE_PROVIDER_ID.to_string(),
            ADAPTER_TEST_FIXTURE.to_string(),
            "Deterministic test fixture (not a model)".to_string(),
        );
        let unavailable_http = assemble_provider_list(
            fixture.clone(),
            None,
            None,
            HTTP_PROVIDER_ID,
        );
        assert_eq!(unavailable_http.items.len(), 1);
        assert!(!unavailable_http.default_usable);
        assert_eq!(unavailable_http.default_provider_id, HTTP_PROVIDER_ID);

        let configured = assemble_provider_list(
            fixture.clone(),
            Some("Configured model provider"),
            None,
            TEST_FIXTURE_PROVIDER_ID,
        );
        assert_eq!(configured.items.len(), 2);
        assert!(configured.default_usable);
        assert!(configured.items[0].is_default);
        assert_eq!(configured.items[1].kind, ADAPTER_HTTP);

        let both = assemble_provider_list(
            fixture,
            Some("Configured model provider"),
            Some("Scenario A deterministic provider"),
            TEST_FIXTURE_PROVIDER_ID,
        );
        assert_eq!(both.items.len(), 3);
        assert!(both.items.iter().any(|item| item.provider_id == SCENARIO_A_PROVIDER_ID));

        let wire = serde_json::to_value(configured).unwrap();
        for item in wire["items"].as_array().unwrap() {
            assert!(item.get("baseUrl").is_none());
            assert!(item.get("modelId").is_none());
            assert!(item.get("credentialEnvVar").is_none());
        }
    }

    struct ProviderFixture {
        _handle: tokio::task::JoinHandle<()>,
        base_url: String,
        bodies: Option<std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>>,
    }

    async fn spawn_provider(body: String) -> ProviderFixture {
        use axum::routing::post;
        let app = axum::Router::new().route(
            "/chat/completions",
            post(move || {
                let body = body.clone();
                async move { ([("content-type", "application/json")], body) }
            }),
        );
        spawn_provider_app(app).await
    }

    async fn spawn_provider_app(app: axum::Router) -> ProviderFixture {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            axum::serve(listener, app).await.ok();
        });
        ProviderFixture {
            _handle: handle,
            base_url: format!("http://{address}"),
            bodies: None,
        }
    }

    async fn spawn_capturing_provider() -> ProviderFixture {
        let bodies = std::sync::Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
        let captured = bodies.clone();
        let app = axum::Router::new().route(
            "/chat/completions",
            axum::routing::post(move |body: axum::Json<serde_json::Value>| {
                let captured = captured.clone();
                async move {
                    captured.lock().unwrap().push(body.0);
                    ([("content-type", "application/json")], final_decision())
                }
            }),
        );
        let mut fixture = spawn_provider_app(app).await;
        fixture.bodies = Some(bodies);
        fixture
    }

    #[tokio::test]
    async fn the_provider_request_carries_the_output_token_ceiling() {
        std::env::set_var("OPSWEAVE_TASK66_TEST_KEY", "test-secret");
        let fixture = spawn_capturing_provider().await;
        let http = reqwest::Client::new();
        http_decide(
            &http,
            &http_adapter(&fixture.base_url),
            &Transcript::default(),
            std::time::Duration::from_secs(5),
        )
        .await
        .expect("the provider answers a valid decision");
        let bodies = fixture.bodies.as_ref().unwrap().lock().unwrap();
        assert_eq!(bodies.len(), 1);
        assert_eq!(bodies[0]["max_tokens"], 128);
    }

    #[tokio::test]
    async fn the_provider_request_is_capped_by_the_run_remaining_tokens() {
        std::env::set_var("OPSWEAVE_TASK66_TEST_KEY", "test-secret");
        let fixture = spawn_capturing_provider().await;
        let http = reqwest::Client::new();
        http_decide_with(
            &http,
            &http_adapter(&fixture.base_url),
            &Transcript::default(),
            false,
            std::time::Duration::from_secs(5),
            31,
        )
        .await
        .expect("the provider answers a valid decision");
        let bodies = fixture.bodies.as_ref().unwrap().lock().unwrap();
        assert_eq!(
            bodies[0]["max_tokens"], 31,
            "a call cannot ask for more completion tokens than the run has left"
        );
    }

    #[tokio::test]
    async fn the_provider_request_speaks_the_decision_protocol_not_native_tool_calls() {
        std::env::set_var("OPSWEAVE_TASK66_TEST_KEY", "test-secret");
        let fixture = spawn_capturing_provider().await;
        let http = reqwest::Client::new();
        http_decide(
            &http,
            &http_adapter(&fixture.base_url),
            &Transcript::default(),
            std::time::Duration::from_secs(5),
        )
        .await
        .expect("the provider answers a valid decision");
        let bodies = fixture.bodies.as_ref().unwrap().lock().unwrap();
        assert_eq!(bodies.len(), 1);
        assert_eq!(
            bodies[0]["response_format"]["type"], "json_object",
            "the adapter asks the provider for a JSON object"
        );
        assert!(
            bodies[0]["tool_catalog"].is_array(),
            "the catalogue is sent as decision metadata, not OpenAI function definitions"
        );
        assert!(
            bodies[0]["decision_protocol"].is_array(),
            "the closed decision vocabulary travels beside the catalogue"
        );
        assert!(
            bodies[0].get("query_catalog").is_some(),
            "the provider receives the zero-authority query menu as decision metadata"
        );
        assert!(
            bodies[0].get("tools").is_none(),
            "advertising OpenAI tools makes compatible gateways answer with native tool_calls, which this adapter must refuse"
        );
        let user = bodies[0]["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|message| message["role"] == "user")
            .expect("the request carries a user message");
        let embedded: Value = serde_json::from_str(
            user["content"].as_str().expect("the user content is JSON text"),
        )
        .expect("the user content is the transcript JSON");
        assert!(
            embedded["toolCatalog"].is_array(),
            "the forwarded user message must itself carry the tool catalogue; top-level provider fields may be dropped"
        );
        assert!(
            embedded.get("queryCatalog").is_some(),
            "the forwarded user message must carry the query menu (Null is still a visible absence)"
        );
        assert!(
            embedded["decisionProtocol"].is_array(),
            "the forwarded user message must carry the decision protocol"
        );
    }

    #[tokio::test]
    async fn the_provider_response_model_is_recorded_separately_from_the_alias() {
        std::env::set_var("OPSWEAVE_TASK66_TEST_KEY", "test-secret");
        let fixture = spawn_provider(
            serde_json::json!({
                "model": "provider/concrete-model-v1",
                "choices": [{
                    "message": {
                        "content": "{\"action\":\"FINAL\",\"hypotheses\":[]}"
                    }
                }],
                "usage": { "prompt_tokens": 10, "completion_tokens": 2 },
            })
            .to_string(),
        )
        .await;
        let http = reqwest::Client::new();
        let turn = http_decide(
            &http,
            &http_adapter(&fixture.base_url),
            &Transcript::default(),
            std::time::Duration::from_secs(5),
        )
        .await
        .expect("the fixture answers a valid decision");
        assert_eq!(
            turn.actual_model_id.as_deref(),
            Some("provider/concrete-model-v1"),
            "the response model is evidence; the request alias is not"
        );
        assert_eq!(turn.token_accounting, TokenAccounting::Reported);
    }

    async fn spawn_status_provider(status: u16) -> ProviderFixture {
        use axum::routing::post;
        let app = axum::Router::new().route(
            "/chat/completions",
            post(move || async move {
                (
                    axum::http::StatusCode::from_u16(status).unwrap(),
                    [("content-type", "application/json")],
                    "{}",
                )
            }),
        );
        spawn_provider_app(app).await
    }

    async fn spawn_tool_calls_provider() -> ProviderFixture {
        use axum::routing::post;
        let app = axum::Router::new().route(
            "/chat/completions",
            post(|| async {
                (
                    [("content-type", "application/json")],
                    serde_json::json!({
                        "choices": [{
                            "message": {
                                "role": "assistant",
                                "tool_calls": [{
                                    "id": "call_1",
                                    "type": "function",
                                    "function": { "name": "get_incident", "arguments": "{}" }
                                }]
                            }
                        }]
                    })
                    .to_string(),
                )
            }),
        );
        spawn_provider_app(app).await
    }

    fn http_adapter(base_url: &str) -> Adapter {
        Adapter::Http {
            base_url: base_url.to_string(),
            model_id: "test-model".to_string(),
            credential_env_var: "OPSWEAVE_TASK66_TEST_KEY".to_string(),
            max_output_tokens: 128,
        }
    }

    fn final_decision() -> String {
        serde_json::json!({
            "choices": [{
                "message": {
                    "content": "{\"action\":\"FINAL\",\"hypotheses\":[]}"
                }
            }]
        })
        .to_string()
    }

    #[tokio::test]
    async fn an_answer_without_usage_is_recorded_as_unknown() {
        std::env::set_var("OPSWEAVE_TASK66_TEST_KEY", "test-secret");
        let fixture = spawn_provider(final_decision()).await;
        let http = reqwest::Client::new();
        let turn = http_decide(
            &http,
            &http_adapter(&fixture.base_url),
            &Transcript::default(),
            std::time::Duration::from_secs(5),
        )
        .await
        .expect("the fixture answers valid JSON");
        assert_eq!(turn.token_accounting, TokenAccounting::Unknown);
        assert_eq!((turn.prompt_tokens, turn.completion_tokens), (0, 0));
    }

    #[tokio::test]
    async fn an_oversized_provider_answer_is_refused_before_parsing() {
        std::env::set_var("OPSWEAVE_TASK66_TEST_KEY", "test-secret");
        let fixture = spawn_provider("x".repeat(PROVIDER_RESPONSE_MAX_BYTES + 1)).await;
        let http = reqwest::Client::new();
        let failure = http_decide(
            &http,
            &http_adapter(&fixture.base_url),
            &Transcript::default(),
            std::time::Duration::from_secs(5),
        )
        .await
        .expect_err("an answer over the byte bound must not be parsed");
        assert_eq!(failure.code, "MODEL_RESPONSE_TOO_LARGE");
    }

    #[tokio::test]
    async fn tool_calls_are_rejected_with_their_own_code() {
        std::env::set_var("OPSWEAVE_TASK66_TEST_KEY", "test-secret");
        let fixture = spawn_tool_calls_provider().await;
        let http = reqwest::Client::new();
        let failure = http_decide(
            &http,
            &http_adapter(&fixture.base_url),
            &Transcript::default(),
            std::time::Duration::from_secs(5),
        )
        .await
        .expect_err("tool_calls is a different protocol, not a valid decision");
        assert_eq!(failure.code, "MODEL_TOOL_CALLS_NOT_SUPPORTED");
    }

    #[tokio::test]
    async fn a_429_recovers_when_the_remaining_deadline_can_hold_the_retry() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        std::env::set_var("OPSWEAVE_TASK66_TEST_KEY", "test-secret");
        let attempts = Arc::new(AtomicUsize::new(0));
        let counter = attempts.clone();
        let app = axum::Router::new().route(
            "/chat/completions",
            axum::routing::post(move || {
                let counter = counter.clone();
                async move {
                    let attempt = counter.fetch_add(1, Ordering::SeqCst);
                    if attempt == 0 {
                        (
                            axum::http::StatusCode::TOO_MANY_REQUESTS,
                            [("content-type", "application/json")],
                            "{}".to_string(),
                        )
                    } else {
                        (
                            axum::http::StatusCode::OK,
                            [("content-type", "application/json")],
                            final_decision(),
                        )
                    }
                }
            }),
        );
        let fixture = spawn_provider_app(app).await;
        let http = reqwest::Client::new();
        let turn = http_decide(
            &http,
            &http_adapter(&fixture.base_url),
            &Transcript::default(),
            std::time::Duration::from_secs(5),
        )
        .await
        .expect("one 429 inside the deadline is retried");
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert!(matches!(turn.decision, ModelDecision::Final { .. }));
    }

    #[tokio::test]
    async fn a_429_is_not_retried_when_the_remaining_deadline_cannot_hold_it() {
        std::env::set_var("OPSWEAVE_TASK66_TEST_KEY", "test-secret");
        let fixture = spawn_status_provider(429).await;
        let http = reqwest::Client::new();
        let failure = http_decide(
            &http,
            &http_adapter(&fixture.base_url),
            &Transcript::default(),
            std::time::Duration::from_millis(100),
        )
        .await
        .expect_err("a 429 that cannot be waited out is a failed turn");
        assert_eq!(failure.code, "MODEL_REQUEST_FAILED");
        assert!(failure.message.contains("HTTP 429"));
    }

    // -----------------------------------------------------------------------
    // TASK-67: capability discovery, not a tool the backend cannot serve.
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn query_metrics_is_hidden_unless_enabled_and_refuses_explicitly() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let scope = ToolScope {
            deadline: std::time::Instant::now() + std::time::Duration::from_secs(30),
            run_id: Uuid::new_v4(),
            incident_id: incident,
            scope_user_id: owner,
        };

        let hidden = tool_catalog();
        let hidden_names: Vec<&str> = hidden
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|tool| tool.get("name").and_then(Value::as_str))
            .collect();
        assert!(
            !hidden_names.contains(&TOOL_QUERY_METRICS),
            "a disabled deployment must not advertise a tool it cannot run"
        );

        let failure = execute_tool_with(
            None,
            &pool,
            &[],
            false,
            scope,
            TOOL_QUERY_METRICS,
            &json!({}),
        )
        .await
        .expect_err("a hidden tool cannot be called");
        assert_eq!(failure.code, "TOOL_NOT_AVAILABLE");

        let visible = tool_catalog_with(true);
        let visible_names: Vec<&str> = visible
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|tool| tool.get("name").and_then(Value::as_str))
            .collect();
        assert!(visible_names.contains(&TOOL_QUERY_METRICS));

        let failure = execute_tool_with(
            None,
            &pool,
            &[],
            true,
            scope,
            TOOL_QUERY_METRICS,
            &json!({
                "incidentId": incident,
                "investigationRunId": scope.run_id,
                "sourceRef": Uuid::new_v4(),
                "signalKind": "METRIC",
                "entityRefs": [{"entityType": "HOST", "nativeId": "item-1"}],
                "metricRefs": ["item-1"],
                "from": "2026-12-04T00:00:00Z",
                "to": "2026-12-04T00:05:00Z",
                "aggregation": "RAW",
                "resolutionSeconds": 60,
                "maxSeries": 1,
                "maxPoints": 10,
                "maxBytes": 1024,
                "deadlineMs": 2000,
                "purpose": "check cpu"
            }),
        )
        .await
        .expect_err("without AppState the tool reports the missing transport seam");
        assert_eq!(failure.code, "QUERY_TRANSPORT_NOT_WIRED");

        run_marker_cleanup(&pool, owner).await;
    }

    #[tokio::test]
    async fn a_report_snapshot_is_deterministic_and_written_once() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        seed_hypothesis(&pool, run).await;

        let view = load_run(&pool, incident, run, false).await.unwrap();
        let (first, first_digest) = build_report_snapshot(&view);
        let (second, second_digest) = build_report_snapshot(&view);
        assert_eq!(first, second, "the projection must be deterministic");
        assert_eq!(first_digest, second_digest);
        assert!(first_digest.starts_with("sha256:"));
        assert_eq!(first["isHumanVerdict"], false);
        assert_eq!(first["schemaVersion"], "opsweave.investigation-report/v1");

        persist_report_snapshot(&pool, run, &first, &first_digest)
            .await
            .unwrap();
        persist_report_snapshot(&pool, run, &second, &second_digest)
            .await
            .expect("a second write is idempotent, not a conflict");
        let count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM kernel.investigation_report_snapshots WHERE run_id=$1")
                .bind(run)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(count, 1, "one snapshot per run");
        let stored = load_report_snapshot(&pool, run).await.unwrap().unwrap();
        assert_eq!(stored.content_digest, first_digest);

        run_marker_cleanup(&pool, owner).await;
    }

    fn assessment_hypothesis(
        statement: &str,
        supporting_trust: &str,
    ) -> HypothesisView {
        let evidence_id = Uuid::new_v4();
        HypothesisView {
            hypothesis_id: Uuid::new_v4(),
            ordinal: 1,
            revision: 1,
            previous_revision_id: None,
            revision_note: None,
            created_at: Utc::now(),
            statement: statement.to_string(),
            stance: "SUPPORTED".to_string(),
            confidence: "HIGH".to_string(),
            reasoning: "a deterministic test hypothesis".to_string(),
            uncertainty: None,
            gap_codes: Vec::new(),
            supporting_evidence: vec![CitationView {
                evidence_id,
                role: "SUPPORTING".to_string(),
                kind: "METRIC_SNAPSHOT".to_string(),
                verified_trust: supporting_trust.to_string(),
                collected_at: Utc::now(),
                content_status: "STORED".to_string(),
                invocation_id: Some(Uuid::new_v4()),
            }],
            contradicting_evidence: Vec::new(),
            is_human_verdict: false,
        }
    }

    fn assessment_verification(
        hypothesis_id: Uuid,
        direct: bool,
        result: &str,
    ) -> VerificationView {
        VerificationView {
            verification_id: Uuid::new_v4(),
            hypothesis_id,
            invocation_id: Uuid::new_v4(),
            question: if direct {
                "Direct observation: does the cited evidence establish the hypothesis".to_string()
            } else {
                "Correlation check: do the cited rows co-occur with the hypothesis".to_string()
            },
            expected_observation: "a test observation".to_string(),
            actual_observation: Some("a recorded invocation returned one row".to_string()),
            actual_evidence_refs: vec![Uuid::new_v4()],
            result: result.to_string(),
            limitations: None,
            created_at: Utc::now(),
        }
    }

    #[test]
    fn correlation_alone_never_becomes_a_verified_cause() {
        let hypothesis = assessment_hypothesis("CPU saturation caused the latency", "SOURCE_ATTESTED");
        let temporal = assessment_verification(hypothesis.hypothesis_id, false, "SUPPORTS");
        let direct = assessment_verification(hypothesis.hypothesis_id, true, "INCONCLUSIVE");
        let (assessments, most_plausible, basis) =
            assess_hypotheses(std::slice::from_ref(&hypothesis), &[temporal, direct]);
        assert_eq!(assessments.len(), 1);
        assert_eq!(assessments[0].state, "CORRELATED");
        assert_eq!(assessments[0].basis, "TEMPORAL_CORRELATION_ONLY");
        assert_eq!(
            assessments[0].limitation_code.as_deref(),
            Some("CORRELATION_NOT_CAUSATION")
        );
        assert_eq!(most_plausible, Some(hypothesis.hypothesis_id));
        assert_eq!(basis, "TEMPORAL_CORRELATION_ONLY");

        let direct_support = assessment_verification(hypothesis.hypothesis_id, true, "SUPPORTS");
        let (assessments, most_plausible, basis) =
            assess_hypotheses(std::slice::from_ref(&hypothesis), &[direct_support]);
        assert_eq!(assessments[0].state, "VERIFIED");
        assert_eq!(assessments[0].basis, "DIRECT_VERIFICATION");
        assert_eq!(most_plausible, Some(hypothesis.hypothesis_id));
        assert_eq!(basis, "DIRECT_VERIFICATION");
    }

    #[test]
    fn a_tied_record_names_no_most_plausible_cause() {
        let first = assessment_hypothesis("CPU saturation caused the latency", "SOURCE_ATTESTED");
        let mut second = assessment_hypothesis("Memory pressure caused the latency", "SOURCE_ATTESTED");
        second.ordinal = 2;
        let verifications = [
            assessment_verification(first.hypothesis_id, false, "SUPPORTS"),
            assessment_verification(second.hypothesis_id, false, "SUPPORTS"),
        ];
        let (assessments, most_plausible, basis) =
            assess_hypotheses(&[first, second], &verifications);
        assert_eq!(assessments.len(), 2);
        assert!(assessments.iter().all(|item| item.state == "CORRELATED"));
        assert_eq!(most_plausible, None);
        assert_eq!(basis, "NO_UNIQUE_STRONGEST_HYPOTHESIS");
    }

    #[tokio::test]
    async fn citation_verifications_are_bound_and_correlation_stays_unverified() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let evidence = seed_evidence(
            &pool,
            incident,
            started + ChronoDuration::minutes(1),
            "METRIC_SNAPSHOT",
            "agent",
            "SOURCE_ATTESTED",
        )
        .await;
        record_invocation(
            &pool,
            InvocationRecord {
                run_id: run,
                sequence: 1,
                attempt: 1,
                tool: TOOL_GET_INCIDENT,
                arguments: &json!({}),
                outcome: "OK",
                error_code: None,
                error_detail: None,
                predicate: Some(PREDICATE_INCIDENT_READ),
                scope_actor: Some(owner),
                result_body: Some(r#"{"items":[]}"#),
                result_bytes: Some(12),
                result_digest: Some(&sha256_hex(br#"{"items":[]}"#)),
                result_retention: None,
                evidence_refs: &[evidence],
                started_at: Utc::now(),
                finished_at: Utc::now(),
                duration_ms: 1,
            },
        )
        .await
        .unwrap();
        let stored_invocation: Uuid = sqlx::query_scalar(
            "SELECT invocation_id FROM kernel.investigation_tool_invocations WHERE run_id=$1",
        )
        .bind(run)
        .fetch_one(&pool)
        .await
        .unwrap();

        let proposed = ProposedHypothesis {
            statement: "CPU saturation caused the latency".to_string(),
            stance: "SUPPORTED".to_string(),
            confidence: "HIGH".to_string(),
            reasoning: "a test hypothesis grounded in a real evidence row".to_string(),
            uncertainty: None,
            gap_codes: Vec::new(),
            supporting: vec![evidence],
            contradicting: Vec::new(),
        };
        let mut invocation_by_evidence = HashMap::new();
        invocation_by_evidence.insert(evidence, stored_invocation);
        let hypothesis_id =
            record_hypothesis(&pool, run, 1, "TEST_FIXTURE", &proposed, &invocation_by_evidence)
                .await
                .expect("the hypothesis is recordable");
        record_citation_verifications(
            &pool,
            run,
            hypothesis_id,
            &proposed,
            &invocation_by_evidence,
        )
        .await
        .expect("the two verification rows are recordable");

        let verifications = load_verifications(&pool, run).await.unwrap();
        assert_eq!(verifications.len(), 2);
        assert!(verifications
            .iter()
            .all(|verification| verification.actual_observation.is_some()));
        assert_eq!(
            verifications
                .iter()
                .filter(|verification| verification.result == "SUPPORTS")
                .count(),
            1
        );
        assert_eq!(
            verifications
                .iter()
                .filter(|verification| verification.result == "INCONCLUSIVE")
                .count(),
            1
        );

        let hypotheses = load_hypotheses(&pool, run).await.unwrap();
        let (assessments, most_plausible, basis) =
            assess_hypotheses(&hypotheses, &verifications);
        assert_eq!(assessments[0].state, "CORRELATED");
        assert_eq!(most_plausible, Some(hypothesis_id));
        assert_eq!(basis, "TEMPORAL_CORRELATION_ONLY");

        cleanup(&pool, &[owner]).await;
    }

    #[tokio::test]
    async fn a_hypothesis_gap_code_becomes_a_queryable_gap_row() {
        let Some(pool) = test_pool().await else {
            return;
        };
        let owner = seed_user(&pool, "operator").await;
        let started = Utc::now() - ChronoDuration::hours(1);
        let incident = seed_incident(&pool, owner, None, started).await;
        let run = seed_run(&pool, incident, owner).await;
        let hypothesis = seed_hypothesis(&pool, run).await;
        sqlx::query(
            "UPDATE kernel.investigation_hypotheses
                SET gap_codes='[\"NO_EVIDENCE_ROWS\"]'::jsonb,
                    stance='UNCERTAIN',
                    uncertainty='nothing to cite'
              WHERE hypothesis_id=$1",
        )
        .bind(hypothesis)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO kernel.investigation_evidence_gaps
                 (gap_id, run_id, hypothesis_id, required_signal, reason_code, priority, status)
             VALUES ($1,$2,$3,'NO_EVIDENCE_ROWS','NO_EVIDENCE_ROWS',1,'OPEN')",
        )
        .bind(Uuid::new_v4())
        .bind(run)
        .bind(hypothesis)
        .execute(&pool)
        .await
        .expect("the hypothesis's own gap code is a valid gap row");

        let view = load_run(&pool, incident, run, false).await.unwrap();
        assert_eq!(view.evidence_gaps.len(), 1);
        assert_eq!(view.evidence_gaps[0].status, "OPEN");
        assert_eq!(view.evidence_gaps[0].hypothesis_id, Some(hypothesis));
        assert_eq!(view.evidence_gaps[0].reason_code, "NO_EVIDENCE_ROWS");

        run_marker_cleanup(&pool, owner).await;
    }

    async fn run_marker_cleanup(pool: &PgPool, owner: Uuid) {
        cleanup(pool, &[owner]).await;
    }
}
