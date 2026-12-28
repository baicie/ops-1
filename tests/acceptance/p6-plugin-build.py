#!/usr/bin/env python3
"""P6 isolated development only. Build signed deltas and ZIPs without a daemon or network.

Inputs: local opsctl, frozen workspace dependencies, npm content cache and the P3
base receipt. Use a fresh --out under a private mktemp -d outside the worktree.
Only transfer/ may be loaded. Pin metadata.json separately and verify the actual
base layer against its descriptor before loading. No deployment or release here.
"""
import argparse
import base64
import datetime
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tarfile
import zipfile

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PrivateFormat, PublicFormat, NoEncryption

ROOT = Path(__file__).resolve().parents[2]
DESIGN = ROOT / "docs/design/ops-web-zeus"
REGISTRY = "localhost:51479"
VERSION = "0.0.1"
REPOS = {"hello-ops": "hello-ts", "data-catalog": "data-catalog", "data-integration": "data-integration"}
ENTRY = "remoteEntry.zeus-v1.js"
MEDIA = "application/vnd.oci.image."
MANIFEST = MEDIA + "manifest.v1+json"
INDEX = MEDIA + "index.v1+json"
LAYER = MEDIA + "layer.v1.tar"
CONFIG = MEDIA + "config.v1+json"
PLATFORM = {"os": "linux", "architecture": "amd64"}
CMD = ["/usr/local/bin/node", "/app/server.mjs"]


def require(valid, reason):
    if not valid:
        raise ValueError(reason)


def data(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def sha(blob):
    return "sha256:" + hashlib.sha256(blob).hexdigest()


def write(path, content):
    with path.open("xb") as f:
        f.write(content)


def check_signature(key, message, signature):
    key.verify(signature, message)
    try:
        key.verify(signature, message + b" ")
    except InvalidSignature:
        return
    raise ValueError("accepted altered message")


def sign(path, key):
    message = path.read_bytes()
    signature = key.sign(message)
    check_signature(key.public_key(), message, signature)
    write(path.with_suffix(".sig"), signature)


def descriptor(path, kind):
    content = path.read_bytes()
    return dict(mediaType=kind, digest=sha(content), size=len(content))


def cached_dependencies(cache, package, lock):
    """Only the flat, pure JS, production package set in these two lockfiles."""
    packages = lock["packages"]
    require(lock["lockfileVersion"] == 3 and packages[""] == {
        field: package[field] for field in ("name", "version", "dependencies")
    }, "backend lock mismatch")
    files = {}
    required = set(package["dependencies"])
    for folder, entry in packages.items():
        if not folder:
            continue
        require(re.fullmatch("node_modules/[a-z0-9-]+", folder) and not any(
            entry.get(flag) for flag in ("link", "dev", "hasInstallScript", "os", "cpu")
        ), "unsupported dependency")
        name = folder.split("/")[1]
        algorithm, integrity = entry["integrity"].split("-", 1)
        pin = base64.b64decode(integrity, validate=True).hex()
        require(algorithm == "sha512" and len(pin) == 128, "expected npm sha512")
        src = cache / "content-v2/sha512" / pin[:2] / pin[2:4] / pin[4:]
        require(src.stat().st_size <= 2**20, "cache entry too large")
        blob = src.read_bytes()
        require(hashlib.sha512(blob).hexdigest() == pin, "npm cache digest mismatch")
        with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as tar:
            for item in tar:
                path = PurePosixPath(item.name)
                require(item.isfile() and item.size <= 2**19 and len(files) < 1024
                        and item.name == path.as_posix() and path.is_relative_to("package")
                        and len(path.parts) > 1 and ".." not in path.parts and "\\" not in item.name
                        and not any(p.startswith(".wh.") for p in path.parts)
                        and path.suffix != ".node", "unsafe npm entry")
                dest = folder + "/" + path.relative_to("package").as_posix()
                require(dest not in files, "duplicate npm entry")
                files[dest] = tar.extractfile(item).read()
        manifest = json.loads(files[folder + "/package.json"])
        require(manifest["name"] == name and manifest["version"] == entry["version"]
                and not {"preinstall", "install", "postinstall"}.intersection(manifest.get("scripts", {})),
                "unexpected npm package")
        required.update(manifest.get("dependencies", {}))
    require(all("node_modules/" + name in packages for name in required), "incomplete lockfile")
    return files


def backend(name, cache):
    root = ROOT / "plugins" / name / ("backend-ts" if name == "hello-ops" else "backend")
    modules = ["server.mjs"]
    if name != "hello-ops":
        modules += ["identity.mjs"]
    if name == "data-catalog":
        modules += ["quality.mjs"]
    files = {n: (root / n).read_bytes() for n in modules}
    build_digest = sha(b"".join(files.values()))
    if name != "hello-ops":
        files.update({n: (root / n).read_bytes() for n in ("package.json", "package-lock.json")})
        files.update(cached_dependencies(cache, json.loads(files["package.json"]),
                                         json.loads(files["package-lock.json"])))
    return files, build_digest


def create_image(folder, template, files, build_digest, base, signer):
    folder.mkdir()
    with tarfile.open(folder / "layer.tar", "x:", format=tarfile.USTAR_FORMAT) as tar:
        for name, content in sorted(files.items()):
            item = tarfile.TarInfo("app/" + name)
            item.mode = 0o644
            item.size = len(content)
            tar.addfile(item, io.BytesIO(content))
    layer = descriptor(folder / "layer.tar", LAYER)
    env = ["PATH=/usr/local/bin:/usr/bin:/bin", "NODE_ENV=production", "PORT=8080",
           "OPSWEAVE_PLUGIN_ID=" + template["id"], "OPSWEAVE_PLUGIN_VERSION=" + VERSION,
           "OPSWEAVE_CAPABILITY_DIGEST=" + sha(data(template["provides"])),
           "OPSWEAVE_BUILD_DIGEST=" + build_digest]
    runtime = dict(User="65532:65532", WorkingDir="/app", Cmd=CMD, Env=env, ExposedPorts={"8080/tcp": {}})
    config = dict(**PLATFORM, config=runtime, rootfs=dict(type="layers", diff_ids=[base["digest"], layer["digest"]]),
                  history=[dict(created_by="OpsWeave isolated " + n) for n in ("base", "application")])
    write(folder / "config.json", data(config))
    manifest = dict(schemaVersion=2, mediaType=MANIFEST, config=descriptor(folder / "config.json", CONFIG),
                    layers=[base, layer])
    write(folder / "manifest.json", data(manifest))
    single = descriptor(folder / "manifest.json", MANIFEST)
    index = dict(schemaVersion=2, mediaType=INDEX, manifests=[dict(single, platform=PLATFORM)])
    write(folder / "index.json", data(index))
    multi = descriptor(folder / "index.json", INDEX)
    sign(folder / "manifest.json", signer)
    sign(folder / "index.json", signer)
    prefix = REGISTRY + "/opsweave/" + REPOS[folder.name] + "@"
    return dict(single, ref=prefix + single["digest"], layer=layer, cmd=CMD,
                index=dict(multi, ref=prefix + multi["digest"]))


def build_web(run, node, private, name, digest):
    source = ROOT / "plugins" / name / "web"
    web = private / "plugins" / name / "web"
    web.mkdir(parents=True)
    shutil.copyfile(source.parent / "manifest.template.json", web.parent / "manifest.template.json")
    for path in ("package.json", "tsconfig.json", "vite.config.ts"):
        shutil.copyfile(source / path, web / path)
    shutil.copytree(source / "src", web / "src")
    modules = web / "node_modules"
    modules.mkdir()
    for path in (source / "node_modules").iterdir():
        if not path.name.startswith("."):
            (modules / path.name).symlink_to(path.resolve(strict=True), target_is_directory=True)
    run(node, modules / "typescript/bin/tsc", "--noEmit", cwd=web)
    run(node, "../../check-zeus-plugin.mjs", "--write", cwd=web)
    entry = web / "dist" / ENTRY
    require(sha(entry.read_bytes()) == "sha256:" + digest, "unexpected Zeus entry " + name)
    return web


def verify_zip(path, template, ref, publisher, entry):
    asset = "frontend/" + ENTRY
    index = "frontend/asset-index.json"
    with zipfile.ZipFile(path) as bundle:
        require(sorted(bundle.namelist()) == sorted([index, asset, "manifest.json", "payload-index.json",
                                                     "signatures/publisher.sig"]), "unexpected ZIP entries")
        raw = bundle.read("manifest.json")
        spec = json.loads(raw)
        require(all(spec[field] == template[field] for field in ("id", "version", "publisher", "provides",
                "requires", "permissions", "resources")) and spec["backend"]["imageRef"] == ref,
                "manifest mismatch")
        assets = [dict(path=n, size=len(bundle.read(n)), sha256=sha(bundle.read(n))) for n in (index, asset)]
        require(bundle.read(asset) == entry
                and json.loads(bundle.read(index)) == dict(version="1", assets=assets[1:])
                and bundle.read("payload-index.json") == data(dict(version="1", files=assets))
                and spec["artifactDigest"] == sha(data(assets))
                and spec["frontend"]["assetIndexDigest"] == assets[0]["sha256"]
                and spec["frontend"]["remoteEntryDigest"] == assets[1]["sha256"], "ZIP asset mismatch")
        message = ("opsweave.plugin.v1\n" + spec["artifactDigest"] + "\n" + sha(raw) + "\n").encode()
        check_signature(publisher, message, bytes.fromhex(bundle.read("signatures/publisher.sig").decode()))


def build(args):
    os.umask(0o077)
    out = args.out.resolve()
    require(not out.is_relative_to(ROOT) and out.parent.stat().st_uid == os.getuid()
            and not out.parent.stat().st_mode & 0o077, "use a private parent outside the worktree")
    base = json.loads((DESIGN / "p3-site-acceptance.json").read_bytes())["signed"]["release"]["base"]
    receipt = json.loads(args.base_receipt.read_bytes())
    require(base == dict(mediaType=LAYER, size=receipt["bytes"], digest="sha256:" + receipt["sha256"])
            and sha(args.base_recipe.read_bytes()) == "sha256:" + receipt["scriptSha256"], "base receipt mismatch")
    c5 = json.loads((DESIGN / "p345-c5-acceptance.json").read_bytes())["artifacts"]
    require(sha((ROOT / "pnpm-lock.yaml").read_bytes()) == "sha256:" + c5["frozenLock"], "unexpected lock")
    node = shutil.which("node")
    opsctl = args.opsctl.resolve(strict=True)
    out.mkdir()
    private, transfer = out / "private", out / "transfer"
    private.mkdir()
    transfer.mkdir()
    env = dict(PATH=str(Path(node).parent) + ":/usr/bin:/bin", HOME=str(private),
               TMPDIR=str(private), LC_ALL="C", PYTHONDONTWRITEBYTECODE="1")

    def run(*command, cwd=private, stdin=None):
        result = subprocess.run(command, input=stdin, cwd=cwd, env=env, capture_output=True, timeout=60)
        if result.returncode:
            raise RuntimeError(f"{Path(command[0]).name} {command[1]} failed: {result.returncode}")

    (private / "plugins").mkdir()
    for path in ("check-zeus-plugin.mjs", "zeus-vite.mts", "zeus-tsconfig.json"):
        shutil.copyfile(ROOT / "plugins" / path, private / "plugins" / path)
    # Key material lives only in memory and the bundle tool's anonymous input pipe.
    oci, publisher = Ed25519PrivateKey.generate(), Ed25519PrivateKey.generate()
    pub = oci.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo)
    raw = publisher.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    write(transfer / "oci.pub.pem", pub)
    write(transfer / "publisher.pub", raw.hex().encode() + b"\n")
    write(transfer / "publisher.fingerprint", sha(raw).encode() + b"\n")
    images, zips, builds = {}, {}, {}
    for name in REPOS:
        web = build_web(run, node, private, name, c5["entries"][name])
        template = web.parent / "manifest.template.json"
        spec = json.loads(template.read_bytes())
        require(spec["publisher"] == "trusted-team" and spec["version"] == VERSION, "publisher or version")
        files, builds[name] = backend(name, args.npm_cache)
        for file, content in files.items():
            if "/" not in file and file.endswith(".mjs"):
                run(node, "--input-type=module", "--check", stdin=content)
        image = create_image(transfer / name, spec, files, builds[name], base, oci)
        images[name] = image
        stage = private / name
        require(not stage.exists(), "fresh staging directory required")
        run(sys.executable, "-B", ROOT / "scripts/assemble_plugin.py", "--template", template,
            "--out", stage, "--version", VERSION, "--image-ref", image["ref"], "--frontend-dist", web / "dist")
        zips[name] = f"{name}-{VERSION}.plugin.zip"
        bundle = transfer / zips[name]
        run(opsctl, "bundle", "--dir", stage, "--out", bundle, "--key", "/dev/stdin",
            stdin=publisher.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption()).hex().encode())
        verify_zip(bundle, spec, image["ref"], publisher.public_key(), (web / "dist" / ENTRY).read_bytes())
        print(name, "verified", image["ref"], flush=True)
    release = dict(scope="isolated-development-only", productionAuthorized=False, registry=REGISTRY,
                   createdAt=datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
                   base=base, images=images, publisher="trusted-team", publisherFingerprint=sha(raw),
                   pluginZips=zips, ociPublicKeyDigest=sha(pub), signatureAlgorithm="Ed25519",
                   buildDigests=builds, files={p.relative_to(transfer).as_posix(): sha(p.read_bytes())
                                              for p in sorted(transfer.rglob("*")) if p.is_file()})
    write(transfer / "release.json", data(release))
    sign(transfer / "release.json", oci)
    metadata = dict(scope=release["scope"], publicKeyPin=sha(pub), releasePin=sha(data(release)),
                    base=base["digest"], refs={k: v["ref"] for k, v in images.items()},
                    zipPins={k: release["files"][v] for k, v in zips.items()},
                    publisherFingerprint=sha(raw), verified=True, alteredRejected=True)
    write(out / "metadata.json", data(metadata))
    print("release", metadata["releasePin"], "base still requires byte verification before loading")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for opt in ("base-receipt", "base-recipe", "opsctl", "out"):
        parser.add_argument("--" + opt, type=Path, required=True)
    parser.add_argument("--npm-cache", type=Path, default=Path.home() / ".npm/_cacache")
    build(parser.parse_args())
