"""Offline P6 test. Pass --set with the fresh output of p6-plugin-build.py.

Read pins outside transfer/, verify artifacts and run destructive cases on in-memory
copies only. Emits a JSON public receipt to stdout. Does not test a Docker engine.
"""
import argparse
import base64
import io
import json
from pathlib import Path
import runpy
import tarfile
import zipfile

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import load_pem_public_key

BUILDER = Path(__file__).with_name("p6-plugin-build.py")
build = runpy.run_path(str(BUILDER))
sha, data, require = (build[n] for n in ("sha", "data", "require"))


def test(directory, cache):
    pins = json.loads((directory / "metadata.json").read_bytes())
    root = directory / "transfer"
    public = (root / "oci.pub.pem").read_bytes()
    raw = (root / "release.json").read_bytes()
    require(sha(public) == pins["publicKeyPin"] and sha(raw) == pins["releasePin"], "release pins")
    oci = load_pem_public_key(public)
    pub = bytes.fromhex((root / "publisher.pub").read_text())
    publisher = Ed25519PublicKey.from_public_bytes(pub)
    require(oci != publisher and isinstance(oci, Ed25519PublicKey), "independent signing keys")
    signatures, manifests, indices, bundles, configs, tests = {}, {}, {}, {}, {}, {}

    def rejects(label, operation, expected):
        try:
            operation()
        except expected:
            tests[label] = "rejected"
            return
        raise AssertionError(label + " accepted")

    def verify(name, label):
        blob = (root / (name + ".json")).read_bytes()
        signature = (root / (name + ".sig")).read_bytes()
        oci.verify(signature, blob)
        rejects(label + "/altered", lambda: oci.verify(signature, blob + b" "), InvalidSignature)
        rejects(label + "/wrong-signer", lambda: publisher.verify(signature, blob), InvalidSignature)
        signatures[label] = base64.b64encode(signature).decode()
        parsed = json.loads(blob)
        require(data(parsed) == blob, "noncanonical JSON")
        return parsed

    release = verify("release", "release")
    require(release["scope"] == "isolated-development-only" and release["productionAuthorized"] is False
            and release["registry"] == build["REGISTRY"] and release["publisher"] == "trusted-team"
            and release["signatureAlgorithm"] == "Ed25519" and release["ociPublicKeyDigest"] == sha(public)
            and release["publisherFingerprint"] == sha(pub) == pins["publisherFingerprint"]
            == (root / "publisher.fingerprint").read_text().strip(), "release policy")
    require(release["base"] == json.loads((build["DESIGN"] / "p3-site-acceptance.json").read_bytes())
            ["signed"]["release"]["base"] and pins["base"] == release["base"]["digest"], "base pin")
    files = {}
    for path in root.rglob("*"):
        require(not path.is_symlink(), "unexpected link")
        if path.is_file() and path.name not in ("release.json", "release.sig"):
            files[path.relative_to(root).as_posix()] = sha(path.read_bytes())
    require(files == release["files"] and len(files) == 24, "transfer digest failed")
    require(set(release["images"]) == set(build["REPOS"]) == set(pins["refs"]), "plugin set")
    c5 = json.loads((build["DESIGN"] / "p345-c5-acceptance.json").read_bytes())["artifacts"]
    for name, repo in build["REPOS"].items():
        folder = root / name
        image = release["images"][name]
        ref = build["REGISTRY"] + "/opsweave/" + repo + "@"
        single = build["descriptor"](folder / "manifest.json", build["MANIFEST"])
        index = build["descriptor"](folder / "index.json", build["INDEX"])
        layer = build["descriptor"](folder / "layer.tar", build["LAYER"])
        config = build["descriptor"](folder / "config.json", build["CONFIG"])
        require(image == dict(single, ref=ref + single["digest"], layer=layer, cmd=build["CMD"],
                              index=dict(index, ref=ref + index["digest"]))
                and pins["refs"][name] == image["ref"], "image binding")
        manifests[name] = verify(name + "/manifest", name)
        indices[name] = verify(name + "/index", name + "/index")
        require(manifests[name] == dict(schemaVersion=2, mediaType=single["mediaType"], config=config,
                                        layers=[release["base"], layer]), "manifest content")
        require(indices[name] == dict(schemaVersion=2, mediaType=index["mediaType"],
                                      manifests=[dict(single, platform=build["PLATFORM"])]), "index target")
        source, digest = build["backend"](name, cache)
        require(release["buildDigests"][name] == digest, "source pin")
        with tarfile.open(folder / "layer.tar", "r:") as tar:
            require(tar.getnames() == ["app/" + key for key in sorted(source)], "layer inventory")
            for item in tar:
                require(item.isfile() and item.mode == 0o644 and item.uid == item.gid == item.mtime == 0
                        and tar.extractfile(item).read() == source[item.name[4:]], "layer bytes")
        template = json.loads((build["ROOT"] / "plugins" / name / "manifest.template.json").read_bytes())
        cfg = json.loads((folder / "config.json").read_bytes())
        configs[name] = cfg
        runtime = cfg["config"]
        require(cfg["rootfs"]["diff_ids"] == [pins["base"], layer["digest"]]
                and cfg["os"] == "linux" and cfg["architecture"] == "amd64"
                and runtime == dict(User="65532:65532", WorkingDir="/app", Cmd=build["CMD"],
                                    ExposedPorts={"8080/tcp": {}}, Env=[
                    "PATH=/usr/local/bin:/usr/bin:/bin", "NODE_ENV=production", "PORT=8080",
                    "OPSWEAVE_PLUGIN_ID=" + template["id"], "OPSWEAVE_PLUGIN_VERSION=" + template["version"],
                    "OPSWEAVE_CAPABILITY_DIGEST=" + sha(data(template["provides"])),
                    "OPSWEAVE_BUILD_DIGEST=" + digest]), "runtime identity")
        archive = release["pluginZips"][name]
        require(archive == name + "-0.0.1.plugin.zip" and files[archive] == pins["zipPins"][name], "ZIP pin")
        with zipfile.ZipFile(root / archive) as z:
            entries = {n: z.read(n) for n in z.namelist()}
        entry = template["frontend"]["remoteEntry"]
        require(sha(entries[entry]) == "sha256:" + c5["entries"][name], "Zeus C5 entry")

        def check(bundle, expected=image["ref"]):
            build["verify_zip"](bundle, template, expected, publisher, entries[entry])

        check(root / archive)
        rejects(name + "/wrong-repository", lambda: check(root / archive, ref[:-1] + "-other@" + single["digest"]),
                ValueError)
        for modified in ("manifest.json", "frontend/asset-index.json", entry, "signatures/publisher.sig"):
            copy = io.BytesIO()
            change = b"00" if modified.endswith(".sig") else b" "
            with zipfile.ZipFile(copy, "w") as z:
                for key, contents in entries.items():
                    z.writestr(key, contents + change if key == modified else contents)
            rejects(name + "/altered/" + modified, lambda: check(copy), (ValueError, InvalidSignature))
        spec = json.loads(entries["manifest.json"])
        template["backend"]["imageRef"] = image["ref"]
        template["artifactDigest"] = spec["artifactDigest"]
        for field in ("assetIndexDigest", "remoteEntryDigest"):
            template["frontend"][field] = spec["frontend"][field]
        require(data(template) == entries["manifest.json"], "template changed")
        bundles[name] = dict(manifest=spec, signature=entries["signatures/publisher.sig"].decode(),
                             payloadIndex=json.loads(entries["payload-index.json"]),
                             assetIndex=entries["frontend/asset-index.json"].decode())
    return dict(scope="offline-signature-verification", releasePin=pins["releasePin"],
                signed=dict(publicKey=public.decode(), publicPublisherKey=pub.hex(), release=release,
                            manifests=manifests, indices=indices, signatures=signatures, configs=configs),
                bundles=bundles, tests=tests, builder=sha(BUILDER.read_bytes()),
                notRun=["base-layer-regeneration", "docker-load", "native-signature-check", "node-scheduling"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--set", required=True, type=Path)
    parser.add_argument("--npm-cache", type=Path, default=Path.home() / ".npm/_cacache")
    options = parser.parse_args()
    print(json.dumps(test(options.set, options.npm_cache), sort_keys=True, indent=2))
