#!/usr/bin/env python3
"""U5 local STAGED acceptance. Never deploy or execute a staged remote."""
import argparse
import base64
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import signal
import subprocess
import sys
import zipfile

LOCAL = runpy.run_path(str(Path(__file__).with_name("cluster-observation-local.py")))
Site, ROOT = LOCAL["Site"], LOCAL["ROOT"]
require, Failure, report = LOCAL["require"], LOCAL["Failure"], LOCAL["report"]
MIB = 1024 * 1024
PUBLISHER = "zeus-u5-fixture"
ENTRY = "frontend/remoteEntry.zeus-v1.js"
INDEX = "frontend/asset-index.json"
SIGNATURE = "signatures/publisher.sig"
PLUGINS = {
    "hello-ops": ("dev.opsweave.hello", "0.0.1"),
    "data-catalog": ("opsweave.data-catalog", "0.0.3"),
    "data-integration": ("opsweave.data-integration", "0.0.3"),
}


def sha(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def historical_images(root):
    """Evidence references only. Do not contact a registry or assume compatibility."""
    evidence = root / "docs/ci/evidence/task-41b-44-platform-linux-47160916123.json"
    history = json.loads(evidence.read_text())
    lifecycle = (root / "docs/acceptance/p001/03a-plugin-lifecycle.md").read_text()
    hello = re.findall(r"^hello-ts:0\.0\.1 +(localhost:5001/opsweave/hello-ts@sha256:[0-9a-f]{64})$",
                       lifecycle, re.M)
    require(len(hello) == 1, "missing archived Hello image reference")
    images = {"hello-ops": hello[0]}
    for name in ("data-catalog", "data-integration"):
        plugin, version = PLUGINS[name]
        image = history["runtimeContainers"][plugin]["image"]
        runtime = history["runtime"]["plugins"][plugin]
        require(runtime["activeVersion"] == version and runtime["instances"][0]["imageDigest"] == image
                and re.fullmatch(r"127\.0\.0\.1:16001/opsweave/" + name + r"@sha256:[0-9a-f]{64}", image),
                "archived image mismatch")
        images[name] = image
    require(all(not value.endswith("0" * 64) for value in images.values()), "placeholder digest")
    return images


def signed_package(site, root, key, name, image):
    plugin, base = PLUGINS[name]
    version = base + "-u5.fixture"
    source = root / "plugins" / name
    dist = source / "web/dist"
    entry = dist / Path(ENTRY).name
    require(entry.resolve(strict=True) == entry and entry.is_file() and list(dist.iterdir()) == [entry]
            and 0 < entry.stat().st_size <= MIB, "expected single bounded Zeus remote")
    data = entry.read_bytes()
    require(plugin.encode() in data and b"__OPSWEAVE_REMOTES__" in data and b"zeus-v1" in data,
            "unexpected remote registration")
    draft = json.loads((source / "manifest.template.json").read_text())
    require(draft["id"] == plugin and draft["publisher"] == "trusted-team"
            and draft["schemaVersion"] == "1.1" and draft["backend"]["runtime"] == "oci",
            "unexpected source manifest")
    require(draft["frontend"]["remoteEntry"] == ENTRY, "manifest must declare the native entry")
    for item in draft["frontend"]["contributions"]:
        require(item["path"].startswith("/ext/trusted-team/"), "unexpected contribution namespace")
        item["path"] = item["path"].replace("/ext/trusted-team/", f"/ext/{PUBLISHER}/", 1)
    draft["publisher"] = PUBLISHER

    # Only assemble a new private copy. The assembler must never find a preexisting --out.
    work = site.root / name
    work.mkdir()
    template, staging, package = work / "draft.json", work / "stage", work / "signed.zip"
    template.write_text(json.dumps(draft))
    site.run(sys.executable, "-B", root / "scripts/assemble_plugin.py",
             "--template", template, "--out", staging, "--version", version,
             "--image-ref", image, "--frontend-dist", dist)
    site.run(site.args.opsctl, "--url", site.url, "bundle", "--dir", staging, "--out", package, "--key", key)
    require(0 < package.stat().st_size <= 2 * MIB, "signed package size")
    raw = package.read_bytes()
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        require(sorted(archive.namelist()) == sorted(["manifest.json", "payload-index.json", SIGNATURE, INDEX, ENTRY])
                and sum(file.file_size for file in archive.infolist()) <= 2 * MIB, "unexpected signed ZIP layout")
        require(re.fullmatch(b"[a-f0-9]{128}", archive.read(SIGNATURE)), "missing Ed25519 signature")
        manifest = json.loads(archive.read("manifest.json"))
        frontend = manifest["frontend"]
        index = archive.read(INDEX)
        require(archive.read(ENTRY) == data and frontend["remoteEntryDigest"] == sha(data)
                and frontend["assetIndexDigest"] == sha(index) and frontend["assetIndex"] == INDEX
                and frontend["remoteEntry"] == ENTRY and frontend["contributions"] == draft["frontend"]["contributions"]
                and manifest["version"] == version and manifest["id"] == plugin and manifest["publisher"] == PUBLISHER
                and manifest["backend"]["imageRef"] == image, "signed manifest mismatch")
        require(json.loads(index) == {"version": "1", "assets": [{"path": ENTRY, "size": len(data), "sha256": sha(data)}]},
                "signed asset index mismatch")
    expected = dict(pluginId=plugin, version=version, publisher=PUBLISHER, imageRef=image,
                    manifest=manifest, frontendIndex=json.loads(index), artifactDigest=manifest["artifactDigest"],
                    bundleDigest=sha(raw), status="STAGED", signatureState="VERIFIED")
    asset = dict(path=f"/assets/{PUBLISHER}/{plugin}/{version}/{ENTRY}", digest=sha(data), size=len(data))
    report("U5-offline-signed", plugin=plugin, version=version, jsDigest=sha(data), bytes=len(data),
           zipDigest=sha(raw), artifactDigest=manifest["artifactDigest"], imageEvidence="historical-reference-only")
    return raw, expected, asset


def prepare(site, root, *, isolated_images=None):
    require(shutil.disk_usage(site.root).free >= 512 * MIB, "insufficient temporary space")
    images = historical_images(root) if isolated_images is None else isolated_images
    require(images.keys() == PLUGINS.keys(), "expected three pinned references")
    for ref in images.values():
        require(re.fullmatch(r"(localhost|127[.]0[.]0[.]1):[0-9]+/opsweave/[a-z-]+@sha256:[a-f0-9]{64}", ref),
                "test image must be a digest on loopback")
    keys = site.root / "keys"
    require(not keys.exists(), "expected a fresh key directory")
    site.run(site.args.opsctl, "--url", site.url, "keygen", "--out-dir", keys)
    key = keys / "publisher.key"
    require(key.is_file() and not key.is_symlink() and key.stat().st_mode & 0o077 == 0, "key permissions")
    public = (keys / "publisher.pub").read_text().strip()
    fingerprint = (keys / "publisher.fingerprint").read_text().strip()
    require(re.fullmatch("[0-9a-f]{64}", public) and sha(bytes.fromhex(public)) == fingerprint, "key fingerprint")
    return public, fingerprint, [signed_package(site, root, key, name, images[name]) for name in PLUGINS]


def damaged_copy(raw, target):
    """Negative controls change exactly one member in a separate in-memory archive."""
    require(target in (SIGNATURE, ENTRY), "invalid negative control")
    buf = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(raw)) as source, zipfile.ZipFile(buf, "w") as copy:
        for name in source.namelist():
            data = source.read(name)
            if name == target:
                data = (b"0" if data[:1] != b"0" else b"1") + data[1:]
            copy.writestr(name, data)
    return buf.getvalue()


def damaged_input(raw, target):
    # Bound the private stdin payload. Never write damaged archives to disk.
    data = damaged_copy(raw, target)
    require(0 < len(data) <= 2 * MIB and data != raw, "invalid damaged package")
    return base64.b64encode(data).decode("ascii")


def upload(site, raw, expected, code=None):
    require(site.kernel.poll() is None, "Kernel stopped before upload")
    cookie, token = site.cookies["manager"]
    conn = http.client.HTTPConnection("127.0.0.1", site.port, timeout=15)
    try:
        conn.request("POST", "/api/v1/plugins/packages", body=raw,
                     headers={"Content-Type": "application/octet-stream", "Idempotency-Key": LOCAL["new_id"](),
                              "Cookie": cookie, "X-CSRF-Token": token})
        response = conn.getresponse()
        body = response.read(MIB + 1)
        require(response.status == expected and len(body) <= MIB, f"upload HTTP {response.status}, expected {expected}")
        result = json.loads(body)
        if code:
            require(result.get("code") == code, "unexpected rejection code")
        return result
    finally:
        conn.close()


def check_staged(site, packages):
    for raw, expected, _ in packages:
        path = "/api/v1/plugins/" + expected["pluginId"]
        detail = site.api("manager", path)
        require(detail["state"] == "STAGED" and detail["activeVersion"] is None
                and detail["activeRevision"] is None and detail["deployments"] == []
                and detail["manifest"] == expected["manifest"] and len(detail["packageVersions"]) == 1,
                "unexpected installation state")
        stored = site.api("manager", path + "/packages")
        fields = ("version", "status", "signatureState", "bundleDigest", "artifactDigest", "imageRef")
        require(len(stored) == 1 and stored == detail["packageVersions"] and sha(raw) == expected["bundleDigest"]
                and all(stored[0][key] == expected[key] for key in fields), "package readback mismatch")
    require(site.api("manager", "/api/v1/extensions") == [], "STAGED package exposed as active")
    require(site.sql("SELECT NOT EXISTS(SELECT FROM kernel.nodes) AND NOT EXISTS(SELECT FROM kernel.plugin_deployments)"
                     " AND NOT EXISTS(SELECT FROM kernel.activation_revisions)"
                     " AND (SELECT count(*) FROM kernel.plugin_packages)=3;") == "t", "unexpected runtime records")


def run_browser(site, payload, *, review=False):
    require(site.kernel.poll() is None, "Kernel stopped before browser probe")
    cache = "Library/Caches" if sys.platform == "darwin" else ".cache"
    browsers = os.environ.get("PLAYWRIGHT_BROWSERS_PATH", str(Path.home() / cache / "ms-playwright"))
    result = subprocess.run(["node", Path(__file__).with_suffix(".mjs").resolve()],
                            cwd=site.root, env=dict(site.env, PLAYWRIGHT_BROWSERS_PATH=browsers),
                            input=json.dumps(payload), timeout=120 if review else 60, text=True, capture_output=True)
    # Do not relay stdout, stderr, credentials, package contents or assertion messages.
    stage = re.fullmatch(r"failed (fixture|launch|ready|fetch|digest|revoked|isolation|"
                         r"review-(?:input|login|signature|asset|revoked|select|receipt|list|state|reset|logout|guard))", result.stdout.strip())
    expected = "verified"
    if review:
        expected = "revocation-verified" if payload["revoked"] else "reviewed"
    require(result.returncode == 0 and result.stdout.strip() == expected and site.kernel.poll() is None,
            "browser probe failed at " + (stage[1] if stage else "runtime"))


def browser(site, packages, trusted):
    run_browser(site, {"trusted": trusted, "origin": site.url, "assets": [asset for _, _, asset in packages]})
    report("U5-browser-assets", trusted=trusted, status=200 if trusted else 404, count=3, executed=False)


def review_packages(site, packages, receipts, *, revoked=False):
    # Site created this account on its private PG. The browser gets only its
    # temporary login via stdin, never the API session or the signing keys.
    manager = site.users["manager"]
    index = site.args.console_dist / "index.html"
    sessions = "SELECT count(*) FROM kernel.sessions;"
    require(site.sql(sessions) == "1", "expected only setup session")
    damaged = [] if revoked else [
        dict(signature=damaged_input(raw, SIGNATURE), asset=damaged_input(raw, ENTRY)) for raw, _, _ in packages
    ]
    payload = dict(origin=site.url, review=receipts, consoleHtml=sha(index.read_bytes()),
                   revoked=revoked, damaged=damaged,
                   admin={key: manager[key] for key in ("email", "password")})
    run_browser(site, payload, review=True)
    require(site.sql(sessions) == "1", "unexpected session after wizard logout")
    check_staged(site, packages)
    if revoked:
        report("U5-browser-revoked", uploadsDenied=3, status=403, versionReads=0, deployments=0, activations=0, logout=True)
        return
    report("U5-browser-damaged", invalidSignatureDenied=3, damagedAssetDenied=3, status=400, versionReads=0, recovered=3)
    report("U5-browser-review", consoleHtml=payload["consoleHtml"], uploads=3, originalPackageIds=3,
           versionReads=3, staged=3, freshKeys=3, overlapChecks=2, deployments=0, activations=0, logout=True)


def accept(site, public, fingerprint, packages):
    site.init_db()
    require(site.sql("SHOW data_directory;") == str(site.root / "pg"), "unexpected PostgreSQL data directory")
    site.start("off", bootstrap=True)
    site.login("manager")
    (site.root / "origin").write_text(site.url)
    publishers = "/api/v1/publishers"
    empty = "SELECT NOT EXISTS(SELECT FROM kernel.plugin_packages) AND NOT EXISTS(SELECT FROM kernel.plugin_installations);"
    require(site.api("manager", publishers) == [] and site.sql(empty) == "t", "nonempty fixture")
    for raw, _, _ in packages:
        upload(site, raw, 403, "FORBIDDEN")
    publisher = site.api("manager", publishers, method="POST", data=dict(publisherId=PUBLISHER, publicKeyHex=public))
    require(publisher["publisherId"] == PUBLISHER and publisher["trustState"] == "TRUSTED"
            and publisher["fingerprint"] == fingerprint, "publisher trust mismatch")
    # The wizard does the same negative controls after the initial STAGED
    # upload, exercising verification before deduplication in the Kernel.
    if not site.args.console_review:
        for raw, _, _ in packages:
            for target in (SIGNATURE, ENTRY):
                upload(site, damaged_copy(raw, target), 400, "SIGNATURE_OR_BUNDLE_INVALID")
    require(site.sql(empty) == "t", "rejected package persisted")
    receipts = []
    for raw, expected, _ in packages:
        stored = upload(site, raw, 202)
        require(all(stored[key] == value for key, value in expected.items()), "accepted package mismatch")
        if site.args.console_review:
            receipts.append(dict(expected, packageId=stored["packageId"]))
        else:
            require(upload(site, raw, 202)["packageId"] == stored["packageId"], "identical package not deduplicated")
    check_staged(site, packages)
    if site.args.console_review:
        review_packages(site, packages, receipts)
    report("U5-kernel-staged", verified=3, untrustedDenied=3, invalidSignatureDenied=3,
           damagedAssetDenied=3, deduplicated=3, active=0)
    browser(site, packages, True)
    revoked = site.api("manager", publishers + "/" + PUBLISHER, method="DELETE")
    rows = site.api("manager", publishers)
    require(revoked == {"ok": True, "publisherId": PUBLISHER} and len(rows) == 1
            and rows[0]["publisherId"] == PUBLISHER and rows[0]["trustState"] == "REVOKED"
            and rows[0]["fingerprint"] == fingerprint and rows[0]["revokedAt"], "publisher revocation")
    if site.args.console_review:
        review_packages(site, packages, receipts, revoked=True)
    else:
        for raw, _, _ in packages:
            upload(site, raw, 403, "FORBIDDEN")
        check_staged(site, packages)
    browser(site, packages, False)
    audits = site.sql("""
        SELECT event_type, result, subject_id, count(*) FROM kernel.audit_events
        WHERE event_type IN ('publisher.added','publisher.revoked','plugin.staged','plugin.rejected')
        GROUP BY event_type, result, subject_id;
    """)
    expected_audits = [f"publisher.{event}|CONFIRMED|{PUBLISHER}|1" for event in ("added", "revoked")]
    for plugin, _ in PLUGINS.values():
        expected_audits.extend([f"plugin.staged|CONFIRMED|{plugin}|1", f"plugin.rejected|REJECTED|{plugin}|4"])
    require(sorted(audits.splitlines()) == sorted(expected_audits), "unexpected publisher or package audit events")
    report("U5-revoked", uploadsDenied=3, staged=3, active=0, auditConfirmed=5, auditRejected=12)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--opsctl", type=Path, required=True)
    parser.add_argument("--kernel", type=Path, required=True)
    parser.add_argument("--console-review", action="store_true",
                        help="verify damaged, original and revoked uploads in the local Zeus wizard, stop before deployment")
    args = parser.parse_args()
    require(os.geteuid() != 0, "run without root privileges")
    for name in ("opsctl", "kernel"):
        path = getattr(args, name).resolve(strict=True)
        require(path.is_file() and os.access(path, os.X_OK), "expected local executable")
        setattr(args, name, path)
    args.console_dist = args.ops_web_dist = None
    if args.console_review:
        args.console_dist = ROOT / "apps/platform-console/dist"
        index = args.console_dist / "index.html"
        require(index.is_file() and index.resolve(strict=True) == index and 0 < index.stat().st_size <= MIB,
                "expected local Zeus console build")
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    root = Path(subprocess.check_output(["mktemp", "-d", "/tmp/ow-zeus-XXXXXXXX"], text=True).strip()).resolve()
    site = Site(args, root)
    try:
        accept(site, *prepare(site, ROOT))
    finally:
        site.close()
    report("U5-staged-accepted", packages=3, deployments=0, activated=0, cleanup=True)


if __name__ == "__main__":
    try:
        main()
    except (Exception, KeyboardInterrupt) as error:
        report("U5-failed", reason=str(error) if isinstance(error, Failure) else type(error).__name__)
        sys.exit(1)
