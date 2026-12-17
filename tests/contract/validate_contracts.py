#!/usr/bin/env python3
"""Validate every published schema/example and the generated plugin bundles."""
import json
import hashlib
import sys
import zipfile
from pathlib import Path

import jsonschema

ROOT = Path(__file__).resolve().parents[2]
CONTRACTS = ROOT / "contracts"
FAILURES = []


def load(path: Path):
    with path.open() as handle:
        return json.load(handle)


def release_artifact_candidate_id(document):
    identity = {
        key: document[key]
        for key in ("source", "build", "artifact")
    }
    canonical = json.dumps(
        identity,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return "ra1:" + hashlib.sha256(canonical).hexdigest()


def check_schema(path: Path):
    schema = load(path)
    try:
        jsonschema.Draft202012Validator.check_schema(schema)
    except Exception as exc:  # noqa: BLE001
        FAILURES.append(f"{path.relative_to(ROOT)}: invalid schema: {exc}")
        return None
    return schema


def validate(path: Path, schema_path: Path):
    schema = check_schema(schema_path)
    if schema is None:
        return
    validator = jsonschema.Draft202012Validator(schema)
    document = load(path)
    for error in sorted(validator.iter_errors(document), key=lambda item: list(item.path)):
        FAILURES.append(f"{path.relative_to(ROOT)}: {error.message}")
    if schema_path.name == "release-artifact.v1.schema.json":
        expected = release_artifact_candidate_id(document)
        if document.get("candidateId") != expected:
            FAILURES.append(
                f"{path.relative_to(ROOT)}: candidateId does not match "
                f"source/build/artifact identity, expected {expected}"
            )


def main() -> int:
    schemas = {}
    for schema_path in sorted((CONTRACTS / "schema").glob("*.json")):
        schema = check_schema(schema_path)
        if schema is not None:
            schemas[schema_path.name] = schema

    mapping = {
        "plugin-manifest.json": "plugin-manifest.v1.schema.json",
        "plugin-runtime-info.json": "plugin-runtime-info.v1.schema.json",
        "node-observation.json": "node-observation.v1.schema.json",
        "deployment.json": "deployment.v1.schema.json",
        "log-event.json": "log-event.v1.schema.json",
        "frontend-asset-index.json": "frontend-asset-index.v1.schema.json",
        "release-artifact.json": "release-artifact.v1.schema.json",
        "staging-business-acceptance.json": "staging-business-acceptance.v1.schema.json",
    }
    for example, schema in mapping.items():
        validate(CONTRACTS / "examples" / example, CONTRACTS / "schema" / schema)

    # TASK-86: the v2 golden schemas are decision contracts, so their examples
    # are validated, not merely parsed as schemas. The weakenings below prove
    # the schema rejects prose-only evidence, a UUID-only inventory row and a
    # replay that omits its dataset binding.
    v2_pairs = {
        "golden-case.v2.json": "golden-case.v2.schema.json",
        "golden-replay.v2.json": "golden-replay.v2.schema.json",
    }
    for example, schema_name in v2_pairs.items():
        validate(CONTRACTS / "examples" / example, CONTRACTS / "schema" / schema_name)

    golden_case_schema = schemas.get("golden-case.v2.schema.json")
    if golden_case_schema:
        no_digest = load(CONTRACTS / "examples" / "golden-case.v2.json")
        del no_digest["private"]["evidence"][0]["contentDigest"]
        if jsonschema.Draft202012Validator(golden_case_schema).is_valid(no_digest):
            FAILURES.append("golden-case.v2 accepted evidence without a content digest")
        no_public_split = load(CONTRACTS / "examples" / "golden-case.v2.json")
        no_public_split["acceptableHypotheses"] = ["CPU saturation"]
        if jsonschema.Draft202012Validator(golden_case_schema).is_valid(no_public_split):
            FAILURES.append("golden-case.v2 accepted a v1 prose field")

    golden_replay_schema = schemas.get("golden-replay.v2.schema.json")
    if golden_replay_schema:
        no_dataset = load(CONTRACTS / "examples" / "golden-replay.v2.json")
        del no_dataset["dataset"]
        if jsonschema.Draft202012Validator(golden_replay_schema).is_valid(no_dataset):
            FAILURES.append("golden-replay.v2 accepted a replay with no dataset binding")
        uuid_only_inventory = load(CONTRACTS / "examples" / "golden-replay.v2.json")
        del uuid_only_inventory["evidenceInventory"][0]["evidenceKey"]
        if jsonschema.Draft202012Validator(golden_replay_schema).is_valid(uuid_only_inventory):
            FAILURES.append("golden-replay.v2 accepted a UUID-only evidence inventory row")

    # TASK-88: the benchmark manifest is the only place that binds a score to a
    # dataset version, one model, fixed parameters and every repetition. A
    # manifest without those bindings must be invalid on its own.
    benchmark_schema = schemas.get("golden-benchmark.v1.schema.json")
    if benchmark_schema is not None:
        complete_manifest = {
            "schemaVersion": "1",
            "benchmarkId": "task88-contract",
            "createdAt": "2026-12-06T00:00:00Z",
            "dataset": {
                "datasetId": "phase11-task88",
                "datasetVersion": "v1",
                "corpusPath": "corpus/cases.json",
                "corpusDigest": "sha256:" + "a" * 64,
                "caseIds": ["gc2:cpu"],
            },
            "evaluator": {
                "method": "STRUCTURED_V2",
                "version": "2",
                "scorerVersion": "2",
                "scorerCommit": "b" * 40,
            },
            "investigator": {
                "providerId": "http-openai-compatible-v1",
                "configuredModelId": "deepseek-v4.1-flash",
                "adapter": "HTTP_OPENAI_COMPATIBLE",
                "promptVersion": "task82-p1",
                "queryPolicyVersion": "task76-q1",
                "harnessCommit": "c" * 40,
                "parameters": {"temperature": 0, "maxOutputTokens": 2048, "seed": None},
                "budget": {
                    "maxSteps": 8,
                    "maxToolCalls": 20,
                    "maxQueries": 2,
                    "tokenBudget": 20000,
                    "deadlineSeconds": 30,
                },
            },
            "repetitions": {"perCase": 1, "totalRuns": 1},
            "runs": [
                {
                    "caseId": "gc2:cpu",
                    "repetition": 1,
                    "replayPath": "replays/1.json",
                    "replayDigest": "sha256:" + "d" * 64,
                }
            ],
        }
        if not jsonschema.Draft202012Validator(benchmark_schema).is_valid(complete_manifest):
            FAILURES.append("golden-benchmark.v1 rejected a complete manifest binding")
        no_model = json.loads(json.dumps(complete_manifest))
        del no_model["investigator"]["configuredModelId"]
        if jsonschema.Draft202012Validator(benchmark_schema).is_valid(no_model):
            FAILURES.append("golden-benchmark.v1 accepted a benchmark with no model identity")
        no_repetitions = json.loads(json.dumps(complete_manifest))
        del no_repetitions["repetitions"]
        if jsonschema.Draft202012Validator(benchmark_schema).is_valid(no_repetitions):
            FAILURES.append("golden-benchmark.v1 accepted a benchmark with no repetition contract")
    # TASK-79: the temporal topology contract must require the instant it
    # evaluated. A subgraph with no asOf is not a valid incident-time answer.
    entity_schema = schemas.get("entity-identity.v1.schema.json")
    if entity_schema:
        subgraph = entity_schema["$defs"]["Subgraph"]
        if "asOf" not in subgraph.get("required", []):
            FAILURES.append("entity-identity accepted a Subgraph without asOf")
        if "asOf" not in subgraph.get("properties", {}):
            FAILURES.append("entity-identity Subgraph has no asOf property")

    # Negative contract check: a business acceptance case cannot expect a non-2xx
    # failure status code or omit requiredFields.
    biz_schema = schemas.get("staging-business-acceptance.v1.schema.json")
    if biz_schema:
        bad_biz = load(CONTRACTS / "examples" / "staging-business-acceptance.json")
        bad_biz["assertion"]["expectedStatusCode"] = 500
        if jsonschema.Draft202012Validator(biz_schema).is_valid(bad_biz):
            FAILURES.append("staging-business-acceptance schema accepted status code 500")
        empty_fields = load(CONTRACTS / "examples" / "staging-business-acceptance.json")
        empty_fields["assertion"]["requiredFields"] = {}
        if jsonschema.Draft202012Validator(biz_schema).is_valid(empty_fields):
            FAILURES.append("staging-business-acceptance schema accepted empty requiredFields")

    # Negative contract checks: v1.0 must not be read as v1.1, tag images must be rejected.
    manifest_schema = schemas["plugin-manifest.v1.schema.json"]
    v10 = load(CONTRACTS / "examples" / "plugin-manifest.json")
    v10["schemaVersion"] = "1.0"
    if jsonschema.Draft202012Validator(manifest_schema).is_valid(v10):
        FAILURES.append("schema accepted schemaVersion 1.0")
    tag_manifest = load(CONTRACTS / "examples" / "plugin-manifest.json")
    tag_manifest["backend"]["imageRef"] = "registry.example.invalid/opsweave/hello:latest"
    if jsonschema.Draft202012Validator(manifest_schema).is_valid(tag_manifest):
        FAILURES.append("schema accepted an unpinned image tag")

    # Generated bundles: schema-check the embedded manifest, asset index and
    # recompute the three hashes without trusting the packer.
    #
    # WHAT THIS LAYER DOES AND DOES NOT PROVE. It proves the packer's digest
    # FIELDS agree with the bytes it wrote. It does not prove authenticity: the
    # Ed25519 signature over (artifactDigest, manifestDigest) is verified by
    # `crates/bundle::verify_bundle`, in the required `rust` job, and a manifest
    # field that is not itself digest-covered (version, publisher, `provides`) can
    # be changed here without this section noticing - measured: changing
    # `version` produces `ok bundle`. That is not a hole in this check, it is the
    # boundary between integrity-of-what-was-written and proof-of-who-wrote-it.
    # Both are required; this file is only the first.
    bundle_dir = ROOT / "dist" / "plugins"
    if bundle_dir.exists():
        examined = 0
        for bundle_path in sorted(bundle_dir.glob("*.plugin.zip")):
            examined += 1
            # Count this bundle's own failures so the "ok" line cannot print for a
            # bundle that failed. The first version printed `ok bundle X` and the
            # mismatch on the next line, which reads as a pass in a grepped log -
            # measured on a bundle whose asset index had been altered.
            before = len(FAILURES)
            try:
                with zipfile.ZipFile(bundle_path) as archive:
                    manifest = json.loads(archive.read("manifest.json"))
                    errors = list(jsonschema.Draft202012Validator(manifest_schema).iter_errors(manifest))
                    for error in errors:
                        FAILURES.append(f"{bundle_path.name} manifest: {error.message}")
                    if manifest.get("frontend"):
                        index = json.loads(archive.read(manifest["frontend"]["assetIndex"]))
                        for error in jsonschema.Draft202012Validator(schemas["frontend-asset-index.v1.schema.json"]).iter_errors(index):
                            FAILURES.append(f"{bundle_path.name} asset index: {error.message}")
                        index_digest = "sha256:" + hashlib.sha256(archive.read(manifest["frontend"]["assetIndex"])).hexdigest()
                        if index_digest != manifest["frontend"]["assetIndexDigest"]:
                            FAILURES.append(f"{bundle_path.name}: assetIndexDigest mismatch")
                        remote_digest = "sha256:" + hashlib.sha256(archive.read(manifest["frontend"]["remoteEntry"])).hexdigest()
                        if remote_digest != manifest["frontend"]["remoteEntryDigest"]:
                            FAILURES.append(f"{bundle_path.name}: remoteEntryDigest mismatch")
                if len(FAILURES) == before:
                    print(f"  ok bundle {bundle_path.name}")
                else:
                    print(f"  FAILED bundle {bundle_path.name} ({len(FAILURES) - before} problem(s))")
            except Exception as exc:  # noqa: BLE001
                FAILURES.append(f"{bundle_path.name}: {exc}")
        # Zero bundles is not success. `dist/plugins` exists (someone made the
        # directory) but holds nothing to examine, which is the same silent skip
        # this branch is here to prevent.
        if examined == 0:
            FAILURES.append(
                "dist/plugins exists but holds no *.plugin.zip, so no bundle was examined"
            )
    else:
        # Not an error, but not silence either.
        #
        # CI now builds a bundle first (`scripts/contract-bundle-fixture.sh`, run
        # by the `contracts` job) exactly so this section executes there. Reaching
        # this branch in CI therefore means that step did not run, and the log says
        # so rather than reading as a pass.
        #
        # Locally, `dist/` is gitignored, so a fresh checkout lands here. The
        # behaviour these checks were written for is ALSO covered by
        # `crates/bundle` - `builds_and_verifies_bundle`, `rejects_tampered_payload`,
        # `rejects_a_swapped_asset_index`,
        # `manifest_image_reference_is_covered_by_signature` - which build, sign and
        # verify real zips inside `cargo test --locked --workspace` (the required
        # `rust` check). This section is the only one that examines a bundle via
        # the PYTHON validator, so a divergence between the two implementations
        # would only show here.
        print("  NOT RUN: no dist/plugins in this checkout, so no bundle was examined.")
        print("           In CI this means the bundle fixture step did not run; locally it")
        print("           just means dist/ is absent. Signature verification lives in")
        print("           crates/bundle and runs in the required `rust` job.")


    # --- 0.0.2 Data Foundation contracts ---------------------------------
    data_schema_specs = {
        "capability-fabric.v1.schema.json": {
            "CapabilityDescriptor": "capability-descriptor.json",
            "CapabilityGrant": "capability-grant.json",
        },
        "data-catalog.v1.schema.json": {
            "SchemaDefinition": "data-catalog-schema.json",
            "DatasetWriteRequest": "data-catalog-write.json",
            "DatasetWriteReceipt": "data-catalog-receipt.json",
        },
        "data-integration.v1.schema.json": {
            "DataSource": "data-integration-source.json",
            "PreviewResult": "data-integration-preview.json",
            "IngestionRun": "data-integration-run.json",
        },
        "plugin-storage.v1.schema.json": {
            "PluginStorage": "plugin-storage.json",
        },
        "zabbix-source.v1.schema.json": {
            "ZabbixSource": "zabbix-source.json",
            "CollectionResult": "zabbix-collection.json",
        },
    }
    for schema_name, examples in data_schema_specs.items():
        schema = schemas.get(schema_name)
        if schema is None:
            FAILURES.append(f"{schema_name}: data foundation schema missing")
            continue
        validator = jsonschema.Draft202012Validator(schema)
        for definition, example_name in examples.items():
            example_path = CONTRACTS / "examples" / example_name
            if definition not in schema.get("$defs", {}) and not (
                schema_name == "plugin-storage.v1.schema.json" and definition == "PluginStorage"
            ):
                FAILURES.append(f"{schema_name}: missing $defs/{definition}")
                continue
            instance = load(example_path)
            if definition not in schema.get("$defs", {}):
                definition_schema = schema
            else:
                definition_schema = {
                    "$schema": "https://json-schema.org/draft/2020-12/schema",
                    "$defs": schema["$defs"],
                    "$ref": f"#/$defs/{definition}",
                }
            for error in sorted(
                jsonschema.Draft202012Validator(definition_schema).iter_errors(instance),
                key=lambda item: list(item.path),
            ):
                FAILURES.append(f"{example_name}: {error.message}")

    # TASK-78: a verified QueryResult has two independent commitments (raw and
    # normalized) and a point-level absence rule. These are negative checks, so
    # a schema that accepts everything cannot satisfy them.
    telemetry_query_schema = schemas.get("telemetry-query.v1.schema.json")
    if telemetry_query_schema:
        query_validator = jsonschema.Draft202012Validator(
            {
                "$schema": "https://json-schema.org/draft/2020-12/schema",
                "$defs": telemetry_query_schema["$defs"],
                "$ref": "#/$defs/QueryResult",
            }
        )
        point_validator = jsonschema.Draft202012Validator(
            {
                "$schema": "https://json-schema.org/draft/2020-12/schema",
                "$defs": telemetry_query_schema["$defs"],
                "$ref": "#/$defs/QueryPoint",
            }
        )
        if point_validator.is_valid(
            {"observedAt": "2026-12-05T00:00:00Z", "value": None}
        ):
            FAILURES.append("telemetry-query accepted a null point with no absenceReason")
        if point_validator.is_valid(
            {
                "observedAt": "2026-12-05T00:00:00Z",
                "value": 0,
                "absenceReason": "NOT_RECORDED",
            }
        ):
            FAILURES.append("telemetry-query accepted a zero carrying an absenceReason")
        if not point_validator.is_valid(
            {"observedAt": "2026-12-05T00:00:00Z", "value": 0}
        ):
            FAILURES.append("telemetry-query rejected a real zero")
        if not point_validator.is_valid(
            {
                "observedAt": "2026-12-05T00:00:00Z",
                "value": None,
                "absenceReason": "NOT_RECORDED",
            }
        ):
            FAILURES.append("telemetry-query rejected an explained absence")

    source_query_schema = schemas.get("telemetry-source-query.v1.schema.json")
    if source_query_schema is None:
        FAILURES.append("telemetry-source-query.v1.schema.json: missing connector envelope")
    else:
        def source_validator(definition: str) -> jsonschema.Draft202012Validator:
            return jsonschema.Draft202012Validator(
                {
                    "$schema": "https://json-schema.org/draft/2020-12/schema",
                    "$defs": source_query_schema["$defs"],
                    "$ref": f"#/$defs/{definition}",
                }
            )

        source_point = source_validator("MetricSample")
        if source_point.is_valid({"observedAt": "2026-12-05T00:00:00Z", "value": None}):
            FAILURES.append("telemetry-source-query accepted a null point with no absenceReason")
        if source_point.is_valid(
            {"observedAt": "2026-12-05T00:00:00Z", "value": 0, "absenceReason": "NOT_RECORDED"}
        ):
            FAILURES.append("telemetry-source-query accepted zero carrying an absence")
        if not source_point.is_valid({"observedAt": "2026-12-05T00:00:00Z", "value": 0}):
            FAILURES.append("telemetry-source-query rejected a real zero")
        if not source_point.is_valid(
            {
                "observedAt": "2026-12-05T00:00:00Z",
                "value": None,
                "absenceReason": "NOT_A_NUMBER",
            }
        ):
            FAILURES.append("telemetry-source-query rejected an explained non-finite absence")
        source_request = source_validator("QueryRequest")
        if source_request.is_valid(
            {
                "schemaVersion": "telemetry-source-query/v1",
                "signalKind": "METRIC",
                "queryId": "00000000-0000-4000-8000-000000000085",
                "queryFingerprint": "sha256:" + "a" * 64,
                "entityRefs": [{"entityType": "HOST", "nativeId": "web-01"}],
                "metricRefs": ["cpu_utilization"],
                "window": {"from": "2026-12-05T00:00:00Z", "to": "2026-12-05T00:05:00Z"},
                "aggregation": "RAW",
                "resolutionSeconds": 60,
                "limits": {"maxSeries": 4, "maxPoints": 100, "maxBytes": 65536},
                "deadlineMs": 5000,
                "query": "up{job=\"*\"}",
            }
        ):
            FAILURES.append("telemetry-source-query accepted caller-supplied query text")
        source_request_missing_entity = {
            "schemaVersion": "telemetry-source-query/v1",
            "signalKind": "METRIC",
            "queryId": "00000000-0000-4000-8000-000000000085",
            "queryFingerprint": "sha256:" + "a" * 64,
            "entityRefs": [],
            "metricRefs": ["cpu_utilization"],
            "window": {"from": "2026-12-05T00:00:00Z", "to": "2026-12-05T00:05:00Z"},
            "aggregation": "RAW",
            "resolutionSeconds": 60,
            "limits": {"maxSeries": 4, "maxPoints": 100, "maxBytes": 65536},
            "deadlineMs": 5000,
        }
        if source_request.is_valid(source_request_missing_entity):
            FAILURES.append("telemetry-source-query accepted a query with no entity scope")
        source_request_missing_identity = {
            "schemaVersion": "telemetry-source-query/v1",
            "signalKind": "METRIC",
            "entityRefs": [{"entityType": "HOST", "nativeId": "web-01"}],
            "metricRefs": ["cpu_utilization"],
            "window": {"from": "2026-12-05T00:00:00Z", "to": "2026-12-05T00:05:00Z"},
            "aggregation": "RAW",
            "resolutionSeconds": 60,
            "limits": {"maxSeries": 4, "maxPoints": 100, "maxBytes": 65536},
            "deadlineMs": 5000,
        }
        if source_request.is_valid(source_request_missing_identity):
            FAILURES.append("telemetry-source-query accepted a query with no Kernel identity")
        source_request_bad_identity = dict(source_request_missing_identity)
        source_request_bad_identity["queryId"] = "not-a-uuid"
        source_request_bad_identity["queryFingerprint"] = "sha256:not-a-digest"
        if source_request.is_valid(source_request_bad_identity):
            FAILURES.append("telemetry-source-query accepted a malformed query identity")
        source_series = source_validator("CollectionSeries")
        if source_series.is_valid(
            {
                "metricRef": "cpu_utilization",
                "outcome": "OK",
                "points": [
                    {
                        "observedAt": "2026-12-05T00:00:00Z",
                        "value": 0,
                        "absenceReason": "NOT_A_NUMBER",
                    }
                ],
            }
        ):
            FAILURES.append(
                "telemetry-source-query accepted a numeric point with an absence reason"
            )

    # A schema revision must be a positive immutable version; a preview must
    # declare readOnly=true. These are negative contract tests, not runtime
    # authorization tests.
    catalog_schema = schemas.get("data-catalog.v1.schema.json")
    if catalog_schema:
        bad_write = load(CONTRACTS / "examples" / "data-catalog-write.json")
        bad_write["schemaRevision"] = 0
        catalog_write_schema = {
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "$defs": catalog_schema["$defs"],
            "$ref": "#/$defs/DatasetWriteRequest",
        }
        if jsonschema.Draft202012Validator(catalog_write_schema).is_valid(bad_write):
            FAILURES.append("catalog accepted schemaRevision=0")
    integration_schema = schemas.get("data-integration.v1.schema.json")
    if integration_schema:
        bad_preview = load(CONTRACTS / "examples" / "data-integration-preview.json")
        bad_preview["readOnly"] = False
        preview_schema = {
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "$defs": integration_schema["$defs"],
            "$ref": "#/$defs/PreviewResult",
        }
        if jsonschema.Draft202012Validator(preview_schema).is_valid(bad_preview):
            FAILURES.append("integration accepted a writable preview")

    # Zabbix telemetry source: the contract itself must refuse the two shapes
    # that would let missing data masquerade as a measurement (docs/standards/05-data.md), and
    # must refuse a credential pasted in as a literal instead of a reference
    # (docs/standards/03-security.md). These are negative contract tests: they prove the schema
    # discriminates, rather than asserting it in prose.
    zabbix_schema = schemas.get("zabbix-source.v1.schema.json")
    if zabbix_schema:
        def zabbix_validator(definition: str) -> jsonschema.Draft202012Validator:
            return jsonschema.Draft202012Validator(
                {
                    "$schema": "https://json-schema.org/draft/2020-12/schema",
                    "$defs": zabbix_schema["$defs"],
                    "$ref": f"#/$defs/{definition}",
                }
            )

        sample_validator = zabbix_validator("MetricSample")
        # A null reading with no reason is an unexplained hole.
        if sample_validator.is_valid({"occurredAt": "2026-11-01T00:00:00Z", "value": None}):
            FAILURES.append("zabbix accepted a null sample with no absenceReason")
        # A real number carrying an absence reason is the "no data became 0" bug
        # written down: 0 with reason NOT_RECORDED must not validate.
        if sample_validator.is_valid(
            {
                "occurredAt": "2026-11-01T00:00:00Z",
                "value": 0,
                "absenceReason": "NOT_RECORDED",
            }
        ):
            FAILURES.append("zabbix accepted a numeric sample carrying an absenceReason")
        # The honest shapes must still pass, or the two checks above would be
        # satisfied by a schema that rejects everything.
        for ok_sample in (
            {"occurredAt": "2026-11-01T00:00:00Z", "value": 12.5},
            {
                "occurredAt": "2026-11-01T00:00:00Z",
                "value": None,
                "absenceReason": "TRIMMED_BY_HOUSEKEEPING",
            },
        ):
            for error in sample_validator.iter_errors(ok_sample):
                FAILURES.append(f"zabbix rejected a well-formed sample: {error.message}")

        source_validator = zabbix_validator("ZabbixSource")
        literal_secret = load(CONTRACTS / "examples" / "zabbix-source.json")
        literal_secret["credential"] = {"kind": "api-token", "ref": "4f8a2c1e-token"}
        if source_validator.is_valid(literal_secret):
            FAILURES.append("zabbix accepted a literal credential instead of a secretref")
        # A source without its owning workspace has no authorization boundary.
        no_workspace = load(CONTRACTS / "examples" / "zabbix-source.json")
        del no_workspace["workspaceId"]
        if source_validator.is_valid(no_workspace):
            FAILURES.append("zabbix accepted a source with no workspaceId")

        collection_validator = zabbix_validator("CollectionResult")
        collection = load(CONTRACTS / "examples" / "zabbix-collection.json")
        for error in collection_validator.iter_errors(collection):
            FAILURES.append(f"zabbix rejected the honest collection example: {error.message}")
        # `clamped` is the list of what was clamped, not a boolean: the old
        # boolean schema is what let the runtime array and the contract drift.
        boolean_clamped = load(CONTRACTS / "examples" / "zabbix-collection.json")
        boolean_clamped["clamped"] = True
        if collection_validator.is_valid(boolean_clamped):
            FAILURES.append("zabbix accepted the old boolean `clamped` shape")
        # A truncated snapshot labelled OK is the PARTIAL-as-OK defect in schema form.
        truncated_ok = load(CONTRACTS / "examples" / "zabbix-collection.json")
        truncated_ok["outcome"] = "OK"
        truncated_ok["snapshot"] = {
            "maxBytes": 65536,
            "originalBytes": 70000,
            "truncated": True,
            "reason": "CONTENT_LIMIT",
            "requestedSamples": 400,
            "returnedSamples": 300,
            "droppedSeries": 0,
        }
        if collection_validator.is_valid(truncated_ok):
            FAILURES.append("zabbix accepted a truncated snapshot labelled OK")

    # OpenAPI contract presence and operation IDs are part of the executable
    # contract discovery test even without a full OpenAPI resolver.
    try:
        import yaml
    except ImportError:
        FAILURES.append("PyYAML is required for OpenAPI contract checks")
        yaml = None
    if yaml is not None:
        openapi_requirements = {
            "capability-v1.yaml": [
                "/capabilities", "/capabilities/{name}/{major}/resolve",
                "/capability-grants", "/plugin-storage/{pluginId}",
            ],
            "data-catalog-v1.yaml": [
                "/datasets", "/datasets/{datasetId}/schemas/drafts",
                "/datasets/{datasetId}/schemas/{revision}/publish",
                "/datasets/{datasetId}/records",
                "/datasets/{datasetId}/lineage",
                "/datasets/{datasetId}/lineage/{lineageId}",
            ],
            "data-integration-v1.yaml": [
                "/sources", "/sources/{sourceId}/preview",
                "/sources/{sourceId}/ingestion-specs",
                "/ingestion-runs",
            ],
            "zabbix-source-v1.yaml": [
                "/sources", "/sources/{sourceId}/probe",
                "/sources/{sourceId}/hosts", "/sources/{sourceId}/items",
                "/sources/{sourceId}/collect", "/sources/{sourceId}/query",
                "/collections/{collectionId}/attestation",
            ],
            "prometheus-source-v1.yaml": [
                "/sources", "/sources/{sourceId}/probe",
                "/sources/{sourceId}/entities", "/sources/{sourceId}/metrics",
                "/sources/{sourceId}/query",
                "/collections/{collectionId}/attestation",
            ],
            # G12 shipped both of these behind this validator's blind spot: the dict above only
            # named five documents, so incident-v1.yaml and investigation-v1.yaml were never
            # loaded, and a path removed from either would have passed CI. The required list is
            # the set of routes the Web app calls; keep it in step with the surface, not with the
            # file's incidental contents, so deleting a route is a red here.
            "incident-v1.yaml": [
                "/business-workspaces",
                "/business-workspaces/{workspaceId}/members",
                "/business-workspaces/{workspaceId}/members/{userId}",
                "/incidents", "/incidents/{incidentId}",
                "/incidents/{incidentId}/evidence",
                "/incidents/{incidentId}/evidence/{evidenceId}/content",
                "/incidents/{incidentId}/verdict",
                "/incidents/{incidentId}/close",
                "/incidents/{incidentId}/owner",
                "/incidents/{incidentId}/timeline",
            ],
            "investigation-v1.yaml": [
                "/entities",
                "/entities/{entityId}",
                "/entities/{entityId}/relations",
                "/entities/{entityId}/subgraph",
                "/telemetry/sources/{sourceId}/entities/sync",
                "/incidents/{incidentId}/investigations",
                "/incidents/{incidentId}/investigations/{runId}",
                "/incidents/{incidentId}/investigations/{runId}/cancel",
                "/incidents/{incidentId}/investigations/{runId}/review",
            ],
        }
        for filename, required_paths in openapi_requirements.items():
            document = yaml.safe_load((CONTRACTS / "openapi" / filename).read_text())
            for path in required_paths:
                if path not in document.get("paths", {}):
                    FAILURES.append(f"{filename}: missing path {path}")
            operation_ids = []
            for path in document.get("paths", {}).values():
                for operation in path.values():
                    if isinstance(operation, dict) and "operationId" in operation:
                        operation_ids.append(operation["operationId"])
            if len(operation_ids) != len(set(operation_ids)):
                FAILURES.append(f"{filename}: duplicate operationId")

            def check_refs(value):
                if isinstance(value, dict):
                    for key, child in value.items():
                        if key == "$ref" and isinstance(child, str) and child.startswith("../schema/"):
                            target, _, fragment = child.partition("#")
                            schema_path = (CONTRACTS / "openapi" / target).resolve()
                            try:
                                target_schema = json.loads(schema_path.read_text())
                            except Exception as exc:
                                FAILURES.append(f"{filename}: unresolved $ref {child}: {exc}")
                                continue
                            pointer = fragment.lstrip("/").split("/") if fragment else []
                            node = target_schema
                            for segment in pointer:
                                if not segment:
                                    continue
                                if isinstance(node, dict) and segment in node:
                                    node = node[segment]
                                else:
                                    FAILURES.append(f"{filename}: unresolved $ref {child}")
                                    break
                        else:
                            check_refs(child)
                elif isinstance(value, list):
                    for child in value:
                        check_refs(child)
            check_refs(document)

    storage_schema = schemas.get("plugin-storage.v1.schema.json")
    if storage_schema is None:
        FAILURES.append("plugin-storage.v1.schema.json: missing storage ownership contract")

    if FAILURES:
        print("CONTRACT VALIDATION FAILED")
        for failure in FAILURES:
            print(f"  - {failure}")
        return 1
    print("contract validation passed")
    print(f"  schemas: {len(schemas)}")
    print(f"  examples validated: {len(mapping)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
