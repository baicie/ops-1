#!/usr/bin/env python3
"""Read-only business facts for TASK-42 product recovery.

The digest deliberately excludes deployment/instance/node/revision UUIDs and
timestamps. Those may legitimately change when a restored environment re-plans
its workloads. What must not change is the business state: workspaces, users,
datasets, records, sources, runs and active plugin versions.
"""
import argparse
import hashlib
import http.cookiejar
import json
import sys
import urllib.error
import urllib.parse
import urllib.request


class Client:
    def __init__(self, base):
        self.base = base.rstrip("/")
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self.jar)
        )

    def request(self, method, path, body=None, headers=None, expect=None):
        url = self.base + path
        data = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request(url, data=data, method=method)
        request.add_header("content-type", "application/json")
        for key, value in (headers or {}).items():
            request.add_header(key, value)
        try:
            with self.opener.open(request, timeout=30) as response:
                status = response.status
                raw = response.read()
        except urllib.error.HTTPError as error:
            status = error.code
            raw = error.read()
        except Exception as error:
            raise SystemExit(f"{method} {path}: {error}")
        if expect is not None and status not in expect:
            raise SystemExit(
                f"{method} {path}: expected {expect}, got {status}: {raw[:300]!r}"
            )
        if not raw:
            return status, None
        try:
            return status, json.loads(raw)
        except Exception:
            return status, raw.decode("utf-8", "replace")

    def login(self, email, password):
        status, body = self.request(
            "POST",
            "/api/v1/auth/login",
            {"email": email, "password": password},
            expect={200},
        )
        return body


def get(client, path, default):
    status, body = client.request("GET", path)
    if status != 200:
        return default
    return body


def collect(base, email, password, viewer_email=None, viewer_password=None):
    admin = Client(base)
    admin.login(email, password)
    workspaces = get(admin, "/api/v1/business-workspaces", [])
    users = get(admin, "/api/v1/users", [])
    nodes = get(admin, "/api/v1/nodes", [])
    plugins = get(admin, "/api/v1/plugins", [])

    plugin_facts = []
    for plugin in plugins:
        if not isinstance(plugin, dict) or plugin.get("isSystem"):
            continue
        plugin_id = plugin.get("id")
        detail = get(admin, f"/api/v1/plugins/{urllib.parse.quote(plugin_id)}", {})
        plugin_facts.append(
            {
                "id": plugin_id,
                "state": plugin.get("state"),
                "activeVersion": plugin.get("activeVersion"),
                "imageRef": plugin.get("imageRef"),
                "packageVersions": [
                    {
                        "version": item.get("version"),
                        "bundleDigest": item.get("bundleDigest"),
                        "artifactDigest": item.get("artifactDigest"),
                        "imageRef": item.get("imageRef"),
                    }
                    for item in (detail.get("packageVersions") or [])
                ],
            }
        )

    datasets = get(
        admin,
        "/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets?limit=100",
        {"items": []},
    )
    dataset_facts = []
    records = []
    for dataset in datasets.get("items", []) if isinstance(datasets, dict) else []:
        dataset_id = dataset.get("datasetId") or dataset.get("id")
        detail = get(
            admin,
            f"/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets/{dataset_id}",
            {},
        )
        schemas = get(
            admin,
            f"/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets/{dataset_id}/schemas",
            [],
        )
        current_revision = detail.get("schemaRevision") or dataset.get("schemaRevision")
        current_schema = next(
            (
                item
                for item in schemas
                if isinstance(item, dict)
                and item.get("schemaRevision") == current_revision
            ),
            {},
        )
        dataset_facts.append(
            {
                "id": dataset_id,
                "name": dataset.get("name"),
                "schemaRevision": current_revision,
                "fields": current_schema.get("fields")
                or (
                    (detail.get("schema") or {}).get("fields")
                    if isinstance(detail.get("schema"), dict)
                    else detail.get("fields")
                ),
            }
        )
        page = get(
            admin,
            f"/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets/{dataset_id}/records?limit=100",
            {"items": []},
        )
        for item in page.get("items", []) if isinstance(page, dict) else []:
            payload = item.get("payload") or item.get("record")
            if payload is None:
                payload = {
                    key: value
                    for key, value in item.items()
                    if key not in ("recordId", "createdAt")
                }
            records.append(
                {
                    "datasetId": dataset_id,
                    "schemaRevision": item.get("schemaRevision") or current_revision,
                    "payload": payload,
                }
            )
    records.sort(key=lambda item: json.dumps(item, sort_keys=True))

    sources = get(
        admin,
        "/api/v1/gateway/opsweave.data-integration/api/data-integration/sources",
        [],
    )
    source_facts = [
        {
            "sourceId": item.get("sourceId"),
            "name": item.get("name"),
            "endpoint": item.get("endpoint"),
            "credentialRef": (item.get("credential") or {}).get("credentialRef"),
            "status": item.get("status"),
        }
        for item in sources
        if isinstance(item, dict)
    ]
    source_facts.sort(key=lambda item: json.dumps(item, sort_keys=True))

    runs = get(
        admin,
        "/api/v1/gateway/opsweave.data-integration/api/data-integration/ingestion-runs",
        [],
    )
    run_facts = []
    for run in runs if isinstance(runs, list) else []:
        run_id = run.get("runId")
        quality = get(
            admin,
            f"/api/v1/gateway/opsweave.data-integration/api/data-integration/ingestion-runs/{run_id}/quality",
            {},
        )
        lineage = get(
            admin,
            f"/api/v1/gateway/opsweave.data-integration/api/data-integration/ingestion-runs/{run_id}/lineage",
            {},
        )
        run_facts.append(
            {
                "runId": run_id,
                "specId": run.get("specId"),
                "status": run.get("status"),
                "accepted": run.get("accepted"),
                "rejected": run.get("rejected"),
                "unknown": run.get("unknown"),
                "sourceBatchKey": run.get("sourceBatchKey"),
                "startedAt": run.get("startedAt"),
                "finishedAt": run.get("finishedAt"),
                "quality": {
                    "total": quality.get("total"),
                    "missing": quality.get("missing"),
                    "validationRejected": quality.get("validationRejected"),
                    "unknown": quality.get("unknown"),
                }
                if isinstance(quality, dict)
                else {},
                "lineage": {
                    "sourceId": lineage.get("sourceId"),
                    "datasetId": lineage.get("datasetId"),
                    "schemaRevision": lineage.get("schemaRevision"),
                    "counts": lineage.get("counts"),
                }
                if isinstance(lineage, dict)
                else {},
            }
        )
    run_facts.sort(key=lambda item: json.dumps(item, sort_keys=True))

    viewer = {}
    if viewer_email and viewer_password:
        client = Client(base)
        client.login(viewer_email, viewer_password)
        status, workspace_body = client.request("GET", "/api/v1/business-workspaces")
        viewer["workspacesStatus"] = status
        viewer["workspaceCount"] = len(workspace_body) if isinstance(workspace_body, list) else 0
        status, dataset_body = client.request(
            "GET",
            # A viewer that belongs to more than one workspace must name the
            # workspace it is reading. The restored environment gives the
            # viewer the legacy workspace plus its own; an unscoped read is a
            # 400 about ambiguity, not a missing dataset.
            "/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets"
            "?limit=100&workspaceId=00000000-0000-4000-8000-000000000001",
        )
        viewer["datasetsStatus"] = status
        viewer["datasetCount"] = len(dataset_body.get("items", [])) if isinstance(dataset_body, dict) else 0
        status, _ = client.request(
            "POST",
            "/api/v1/gateway/opsweave.data-catalog/api/data-catalog/datasets",
            {
                "name": "viewer-must-not-write",
                "fields": [{"name": "id", "type": "string", "nullable": False, "ordinal": 0}],
                "retentionPolicy": {"mode": "RETAIN", "maxRecords": 1, "maxBytes": 1024},
            },
            headers={"Idempotency-Key": "dr-viewer-write-must-fail-0001"},
        )
        viewer["writeStatus"] = status

    facts = {
        "base": base,
        "lastBusinessTransactionAt": max(
            (
                item.get("finishedAt") or item.get("startedAt") or ""
                for item in run_facts
                if item.get("status") in ("SUCCEEDED", "PARTIAL")
            ),
            default="",
        ),
        "workspaces": [
            {"id": item.get("workspaceId") or item.get("id"), "key": item.get("key"), "name": item.get("name")}
            for item in workspaces
            if isinstance(item, dict)
        ],
        "users": [
            {"id": item.get("id"), "email": item.get("email"), "role": item.get("role")}
            for item in users
            if isinstance(item, dict)
        ],
        "nodes": [
            {"id": item.get("id"), "name": item.get("name"), "status": item.get("status")}
            for item in nodes
            if isinstance(item, dict)
        ],
        "plugins": plugin_facts,
        "datasets": dataset_facts,
        "records": records,
        "sources": source_facts,
        "runs": run_facts,
        "viewer": viewer,
    }
    facts["workspaces"].sort(key=lambda item: json.dumps(item, sort_keys=True))
    facts["users"].sort(key=lambda item: json.dumps(item, sort_keys=True))
    facts["nodes"].sort(key=lambda item: json.dumps(item, sort_keys=True))
    facts["plugins"].sort(key=lambda item: json.dumps(item, sort_keys=True))
    facts["datasets"].sort(key=lambda item: json.dumps(item, sort_keys=True))
    stable = {
        key: facts[key]
        for key in (
            "workspaces",
            "users",
            "plugins",
            "datasets",
            "records",
            "sources",
            "runs",
        )
    }
    encoded = json.dumps(stable, sort_keys=True, separators=(",", ":")).encode()
    facts["businessDataDigest"] = "sha256:" + hashlib.sha256(encoded).hexdigest()
    return facts


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True)
    parser.add_argument("--admin-email", required=True)
    parser.add_argument("--admin-password", required=True)
    parser.add_argument("--viewer-email")
    parser.add_argument("--viewer-password")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    facts = collect(
        args.base,
        args.admin_email,
        args.admin_password,
        args.viewer_email,
        args.viewer_password,
    )
    with open(args.out, "w", encoding="utf-8") as handle:
        json.dump(facts, handle, indent=2, sort_keys=True)
        handle.write("\n")
    print(facts["businessDataDigest"])


if __name__ == "__main__":
    main()
