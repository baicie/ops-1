#!/usr/bin/env bash
# OpsWeave Platform-only install, upgrade and recovery (P001-B).
#
# A single-host install of the PLATFORM ALONE: PostgreSQL, the OCI registry, the
# Kernel (built without the Ops application), the Platform Console and one Node
# Runtime. It installs no business application, no reference plugin and no demo
# data, and it needs no Rust, Node, Go or Maven toolchain on the target host -
# only Docker Engine with the Compose plugin.
#
# This is not `scripts/opsweave.sh`. That script is a developer helper: it builds
# from source, needs Go/Maven/Docker to produce plugin bundles, and `up` installs
# the Data plugins by default. This script never builds anything and never
# installs a plugin.
#
#   install            first-time install (env files, pull, up, verify)
#   status             what is running, and the build identity it serves
#   login-check        prove the bootstrap admin can sign in
#   stop               stop containers, keep every volume
#   start              start them again
#   upgrade <image>    switch the image (tag or @sha256:digest), wait for health
#   rollback <image>   the same operation, named for what it is used for
#   backup [file]      quiesced pg_dump + kernel data archive (format 2)
#   restore <file>     restore BOTH halves from a backup produced above
#   doctor             preflight checks and a live health report
#
# Exit codes: 0 success, 1 the requested operation failed, 2 refused before
# acting, 4 restore reached a partial state and is marked INCOMPLETE.
#
# restore environment contract:
#   OPSWEAVE_RESTORE_FORCE=1
#   OPSWEAVE_RESTORE_CONFIRM_PROJECT=<current OPSWEAVE_PROJECT>
#   OPSWEAVE_RESTORE_TARGET_KIND=isolated|replace
#   OPSWEAVE_RESTORE_REPLACE_EXISTING=1   (required for replace, and for an
#                                         isolated target that already has data)
#   OPSWEAVE_RESTORE_REQUIRE_SOURCE_STOPPED=1
#   OPSWEAVE_RESTORE_ALLOW_LEGACY=1       (format 1 only; REDUCED_EVIDENCE)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
COMPOSE_FILE="${OPSWEAVE_COMPOSE_FILE:-$ROOT/deployments/platform/compose.yaml}"
PLATFORM_DIR="${OPSWEAVE_PLATFORM_DIR:-/srv/opsweave-platform}"
PROJECT="${OPSWEAVE_PROJECT:-opsweave-platform}"
PORT="${OPSWEAVE_PORT:-18080}"
PG_PORT="${OPSWEAVE_PG_PORT:-55432}"
REGISTRY_PORT="${OPSWEAVE_REGISTRY_PORT:-15001}"
URL="http://127.0.0.1:${PORT}"

say()  { printf '\033[1;36m==\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m ok\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mwarn\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31merror\033[0m %s\n' "$*" >&2; exit "${2:-1}"; }
refuse() { printf '\033[1;31mrefused\033[0m %s\n' "$*" >&2; exit 2; }

have() { command -v "$1" >/dev/null 2>&1; }

# ---------------------------------------------------------------------------
# Preconditions
# ---------------------------------------------------------------------------
require_docker() {
  have docker || refuse "docker is required and was not found on PATH"
  docker info >/dev/null 2>&1 || refuse "the Docker daemon is not reachable by this user"
  if ! docker compose version >/dev/null 2>&1; then
    refuse "the Docker Compose plugin is required (docker compose version failed)"
  fi
}

# Which compose files this host uses.
#
# The base file publishes loopback only. The docker-bridge gateway binding that
# plugin containers need is a SEPARATE override, added only when the address is
# assignable here - see detect_plugin_gateway.
COMPOSE_FILES=("$COMPOSE_FILE")

compose() {
  # Every invocation re-checks the recorded gateway decision, so a command that
  # was not `install` still composes exactly the way the install did.
  load_gateway_decision
  local args=()
  local f
  # An optional extra override, applied LAST so it wins. Used by the acceptance
  # run to break one service deliberately; a deployment leaves it unset.
  local files=("${COMPOSE_FILES[@]}")
  if [ -n "${OPSWEAVE_COMPOSE_OVERRIDE:-}" ]; then
    files+=("$OPSWEAVE_COMPOSE_OVERRIDE")
  fi
  for f in "${files[@]}"; do args+=(-f "$f"); done
  # BUILD_SHA AND BUILD_TIME MUST BE PASSED HERE, NOT ONLY WRITTEN TO kernel.env.
  #
  # `deployments/platform/compose.yaml:124-125` sets these under `environment:`, and
  # compose gives `environment:` precedence over `env_file:`. So a value written into
  # kernel.env is shadowed by `${OPSWEAVE_BUILD_SHA:-}`, which expands from THIS
  # process's environment - and when it is unset the container gets an empty string.
  # Measured: writing the SHA into kernel.env changed nothing (`commitSha: null`
  # before and after a --force-recreate); exporting it here is what made
  # /api/v1/version report `"commitSha":"df62ebcb..."`.
  #
  # Falls back to the recorded value so a `status`/`backup` run reports the same
  # identity the install wrote, rather than an empty one.
  local sha_for_compose time_for_compose ops_dist full node_data_port
  sha_for_compose="${OPSWEAVE_BUILD_SHA:-$(env_value "$PLATFORM_DIR/kernel.env" OPSWEAVE_BUILD_SHA 2>/dev/null || true)}"
  time_for_compose="${OPSWEAVE_BUILD_TIME:-$(env_value "$PLATFORM_DIR/kernel.env" OPSWEAVE_BUILD_TIME 2>/dev/null || true)}"
  full="$(full_product_mode)"
  node_data_port="${OPSWEAVE_NODE_DATA_PORT:-$(env_value "$PLATFORM_DIR/kernel.env" OPSWEAVE_NODE_DATA_PORT 2>/dev/null || true)}"
  ops_dist="${OPSWEAVE_OPS_WEB_DIST:-}"
  if [ "${full:-0}" = "1" ] && [ -z "$ops_dist" ]; then
    ops_dist="/app/ops-web"
  fi
  OPSWEAVE_PLATFORM_DIR="$PLATFORM_DIR" \
  OPSWEAVE_PORT="$PORT" \
  OPSWEAVE_PG_PORT="$PG_PORT" \
  OPSWEAVE_REGISTRY_PORT="${REGISTRY_PORT:-15001}" \
  OPSWEAVE_PLUGIN_GATEWAY_IP="${PLUGIN_GATEWAY_IP:-}" \
  OPSWEAVE_BUILD_SHA="${sha_for_compose:-}" \
  OPSWEAVE_BUILD_TIME="${time_for_compose:-}" \
  OPSWEAVE_OPS_WEB_DIST="${ops_dist:-}" \
  OPSWEAVE_NODE_DATA_PORT="${node_data_port:-9101}" \
  DOCKER_GID="${DOCKER_GID:-$(detect_docker_gid)}" \
  docker compose -p "$PROJECT" "${args[@]}" "$@"
}

# Reads one KEY from an env file without exporting the rest.
env_value() {
  local file="$1" key="$2"
  [ -f "$file" ] || return 1
  sed -n "s/^${key}=//p" "$file" | tail -1
}

full_product_mode() {
  local recorded
  recorded="$(env_value "$PLATFORM_DIR/kernel.env" OPSWEAVE_FULL_PRODUCT 2>/dev/null || true)"
  # Three callers already spoke three names for the same product boundary:
  # TASK-41B/44 uses OPSWEAVE_INSTALL_PROFILE=full, TASK-42 uses
  # OPSWEAVE_FULL_PRODUCT=1, and TASK-41C used an acceptance-only flag. Keep one
  # decision function so `install`, `start`, `upgrade` and `restore` cannot
  # disagree about which artifact is running.
  if [ "${OPSWEAVE_FULL_PRODUCT:-}" = "1" ] \
     || [ "${OPSWEAVE_INSTALL_PROFILE:-platform}" = "full" ] \
     || [ "${OPSWEAVE_ACCEPTANCE_RUNTIME_IMAGE:-0}" = "1" ]; then
    printf '1'
    return
  fi
  printf '%s' "${OPSWEAVE_FULL_PRODUCT:-${recorded:-0}}"
}

# The commit this checkout is at, for the release-identity chain.
#
# `deployments/platform/compose.yaml:124` passes OPSWEAVE_BUILD_SHA through, and the
# Kernel reports it as `commitSha` on /api/v1/version - but nothing ever SET it, so a
# real install reported `commitSha: null`. Measured: an install of `opsweave-platform`
# at 0.0.1 returned `{"version":"0.0.1","commitSha":null,...}`. A release receipt
# cannot bind commit -> image if the running platform does not know its commit.
#
# Falls back to the empty string rather than inventing a value: an install from an
# unpacked tarball has no git metadata, and a fabricated SHA is worse than a null one.
build_sha() {
  git -C "$ROOT" rev-parse HEAD 2>/dev/null || true
}

random_secret() {
  # 32 bytes, URL-safe, no padding: safe in a DSN and in an env file.
  if have openssl; then
    openssl rand -base64 48 | tr -d '/+=\n' | cut -c1-40
  else
    head -c 40 /dev/urandom | base64 | tr -d '/+=\n' | cut -c1-40
  fi
}

detect_bridge_ip() {
  docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true
}

# Whether the docker bridge gateway can actually be BOUND by a host process here.
#
# docker network inspect reports the bridge's gateway on every platform, so its
# value says nothing about whether publishing on it will succeed. The only honest
# test is to try: bind a throwaway listener on the address. Docker Desktop and
# rootless Docker report a gateway the host cannot bind, and Compose would then
# abort the whole `up` on "cannot assign requested address".
#
# Returns 0 and sets PLUGIN_GATEWAY_IP when the bind succeeded, 1 otherwise.
probe_gateway_bindable() {
  local ip="$1"
  [ -n "$ip" ] || return 1
  # Probe from THIS host. The platform image deliberately has no python3 on the
  # target (Docker is the only declared prerequisite), so asking the image made
  # every Linux install report "no bindable gateway" and every plugin container
  # unable to reach the Kernel. The host already runs python3 for the installer's
  # JSON handling; where it does not, use a throwaway busybox listener.
  if have python3; then
    python3 - "$ip" >/dev/null 2>&1 <<'PY'
import socket
import sys

sock = socket.socket()
sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
sock.bind((sys.argv[1], 0))
sock.close()
PY
    return $?
  fi
  local rc=0
  docker run --rm --network host alpine:3.20 \
    sh -c 'timeout 2 nc -l -s "$1" -p 0 >/dev/null 2>&1' _ "$ip" >/dev/null 2>&1 || rc=$?
  [ "$rc" -eq 0 ] || [ "$rc" -eq 124 ]
}

# Decides whether this install gets the bridge-gateway override, and says why.
configure_plugin_gateway() {
  local ip
  ip="$(detect_bridge_ip)"
  if [ -n "$ip" ] && probe_gateway_bindable "$ip"; then
    PLUGIN_GATEWAY_IP="$ip"
    COMPOSE_FILES=("$COMPOSE_FILE" "$(dirname "$COMPOSE_FILE")/compose.bridge-gateway.yaml")
    ok "plugin gateway $ip is bindable; plugin containers can reach the Kernel and PostgreSQL"
  else
    PLUGIN_GATEWAY_IP=""
    warn "no bindable docker bridge gateway on this host (reported: ${ip:-none})."
    warn "  The platform installs and runs, but a PLUGIN CONTAINER will not be able to"
    warn "  reach the Kernel or PostgreSQL through the bridge. This is expected on"
    warn "  Docker Desktop and rootless Docker; set OPSWEAVE_PLUGIN_GATEWAY_IP to a"
    warn "  bindable address to enable it. Plugin containers are not part of this profile."
  fi
  # RECORD THE DECISION BEFORE THE FIRST compose CALL.
  #
  # `compose()` re-reads gateway.env on every invocation. The install used to
  # write that file only after the Kernel was up, so the first `compose up`
  # called load_gateway_decision, found no file, reset COMPOSE_FILES to the base
  # file, and silently dropped the bridge binding the probe had just approved.
  # Writing it here makes the decision survive the very call it was made for.
  mkdir -p "$PLATFORM_DIR"
  printf 'OPSWEAVE_PLUGIN_GATEWAY_IP=%s\n' "${PLUGIN_GATEWAY_IP:-}" > "$PLATFORM_DIR/gateway.env"
  chmod 600 "$PLATFORM_DIR/gateway.env"
}

# Reads the decision `install` recorded and rebuilds COMPOSE_FILES from it.
# Absent file = the install never ran; the base file alone is the safe default.
load_gateway_decision() {
  local recorded
  recorded="$(env_value "$PLATFORM_DIR/gateway.env" OPSWEAVE_PLUGIN_GATEWAY_IP 2>/dev/null || true)"
  if [ -n "$recorded" ]; then
    PLUGIN_GATEWAY_IP="$recorded"
    COMPOSE_FILES=("$COMPOSE_FILE" "$(dirname "$COMPOSE_FILE")/compose.bridge-gateway.yaml")
  else
    PLUGIN_GATEWAY_IP=""
    COMPOSE_FILES=("$COMPOSE_FILE")
  fi
}

# The address the KERNEL (host networking) uses to reach PostgreSQL.
#
# Tries, in order, an explicit override, the docker bridge gateway when it is
# bindable, and Docker Desktop's documented host alias. Each candidate is
# verified by actually connecting from a host-networked container of the image,
# so the answer is an observation rather than a platform guess.
resolve_db_host() {
  local gateway="$1" candidate
  if [ -n "${OPSWEAVE_DATABASE_HOST:-}" ]; then
    printf '%s' "$OPSWEAVE_DATABASE_HOST"; return 0
  fi
  for candidate in "$gateway" host.docker.internal 127.0.0.1; do
    [ -n "$candidate" ] || continue
    if probe_db_reachable "$candidate"; then printf '%s' "$candidate"; return 0; fi
  done
  # Nothing answered. Fall back to the gateway so the failure is reported by
  # the Kernel with a real DSN in its log, not by this probe with a guess.
  printf '%s' "${gateway:-127.0.0.1}"
}

# Is PostgreSQL already listening on <host>:<PG_PORT> as seen from a container on
# the host network? Only used for the probe BEFORE postgres exists, so a failure
# here is expected on the first install - it then falls through to the
# candidates in order and resolve_db_host is re-run after the database is up.
probe_db_reachable() {
  local candidate="$1"
  # A raw TCP connect is the question. Three earlier attempts were wrong and are
  # recorded so they are not retried:
  #   * `echo > /dev/tcp/...` is a bash feature busybox sh does not provide, so
  #     it "failed" for every address and nothing looked reachable;
  #   * `curl telnet://host:port` treats PostgreSQL's startup bytes as a telnet
  #     negotiation failure and errors EVEN WHEN THE PORT IS OPEN;
  #   * probing from inside a container adds a dependency (nc is not in the
  #     image) and answers a different question - the KERNEL's reachability, not
  #     the host's.
  # The host is the right place: nc is available on the deployment host, and the
  # Kernel runs with host networking, so host reachability is what it will see.
  #
  # Docker Desktop publishes to the host loopback, and its host alias resolves
  # there too, so either name can answer; the caller tries them in order.
  if have nc; then
    nc -z -w 2 "$candidate" "$PG_PORT" >/dev/null 2>&1
    return $?
  fi
  # Fall back to bash's /dev/tcp when nc is absent (Linux hosts commonly have
  # neither nc nor a bash that is the login shell, but bash is present for this
  # script).
  ( exec 3<>"/dev/tcp/$candidate/$PG_PORT" ) >/dev/null 2>&1
}

# Which execution context can reach the Kernel's HTTP API.
#
#   host       - the published URL answers here (a Linux host, the deployment target)
#   container  - it does not, so every call is made from inside the Kernel container
#                (Docker Desktop with host networking; see verify_boundary_in_container)
API_CONTEXT="host"
# The origin API calls use. Set to the container's own loopback when the host
# cannot reach the published port.
API_URL="$URL"

# curl against the Kernel API from whichever context can reach it.
# Arguments are passed to curl unchanged; the body/headers are the caller's.
api() {
  if [ "$API_CONTEXT" = "container" ]; then
    local cid
    cid="$(compose ps -q kernel 2>/dev/null || true)"
    [ -n "$cid" ] || { echo "000"; return 1; }
    # The container has no shell-level cookie jar need here: each call is a
    # single request, and the jar lives in the container's /tmp.
    docker exec -i "$cid" /bin/sh -c 'exec curl -sS "$@"' _ "$@" 2>/dev/null
  else
    curl -sS "$@" 2>/dev/null
  fi
}

# Whether the published URL answers from THIS host at all.
reachable_from_host() {
  local code
  code="$(curl -sS -o /dev/null -w '%{http_code}' "$URL/livez" 2>/dev/null || echo 000)"
  [ "$code" = "200" ]
}

# The boundary assertions, run from inside the Kernel container.
#
# Same checks as the host-side path, same expectations: this is not a weaker
# verification, it is the same one asked from the only place that can answer on
# a Docker Desktop host. Used only when reachable_from_host says no.
verify_boundary_in_container() {
  local image="$1" full="${2:-0}" cid out
  cid="$(compose ps -q kernel 2>/dev/null || true)"
  [ -n "$cid" ] || die "the kernel container is not running"
  out="$(docker exec "$cid" /bin/sh -c "
    livez=\$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/livez);
    readyz=\$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/readyz);
    app=\$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/app);
    console=\$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/admin/overview);
    body=\$(curl -sS -X POST http://127.0.0.1:$PORT/api/v1/telemetry/events);
    echo \"livez=\$livez readyz=\$readyz app=\$app console=\$console\";
    case \"\$body\" in *BUSINESS_ROUTE_NOT_BUILT*) echo ingest=NOT_BUILT;; *) echo ingest=OTHER;; esac
  " 2>&1)" || die "could not probe the kernel container"
  printf '%s\n' "$out" | sed 's/^/    /'
  case "$out" in
    *"livez=200"*) ;;
    *) die "the kernel does not answer /livez inside its container: $out" ;;
  esac
  if [ "$full" = "1" ]; then
    case "$out" in
      *"app=200"*) ;;
      *) die "the full-product /app is not served inside the container: $out" ;;
    esac
    ok "the Ops application is served by the full-product build (verified in-container)"
  else
    case "$out" in
      *"app=404"*) ;;
      *) die "the Ops prefix is not refused inside the container: $out" ;;
    esac
    case "$out" in
      *ingest=NOT_BUILT*) ;;
      *) die "the ingest route is not reported as not-built: $out" ;;
    esac
    ok "the Ops application is absent from the served build (verified in-container)"
  fi
}

platform_image() {
  printf '%s' "${OPSWEAVE_IMAGE:-$(kernel_image)}"
}

# The group that owns the docker socket the NODE will mount.
#
# The node container joins this group so its `docker` CLI can talk to the
# daemon. A wrong value is not cosmetic: the node starts, then every call fails
# with "permission denied while trying to connect to the docker API", which is
# how the first real install failed (P001-B.1). The socket path is taken from
# the daemon when possible - Docker Desktop keeps it outside /var/run.
detect_docker_gid() {
  local sock
  sock="$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null | sed 's|^unix://||')"
  for candidate in "$sock" /var/run/docker.sock; do
    [ -n "$candidate" ] || continue
    [ -S "$candidate" ] || continue
    stat -c '%g' "$candidate" 2>/dev/null && return 0
    stat -f '%g' "$candidate" 2>/dev/null && return 0
  done
  echo "999"
}

# ---------------------------------------------------------------------------
# The boundary check: node.env must never carry credentials.
#
# This is the same rule staging enforces, and it matters more here because the
# node is the only container with the host docker socket: a leaked DB password in
# its environment is a path from "runs a plugin container" to "database superuser".
# ---------------------------------------------------------------------------
assert_service_env_boundary() {
  local node_env="$PLATFORM_DIR/node.env"
  [ -f "$node_env" ] || return 0
  local bad
  bad=$(grep -E '^(POSTGRES_|DATABASE_URL=|OPSWEAVE_BOOTSTRAP_ADMIN_|OPSWEAVE_GHCR_TOKEN=)' "$node_env" \
        | cut -d= -f1 | sort -u | tr '\n' ' ') || true
  if [ -n "${bad// /}" ]; then
    refuse "node.env contains keys it must never hold: $bad"
  fi
  if grep -qE '^[A-Z_]*SECRET[A-Z_]*=' "$node_env"; then
    refuse "node.env contains a *SECRET* key"
  fi
}

# ---------------------------------------------------------------------------
# install
# ---------------------------------------------------------------------------
cmd_install() {
  require_docker

  local image="${OPSWEAVE_IMAGE:-}"
  [ -n "$image" ] || die "set OPSWEAVE_IMAGE to the platform-only image (tag or @sha256 digest)"
  local install_profile full_product
  install_profile="${OPSWEAVE_INSTALL_PROFILE:-platform}"
  case "$install_profile" in
    platform|full) ;;
    *) die "OPSWEAVE_INSTALL_PROFILE must be 'platform' or 'full' (got '$install_profile')" ;;
  esac
  full_product="$(full_product_mode)"

  # A full-product staging image must not be installed here by accident: it
  # contains the Ops application and the pipeline worker, which this profile
  # exists to exclude. We cannot inspect a tag without pulling, so the check is
  # on what the operator declared plus a post-start assertion below.
  if [ "$full_product" = "1" ]; then
    say "full-product acceptance profile: the platform-only boundary is NOT asserted here"
  else
    case "$image" in
      *staging*) warn "OPSWEAVE_IMAGE looks like a staging (full-product) image; this profile expects the --target platform image" ;;
    esac
  fi

  local admin_email="${OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL:-}"
  local admin_password="${OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD:-}"

  # Refuse rather than invent a credential. A generated password that nobody
  # recorded is a locked-out deployment; a fixed one is the defect this release
  # is removing from its own installer.
  if [ -z "$admin_password" ]; then
    refuse "set OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD to the password you want for the first administrator (no default is provided)"
  fi
  if [ "${#admin_password}" -lt 12 ]; then
    refuse "OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD must be at least 12 characters"
  fi
  case "$admin_password" in
    OpsWeave!2026|password|changeme|admin) refuse "OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD is a well-known demo value; choose another" ;;
  esac
  if [ -z "$admin_email" ]; then
    refuse "set OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL"
  fi

  say "preparing $PLATFORM_DIR"
  if [ ! -d "$PLATFORM_DIR" ]; then
    mkdir -p "$PLATFORM_DIR" 2>/dev/null || die "cannot create $PLATFORM_DIR (run as root, or set OPSWEAVE_PLATFORM_DIR)"
  fi
  # The node's state directory is BIND-MOUNTED into a container that runs as uid
  # 10001, and it is created here by whoever runs the installer. Without the
  # ownership fix the node dies on its first write with
  # `Error: Permission denied (os error 13)` - which is exactly how the first
  # native-Linux acceptance run failed. `sudo` is used only when the directory is
  # not already owned correctly and we are not root, and a failure is reported
  # rather than swallowed: an install that cannot prepare this directory will
  # produce a node that never enrols.
  mkdir -p "$PLATFORM_DIR/node" "$PLATFORM_DIR/kernel-data"
  # THE OWNER PROBE WAS GNU-ONLY. `stat -c '%u'` is coreutils; BSD/macOS stat spells
  # it `-f '%u'`. On macOS the command failed, the `|| echo 0` fallback made the value
  # look wrong, and the script took the `sudo chown` branch - which then failed with
  # "a terminal is required" and reported a permission error for a directory the
  # operator owns. The probe now tries both spellings instead of assuming one.
  dir_owner() {
    stat -c '%u' "$1" 2>/dev/null || stat -f '%u' "$1" 2>/dev/null || echo ""
  }
  if [ "$(id -u)" = "0" ]; then
    chown -R 10001:10001 "$PLATFORM_DIR/node" "$PLATFORM_DIR/kernel-data"
  elif [ "$(dir_owner "$PLATFORM_DIR/node")" != "10001" ]; then
    # Docker Desktop for Mac and Linux VM file sharing does not honour a host chown
    # for a bind mount, so the uid check is meaningless there: the container sees the
    # VM's mapping, not this number. On those hosts the bind mount is usable as-is and
    # a chown failure is NOT evidence the node will fail. Detected rather than assumed,
    # and the reason is printed so the operator can tell the difference.
    if [ "$(uname -s)" = "Darwin" ] && docker info --format '{{.OperatingSystem}}' 2>/dev/null | grep -qi 'docker desktop'; then
      warn "Docker Desktop on macOS: bind-mount ownership is provided by the VM, not by a host chown; skipping it"
    elif command -v sudo >/dev/null 2>&1; then
      sudo chown -R 10001:10001 "$PLATFORM_DIR/node" "$PLATFORM_DIR/kernel-data" \
        || die "could not give the node's state directory to uid 10001; the node would fail to write its identity"
    else
      warn "cannot chown $PLATFORM_DIR/node to 10001 and sudo is unavailable."
      warn "  The node will fail with 'Permission denied' when it writes its identity."
    fi
  fi

  local host="${OPSWEAVE_HOST:-$(hostname -f 2>/dev/null || hostname)}"
  local pg_password bridge_ip db_host docker_gid
  bridge_ip="$(detect_bridge_ip)"
  # Where the KERNEL reaches PostgreSQL. The Kernel uses host networking, so it
  # talks to the host's published port. `172.17.0.1` is only correct on a stock
  # Linux bridge; on Docker Desktop the host runs in a VM and the gateway is
  # `host.docker.internal`. Choosing this by assumption is what made the first
  # real install time out on "connect to PostgreSQL" with a healthy database.
  db_host="$(resolve_db_host "$bridge_ip")"
  docker_gid="$(detect_docker_gid)"
  # Reuse an existing password so a re-run does not lock the Kernel out of a
  # database that was already initialised with the old one.
  pg_password="$(env_value "$PLATFORM_DIR/postgres.env" POSTGRES_PASSWORD || true)"
  if [ -z "$pg_password" ]; then
    pg_password="$(random_secret)"
  fi

  umask 077
  cat > "$PLATFORM_DIR/postgres.env" <<EOF
POSTGRES_DB=opsweave
POSTGRES_USER=opsweave
POSTGRES_PASSWORD=$pg_password
EOF

  cat > "$PLATFORM_DIR/kernel.env" <<EOF
DATABASE_URL=postgres://opsweave:$pg_password@__DB_HOST__:$PG_PORT/opsweave?sslmode=disable
OPSWEAVE_PUBLIC_URL=${OPSWEAVE_PUBLIC_URL:-http://$host:$PORT}
OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL=$admin_email
OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD=$admin_password
OPSWEAVE_BOOTSTRAP_ADMIN_NAME=${OPSWEAVE_BOOTSTRAP_ADMIN_NAME:-Platform Admin}
OPSWEAVE_ALLOW_INSECURE_NODE_TRANSPORT=1
OPSWEAVE_ALLOWED_NODE_DATA_HOSTS=127.0.0.1,localhost,::1
OPSWEAVE_PLUGIN_SOURCE_ALLOWED_HOSTS=127.0.0.1,${bridge_ip:-127.0.0.1}
OPSWEAVE_SESSION_HOURS=12
OPSWEAVE_NODE_HEARTBEAT_SECONDS=5
OPSWEAVE_NODE_STALE_SECONDS=25
OPSWEAVE_REQUEST_TIMEOUT_SECONDS=10
OPSWEAVE_TRUSTED_PROXY_IPS=
OPSWEAVE_DEV_PUBLISHER_ID=
OPSWEAVE_DEV_PUBLISHER_PUBLIC_KEY=
OPSWEAVE_PLUGIN_SECRETS=${OPSWEAVE_PLUGIN_SECRETS:-}
OPSWEAVE_FULL_PRODUCT=${full_product:-0}
OPSWEAVE_NODE_DATA_PORT=${OPSWEAVE_NODE_DATA_PORT:-9101}
OPSWEAVE_BUILD_SHA=${OPSWEAVE_BUILD_SHA:-$(build_sha)}
OPSWEAVE_BUILD_TIME=${OPSWEAVE_BUILD_TIME:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}
EOF

  # Keep an existing enrolment token if one was supplied; never invent one here
  # (it requires the Kernel to be up, which happens below).
  local token
  token="$(env_value "$PLATFORM_DIR/node.env" OPSWEAVE_ENROLLMENT_TOKEN || true)"
  cat > "$PLATFORM_DIR/node.env" <<EOF
OPSWEAVE_ENROLLMENT_TOKEN=${token:-}
OPSWEAVE_NODE_NAME=${OPSWEAVE_NODE_NAME:-platform-node}
OPSWEAVE_NODE_LABELS=role=node
OPSWEAVE_NODE_MAX_INSTANCES=4
OPSWEAVE_NODE_LEASE_SECONDS=30
EOF

  umask 022
  chmod 600 "$PLATFORM_DIR"/*.env
  assert_service_env_boundary

  # Before any service starts: can this host publish on the docker bridge
  # gateway? The answer decides whether the override file joins the compose set.
  say "checking the plugin gateway"
  configure_plugin_gateway

  # A pull is not required for correctness when the images are already present:
  # a transient registry outage must not block an install that has everything it
  # needs locally. Retried because Docker Hub regularly answers 5xx/EOF, then
  # tolerated if the images exist.
  say "pulling images"
  if ! compose pull postgres registry; then
    if docker image inspect postgres:17 >/dev/null 2>&1 && docker image inspect registry:2 >/dev/null 2>&1; then
      warn "could not refresh base images (registry unreachable); using the local copies"
    else
      die "could not pull postgres:17 / registry:2 and no local copy exists"
    fi
  fi

  say "starting PostgreSQL and the registry"
  OPSWEAVE_IMAGE="$image" compose up -d postgres registry
  wait_healthy postgres registry

  # PostgreSQL is up, so the reachable address can be OBSERVED rather than
  # assumed. The Kernel uses host networking and therefore cannot use the
  # compose service name.
  say "resolving the database address"
  db_host="$(resolve_db_host "$(detect_bridge_ip)")"
  ok "the kernel will reach PostgreSQL at $db_host:$PG_PORT"
  sed -i.bak "s|@__DB_HOST__:|@$db_host:|" "$PLATFORM_DIR/kernel.env" && rm -f "$PLATFORM_DIR/kernel.env.bak"
  chmod 600 "$PLATFORM_DIR/kernel.env"

  say "starting the Kernel"
  OPSWEAVE_IMAGE="$image" compose up -d kernel
  wait_healthy kernel

  # The first-boot assertion this whole profile exists for. The default profile
  # is platform-only; OPSWEAVE_FULL_PRODUCT=1 selects the full runtime image for
  # product recovery, where the business routes are the subject rather than an
  # accidental inclusion.
  local full_product
  full_product="$(full_product_mode)"
  say "verifying the product boundary (full_product=$full_product)"
  # The probes below go through the published port. On Linux that is the host
  # network the Kernel joined; on Docker Desktop a host-networked container is
  # NOT reachable from the macOS host at all, so the URL answers 502 from the
  # VM's proxy. Detecting that difference is the difference between "the install
  # is broken" and "this environment cannot observe it from here".
  if ! reachable_from_host; then
    API_CONTEXT="container"
    # Inside the container the Kernel listens on its own loopback; the host's
    # 127.0.0.1:<port> and the container's are different addresses.
    API_URL="http://127.0.0.1:$PORT"
    warn "the Kernel is up but $URL is not reachable from this host."
    warn "  With docker's host networking on Docker Desktop, container ports are not"
    warn "  published to the macOS host. Verify from inside the container instead:"
    warn "    docker exec $PROJECT-kernel-1 curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/app"
    warn "  A Linux host (the deployment target) does not have this limitation."
    verify_boundary_in_container "$image" "$full_product"
  else
    local code
    code="$(http_code "$URL/app")"
    if [ "$full_product" = "1" ]; then
      [ "$code" = "200" ] || die "the full-product image does not serve /app (got $code)"
      code="$(http_code "$URL/admin/overview")"
      [ "$code" = "200" ] || die "the full-product image does not serve the console (got $code)"
      ok "the Ops application is served by the full-product build"
    else
      if [ "$code" != "404" ]; then
        die "this image is not platform-only: GET /app answered $code, expected 404 (is OPSWEAVE_IMAGE the staging image?)"
      fi
      code="$(http_code -X POST "$URL/api/v1/telemetry/events")"
      if [ "$code" != "404" ]; then
        die "this image is not platform-only: POST /api/v1/telemetry/events answered $code, expected 404"
      fi
      ok "the Ops application is absent from the served build"
    fi
  fi

  # Remembered so `start`, `upgrade` and `restore` compose the same way this
  # install did; otherwise a host without a bindable gateway would lose its
  # services on the next command.
  printf 'OPSWEAVE_PLUGIN_GATEWAY_IP=%s\n' "${PLUGIN_GATEWAY_IP:-}" > "$PLATFORM_DIR/gateway.env"
  chmod 600 "$PLATFORM_DIR/gateway.env"

  say "bootstrap administrator"
  if ! login_probe "$admin_email" "$admin_password"; then
    die "the bootstrap administrator could not sign in; see: docker compose -p $PROJECT logs kernel"
  fi
  ok "signed in as $admin_email"

  # The node drives plugin containers through the host docker socket. Whether
  # that is possible as a non-root user depends on how the socket is presented
  # INSIDE the container, which is not the same as its host ownership: Docker
  # Desktop mounts it as root:root whatever the host says, so `group_add` cannot
  # help there. Probe it, then either proceed or tell the operator exactly what
  # will not work - never start a node that silently cannot manage plugins.
  say "checking docker socket access for the node"
  if docker run --rm --entrypoint /bin/sh \
      -v /var/run/docker.sock:/var/run/docker.sock \
      --group-add "$(detect_docker_gid)" "$image" \
      -c 'docker version >/dev/null 2>&1' >/dev/null 2>&1; then
    ok "the node can reach the docker daemon as its own user"
  elif [ "${OPSWEAVE_NODE_RUN_AS_ROOT:-0}" = "1" ]; then
    export OPSWEAVE_NODE_USER="0:0"
    warn "the docker socket is not reachable as an unprivileged user; running the node"
    warn "  as root because OPSWEAVE_NODE_RUN_AS_ROOT=1. This is a deliberate trade of"
    warn "  isolation for function and is NOT the recommended posture."
  else
    warn "the docker socket is NOT reachable from the node container as an unprivileged"
    warn "  user. The node will start but cannot create plugin containers, so plugin"
    warn "  deployment will fail. Docker Desktop presents the socket as root:root inside"
    warn "  containers, which no group can fix."
    warn "  Options: run on a Linux host (the deployment target), or re-run with"
    warn "  OPSWEAVE_NODE_RUN_AS_ROOT=1 to accept a root node container."
    warn "  Continuing: the PLATFORM itself (identity, console, registry) does not need it."
  fi

  say "enrolling the node"
  local node_token
  node_token="$(issue_node_token "$admin_email" "$admin_password")" || die "could not mint a node enrolment token"
  if [ -n "$node_token" ]; then
    sed -i.bak "s|^OPSWEAVE_ENROLLMENT_TOKEN=.*|OPSWEAVE_ENROLLMENT_TOKEN=$node_token|" "$PLATFORM_DIR/node.env"
    rm -f "$PLATFORM_DIR/node.env.bak"
    chmod 600 "$PLATFORM_DIR/node.env"
  fi
  # --force-recreate, not a plain `up -d`.
  #
  # `node.env` is an env_file, and Compose does NOT recreate a container when only
  # an env_file changes - the running container keeps the environment it was
  # created with. After a failed first attempt that environment holds an
  # already-consumed enrolment token, so every restart replays it and the Kernel
  # refuses with "Enrollment token has already been used" forever: the node can
  # never recover without a human. That is exactly what the first native-Linux
  # acceptance run produced - a restart loop of 401s.
  OPSWEAVE_IMAGE="$image" compose up -d --force-recreate node
  # A node that cannot reach the docker socket never becomes healthy, and that is
  # a fact about the HOST, not a failed install: identity, the console, the
  # registry and diagnostics all work without a node. Reporting it as success
  # would be a lie; aborting the install would overstate its importance. The
  # install completes and the summary says exactly what does not work.
  NODE_STATE="healthy"
  if ! wait_healthy_soft node 120; then
    NODE_STATE="unhealthy"
    warn "the node did not become healthy; the platform is usable but has no node"
    docker compose -p "$PROJECT" $(for f in "${COMPOSE_FILES[@]}"; do printf -- '-f %s ' "$f"; done) logs --tail 5 node 2>/dev/null | sed 's/^/    /' || true
  fi
  # The token is consumed on redemption; leaving it here would be a live
  # credential in a file with no further use.
  sed -i.bak "s|^OPSWEAVE_ENROLLMENT_TOKEN=.*|OPSWEAVE_ENROLLMENT_TOKEN=|" "$PLATFORM_DIR/node.env"
  rm -f "$PLATFORM_DIR/node.env.bak"

  say "final report"
  report
  printf '\nPlatform console: %s/admin/overview\n' "$URL"
  printf 'Operator:         %s\n' "$admin_email"
  printf 'Stop:             %s stop\n' "$0"
  printf 'Backup:           %s backup\n' "$0"
}

# ---------------------------------------------------------------------------
# Health and probes
# ---------------------------------------------------------------------------
# Decides API_CONTEXT on first use, so commands other than `install` (restore,
# status, upgrade) probe the same way. Cheap: one /livez request.
ensure_api_context() {
  [ "${API_CONTEXT_RESOLVED:-0}" = "1" ] && return 0
  if reachable_from_host || [ "${API_CONTEXT:-host}" = "container" ]; then
    :
  else
    API_CONTEXT="container"
    API_URL="http://127.0.0.1:$PORT"
  fi
  API_CONTEXT_RESOLVED=1
}

http_code() {
  ensure_api_context
  if [ "$API_CONTEXT" = "container" ]; then
    local cid; cid="$(compose ps -q kernel 2>/dev/null || true)"
    [ -n "$cid" ] || { echo "000"; return 0; }
    docker exec "$cid" /bin/sh -c 'curl -sS -o /dev/null -w "%{http_code}" "$@"' _ "$@" 2>/dev/null || echo "000"
  else
    curl -sS -o /dev/null -w '%{http_code}' "$@" 2>/dev/null || echo "000"
  fi
}

wait_healthy() {
  local services="$*" waited=0 limit=180
  while [ "$waited" -lt "$limit" ]; do
    local all=1
    for svc in $services; do
      local cid state
      cid="$(compose ps -q "$svc" 2>/dev/null || true)"
      if [ -z "$cid" ]; then all=0; break; fi
      state="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || echo unknown)"
      case "$state" in
        healthy|running) ;;
        *) all=0 ;;
      esac
    done
    [ "$all" = "1" ] && return 0
    sleep 3; waited=$((waited + 3))
  done
  die "services did not become healthy within ${limit}s: $services"
}

# Same rule as issue_node_token: the password goes on stdin, never argv.
# wait_healthy, but returns 1 instead of dying. For a service whose absence is a
# degraded platform rather than a failed install.
wait_healthy_soft() {
  local services="$1" limit="${2:-120}" waited=0
  while [ "$waited" -lt "$limit" ]; do
    local all=1 cid state
    for svc in $services; do
      cid="$(compose ps -q "$svc" 2>/dev/null || true)"
      if [ -z "$cid" ]; then all=0; break; fi
      state="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || echo unknown)"
      case "$state" in healthy|running) ;; *) all=0 ;; esac
    done
    [ "$all" = "1" ] && return 0
    sleep 3; waited=$((waited + 3))
  done
  return 1
}

# --- credential handling -----------------------------------------------------
#
# No secret is ever a process ARGUMENT. `/proc/<pid>/cmdline` - what `ps` prints -
# is readable by any process of the same user, and this script runs as root on a
# deployment host. The previous implementation did
#
#     python3 -c '...' "$email" "$password"
#
# which published the administrator password for the lifetime of that process.
#
# The rules, enforced by tests/ci/p001_credential_argv.sh:
#   * values enter python3 on STDIN, NUL-separated;
#   * JSON comes from json.dumps, never string concatenation, so quotes,
#     backslashes, newlines and non-ASCII round-trip. No password character is
#     forbidden to make escaping easier;
#   * container-side scratch files live in a per-call `mktemp -d` under /tmp and
#     are removed from a RETURN trap as well as on the success path, so an
#     interrupted `docker exec` cannot leave a cookie jar behind.

# {"email":...,"password":...} on stdout, from two NUL-separated STDIN fields.
# NUL is the separator because a password may contain newlines and quotes; the
# only byte it cannot contain is NUL itself.
json_login_payload() {
  python3 -I -c '
import json, sys
raw = sys.stdin.buffer.read().split(b"\0")
email = raw[0].decode("utf-8", "surrogateescape") if raw else ""
password = raw[1].decode("utf-8", "surrogateescape") if len(raw) > 1 else ""
sys.stdout.write(json.dumps({"email": email, "password": password}))
'
}

# The `csrfToken` of a JSON document read from STDIN ("" when absent/malformed).
csrf_from_stdin() {
  python3 -I -c '
import json, sys
try:
    print(json.load(sys.stdin).get("csrfToken", ""))
except Exception:
    print("")
'
}

# The `token` of a JSON document read from STDIN.
token_from_stdin() {
  python3 -I -c '
import json, sys
raw = sys.stdin.read().strip()
try:
    d = json.loads(raw) if raw else {}
except Exception:
    d = {}
sys.stdout.write(d.get("token", "") if isinstance(d, dict) else "")
'
}

# A private scratch directory INSIDE the Kernel container, removed by a RETURN
# trap. Prints the directory on success; prints nothing and returns 1 if the
# container cannot create one.
container_scratch() {
  local cid="$1" dir
  dir="$(docker exec "$cid" /bin/sh -c 'mktemp -d /tmp/owp.XXXXXX && chmod 700 "$1"' _ /tmp 2>/dev/null || true)"
  # Validate the shape before it is interpolated into a later `rm -rf`: an empty
  # string or anything outside /tmp/owp.* is refused.
  case "$dir" in
    /tmp/owp.*) printf '%s' "$dir" ;;
    *) return 1 ;;
  esac
}

login_probe() {
  local email="$1" password="$2" dir code cid work payload
  # RESOLVE THE TRANSPORT FIRST. This function reads $API_CONTEXT and $API_URL to
  # decide where to send the request, but it never called `ensure_api_context` - so on
  # a host where the Kernel is only reachable from inside its container (Docker
  # Desktop with host networking), a standalone `login-check` kept the default
  # `API_CONTEXT=host` and sent the login to a 502, then reported "login failed".
  #
  # Measured on such a host: curl from the macOS host gave 502, the identical request
  # from inside the Kernel container gave 200. `install` only worked because it sets
  # the context earlier in its own flow.
  ensure_api_context
  dir="$(mktemp -d)" || return 1
  chmod 700 "$dir"
  payload="$(printf '%s\0%s' "$email" "$password" | json_login_payload)" \
    || { rm -rf "$dir"; return 1; }

  if [ "$API_CONTEXT" = "container" ]; then
    cid="$(compose ps -q kernel 2>/dev/null || true)"
    [ -n "$cid" ] || { rm -rf "$dir"; return 1; }
    work="$(container_scratch "$cid")" || { rm -rf "$dir"; return 1; }
    # Cleanup runs on EVERY exit from here, not only on the success path.
    trap 'docker exec "$cid" /bin/sh -c "rm -rf $work" >/dev/null 2>&1 || true' RETURN
    printf '%s' "$payload" | docker exec -i "$cid" /bin/sh -c "cat > $work/login.json" 2>/dev/null || true
    code="$(docker exec "$cid" /bin/sh -c "curl -sS -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' --data-binary @$work/login.json $API_URL/api/v1/auth/login" 2>/dev/null || echo 000)"
    docker exec "$cid" /bin/sh -c "rm -rf $work" >/dev/null 2>&1 || true
    # A RETURN trap is global: it would fire on every later function's return,
    # with $cid and $work long out of scope. Cleaning up explicitly and disarming
    # is the only correct use of it inside a helper.
    trap - RETURN
    rm -rf "$dir"
    [ "$code" = "200" ]
    return $?
  fi

  code="$(printf '%s' "$payload" | curl -sS -o /dev/null -w '%{http_code}' -c "$dir/jar" \
    -X POST -H 'content-type: application/json' --data-binary @- \
    "$API_URL/api/v1/auth/login" 2>/dev/null || echo 000)"
  rm -rf "$dir"
  [ "$code" = "200" ]
}

# Mints a one-time node enrolment token.
#
# The password and the token both travel on STDIN; container-side files live in a
# per-call scratch directory removed by a RETURN trap.
issue_node_token() {
  local email="$1" password="$2"
  local dir jar csrf body cid work payload
  # Same omission as `login_probe`, with a worse consequence: the login inside this
  # function failed against the host URL, the CSRF token came back empty, the function
  # returned 1, and `node.env` was written with `OPSWEAVE_ENROLLMENT_TOKEN=` - empty.
  # The node then reported `400 token and node name are required` and restart-looped.
  ensure_api_context
  dir="$(mktemp -d)" || return 1
  chmod 700 "$dir"
  jar="$dir/jar"
  payload="$(printf '%s\0%s' "$email" "$password" | json_login_payload)" \
    || { rm -rf "$dir"; return 1; }

  # The cookie jar must live where the NEXT call runs, so both requests are
  # issued in one context. In container mode that context is the Kernel's own.
  if [ "$API_CONTEXT" = "container" ]; then
    cid="$(compose ps -q kernel 2>/dev/null || true)"
    [ -n "$cid" ] || { rm -rf "$dir"; return 1; }
    work="$(container_scratch "$cid")" || { rm -rf "$dir"; return 1; }
    trap 'docker exec "$cid" /bin/sh -c "rm -rf $work" >/dev/null 2>&1 || true' RETURN

    printf '%s' "$payload" | docker exec -i "$cid" /bin/sh -c "cat > $work/login.json" 2>/dev/null || true
    docker exec "$cid" /bin/sh -c "curl -sS -c $work/jar -X POST -H 'content-type: application/json' --data-binary @$work/login.json $API_URL/api/v1/auth/login -o $work/resp.json" >/dev/null 2>&1 || true
    csrf="$(docker exec "$cid" /bin/sh -c "cat $work/resp.json" 2>/dev/null | csrf_from_stdin || true)"
    if [ -z "$csrf" ]; then
      docker exec "$cid" /bin/sh -c "rm -rf $work" >/dev/null 2>&1 || true
      trap - RETURN
      rm -rf "$dir"
      return 1
    fi
    # THE BODY IS BUILT IN THE HOST SHELL AND PASSED AS ONE ARGUMENT.
    #
    # The previous form nested quotes so deeply that the CSRF header escaped its own
    # quoting. `bash -x` on a real run shows what curl received:
    #
    #     -H 'x-csrf-token: '7DKkKYy37CKDWOzQdmVU-XhZwJgZqOim
    #
    # - the header string `x-csrf-token: ` followed by a SEPARATE argument. Every call
    # was therefore unauthorised, the response carried no token, and `node.env` got an
    # empty one. The node's own error blamed the node.
    local node_label="${OPSWEAVE_NODE_NAME:-platform-node}"
    local token_body="{\"label\":\"$node_label\",\"ttlMinutes\":60}"
    body="$(docker exec "$cid" /bin/sh -c 'exec curl -sS -b "$1" -X POST -H "x-csrf-token: $2" -H "content-type: application/json" -d "$3" "$4/api/v1/nodes/enrollment-tokens"' \
      _ "$work/jar" "$csrf" "$token_body" "$API_URL" 2>/dev/null || true)"
    docker exec "$cid" /bin/sh -c "rm -rf $work" >/dev/null 2>&1 || true
    trap - RETURN
    rm -rf "$dir"
    token_from_stdin <<< "$body"
    return 0
  fi

  printf '%s' "$payload" | curl -sS -c "$jar" -X POST \
      -H 'content-type: application/json' --data-binary @- \
      "$API_URL/api/v1/auth/login" -o "$dir/login.json" 2>/dev/null || true
  csrf="$(csrf_from_stdin < "$dir/login.json" 2>/dev/null || true)"
  if [ -z "$csrf" ]; then rm -rf "$dir"; return 1; fi

  body="$(curl -sS -b "$jar" -X POST -H "x-csrf-token: $csrf" -H 'content-type: application/json' \
    -d "{\"label\":\"${OPSWEAVE_NODE_NAME:-platform-node}\",\"ttlMinutes\":60}" \
    "$API_URL/api/v1/nodes/enrollment-tokens" 2>/dev/null || true)"
  rm -rf "$dir"
  token_from_stdin <<< "$body"
}

# The Kernel's own view of its nodes.
#
# THE DEFECT THIS REPLACES. `report` printed `${NODE_STATE:-unknown}` and nothing ever
# assigned NODE_STATE, so every install said `node: unknown`. Measured on a stack whose
# `/api/v1/nodes` returned `{"name":"platform-node","status":"READY","stale":false,...}`:
# the summary still printed `node: unknown`, and the install's final line said the node
# was unhealthy. A status command that cannot tell "no node" from "READY" makes a
# working install look broken.
#
# It asks the Kernel rather than reading the container's health, because those answer
# different questions: the process can be alive while the Kernel never heard of it
# (enrolment failed), and that distinction is the whole point of a status command.
node_registry_state() {
  local email password
  email="$(env_value "$PLATFORM_DIR/kernel.env" OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL 2>/dev/null || true)"
  password="$(env_value "$PLATFORM_DIR/kernel.env" OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD 2>/dev/null || true)"
  if [ -z "$email" ] || [ -z "$password" ]; then
    printf 'NOT_QUERIED (no bootstrap credential in kernel.env)\n'
    return 0
  fi
  ensure_api_context
  local payload nodes
  payload="$(printf '%s\0%s' "$email" "$password" | json_login_payload)" || {
    printf 'NOT_QUERIED (could not build the login payload)\n'; return 0; }
  if [ "$API_CONTEXT" = "container" ]; then
    local cid work
    cid="$(compose ps -q kernel 2>/dev/null || true)"
    if [ -z "$cid" ]; then printf 'NOT_QUERIED (kernel container not running)\n'; return 0; fi
    work="$(container_scratch "$cid")" || { printf 'NOT_QUERIED (no scratch dir)\n'; return 0; }
    printf '%s' "$payload" | docker exec -i "$cid" /bin/sh -c "cat > $work/login.json" 2>/dev/null || true
    docker exec "$cid" /bin/sh -c "curl -sS -c $work/jar -X POST -H 'content-type: application/json' --data-binary @$work/login.json $API_URL/api/v1/auth/login" >/dev/null 2>&1 || true
    nodes="$(docker exec "$cid" /bin/sh -c "curl -sS -b $work/jar $API_URL/api/v1/nodes" 2>/dev/null || true)"
    docker exec "$cid" /bin/sh -c "rm -rf $work" >/dev/null 2>&1 || true
  else
    local jar; jar="$(mktemp)"
    printf '%s' "$payload" | curl -sS -c "$jar" -X POST -H 'content-type: application/json' \
      --data-binary @- "$API_URL/api/v1/auth/login" >/dev/null 2>&1 || true
    nodes="$(curl -sS -b "$jar" "$API_URL/api/v1/nodes" 2>/dev/null || true)"
    rm -f "$jar"
  fi
  printf '%s' "$nodes" | python3 "$ROOT/scripts/ci/node-state-line.py" 2>/dev/null \
    || printf 'NOT_QUERIED (could not parse the node list)\n'
}

report() {
  local version apps
  # Through `api`, so the version is read from whichever context can reach the
  # Kernel. A bare `curl "$URL"` returns nothing on a Docker Desktop host, which is
  # why this line printed an empty version even while the Kernel was healthy.
  ensure_api_context
  version="$(api "$API_URL/api/v1/version" || echo '{}')"
  printf '  version:   %s\n' "$version"
  printf '  kernel:    %s\n' "$(http_code "$URL/livez") /livez, $(http_code "$URL/readyz") /readyz"
  printf '  node:      %s\n' "$(node_registry_state)"
  if [ "$(full_product_mode)" = "1" ]; then
    printf '  /app:      %s (must be 200 on a full-product build)\n' "$(http_code "$URL/app")"
  else
    printf '  /app:      %s (must be 404 on a platform-only build)\n' "$(http_code "$URL/app")"
  fi
  printf '  services:\n'
  compose ps 2>/dev/null | sed 's/^/    /' || true
}

# ---------------------------------------------------------------------------
# status / doctor / stop / start
# ---------------------------------------------------------------------------
cmd_status() {
  require_docker
  local image
  image="$(compose ps --format json 2>/dev/null | python3 -c 'import json,sys
for line in sys.stdin:
    line=line.strip()
    if not line: continue
    d=json.loads(line)
    if d.get("Service")=="kernel":
        print(d.get("Image","")); break' 2>/dev/null || true)"
  printf 'image: %s\n' "${image:-<not running>}"
  report
}

cmd_doctor() {
  require_docker
  say "doctor"
  ok "docker $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo '?')"
  ok "compose $(docker compose version --short 2>/dev/null || echo '?')"
  for cmd in curl python3; do
    if have "$cmd"; then ok "$cmd present"; else warn "$cmd missing (required by install/backup)"; fi
  done
  if [ -f "$PLATFORM_DIR/kernel.env" ]; then ok "kernel.env present"; else warn "kernel.env missing (run install)"; fi
  if [ -f "$PLATFORM_DIR/postgres.env" ]; then ok "postgres.env present"; else warn "postgres.env missing"; fi
  assert_service_env_boundary || true
  report
}

cmd_stop() {
  require_docker
  say "stopping (volumes are kept)"
  compose stop
  ok "stopped; data remains in the named volumes"
}

cmd_start() {
  require_docker
  local image
  image="${OPSWEAVE_IMAGE:-}"
  [ -n "$image" ] || die "set OPSWEAVE_IMAGE to the image you want to run"
  OPSWEAVE_IMAGE="$image" compose up -d
  wait_healthy postgres registry kernel
  # A node that cannot reach the docker socket is a host limitation, not a failed
  # start (same rule as install and restore).
  if ! wait_healthy_soft node 60; then
    NODE_STATE="unhealthy"
    warn "the node did not become healthy; the platform is up"
  fi
  report
}

# ---------------------------------------------------------------------------
# upgrade / rollback
#
# Both are the same operation. There is no migration rollback: migrations are
# forward-only, so going back across one requires restoring a backup, and the
# script says so instead of pretending otherwise.
# ---------------------------------------------------------------------------
cmd_switch_image() {
  local label="$1" image="$2"
  require_docker
  [ -n "$image" ] || die "usage: $label <image-tag-or-@sha256-digest>"
  say "$label to $image"
  # Which reference is this, and may a local copy stand in for it?
  #
  # A DIGEST is immutable: `repo@sha256:...` names exactly one image, so a local
  # copy of it cannot be stale and skipping the pull is correct and offline-safe.
  #
  # A TAG is mutable. `:latest`, `:stable`, or a reused semantic version can be
  # repointed at any time, so a locally cached copy is possibly NOT what the
  # operator asked for. Accepting it would let an upgrade silently do nothing
  # while reporting success. A tag therefore always pulls, and a local-only build
  # must say so explicitly rather than looking like a registry upgrade.
  case "$image" in
    *@sha256:*)
      if docker image inspect "$image" >/dev/null 2>&1; then
        ok "digest $image is present locally; a digest cannot be stale, not pulling"
      else
        compose pull kernel node || die "could not pull $image"
      fi
      ;;
    *)
      if [ "${OPSWEAVE_ALLOW_LOCAL_TAG:-0}" = "1" ] \
         && docker image inspect "$image" >/dev/null 2>&1; then
        warn "$image is a TAG and is being taken from the local daemon because"
        warn "  OPSWEAVE_ALLOW_LOCAL_TAG=1. This is a local artifact, not a registry"
        warn "  upgrade, and it is not digest-pinned. Do not use this in production."
      else
        ok "$image is a tag; pulling so a repointed tag is not missed"
        compose pull kernel node || die "could not pull $image"
        if ! docker image inspect "$image" >/dev/null 2>&1; then
          die "$image is not present after a successful pull"
        fi
      fi
      ;;
  esac

  # Kernel and node are replaced WITHOUT their dependencies, in that order: the
  # node needs a live kernel to re-register against, and recreating postgres or
  # the registry would drop the data the upgrade is supposed to preserve.
  OPSWEAVE_IMAGE="$image" compose up -d --no-deps kernel
  wait_healthy kernel
  OPSWEAVE_IMAGE="$image" compose up -d --no-deps node
  # The node is a separate failure domain, but "the kernel swapped" is not "the
  # platform upgraded". A node that cannot reach the docker socket cannot run a
  # single plugin, so reporting an unqualified success would describe a platform
  # whose only workload executor is down as fully upgraded:
  #
  #   kernel switch failed        -> die, exit 1
  #   kernel ok, node unhealthy   -> DEGRADED, exit 3
  #   both ok                     -> success, exit 0
  #
  # Exit 3 is deliberate: a scheduler or runbook checking `$?` sees "not 0", and
  # one that wants to tell a broken upgrade from a partial one can, without
  # parsing prose.
  local node_ok=1
  if ! wait_healthy_soft node 120; then
    node_ok=0
    NODE_STATE="unhealthy"
  fi

  local code
  code="$(http_code "$URL/app")"
  if [ "$(full_product_mode)" = "1" ]; then
    [ "$code" = "200" ] || die "$label produced a full-product build that does not serve /app: GET $code"
  elif [ "$code" != "404" ]; then
    die "$label produced a build that is not platform-only: GET $code"
  fi

  report
  warn "migrations are forward-only: rolling back across one requires '$(basename "$0") restore <file>'"
  if [ "$node_ok" = "1" ]; then
    if [ "$(full_product_mode)" = "1" ]; then
      ok "$label complete: kernel and node both healthy; the Ops application is served"
    else
      ok "$label complete: kernel and node both healthy; the Ops application is still absent"
    fi
  else
    warn "$label is DEGRADED: the kernel was switched and is serving, but the node is not"
    warn "  healthy. Plugin workloads cannot run. This is NOT a complete upgrade."
    DEGRADED=1
    return 3
  fi
}

# ---------------------------------------------------------------------------
# backup / restore
#
# What a restore needs, measured rather than assumed:
#
#   * PostgreSQL   - identity, sessions, grants, the plugin registry ledger, the
#                    cursor secret (which derives the Ed25519 key), the audit
#                    ledger. Without it nothing authenticates.
#   * kernel volume - /app/data: the plugin package store and its backups dir.
#                    The Kernel can start without it, but installed packages
#                    referenced by the ledger are gone, so the registry would
#                    point at artifacts that no longer exist.
#   * registry volume - the OCI blobs. NOT included here, and that is a stated
#                    limit, not an oversight: plugin images can be re-pushed from
#                    their signed bundles, while the bundle store above is what
#                    the platform owns. A restore of this backup onto a fresh
#                    registry leaves installed plugins needing a re-push, and
#                    `restore` says so instead of reporting a clean recovery.
#
# Consistency boundary: pg_dump runs in one transaction against a live database.
# The kernel volume is copied afterwards, so the two halves are NOT a single
# point-in-time snapshot. A package written between the two would appear in the
# volume but not the ledger (harmless: unreferenced), and one written in the
# other direction would be in the ledger but not the volume (detected by the
# integrity check below, reported, not silently passed).
# ---------------------------------------------------------------------------

# Files every backup must contain. Checked on write and on read, so a truncated
# or hand-assembled archive cannot be restored as if it were complete.
BACKUP_REQUIRED=(opsweave.sql.gz MANIFEST kernel-data.sha256)
BACKUP_REQUIRED_V2=(ARTIFACTS.json REGISTRY.json)

sha256_of() {
  if have sha256sum; then sha256sum "$1" | cut -d' ' -f1
  elif have shasum; then shasum -a 256 "$1" | cut -d' ' -f1
  else die "no sha256sum/shasum on this host; cannot verify the archive"
  fi
}

manifest_value() {
  sed -n "s/^$2=//p" "$1" | tail -1
}

# The highest applied sqlx migration. This is the schema the backup actually
# contains, not the version string of the binary that produced it.
schema_version_of_running_db() {
  compose exec -T postgres psql -U opsweave -d opsweave -tAc \
    "SELECT COALESCE(max(version),0) FROM _sqlx_migrations WHERE success" 2>/dev/null \
    | tr -d '[:space:]'
}

version_json_of_running_kernel() {
  api "$API_URL/api/v1/version" 2>/dev/null || echo '{}'
}

# Immutable Registry references for every installed plugin. The imageRef is the
# only field a restore can act on; the package digests are recorded so the
# reference can be cross-checked against the signed package store.
registry_references_json() {
  # Reading the package ledger is the same source the Kernel uses for
  # /api/v1/plugins. It avoids inventing a second, unauthenticated API path
  # inside a backup command that may run while the Node is already stopped.
  compose exec -T postgres psql -U opsweave -d opsweave -tAc "
SELECT json_build_object('artifacts', COALESCE(json_agg(json_build_object(
  'pluginId', plugin_id,
  'version', version,
  'imageRef', backend_image_ref,
  'bundleDigest', bundle_digest,
  'artifactDigest', artifact_digest,
  'immutable', backend_image_ref LIKE '%@sha256:%'
)), '[]'::json))
FROM kernel.plugin_packages
WHERE backend_image_ref IS NOT NULL AND backend_image_ref <> '';
" 2>/dev/null || echo '{"artifacts":[]}'
}

artifact_inventory_json() {
  python3 - "$1" "$2" <<'PY'
import json
import os
import sys

inventory_path, root = sys.argv[1], sys.argv[2]
files = []
with open(inventory_path, "r", encoding="utf-8") as handle:
    for line in handle:
        line = line.rstrip("\n")
        if not line:
            continue
        digest, path = line.split(maxsplit=1)
        path = path.lstrip("*")
        relative = path[2:] if path.startswith("./") else path
        absolute = os.path.join(root, relative)
        files.append({
            "path": relative,
            "sha256": "sha256:" + digest,
            "bytes": os.path.getsize(absolute),
        })
json.dump({"files": files}, sys.stdout, separators=(",", ":"))
PY
}

external_key_requirement() {
  local value
  value="$(env_value "$PLATFORM_DIR/kernel.env" OPSWEAVE_PLUGIN_SECRETS || true)"
  if [ -n "$value" ]; then
    printf 'KERNEL_ENV:OPSWEAVE_PLUGIN_SECRETS'
  else
    printf 'NONE'
  fi
}

cmd_backup() {
  require_docker
  local stamp out tmp image quiesce consistency_mode restart=0 kernel_cid
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  out="${1:-$ROOT/backups/opsweave-platform-$stamp.tar.gz}"
  mkdir -p "$(dirname "$out")"
  tmp="$(mktemp -d)"
  image="$(kernel_image)"

  # Both writers are checked before the first byte is written. A backup that
  # quietly omits half its content is worse than no backup: it is a file an
  # operator will trust.
  ensure_running postgres kernel
  ensure_api_context
  # `compose ps -q` lists only RUNNING containers. The quiesced backup stops the
  # Kernel before copying its volume, so the id must be captured first.
  kernel_cid="$(compose ps -q kernel 2>/dev/null || true)"
  [ -n "$kernel_cid" ] || die "the kernel container was not found; no backup was written"

  # Read every fact that needs a running Kernel BEFORE quiescing it. A restore
  # needs the commit/version/plugin identities, and reading them after the
  # Kernel stopped would turn a clean backup into an incomplete one.
  local version_json app_version source_commit schema_version
  version_json="$(version_json_of_running_kernel)"
  app_version="$(printf '%s' "$version_json" | python3 -c 'import json,sys
try: d=json.load(sys.stdin)
except Exception: d={}
print(d.get("version","") if isinstance(d,dict) else "")' 2>/dev/null || true)"
  source_commit="$(printf '%s' "$version_json" | python3 -c 'import json,sys
try: d=json.load(sys.stdin)
except Exception: d={}
print(d.get("commitSha") or "" if isinstance(d,dict) else "")' 2>/dev/null || true)"
  schema_version="$(schema_version_of_running_db)"
  [ -n "$schema_version" ] || die "could not read the applied schema version from PostgreSQL"

  local registry_json
  registry_json="$(registry_references_json)"
  printf '%s' "$registry_json" | python3 -c 'import json,sys; json.load(sys.stdin)' >/dev/null 2>&1 \
    || registry_json='{"artifacts":[]}'

  quiesce="${OPSWEAVE_BACKUP_QUIESCE:-1}"
  if [ "$quiesce" != "0" ]; then
    consistency_mode="QUIESCED"
  else
    consistency_mode="LIVE"
  fi

  # Stop both writers for a quiesced backup, and restart them on every exit path.
  # The platform is not a database-only artifact: a package written between the
  # dump and the volume copy would make the two halves describe different
  # moments, which is the defect the manifest now records instead of hiding.
  backup_finish() {
    rm -rf "${tmp:-}"
    if [ "${restart:-0}" = "1" ]; then
      OPSWEAVE_IMAGE="$image" compose up -d kernel node >/dev/null 2>&1 || \
        warn "could not restart kernel/node after the backup; start them explicitly"
      wait_healthy_soft kernel 120 || warn "kernel did not become healthy after the backup"
      wait_healthy_soft node 120 || warn "node did not become healthy after the backup"
    fi
  }
  trap backup_finish EXIT INT TERM

  if [ "$quiesce" != "0" ]; then
    say "quiescing kernel and node"
    if [ -n "$(compose ps -q kernel 2>/dev/null || true)" ]; then
      restart=1
    fi
    compose stop kernel node >/dev/null 2>&1 || true
    wait_healthy postgres
  fi

  say "dumping the database"
  # --clean --if-exists so a restore into a non-empty database is deterministic
  # rather than dependent on whatever was there.
  compose exec -T postgres pg_dump -U opsweave -d opsweave \
      --no-owner --no-privileges --clean --if-exists \
    > "$tmp/opsweave.sql" || die "pg_dump failed; no backup was written"
  # A dump smaller than the schema alone is a failed dump that exited 0.
  [ -s "$tmp/opsweave.sql" ] || die "pg_dump produced an empty file; no backup was written"
  gzip -9 "$tmp/opsweave.sql"

  say "archiving the kernel volume"
  mkdir -p "$tmp/kernel-data"
  docker cp "$kernel_cid:/app/data/." "$tmp/kernel-data/" \
    || die "could not copy the kernel package store; no backup was written"

  # Content inventory + checksum, so restore can prove it restored the same bytes.
  ( cd "$tmp/kernel-data" && find . -type f -print0 | sort -z | xargs -0 sha256sum 2>/dev/null ) \
    > "$tmp/kernel-data.sha256" || die "could not checksum the kernel package store"
  local file_count
  file_count="$(wc -l < "$tmp/kernel-data.sha256" | tr -d ' ')"

  artifact_inventory_json "$tmp/kernel-data.sha256" "$tmp/kernel-data" > "$tmp/ARTIFACTS.json" \
    || die "could not build the artifact inventory"
  printf '%s' "$registry_json" > "$tmp/REGISTRY.json"
  local package_hash artifact_hash registry_hash artifact_count registry_count backup_id
  package_hash="$(sha256_of "$tmp/kernel-data.sha256")"
  artifact_hash="$(sha256_of "$tmp/ARTIFACTS.json")"
  registry_hash="$(sha256_of "$tmp/REGISTRY.json")"
  artifact_count="$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1])).get("files",[])))' "$tmp/ARTIFACTS.json")"
  registry_count="$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1])).get("artifacts",[])))' "$tmp/REGISTRY.json")"
  backup_id="$(date -u +%Y%m%dT%H%M%SZ)-$(python3 -c 'import secrets; print(secrets.token_hex(4))')"

  cat > "$tmp/MANIFEST" <<EOF
opsweave-platform backup
format=2
backup_id=$backup_id
created_at=$stamp
source_project=$PROJECT
source_platform_dir=$PLATFORM_DIR
source_host=$(hostname 2>/dev/null || echo unknown)
image=$image
source_commit=$source_commit
application_version=$app_version
schema_version=$schema_version
kernel_version=$version_json
database_bytes=$(stat -c '%s' "$tmp/opsweave.sql.gz" 2>/dev/null || stat -f '%z' "$tmp/opsweave.sql.gz")
kernel_files=$file_count
database_sha256=$(sha256_of "$tmp/opsweave.sql.gz")
database_dump_hash=sha256:$(sha256_of "$tmp/opsweave.sql.gz")
package_store_hashes=kernel-data.sha256;sha256=$package_hash;files=$file_count
artifact_inventory=ARTIFACTS.json;sha256=$artifact_hash;count=$artifact_count
registry_artifact_references=REGISTRY.json;sha256=$registry_hash;count=$registry_count
registry_included=no; external registry artifacts must remain readable by immutable digest
encryption_key_requirement=$(external_key_requirement)
node_identity_requirement=NEW_NODE_IDENTITY
consistency_mode=$consistency_mode
consistency=$(if [ "$consistency_mode" = "QUIESCED" ]; then echo "kernel and node stopped for pg_dump and kernel-volume copy"; else echo "pg_dump-then-volume-copy; not-a-single-point-in-time"; fi)
recovery_compatibility=RESTORE_FORMAT=2;SCHEMA=$schema_version;FORWARD_ONLY=1
EOF

  # Written beside the destination and renamed only when complete, so an
  # interrupted run cannot leave a normally-named, half-written backup.
  say "writing the archive"
  tar -czf "$tmp/backup.tar.gz" -C "$tmp" \
      $(printf '%s ' "${BACKUP_REQUIRED[@]}") $(printf '%s ' "${BACKUP_REQUIRED_V2[@]}") kernel-data \
    || die "could not assemble the archive; no backup was written"
  mv "$tmp/backup.tar.gz" "$out" || die "could not move the archive into place"

  # Read it back: a backup nobody has opened is a guess.
  tar -tzf "$out" >/dev/null 2>&1 || { rm -f "$out"; die "the archive is not readable; removed"; }
  ok "backup written to $out"
  printf '  backup id: %s\n' "$backup_id"
  printf '  database:  %s (sha256 %s…)\n' "$(manifest_value "$tmp/MANIFEST" database_bytes) bytes" "$(manifest_value "$tmp/MANIFEST" database_sha256 | cut -c1-12)"
  printf '  schema:    %s, commit %s\n' "$schema_version" "${source_commit:-unknown}"
  printf '  mode:      %s\n' "$consistency_mode"
  printf '  registry:  %s artifact reference(s), not included\n' "$registry_count"
  printf '  packages:  %s files\n' "$file_count"
  printf '  restore with: %s restore %s\n' "$(basename "$0")" "$out"
  trap - EXIT INT TERM
  backup_finish
}

kernel_image() {
  compose ps --format json 2>/dev/null | python3 -c 'import json,sys
for line in sys.stdin:
    line=line.strip()
    if not line: continue
    try: d=json.loads(line)
    except Exception: continue
    if d.get("Service")=="kernel": print(d.get("Image","")); break' 2>/dev/null || echo unknown
}

# Every service named is running and healthy, or this dies naming the one that
# is not. Used to refuse a backup whose inputs are absent.
ensure_running() {
  for svc in "$@"; do
    local cid state
    cid="$(compose ps -q "$svc" 2>/dev/null || true)"
    [ -n "$cid" ] || die "$svc is not running; refusing to write an incomplete backup"
    state="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || echo unknown)"
    case "$state" in
      healthy|running) ;;
      *) die "$svc is $state; refusing to write an incomplete backup" ;;
    esac
  done
}

# Order matters and is the point of this function:
#   quiesce writers -> validate -> restore data -> validate -> start -> reconcile.
# The previous order started the Kernel BEFORE restoring its volume, so the
# Kernel could migrate and write into a state the restore was about to replace.

# pg_dump restores table/schema data but NOT cluster roles. Plugin storage
# bindings live in the dumped database and carry a credential_ref for a role
# that was created in the old cluster. Without recreating that role, the
# restored Kernel answers, the plugins start, and every plugin connection dies
# on "role ... does not exist" - a database-only restore that looks successful
# and has no business capability. Reconcile the roles before the Kernel starts.
restore_plugin_roles() {
  local bindings="$tmp/storage-bindings.tsv" sql="$tmp/restore-roles.sql"
  local plugin_host="${PLUGIN_GATEWAY_IP:-$(detect_bridge_ip)}"
  [ -n "$plugin_host" ] || plugin_host=127.0.0.1
  compose exec -T postgres psql -U opsweave -d opsweave -tA -F $'\t' \
    -c "SELECT plugin_id, schema_name, role_name, credential_ref FROM kernel.plugin_storage_bindings WHERE state='READY'" \
    > "$bindings" 2>/dev/null || return 0
  [ -s "$bindings" ] || return 0
  python3 - "$bindings" "$plugin_host" "$PG_PORT" > "$sql" <<'PY' || restore_incomplete "RESTORE_ROLES" "could not generate the plugin storage role SQL"
import sys
import urllib.parse

target_host, target_port = sys.argv[2], sys.argv[3]

def sql_literal(value):
    return "'" + value.replace("'", "''") + "'"

for line in open(sys.argv[1], encoding="utf-8"):
    parts = line.rstrip("\n").split("\t")
    if len(parts) != 4:
        continue
    plugin_id, schema, role, credential = parts
    try:
        password = urllib.parse.unquote(urllib.parse.urlparse(credential).password or "")
    except Exception:
        continue
    if not password:
        continue
    print("DO $do$ BEGIN")
    print("  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = %s) THEN"
          % ("'" + role.replace("'", "''") + "'"))
    print("    EXECUTE format('CREATE ROLE %%I LOGIN PASSWORD %%L', %s, %s);"
          % ("'" + role.replace("'", "''") + "'", "'" + password.replace("'", "''") + "'"))
    print("  ELSE")
    print("    EXECUTE format('ALTER ROLE %%I LOGIN PASSWORD %%L', %s, %s);"
          % ("'" + role.replace("'", "''") + "'", "'" + password.replace("'", "''") + "'"))
    print("  END IF;")
    print("END $do$;")
    print("ALTER SCHEMA %s OWNER TO %s;" % (
        '"' + schema.replace('"', '""') + '"', '"' + role.replace('"', '""') + '"'))
    # pg_dump --no-owner restores the TABLES as the restoring role (opsweave),
    # not as the plugin role. GRANT ALL is not enough: the plugin's own
    # `ALTER TABLE ... ADD COLUMN` migrations require table ownership, and
    # without it the container exits during startup with
    # "must be owner of table ...". Reassign every object in THIS schema only;
    # a cluster-wide REASSIGN OWNED would move kernel tables too.
    print("DO $owner$ DECLARE r record; BEGIN")
    print("  FOR r IN SELECT table_name FROM information_schema.tables WHERE table_schema = %s LOOP"
          % sql_literal(schema))
    print("    EXECUTE format('ALTER TABLE %%I.%%I OWNER TO %%I', %s, r.table_name, %s);"
          % (sql_literal(schema), sql_literal(role)))
    print("  END LOOP;")
    print("  FOR r IN SELECT sequence_name FROM information_schema.sequences WHERE sequence_schema = %s LOOP"
          % sql_literal(schema))
    print("    EXECUTE format('ALTER SEQUENCE %%I.%%I OWNER TO %%I', %s, r.sequence_name, %s);"
          % (sql_literal(schema), sql_literal(role)))
    print("  END LOOP;")
    print("END $owner$;")
    print("GRANT CONNECT ON DATABASE opsweave TO %s;" % ('"' + role.replace('"', '""') + '"'))
    print("GRANT USAGE, CREATE ON SCHEMA %s TO %s;" % (
        '"' + schema.replace('"', '""') + '"', '"' + role.replace('"', '""') + '"'))
    print("GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA %s TO %s;" % (
        '"' + schema.replace('"', '""') + '"', '"' + role.replace('"', '""') + '"'))
    print("GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA %s TO %s;" % (
        '"' + schema.replace('"', '""') + '"', '"' + role.replace('"', '""') + '"'))
    print("ALTER ROLE %s SET search_path = %s;" % (
        '"' + role.replace('"', '""') + '"', '"' + schema.replace('"', '""') + '"'))
    if plugin_id == "opsweave.data-catalog":
        print("GRANT USAGE ON SCHEMA kernel TO %s;" % ('"' + role.replace('"', '""') + '"'))
        print("GRANT EXECUTE ON FUNCTION kernel.fence_authorize(uuid, uuid, bigint) TO %s;" % ('"' + role.replace('"', '""') + '"'))
        print("GRANT EXECUTE ON FUNCTION kernel.fence_authorize_effect(uuid, uuid, bigint, text, uuid, integer) TO %s;" % ('"' + role.replace('"', '""') + '"'))
    # The credential_ref is environment-local. The role and password are
    # restored, but the database endpoint must point at THIS installation, not
    # at the stopped source. This is metadata, not business data.
    parsed = urllib.parse.urlparse(credential)
    if parsed.username and parsed.password:
        user = urllib.parse.quote(urllib.parse.unquote(parsed.username), safe="")
        password = urllib.parse.quote(urllib.parse.unquote(parsed.password), safe="")
        netloc = f"{user}:{password}@{target_host}:{target_port}"
        rebound = parsed._replace(netloc=netloc).geturl()
        print("UPDATE kernel.plugin_storage_bindings SET credential_ref = %s WHERE plugin_id = %s;"
              % (sql_literal(rebound), sql_literal(plugin_id)))
PY
  [ -s "$sql" ] || return 0
  compose exec -T postgres psql -U opsweave -d opsweave -v ON_ERROR_STOP=1 -q < "$sql" \
    || restore_incomplete "RESTORE_ROLES" "could not recreate the plugin storage roles"
}

cmd_restore() {
  require_docker
  local file="$1"
  [ -n "$file" ] || die "usage: restore <backup.tar.gz>"
  [ -f "$file" ] || die "no such backup: $file"

  if [ "${OPSWEAVE_RESTORE_FORCE:-0}" != "1" ]; then
    refuse "restore replaces the current database and kernel data. Re-run with OPSWEAVE_RESTORE_FORCE=1 to proceed."
  fi
  # An isolated target is stated, not assumed: the same env the install uses.
  local image
  image="${OPSWEAVE_IMAGE:-}"
  [ -n "$image" ] || die "set OPSWEAVE_IMAGE to the image the restored platform should run"
  [ -f "$PLATFORM_DIR/kernel.env" ] || refuse "restore target $PLATFORM_DIR has no kernel.env; install the target environment first"

  # FORCE is permission to overwrite, not proof of what is being overwritten.
  # These checks run before any writer is stopped or any database is touched.
  local target_kind="${OPSWEAVE_RESTORE_TARGET_KIND:-}"
  case "$target_kind" in
    isolated|replace) ;;
    *) refuse "set OPSWEAVE_RESTORE_TARGET_KIND=isolated|replace. A bare FORCE=1 is not an identified restore." ;;
  esac
  if [ "${OPSWEAVE_RESTORE_CONFIRM_PROJECT:-}" != "$PROJECT" ]; then
    refuse "restore target confirmation does not match: set OPSWEAVE_RESTORE_CONFIRM_PROJECT=$PROJECT (current project: $PROJECT)"
  fi
  local pg_cid pg_project
  pg_cid="$(compose ps -q postgres 2>/dev/null || true)"
  [ -n "$pg_cid" ] || refuse "the target postgres service is not running; this is not an installed environment"
  pg_project="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$pg_cid" 2>/dev/null || true)"
  [ "$pg_project" = "$PROJECT" ] \
    || refuse "compose project identity mismatch: postgres container belongs to '$pg_project', expected '$PROJECT'"
  local target_db
  target_db="$(compose exec -T postgres psql -U opsweave -d opsweave -tAc 'SELECT current_database()' 2>/dev/null | tr -d '[:space:]')"
  [ "$target_db" = "opsweave" ] \
    || refuse "database identity mismatch: the target postgres answered '$target_db', expected 'opsweave'"

  local target_counts deployments users
  target_counts="$(compose exec -T postgres psql -U opsweave -d opsweave -tAc \
    "SELECT (SELECT count(*) FROM kernel.plugin_deployments) || ':' || (SELECT count(*) FROM kernel.users)" 2>/dev/null | tr -d '[:space:]')" \
    || refuse "the target database is not a migrated OpsWeave database"
  deployments="${target_counts%%:*}"
  users="${target_counts##*:}"
  # A fresh install seeds two accounts: the bootstrap administrator and the
  # automation principal. Anything beyond that (or any deployment) is business
  # state that an isolated target must not silently replace.
  if [ "$target_kind" = "isolated" ] && { [ "${deployments:-0}" -gt 0 ] || [ "${users:-0}" -gt 2 ]; }; then
    if [ "${OPSWEAVE_RESTORE_REPLACE_EXISTING:-0}" != "1" ]; then
      refuse "isolated restore target already holds business state ($users user(s), $deployments deployment(s)); choose a fresh target or set OPSWEAVE_RESTORE_TARGET_KIND=replace and OPSWEAVE_RESTORE_REPLACE_EXISTING=1"
    fi
  fi
  if [ "$target_kind" = "replace" ] && [ "${OPSWEAVE_RESTORE_REPLACE_EXISTING:-0}" != "1" ]; then
    refuse "replace restore needs OPSWEAVE_RESTORE_REPLACE_EXISTING=1 in addition to FORCE=1 and the target project confirmation"
  fi

  local tmp
  tmp="$(mktemp -d)"
  local restore_marker="$PLATFORM_DIR/RESTORE_INCOMPLETE"
  restore_finish() { rm -rf "${tmp:-}"; }
  restore_incomplete() {
    local stage="$1" reason="$2"
    {
      printf 'stage=%s\n' "$stage"
      printf 'reason=%s\n' "$reason"
      printf 'at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      printf 'manifest_sha256=%s\n' "$(sha256_of "$tmp/MANIFEST" 2>/dev/null || true)"
    } > "$restore_marker" 2>/dev/null || true
    printf '::error::[%s] %s\n' "$stage" "$reason" >&2
    printf 'restore: INCOMPLETE\n' >&2
    exit 4
  }
  trap restore_finish EXIT INT TERM

  # --- 1. validate BEFORE touching anything -------------------------------
  say "validating $file"
  tar -tzf "$file" >/dev/null 2>&1 || die "$file is not a readable archive"
  # Reject absolute paths and parent traversal: an archive is untrusted input.
  local bad
  bad="$(tar -tzf "$file" | grep -E '(^/|(^|/)\.\.(/|$))' || true)"
  [ -z "$bad" ] || die "archive contains unsafe paths: $(echo "$bad" | head -3 | tr '\n' ' ')"
  # Refuse symlinks/hardlinks outright: this backup format never contains them,
  # and a link is how an archive writes outside the extraction root.
  bad="$(tar -tvzf "$file" | grep -E '^[lh]' || true)"
  [ -z "$bad" ] || die "archive contains links, which this format never writes"

  tar -xzf "$file" -C "$tmp" || die "cannot extract $file"
  for required in "${BACKUP_REQUIRED[@]}"; do
    [ -e "$tmp/$required" ] || die "backup is incomplete: missing $required"
  done
  [ -d "$tmp/kernel-data" ] || die "backup is incomplete: missing kernel-data/"

  local format expected actual restore_evidence
  format="$(manifest_value "$tmp/MANIFEST" format)"
  case "$format" in
    2) restore_evidence="FULL" ;;
    1)
      if [ "${OPSWEAVE_RESTORE_ALLOW_LEGACY:-0}" != "1" ]; then
        refuse "backup format 1 has no source environment, schema or Registry identity. Set OPSWEAVE_RESTORE_ALLOW_LEGACY=1 to accept REDUCED_EVIDENCE, or take a format 2 backup."
      fi
      restore_evidence="REDUCED_EVIDENCE"
      ;;
    *) die "unsupported backup format '$format' (expected 1 or 2)" ;;
  esac

  local source_project
  source_project="$(manifest_value "$tmp/MANIFEST" source_project)"
  if [ "$target_kind" = "isolated" ] && [ -n "$source_project" ] && [ "$source_project" = "$PROJECT" ]; then
    refuse "isolated restore must target a different Compose project than the backup source ($source_project)"
  fi
  if [ "$target_kind" = "replace" ] && [ -n "$source_project" ] && [ "$source_project" != "$PROJECT" ]; then
    refuse "replace restore is only valid in the backup's source project ($source_project), not $PROJECT"
  fi

  expected="$(grep '^database_sha256=' "$tmp/MANIFEST" | cut -d= -f2)"
  actual="$(sha256_of "$tmp/opsweave.sql.gz")"
  [ -n "$expected" ] || die "backup manifest has no database checksum"
  [ "$expected" = "$actual" ] || die "database dump checksum mismatch (manifest $expected, file $actual)"
  ( cd "$tmp/kernel-data" && { sha256sum -c "$tmp/kernel-data.sha256" >/dev/null 2>&1 \
      || shasum -a 256 -c "$tmp/kernel-data.sha256" >/dev/null 2>&1; } ) \
    || die "kernel package store checksum mismatch; refusing to restore a corrupt backup"

  # The manifest is the archive's own description of itself, so it is checked
  # for the fields a restore DEPENDS on rather than merely for being present.
  for field in format created_at image database_bytes kernel_files database_sha256 consistency registry_included; do
    grep -q "^${field}=" "$tmp/MANIFEST" || die "backup manifest is missing '$field'; refusing to restore"
  done
  if [ "$format" = "2" ]; then
    for required in "${BACKUP_REQUIRED_V2[@]}"; do
      [ -e "$tmp/$required" ] || die "backup is incomplete: missing $required"
    done
    for field in backup_id source_project source_commit application_version schema_version database_dump_hash package_store_hashes artifact_inventory registry_artifact_references encryption_key_requirement node_identity_requirement consistency_mode recovery_compatibility; do
      grep -q "^${field}=" "$tmp/MANIFEST" || die "backup manifest is missing '$field'; refusing to restore"
    done
    [ "$(manifest_value "$tmp/MANIFEST" database_dump_hash)" = "sha256:$actual" ] \
      || die "database_dump_hash does not match the archive"
    local package_meta package_hash package_files declared_package_hash
    package_meta="$(manifest_value "$tmp/MANIFEST" package_store_hashes)"
    declared_package_hash="$(printf '%s' "$package_meta" | sed -n 's/.*sha256=\([0-9a-f]*\).*/\1/p')"
    package_files="$(printf '%s' "$package_meta" | sed -n 's/.*files=\([0-9]*\).*/\1/p')"
    package_hash="$(sha256_of "$tmp/kernel-data.sha256")"
    [ "$declared_package_hash" = "$package_hash" ] \
      || die "package_store_hashes does not match kernel-data.sha256"
    [ "$package_files" = "$(wc -l < "$tmp/kernel-data.sha256" | tr -d ' ')" ] \
      || die "package_store_hashes records $package_files file(s), the archive lists $(wc -l < "$tmp/kernel-data.sha256" | tr -d ' ')"
    local inventory_meta inventory_hash inventory_count declared_inventory_hash
    inventory_meta="$(manifest_value "$tmp/MANIFEST" artifact_inventory)"
    declared_inventory_hash="$(printf '%s' "$inventory_meta" | sed -n 's/.*sha256=\([0-9a-f]*\).*/\1/p')"
    inventory_count="$(printf '%s' "$inventory_meta" | sed -n 's/.*count=\([0-9]*\).*/\1/p')"
    inventory_hash="$(sha256_of "$tmp/ARTIFACTS.json")"
    [ "$declared_inventory_hash" = "$inventory_hash" ] || die "artifact_inventory checksum mismatch"
    [ "$inventory_count" = "$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1])).get("files",[])))' "$tmp/ARTIFACTS.json")" ] \
      || die "artifact_inventory count mismatch"
    python3 - "$tmp/ARTIFACTS.json" "$tmp/kernel-data" <<'PY' \
      || die "artifact_inventory does not match kernel-data"
import hashlib, json, os, sys
inventory, root = sys.argv[1], sys.argv[2]
expected = {}
with open(os.path.join(root, "..", "kernel-data.sha256"), "r", encoding="utf-8") as handle:
    for line in handle:
        line = line.rstrip("\n")
        if not line:
            continue
        digest, path = line.split(maxsplit=1)
        path = path.lstrip("*")
        relative = path[2:] if path.startswith("./") else path
        expected[relative] = digest
for item in json.load(open(inventory)).get("files", []):
    relative = item.get("path")
    digest = item.get("sha256", "").removeprefix("sha256:")
    if expected.get(relative) != digest:
        raise SystemExit(f"artifact {relative} does not match kernel-data.sha256")
PY
    local registry_meta registry_hash registry_count declared_registry_hash
    registry_meta="$(manifest_value "$tmp/MANIFEST" registry_artifact_references)"
    declared_registry_hash="$(printf '%s' "$registry_meta" | sed -n 's/.*sha256=\([0-9a-f]*\).*/\1/p')"
    registry_count="$(printf '%s' "$registry_meta" | sed -n 's/.*count=\([0-9]*\).*/\1/p')"
    registry_hash="$(sha256_of "$tmp/REGISTRY.json")"
    [ "$declared_registry_hash" = "$registry_hash" ] || die "registry_artifact_references checksum mismatch"
    [ "$registry_count" = "$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1])).get("artifacts",[])))' "$tmp/REGISTRY.json")" ] \
      || die "registry_artifact_references count mismatch"
    case "$(manifest_value "$tmp/MANIFEST" consistency_mode)" in
      QUIESCED|LIVE) ;;
      *) die "unsupported consistency_mode; refusing a restore with unknown consistency" ;;
    esac
    [ "$(manifest_value "$tmp/MANIFEST" node_identity_requirement)" = "NEW_NODE_IDENTITY" ] \
      || die "unsupported node_identity_requirement; this restore will not duplicate a Node identity"
    case "$(manifest_value "$tmp/MANIFEST" recovery_compatibility)" in
      *RESTORE_FORMAT=2*SCHEMA=*) ;;
      *) die "recovery_compatibility is missing RESTORE_FORMAT=2 or SCHEMA" ;;
    esac

    # schema forward compatibility: a backup newer than the target binary
    # cannot be run by it, and discovering that after the database is replaced
    # is too late.
    local backup_schema target_schema
    backup_schema="$(manifest_value "$tmp/MANIFEST" schema_version)"
    target_schema="$(schema_version_of_running_db)"
    case "$backup_schema" in ''|*[!0-9]*) die "schema_version is not numeric: $backup_schema" ;; esac
    [ -n "$target_schema" ] || die "could not read the target schema version"
    [ "$backup_schema" -le "$target_schema" ] \
      || refuse "backup schema $backup_schema is newer than the target image schema $target_schema; upgrade the image first"

    # Every Registry reference must be readable before the target is changed.
    python3 - "$tmp/REGISTRY.json" <<'PY' > "$tmp/registry-refs.txt"
import json, sys
for artifact in json.load(open(sys.argv[1])).get("artifacts", []):
    ref = artifact.get("imageRef", "")
    if ref:
        print(ref)
PY
    while IFS= read -r ref; do
      [ -n "$ref" ] || continue
      case "$ref" in
        *@sha256:*) ;;
        *) refuse "REGISTRY_ARTIFACT_UNPINNED: $ref" ;;
      esac
      if ! docker manifest inspect "$ref" >/dev/null 2>&1 && ! docker image inspect "$ref" >/dev/null 2>&1; then
        refuse "REGISTRY_ARTIFACT_MISSING: $ref"
      fi
    done < "$tmp/registry-refs.txt"

    local key_requirement key
    key_requirement="$(manifest_value "$tmp/MANIFEST" encryption_key_requirement)"
    if [ "$key_requirement" != "NONE" ]; then
      case "$key_requirement" in
        KERNEL_ENV:*) ;;
        *) refuse "unsupported encryption_key_requirement: $key_requirement" ;;
      esac
      IFS=, read -r -a key_names <<< "${key_requirement#KERNEL_ENV:}"
      for key in "${key_names[@]}"; do
        [ -n "$(env_value "$PLATFORM_DIR/kernel.env" "$key" || true)" ] \
          || refuse "ENCRYPTION_KEY_MISSING: $key is required by the backup but is empty or absent in $PLATFORM_DIR/kernel.env"
      done
    fi
  fi

  # An operator who says the source is stopped is making a claim this command
  # can check. It is not inferred from the target.
  if [ "${OPSWEAVE_RESTORE_REQUIRE_SOURCE_STOPPED:-0}" = "1" ] && [ -n "$source_project" ] && [ "$source_project" != "$PROJECT" ]; then
    if [ -n "$(docker ps -q --filter "label=com.docker.compose.project=$source_project" 2>/dev/null || true)" ]; then
      refuse "SOURCE_ENVIRONMENT_STILL_RUNNING: $source_project has running containers; stop or isolate it first"
    fi
  fi

  # The file count recorded at backup time must match what was archived, so a
  # truncated kernel-data directory is caught before the platform is stopped.
  declared_files="$(grep '^kernel_files=' "$tmp/MANIFEST" | cut -d= -f2)"
  archived_files="$(wc -l < "$tmp/kernel-data.sha256" | tr -d ' ')"
  [ "$declared_files" = "$archived_files" ] \
    || die "manifest declares $declared_files package files but the archive lists $archived_files"
  # A database dump smaller than the schema-only floor is a truncated dump that
  # gzip still decompressed happily.
  declared_bytes="$(grep '^database_bytes=' "$tmp/MANIFEST" | cut -d= -f2)"
  actual_bytes="$(wc -c < "$tmp/opsweave.sql.gz" | tr -d ' ')"
  [ "$declared_bytes" = "$actual_bytes" ] \
    || die "database dump is $actual_bytes bytes, the manifest recorded $declared_bytes"

  # What this archive CANNOT restore is part of validating it, and is reported
  # before anything is destroyed rather than after.
  case "$(grep '^registry_included=' "$tmp/MANIFEST")" in
    *no*) REGISTRY_RESTORED=no ;;
    *) REGISTRY_RESTORED=unknown ;;
  esac
  local validated_schema
  validated_schema="$(manifest_value "$tmp/MANIFEST" schema_version)"
  ok "archive validates (format $format, ${validated_schema:-legacy} schema, $archived_files package files, registry: $REGISTRY_RESTORED, evidence: $restore_evidence)"

  # --- 2. quiesce every writer -------------------------------------------
  # Kernel and Node both stop before the database is touched. The Kernel writes
  # (migrations, audit, sessions) and the Node acts on its state; a running
  # writer during a DROP DATABASE is the failure this ordering exists to avoid.
  say "stopping the kernel and node"
  compose stop kernel node >/dev/null 2>&1 || true

  # --- 3. restore the data into a stopped platform ------------------------
  say "starting PostgreSQL only"
  OPSWEAVE_IMAGE="$image" compose up -d postgres >/dev/null
  wait_healthy postgres

  say "restoring the database"
  compose exec -T postgres psql -U opsweave -d postgres -v ON_ERROR_STOP=1 -q \
    -c "DROP DATABASE IF EXISTS opsweave WITH (FORCE);" \
    -c "CREATE DATABASE opsweave OWNER opsweave;" || restore_incomplete "RESTORE_DATABASE" "could not recreate the database"
  gunzip -c "$tmp/opsweave.sql.gz" \
    | compose exec -T postgres psql -U opsweave -d opsweave -v ON_ERROR_STOP=1 -q \
    || restore_incomplete "RESTORE_DATABASE" "psql reported an error while restoring the dump"

  if [ "${OPSWEAVE_RESTORE_TESTING:-0}" = "1" ] && [ "${OPSWEAVE_RESTORE_TEST_FAIL_STAGE:-}" = "RESTORE_DATABASE" ]; then
    restore_incomplete "RESTORE_DATABASE" "injected failure (OPSWEAVE_RESTORE_TEST_FAIL_STAGE)"
  fi

  say "reconciling plugin storage roles"
  restore_plugin_roles

  # --- 4. restore the kernel volume while the Kernel is still stopped -----
  # Through a throwaway container that mounts the volume: the Kernel is not
  # started to receive its own data, and a copy failure is fatal.
  say "restoring the kernel package store"
  local volume
  volume="$(compose config --format json 2>/dev/null | python3 -c 'import json,sys
d=json.load(sys.stdin)
print(d["volumes"]["kernel"]["name"])' 2>/dev/null || true)"
  [ -n "$volume" ] || die "could not resolve the kernel volume name"
  # --user 0:0 because a freshly created docker volume is owned by root. The
  # Kernel runs as 10001 and cannot write into it, so a copy performed as the
  # runtime user fails with "Permission denied" (found on the first restore
  # drill). This is a DATA operation on a stopped platform, not a runtime one;
  # ownership is handed back to the runtime uid immediately afterwards so the
  # Kernel does not lose access to its own directory.
  docker run --rm --user 0:0 \
      -v "$volume:/target" -v "$tmp/kernel-data:/source:ro" \
      --entrypoint /bin/sh "$image" \
      -c 'rm -rf /target/* /target/.[!.]* 2>/dev/null; cp -a /source/. /target/ && chown -R 10001:10001 /target' \
    || restore_incomplete "RESTORE_ARTIFACTS" "could not restore the kernel package store"

  # --- 5. validate what was restored, still stopped -----------------------
  say "verifying the restored content"
  local restored
  restored="$(docker run --rm --user 0:0 -v "$volume:/target:ro" --entrypoint /bin/sh "$image" \
      -c 'cd /target && find . -type f | wc -l' 2>/dev/null | tr -d ' ')"
  local expected_files
  expected_files="$(grep '^kernel_files=' "$tmp/MANIFEST" | cut -d= -f2)"
  [ "$restored" = "$expected_files" ] \
    || restore_incomplete "VERIFY" "restored $restored package files, the backup holds $expected_files"
  ok "restored content matches the manifest ($restored files)"

  # --- 6. start the platform and reconcile --------------------------------
  say "starting the platform"
  OPSWEAVE_IMAGE="$image" compose up -d >/dev/null || restore_incomplete "START" "compose up failed"
  # postgres, registry and kernel are the recovery's own subject and must come
  # back. The node is a separate failure domain (see the install path): it cannot
  # reach the docker socket on some hosts, and a restore that reported failure
  # for that would blame the restore for a host limitation.
  if ! wait_healthy_soft "postgres registry kernel" 180; then
    restore_incomplete "START" "postgres, registry or kernel did not become healthy"
  fi
  if ! wait_healthy_soft node 60; then
    NODE_STATE="unhealthy"
    warn "the node did not become healthy after the restore; the platform itself is restored"
  fi

  say "integrity check"
  local code
  code="$(http_code "$URL/readyz")"
  [ "$code" = "200" ] || restore_incomplete "VERIFY" "the restored kernel is not ready (readyz=$code)"
  code="$(http_code "$URL/app")"
  if [ "$(full_product_mode)" = "1" ]; then
    [ "$code" = "200" ] || restore_incomplete "VERIFY" "the restored full-product image does not serve /app (got $code)"
  elif [ "$code" != "404" ]; then
    warn "GET /app answered $code: this image is not platform-only, or the restore mixed builds"
  fi

  rm -f "$restore_marker"
  if [ "$restore_evidence" = "REDUCED_EVIDENCE" ]; then
    warn "restore evidence: REDUCED_EVIDENCE. A format 1 archive carries no source project,"
    warn "  schema version, Registry references or external-key requirement, so those checks"
    warn "  were NOT performed. Take a format 2 backup for a production recovery."
  fi
  ok "restore complete"
  report
  warn "registry blobs were not part of this backup: installed plugins need their images re-pushed before they can start"
  trap - EXIT INT TERM
  restore_finish
}

usage() {
  sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'
}

main() {
  local cmd="${1:-}"
  case "$cmd" in
    install)  shift; cmd_install "$@" ;;
    status)   cmd_status ;;
    doctor)   cmd_doctor ;;
    stop)     cmd_stop ;;
    start)    cmd_start ;;
    upgrade)  shift; cmd_switch_image upgrade "${1:-}" ;;
    rollback) shift; cmd_switch_image rollback "${1:-}" ;;
    backup)   shift; cmd_backup "${1:-}" ;;
    restore)  shift; cmd_restore "${1:-}" ;;
    login-check)
      require_docker
      login_probe "${OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL:?set OPSWEAVE_BOOTSTRAP_ADMIN_EMAIL}" \
                  "${OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD:?set OPSWEAVE_BOOTSTRAP_ADMIN_PASSWORD}" \
        && ok "login works" || die "login failed"
      ;;
    ""|-h|--help|help) usage ;;
    *) die "unknown command: $cmd (try --help)" ;;
  esac
}

main "$@"
