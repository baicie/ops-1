#!/usr/bin/env bash
# Only publish pushes. Builds require a preloaded or approved base image.
# Prepare and bundle run offline, without Docker.
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/.." && pwd -P)
source_dir="$root/plugins/http-probe/backend"
manifest="$root/plugins/http-probe/manifest.template.json"
mode=${1:-build}
registry="${OPSWEAVE_REGISTRY:?set the approved build registry (no scheme)}"
prefix="${OPSWEAVE_MANIFEST_PREFIX:-$registry}"
version="${OPSWEAVE_HTTP_PROBE_VERSION:-0.0.1}"
platform="${OPSWEAVE_IMAGE_PLATFORM:-linux/amd64}"
opsctl="${OPSWEAVE_OPSCTL:-$root/target/debug/opsctl}"
image="$registry/opsweave/http-probe:$version"

refuse() { printf 'http-probe: %s\n' "$1" >&2; exit 2; }
is_digest() { [[ "$1" =~ ^sha256:[0-9a-f]{64}$ && ! "$1" =~ ^sha256:0+$ ]]; }

case "$mode" in
  prepare|build|publish|bundle) ;;
  *) refuse "expected prepare, build, publish or bundle" ;;
esac
for target in "$prefix" "$registry"; do
  [[ "$target" =~ ^[a-z0-9][a-z0-9.-]*(:[0-9]{1,5})?(/[a-z0-9][a-z0-9._-]*)*$ ]] ||
    refuse 'invalid registry or manifest prefix'
  # Docker interprets an unqualified first component as a public namespace.
  authority=${target%%/*}
  [[ "$authority" == localhost || "$authority" == *.* || "$authority" == *:* ]] ||
    refuse 'explicit registry hostname or host:port required'
done
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ && ${#version} -le 64 ]] ||
  refuse 'invalid plugin version'
[[ "$platform" = linux/amd64 || "$platform" = linux/arm64 ]] || refuse 'unsupported platform'
if [[ "$mode" = bundle || "$mode" = publish ]]; then
  key="${OPSWEAVE_PUBLISHER_KEY:?set a private publisher key file outside the build context}"
  [[ -f "$key" && -r "$key" && -x "$opsctl" ]] || refuse 'publisher key or opsctl unavailable'
fi
if [[ "$mode" = bundle ]]; then
  digest="${OPSWEAVE_HTTP_PROBE_IMAGE_DIGEST:?supply a verified sha256 digest}"
  is_digest "$digest" || refuse 'invalid image digest'
fi

out="${OPSWEAVE_HTTP_PROBE_OUT:-}"
if [[ -z "$out" ]]; then
  out=$(mktemp -d "${TMPDIR:-/tmp}/ow-probe.XXXXXXXX")
fi
[[ -d "$out" ]] || refuse 'output must be an existing private directory'
out=$(cd "$out" && pwd -P)
[[ "$out" != / && "$out/" != "$root/"* ]] || refuse 'output must be outside the repository'
work=$(mktemp -d "$out/work.XXXXXXXX")
bundle="$out/http-probe-$version.plugin.zip"
[[ ! -e "$bundle" && ! -L "$bundle" ]] || refuse 'refusing to replace an existing bundle'

if [[ "$mode" != bundle ]]; then
  default_base=$(sed -n 's/^ARG BASE_IMAGE=//p' "$source_dir/Dockerfile")
  base="${OPSWEAVE_HTTP_PROBE_BASE_IMAGE:-$default_base}"
  [[ "$base" =~ ^[a-z0-9][a-z0-9._:/-]*@sha256:[0-9a-f]{64}$ ]] && is_digest "${base##*@}" ||
    refuse 'base image must be pinned by digest'
  # Build a fresh allowlisted context. No test, private key or repository path
  # is sent to the builder. A dedicated public CA is optional for isolated TLS.
  mkdir "$work/context"
  cp "$source_dir"/{Dockerfile,package.json,package-lock.json,identity.mjs,probe.mjs,server.mjs} "$work/context/"
  node --input-type=module - "$work/context" "$manifest" "$base" "$platform" "$version" <<'JS' > "$work/digests"
import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [directory, manifestPath, base, platform, version] = process.argv.slice(2);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const certPath = process.env.OPSWEAVE_HTTP_PROBE_CA_FILE;
let pem = '';
if (certPath) {
  const raw = readFileSync(certPath, 'utf8');
  if (!/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END CERTIFICATE-----\s*$/.test(raw)) {
    throw new Error('expected exactly one public CA certificate');
  }
  const cert = new X509Certificate(raw);
  if (!cert.ca) throw new Error('expected a CA certificate');
  pem = cert.toString();
}
writeFileSync(join(directory, 'probe-ca.pem'), pem);
const manifest = JSON.parse(readFileSync(manifestPath));
const capability = 'sha256:' + sha(JSON.stringify(manifest.provides));
const inputs = readdirSync(directory).sort().map(name => [name, sha(readFileSync(join(directory, name)))]);
const build = 'sha256:' + sha(JSON.stringify([base, platform, version, capability, inputs]));
console.log(capability, build, pem ? sha(pem) : 'none');
JS
  read -r capability build ca_digest < "$work/digests"
  # The non-root runtime needs read access even when the builder has umask 077.
  chmod 0644 "$work/context/"*
  printf 'context=%s\ncapabilityDigest=%s\nbuildDigest=%s\n' "$work/context" "$capability" "$build"
  if [[ "$mode" = prepare ]]; then exit 0; fi
  docker buildx build --load --network=none --platform "$platform" \
    --build-arg BASE_IMAGE="$base" --build-arg PLUGIN_VERSION="$version" \
    --build-arg CAPABILITY_DIGEST="$capability" --build-arg BUILD_DIGEST="$build" \
    --build-arg PROBE_CA_SHA256="$ca_digest" -t "$image" "$work/context"
  actual=$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Config.User}}' "$image")
  [[ "$actual" = "$platform 65532:65532" ]] || refuse 'unexpected architecture or runtime uid'
  if [[ "$mode" = build ]]; then exit 0; fi
  docker push "$image" > "$work/push.log"
  digest=$(awk '/digest: sha256:/ {print $(NF-2)}' "$work/push.log")
  is_digest "$digest" || refuse 'push did not return a unique digest'
  docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$image" |
    grep -Fx "$registry/opsweave/http-probe@$digest" > /dev/null ||
    refuse 'pushed digest does not match the image'
fi

python3 "$root/scripts/assemble_plugin.py" --template "$manifest" --version "$version" \
  --out "$work/staging" --image-ref "$prefix/opsweave/http-probe@$digest"
# opsctl verifies its own publisher signature before writing the ZIP.
"$opsctl" bundle --dir "$work/staging" --out "$bundle" --key "$key"
printf 'imageDigest=%s\n' "$digest"
