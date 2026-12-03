#!/usr/bin/env bash
# Build the signed data-plugin bundles an INSTALLED platform will serve.
#
# `scripts/build-data-plugins.sh` pushes real images into the platform's own
# registry and signs the bundles with a key. The installed platform image
# already carries `opsctl`, so the signing command runs in that image instead
# of requiring a Rust toolchain on the acceptance runner - the same binary the
# product ships, not a second build of it.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

: "${OPSWEAVE_REGISTRY_PORT:?set OPSWEAVE_REGISTRY_PORT}"
: "${OPSWEAVE_IMAGE:?set OPSWEAVE_IMAGE - the platform image under test}"

OUT_DIR="${OPSWEAVE_BUNDLE_OUT:-/tmp/p001b2/bundles}"
REGISTRY="127.0.0.1:${OPSWEAVE_REGISTRY_PORT}"
VERSIONS="${OPSWEAVE_BUNDLE_VERSIONS:-0.0.3 0.0.4}"

mkdir -p "$OUT_DIR" target/debug keys

# One wrapper, used by the build script's `./target/debug/opsctl bundle` call.
cat > target/debug/opsctl <<'WRAPPER'
#!/usr/bin/env bash
set -euo pipefail
exec docker run --rm \
  --user "$(id -u):$(id -g)" \
  -e HOME=/tmp \
  -v "$PWD:/work" -v /tmp:/tmp \
  -w /work \
  "${OPSWEAVE_IMAGE:?}" /usr/local/bin/opsctl "$@"
WRAPPER
chmod +x target/debug/opsctl

if [ ! -f keys/publisher.key ]; then
  ./target/debug/opsctl keygen --out-dir keys >/dev/null
fi

for version in $VERSIONS; do
  echo "== data plugins $version -> $REGISTRY"
  OPSWEAVE_REGISTRY="$REGISTRY" OPSWEAVE_DATA_VERSION="$version" \
    scripts/build-data-plugins.sh
  mkdir -p "$OUT_DIR/$version"
  cp "dist/plugins/data-catalog-$version.plugin.zip" \
     "dist/plugins/data-integration-$version.plugin.zip" \
     "$OUT_DIR/$version/"
  # The acceptance scripts name a bundle by plugin@version. Keep the flat
  # copies too, so the layout is one convention rather than two.
  cp "dist/plugins/data-catalog-$version.plugin.zip" \
     "dist/plugins/data-integration-$version.plugin.zip" \
     "$OUT_DIR/"
  ls -lh "$OUT_DIR/$version/"
done

printf '\nbuilt bundles:\n'
find "$OUT_DIR" -name '*.plugin.zip' -type f -printf '  %p (%s bytes)\n' | sort
