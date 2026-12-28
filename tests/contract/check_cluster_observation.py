#!/usr/bin/env python3
"""C1: offline checks for the cluster-observation / HTTP-probe contracts.

This is the runnable form of docs/design/cluster-observation-p1/contract-check.md.
It checks, without network or database access:

  * both OpenAPI documents are 3.1.0, every `$ref` resolves, and the operation
    set is exactly the six agreed ids (each with a 200 response, ids unique);
  * all 12 valid fixtures validate against their `$defs`, all 15 invalid
    fixtures are rejected, and the plugin Manifest validates;
  * cross-fixture invariants (targets, summary == detail cluster, profile ids,
    attempt ids and the 503 observation);
  * the Ed25519 ticket verifies over ASCII `owp1.<payload>`, its payload is
    `Claims`, and both tampered bytes and a wrong prefix are rejected.

Missing dependencies are a hard failure (exit 2), never a skip. Run without
`-O` / PYTHONOPTIMIZE. The independent Node cross-check lives beside this file
in `check_cluster_observation.mjs`.

Usage: python3 tests/contract/check_cluster_observation.py [--root DIR]
Exit: 0 all checks pass; 1 at least one check failed; 2 the check could not run.
"""
from __future__ import annotations

import argparse
import base64
import binascii
import json
import sys
from pathlib import Path

try:
    import yaml
    from jsonschema import Draft202012Validator as Validator, FormatChecker
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
except ImportError as exc:  # pragma: no cover - exercised by the missing-dep path
    print(
        f"check_cluster_observation: missing Python dependency '{exc.name}'. "
        "Install jsonschema, pyyaml and cryptography (the CI contracts job runs "
        "`pip install jsonschema pyyaml cryptography`).",
        file=sys.stderr,
    )
    sys.exit(2)

if not __debug__:
    print("check_cluster_observation: assertions are required; do not run with -O or PYTHONOPTIMIZE", file=sys.stderr)
    sys.exit(2)

EXPECTED_DEFS = {
    "Policy", "ApplyCluster", "Configuration", "Receipt", "ClusterList",
    "ClusterDetail", "TargetView", "TargetHistory", "Claims", "ProbeRequest", "ProbeResult", "Error",
}
EXPECTED_OPERATIONS = {
    "listOpsClusters", "getOpsCluster", "getOpsClusterConfiguration",
    "applyOpsCluster", "runHttpProbeOnce", "getOpsTargetHistory",
}
OPENAPI_FILES = ("ops-clusters-v1.yaml", "http-probe-v1.yaml")
CLUSTER_SCHEMA = "../schema/cluster-observation.v1.schema.json"


def load_json(path: Path, failures: list[str]):
    try:
        with path.open() as handle:
            return json.load(handle)
    except Exception as exc:  # noqa: BLE001 - any unreadable contract is a failure
        failures.append(f"{path}: cannot read JSON: {exc}")
        return None


def b64url_decode(segment: str) -> bytes:
    return base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4))


def check_refs(node, base, cluster_schema, failures: list[str], label: str) -> None:
    """Every $ref must resolve inside this OpenAPI doc or the cluster schema."""
    if isinstance(node, dict):
        ref = node.get("$ref")
        if isinstance(ref, str):
            file_part, _, fragment = ref.partition("#")
            if file_part not in ("", CLUSTER_SCHEMA):
                failures.append(f"{label}: unsupported $ref target {ref}")
            else:
                target = cluster_schema if file_part else base
                resolved = True
                for segment in fragment.lstrip("/").split("/") if fragment else []:
                    if isinstance(target, dict) and segment in target:
                        target = target[segment]
                    else:
                        failures.append(f"{label}: unresolved $ref {ref}")
                        resolved = False
                        break
                if resolved and target is None:
                    failures.append(f"{label}: unresolved $ref {ref}")
        for value in node.values():
            check_refs(value, base, cluster_schema, failures, label)
    elif isinstance(node, list):
        for item in node:
            check_refs(item, base, cluster_schema, failures, label)


def check_history_operation(filename, doc, route, method, operation, failures: list[str]) -> None:
    label = "getOpsTargetHistory"
    path = "/workspaces/{workspaceId}/clusters/{clusterId}/targets/{targetId}/history"
    if (filename, route, method) != ("ops-clusters-v1.yaml", path, "get") or "requestBody" in operation:
        failures.append(f"{label}: expected a bodyless GET on the target history endpoint")
    security = operation.get("security", doc.get("security"))
    if security != [{"cookieSession": []}, {"bearerSession": []}]:
        failures.append(f"{label}: the existing authenticated sessions are required")
    expected = {
        "hours": {"type": "integer", "enum": [1, 6, 24], "default": 1},
        "limit": {"type": "integer", "minimum": 1, "maximum": 100, "default": 100},
        "cursor": {"$ref": f"{CLUSTER_SCHEMA}#/$defs/HistoryCursor"},
    }
    try:
        params = operation["parameters"]
        if len(params) != len(expected) or {p["name"]: p["schema"] for p in params
                                            if p["in"] == "query" and not p.get("required")} != expected:
            failures.append(f"{label}: query parameters differ from the bounded preview")
        response = operation["responses"]["200"]["content"]["application/json"]["schema"]
        if response != {"$ref": f"{CLUSTER_SCHEMA}#/$defs/TargetHistory"}:
            failures.append(f"{label}: expected TargetHistory")
    except (KeyError, TypeError):
        failures.append(f"{label}: missing or malformed query or response contract")


def check_openapi(root: Path, cluster_schema, failures: list[str]) -> int:
    operation_ids: list[str] = []
    for filename in OPENAPI_FILES:
        path = root / "contracts" / "openapi" / filename
        try:
            doc = yaml.safe_load(path.read_text())
        except Exception as exc:  # noqa: BLE001
            failures.append(f"{filename}: cannot read YAML: {exc}")
            continue
        if not isinstance(doc, dict):
            failures.append(f"{filename}: document is not a mapping")
            continue
        if doc.get("openapi") != "3.1.0":
            failures.append(f"{filename}: openapi must be 3.1.0, found {doc.get('openapi')!r}")
        check_refs(doc, doc, cluster_schema, failures, filename)
        paths = doc.get("paths")
        if not isinstance(paths, dict) or not paths:
            failures.append(f"{filename}: no paths")
            continue
        for route, entry in paths.items():
            if not isinstance(entry, dict):
                failures.append(f"{filename}: path {route} is not a mapping")
                continue
            for method, operation in entry.items():
                if method == "parameters":
                    continue
                if not isinstance(operation, dict):
                    failures.append(f"{filename}: {method.upper()} {route} is not an operation")
                    continue
                operation_id = operation.get("operationId")
                if not isinstance(operation_id, str) or not operation_id:
                    failures.append(f"{filename}: {method.upper()} {route} has no operationId")
                    continue
                if operation_id in operation_ids:
                    failures.append(f"{filename}: duplicate operationId {operation_id}")
                operation_ids.append(operation_id)
                if operation_id == "getOpsTargetHistory":
                    check_history_operation(filename, doc, route, method, operation, failures)
                responses = operation.get("responses")
                if not isinstance(responses, dict) or "200" not in responses:
                    failures.append(f"{filename}: {operation_id} has no 200 response")
    if set(operation_ids) != EXPECTED_OPERATIONS:
        failures.append(
            "operation ids differ from the agreed six: "
            f"expected {sorted(EXPECTED_OPERATIONS)}, got {sorted(set(operation_ids))}"
        )
    if len(operation_ids) != len(set(operation_ids)):
        failures.append("operation ids are not unique across the two OpenAPI documents")
    return len(operation_ids)


def validator_for(cluster_schema, kind: str):
    definitions = cluster_schema.get("$defs", {})
    if kind not in definitions:
        return None
    return Validator(
        {"$defs": definitions, "$ref": "#/$defs/" + kind},
        format_checker=FormatChecker(),
    )


def first_error(validator, data) -> str:
    errors = list(validator.iter_errors(data))
    if not errors:
        return ""
    error = errors[0]
    path = "/".join(str(part) for part in error.absolute_path)
    return f"{path}: {error.message}" if path else error.message


def check_fixtures(root: Path, fixture, cluster_schema, failures: list[str]) -> tuple[int, int]:
    if fixture.get("fixtureOnly") is not True:
        failures.append("fixture: fixtureOnly must be true")
    valid = fixture.get("valid")
    invalid = fixture.get("invalid")
    if not isinstance(valid, dict):
        failures.append("fixture: valid must be an object")
        valid = {}
    if not isinstance(invalid, list):
        failures.append("fixture: invalid must be a list")
        invalid = []
    if set(valid) != EXPECTED_DEFS:
        failures.append(
            f"fixture: valid keys differ from the 12 agreed defs: missing {sorted(EXPECTED_DEFS - set(valid))}, "
            f"unexpected {sorted(set(valid) - EXPECTED_DEFS)}"
        )
    valid_count = 0
    for kind in sorted(valid):
        validator = validator_for(cluster_schema, kind)
        if validator is None:
            failures.append(f"valid[{kind}]: no schema $defs entry")
            continue
        error = first_error(validator, valid[kind])
        if error:
            failures.append(f"valid[{kind}]: rejected by schema: {error}")
        else:
            valid_count += 1
    if len(invalid) != 15:
        failures.append(f"fixture: expected 15 invalid rows, found {len(invalid)}")
    rejected_count = 0
    for index, row in enumerate(invalid):
        if not isinstance(row, dict) or not isinstance(row.get("type"), str) or "input" not in row:
            failures.append(f"invalid[{index}]: row must carry type and input")
            continue
        validator = validator_for(cluster_schema, row["type"])
        if validator is None:
            failures.append(f"invalid[{index}]: unknown type {row['type']}")
            continue
        if first_error(validator, row["input"]):
            rejected_count += 1
        else:
            failures.append(f"invalid[{index}] ({row['type']}): invalid fixture was ACCEPTED by the schema")
    return valid_count, rejected_count


def check_manifest(root: Path, fixture, failures: list[str]) -> None:
    schema = load_json(root / "contracts" / "schema" / "plugin-manifest.v1.schema.json", failures)
    if schema is None:
        return
    try:
        Validator.check_schema(schema)
        Validator(schema, format_checker=FormatChecker()).validate(fixture.get("manifest"))
    except Exception as exc:  # noqa: BLE001 - validation failure is the check's finding
        failures.append(f"plugin manifest rejected: {exc}")


def check_cross_fixture(fixture, failures: list[str]) -> None:
    valid = fixture.get("valid", {})
    try:
        if valid["Configuration"]["targets"] != valid["ApplyCluster"]["targets"]:
            failures.append("cross-fixture: Configuration.targets != ApplyCluster.targets")
        if valid["ClusterList"]["items"][0] != valid["ClusterDetail"]["cluster"]:
            failures.append("cross-fixture: ClusterList.items[0] != ClusterDetail.cluster")
        history, detail = valid["TargetHistory"], valid["ClusterDetail"]
        if not (
            history["workspaceId"] == detail["workspaceId"]
            and history["clusterId"] == detail["cluster"]["clusterId"]
            and history["targetId"] == detail["targets"][0]["targetId"]
            and history["items"][0]["observation"] == detail["targets"][0]["lastAttempt"]
        ):
            failures.append("cross-fixture: TargetHistory identity or first observation differs from ClusterDetail")
        policy_profiles = {p["profileId"] for p in valid["Policy"]["profiles"]}
        target_profiles = {t["profileId"] for t in valid["ApplyCluster"]["targets"]}
        if policy_profiles != target_profiles:
            failures.append("cross-fixture: Policy profileIds != ApplyCluster target profileIds")
        if valid["ProbeResult"]["attemptId"] != valid["Claims"]["attemptId"]:
            failures.append("cross-fixture: ProbeResult.attemptId != Claims.attemptId")
        probe_status = valid["ProbeResult"]["httpStatus"]
        detail_status = valid["ClusterDetail"]["targets"][0]["lastHttp"]["httpStatus"]
        if not (probe_status == detail_status == 503):
            failures.append(
                f"cross-fixture: ProbeResult.httpStatus ({probe_status}) / "
                f"ClusterDetail.targets[0].lastHttp.httpStatus ({detail_status}) must both be 503"
            )
    except (KeyError, IndexError, TypeError) as exc:
        failures.append(f"cross-fixture: fixture is missing a required field: {exc}")


def check_ticket(fixture, failures: list[str]) -> bool:
    valid = fixture.get("valid", {})
    try:
        ticket = valid["ProbeRequest"]["ticket"]
        claims = valid["Claims"]
        public_key_hex = fixture["publicKeyHex"]
    except (KeyError, TypeError) as exc:
        failures.append(f"ticket: fixture is missing a required field: {exc}")
        return False
    if not isinstance(ticket, str):
        failures.append("ticket: ProbeRequest.ticket is not a string")
        return False
    parts = ticket.split(".")
    if len(parts) != 3:
        failures.append(f"ticket: expected three dot-separated parts, found {len(parts)}")
        return False
    prefix, payload, signature = parts
    if prefix != "owp1":
        failures.append(f"ticket: prefix must be owp1, found {prefix!r}")
        return False
    try:
        payload_bytes = b64url_decode(payload)
        decoded_claims = json.loads(payload_bytes)
        signature_bytes = b64url_decode(signature)
        public_key = Ed25519PublicKey.from_public_bytes(bytes.fromhex(public_key_hex))
    except (binascii.Error, ValueError, json.JSONDecodeError) as exc:
        failures.append(f"ticket: cannot decode payload/signature/public key: {exc}")
        return False
    if decoded_claims != claims:
        failures.append("ticket: payload does not decode to the fixture Claims")
    message = f"{prefix}.{payload}".encode("ascii")
    try:
        public_key.verify(signature_bytes, message)
    except InvalidSignature:
        failures.append("ticket: Ed25519 signature does not verify over ASCII 'owp1.<payload>'")
        return False
    tampered = message + b"!"
    try:
        public_key.verify(signature_bytes, tampered)
    except InvalidSignature:
        pass
    else:
        failures.append("ticket: a tampered message was accepted")
    try:
        public_key.verify(signature_bytes, f"owa2.{payload}".encode("ascii"))
    except InvalidSignature:
        pass
    else:
        failures.append("ticket: a wrong prefix (owa2) was accepted")
    return True


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=None, help="repository root (defaults to this checkout)")
    args = parser.parse_args()
    root = Path(args.root).resolve() if args.root else Path(__file__).resolve().parents[2]
    failures: list[str] = []

    cluster_schema = load_json(root / "contracts" / "schema" / "cluster-observation.v1.schema.json", failures)
    if cluster_schema is None:
        print("check_cluster_observation: FAILED")
        for failure in failures:
            print(f"  - {failure}")
        return 1
    try:
        Validator.check_schema(cluster_schema)
    except Exception as exc:  # noqa: BLE001
        failures.append(f"cluster-observation schema invalid: {exc}")

    fixture = load_json(root / "contracts" / "examples" / "cluster-observation-v1.json", failures)
    if fixture is None:
        print("check_cluster_observation: FAILED")
        for failure in failures:
            print(f"  - {failure}")
        return 1

    operation_count = check_openapi(root, cluster_schema, failures)
    valid_count, rejected_count = check_fixtures(root, fixture, cluster_schema, failures)
    check_manifest(root, fixture, failures)
    check_cross_fixture(fixture, failures)
    check_ticket(fixture, failures)

    if failures:
        print("check_cluster_observation: FAILED")
        for failure in failures:
            print(f"  - {failure}")
        return 1
    print(
        f"OK: {operation_count} operations, {valid_count} valid, {rejected_count} rejected, "
        "manifest, Ed25519 valid + tamper rejected"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
