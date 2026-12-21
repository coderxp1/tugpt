#!/usr/bin/env sh
#
# deploy/staging-preflight.test.sh
#
# Fixture tests for deploy/staging-preflight.sh. A stub `docker`
# (injected through the script's DOCKER_CMD seam) answers the network,
# compose-render, and caddy-validate calls from fixtures; the env
# files are real temp files so the permission and isolation checks run
# for real.
#
# Cases: the all-good run passes; a staging env pointing at the
# production Supabase URL fails env-isolation; a rendered config with
# the web service on the production network fails compose-render; a
# missing edge network fails edge-network; a missing production env
# file fails BOTH env-isolation and caddy-validate (the fail-open
# regression: they used to skip, and the script could exit 0); an
# empty TUGPT_DOMAIN fails caddy-validate; a rendered config with the
# credential broker at two replicas, or with no broker service at
# all, fails broker-single-instance; a service without resource
# limits fails resource-limits; an active service on the production
# network fails network-isolation; an active service mounting a
# production path fails mount-isolation; limit VALUES are validated
# (limits pids -1 and cpus/memory "0" fail resource-limits); a
# non-member service on staging-broker-int fails network-isolation;
# mounts of /etc/tugpt-staging or /root fail mount-isolation;
# reservations never count as limits in either direction
# (reservations-only, masked-zero and split-key renders fail,
# sound limits with zero reservations pass); a non-broker service on
# staging-broker-egress fails network-isolation; a profile-gated
# service carrying a production env file fails production-paths while
# the corrected gated shape (staging env files) passes it; env_file sources are
# captured in both rendered shapes (short string and the long form
# whose path sits on the list dash line), as are dash-line volume
# sources. The stub records every `docker run` invocation, and the
# suite asserts caddy-validate runs under the pinned image digest
# (Batch 06) — never the bare floating tag.
#
# Run: sh deploy/staging-preflight.test.sh   (exit 0 = all cases pass)

set -u

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
PREFLIGHT="$SCRIPT_DIR/staging-preflight.sh"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

failures=0
expect() {
    # expect <description> <wanted-exit> <actual-exit> <wanted-substring> <output>
    if [ "$2" != "$3" ]; then
        printf 'FAIL %s: exit %s, wanted %s\n' "$1" "$3" "$2"
        failures=$((failures + 1))
        return
    fi
    case "$5" in
        *"$4"*) printf 'ok   %s\n' "$1" ;;
        *)
            printf 'FAIL %s: output missing "%s"\n' "$1" "$4"
            failures=$((failures + 1))
            ;;
    esac
}

# --- stub docker -----------------------------------------------------------------
cat > "$TMP/docker-stub" <<'STUB'
#!/bin/sh
# Answers from $FIXTURE_DIR: net (ok|missing), render (good|poisoned), caddy (ok|bad)
# A compose invocation whose -f files live under $FIXTURE_DIR/installed/
# renders render-installed.yml instead (the F3 definitions-dir cases).
case "$1" in
    network)
        [ "$(cat "$FIXTURE_DIR/net")" = "ok" ]
        ;;
    compose)
        for a in "$@"; do
            case "$a" in
                "$FIXTURE_DIR/installed/"*)
                    cat "$FIXTURE_DIR/render-installed.yml"
                    exit 0
                    ;;
            esac
        done
        cat "$FIXTURE_DIR/render-$(cat "$FIXTURE_DIR/render").yml"
        ;;
    run)
        printf '%s\n' "$*" >> "$FIXTURE_DIR/run-calls.log"
        [ "$(cat "$FIXTURE_DIR/caddy")" = "ok" ]
        ;;
    *)
        echo "stub: unexpected args: $*" >&2
        exit 2
        ;;
esac
STUB
chmod +x "$TMP/docker-stub"

# --- installed-definitions fixtures (F3) -------------------------------------------
# The definitions directory the mechanism would point preflight at:
# dummy definition files (the stub renders fixtures, not these) plus
# the render the stub serves for them, set per case.
mkdir -p "$TMP/installed"
printf 'services: {}\n' > "$TMP/installed/docker-compose.yml"
printf 'services: {}\n' > "$TMP/installed/docker-compose.staging.yml"
printf '# fixture installed caddyfile\n' > "$TMP/installed/Caddyfile"

# --- rendered-config fixtures -------------------------------------------------------
cat > "$TMP/render-good.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 512
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    networks:
      staging-broker-egress: null
      staging-broker-int: null
YAML
cat > "$TMP/render-broker2rep.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 2
    networks:
      staging-broker-egress: null
      staging-broker-int: null
YAML
cat > "$TMP/render-brokermissing.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
YAML
cat > "$TMP/render-nolimits.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    networks:
      staging-edge:
        aliases:
          - staging-web
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
YAML
cat > "$TMP/render-prodnet.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 512
    networks:
      staging-edge:
        aliases:
          - staging-web
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
  rogue:
    image: rogue
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 100
    networks:
      tugpt:
YAML
cat > "$TMP/render-prodmount.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 512
    networks:
      staging-edge:
        aliases:
          - staging-web
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
    volumes:
      - type: bind
        source: /etc/tugpt/web.env
        target: /run/secrets/web.env
YAML
cat > "$TMP/render-poisoned.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    networks:
      tugpt:
        aliases:
          - staging-web
    ports:
      - mode: ingress
        target: 3000
        published: "3002"
YAML
cat > "$TMP/render-extraport.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: "always"
    networks:
      staging-edge:
        aliases:
          - staging-web
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3003"
YAML
cat > "$TMP/render-extranet.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    networks:
      staging-edge:
        aliases:
          - staging-web
      tugpt-extra:
        aliases:
          - staging-web
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
YAML
# F1: every limit KEY is present, but the broker's limits pids is -1 —
# Compose's documented spelling of unlimited. A presence-only gate
# certifies this render; a value-validating gate must refuse it.
cat > "$TMP/render-pidsunlimited.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 512
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: -1
    networks:
      staging-broker-egress: null
      staging-broker-int: null
YAML
# F1: web's cpus and memory are present but "0" — again, keys without
# bounds. Must fail resource-limits on VALUES.
cat > "$TMP/render-zerolimits.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "0"
          memory: "0"
          pids: 512
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    networks:
      staging-broker-egress: null
      staging-broker-int: null
YAML
# F5: a third, arbitrary ACTIVE service attached to the broker-internal
# network. staging-broker-int is members-only (web + credential-broker);
# a name-only exception would wave this through.
cat > "$TMP/render-roguebroker.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 512
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    networks:
      staging-broker-egress: null
      staging-broker-int: null
  rogue:
    image: rogue
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 100
    networks:
      staging-broker-int: null
YAML
# Broker egress amendment: a third, arbitrary ACTIVE service attached
# to the broker's egress network. staging-broker-egress is broker-only
# (scoped exactly like F5's staging-broker-int exception); a name-only
# exception would wave this through.
cat > "$TMP/render-rogueegress.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 512
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    networks:
      staging-broker-egress: null
      staging-broker-int: null
  rogue:
    image: rogue
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 100
    networks:
      staging-broker-egress: null
YAML
# F6: an active service bind-mounting the staging SECRETS directory
# itself (and /root) — paths the original four-entry denylist missed.
cat > "$TMP/render-badmounts.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 512
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    networks:
      staging-broker-egress: null
      staging-broker-int: null
  rogue:
    image: rogue
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 100
    networks:
      staging-edge: null
    volumes:
      - type: bind
        source: /etc/tugpt-staging
        target: /run/secrets/staging
      - type: bind
        source: /root
        target: /host-root
YAML
# F1 residual: web's deploy.resources carries ONLY reservations —
# no limits at all. A reservation bounds nothing; a capture that
# does not distinguish the subsections certifies this render.
cat > "$TMP/render-resonly.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          pids: 512
        reservations:
          cpus: "1"
          memory: 1073741824
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    networks:
      staging-broker-egress: null
      staging-broker-int: null
YAML
# F1 residual: web's limits cpus is "0" (unbounded) but a positive
# reservations cpus follows it. A last-assignment-wins capture over
# both subsections reads the reservation and passes the service.
cat > "$TMP/render-maskedzero.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "0"
          memory: 1073741824
          pids: 512
        reservations:
          cpus: "2"
          memory: 1073741824
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    networks:
      staging-broker-egress: null
      staging-broker-int: null
YAML
# F1 residual (other direction): web's limits are sound and its
# reservations are "0". Reservations are not limits, so this render
# must PASS — a capture reading reservations as limits refuses it.
cat > "$TMP/render-respass.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 512
        reservations:
          cpus: "0"
          memory: "0"
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    networks:
      staging-broker-egress: null
      staging-broker-int: null
YAML
# F1 residual: split keys — web's limits carry cpus only; memory
# exists only under reservations, so memory is in fact unbounded.
cat > "$TMP/render-splitlimits.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "1"
          pids: 512
        reservations:
          memory: 1073741824
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    networks:
      staging-broker-egress: null
      staging-broker-int: null
YAML
# F6 residual: web's env_file in the real rendered long form — the
# path sits on the list dash line — pointing at the staging secrets
# directory. The continuation-only capture never sees this path.
cat > "$TMP/render-envdashbad.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 512
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
    env_file:
      - path: /etc/tugpt-staging/web.env
        required: true
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    networks:
      staging-broker-egress: null
      staging-broker-int: null
YAML
# F6 residual: the same dash-line env_file shape pointing at a path
# outside the denylist must pass — the capture feeds the denylist,
# it does not refuse the shape itself.
cat > "$TMP/render-envdashok.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 512
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
    env_file:
      - path: /opt/tugpt-staging/web.env
        required: true
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    networks:
      staging-broker-egress: null
      staging-broker-int: null
YAML
# F6 residual: env_file in the older short-string render form,
# pointing at production's env file. Already captured before the
# fix; locked in so the dash-line work cannot regress it.
cat > "$TMP/render-envshortbad.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 512
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
    env_file:
      - /etc/tugpt/web.env
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    networks:
      staging-broker-egress: null
      staging-broker-int: null
YAML
# F6 residual: a bind mount whose source sits on the list dash line
# (the same rendered shape as env_file's path) pointing at
# production's env file.
cat > "$TMP/render-voldashbad.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 512
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
    volumes:
      - source: /etc/tugpt/web.env
        target: /run/secrets/web.env
        type: bind
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    networks:
      staging-broker-egress: null
      staging-broker-int: null
YAML

# D-1: a PROFILE-GATED worker still carrying the production worker
# env file (the shape the base file + old overlay actually rendered).
# mount-isolation exempts gated services — they cannot start — but
# production-paths judges every service in the full render.
cat > "$TMP/render-gatedprod.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 512
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    networks:
      staging-broker-egress: null
      staging-broker-int: null
  whatsapp-worker:
    image: tugpt-worker-staging
    restart: 'unless-stopped'
    profiles:
      - staging-disabled
    deploy:
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    env_file:
      - path: /etc/tugpt/worker.env
        required: true
YAML
# D-1: the corrected shape — every gated service (the four workers
# and the caddy) on staging env files. Must pass every check.
cat > "$TMP/render-gatedok.yml" <<'YAML'
services:
  web:
    image: tugpt-web-staging
    restart: 'no'
    deploy:
      resources:
        limits:
          cpus: "1"
          memory: 1073741824
          pids: 512
    networks:
      staging-edge:
        aliases:
          - staging-web
      staging-broker-int: null
    ports:
      - mode: ingress
        host_ip: 127.0.0.1
        target: 3000
        published: "3002"
  credential-broker:
    image: tugpt-worker-staging
    restart: 'no'
    deploy:
      replicas: 1
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    networks:
      staging-broker-egress: null
      staging-broker-int: null
  whatsapp-worker:
    image: tugpt-worker-staging
    restart: 'no'
    profiles:
      - staging-disabled
    deploy:
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    env_file:
      - path: /etc/tugpt-staging/worker.env
        required: true
  draft-worker:
    image: tugpt-worker-staging
    restart: 'no'
    profiles:
      - staging-disabled
    deploy:
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    env_file:
      - path: /etc/tugpt-staging/worker.env
        required: true
  transcription-worker:
    image: tugpt-worker-staging
    restart: 'no'
    profiles:
      - staging-disabled
    deploy:
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    env_file:
      - path: /etc/tugpt-staging/worker.env
        required: true
  platform-media-worker:
    image: tugpt-worker-staging
    restart: 'no'
    profiles:
      - staging-disabled
    deploy:
      resources:
        limits:
          cpus: 0.5
          memory: 512M
          pids: 256
    env_file:
      - path: /etc/tugpt-staging/worker.env
        required: true
  caddy:
    image: caddy:2-alpine
    restart: 'no'
    profiles:
      - staging-disabled
    deploy:
      resources:
        limits:
          cpus: 0.5
          memory: 256M
          pids: 128
    env_file:
      - path: /etc/tugpt-staging/web.env
        required: true
YAML

# --- env fixtures -------------------------------------------------------------------
printf 'NEXT_PUBLIC_SUPABASE_URL=https://prodref.supabase.co\nTUGPT_DOMAIN=dashboard.tugpt.pro\n' > "$TMP/prod.env"
printf 'NEXT_PUBLIC_SUPABASE_URL=https://stagingref.supabase.co\n' > "$TMP/staging.env"
chmod 600 "$TMP/staging.env"

run_case() {
    FIXTURE_DIR="$TMP" TUGPT_STAGING_PREFLIGHT_TEST_SEAMS=1 \
    DOCKER_CMD="$TMP/docker-stub" \
    STAGING_ENV_FILE="$TMP/staging.env" PROD_ENV_FILE="${PROD_ENV_OVERRIDE:-$TMP/prod.env}" \
    CHECKOUT_DIR="$TMP" \
    TUGPT_STAGING_DEFINITIONS_DIR="${DEFINITIONS_DIR_OVERRIDE-}" \
        sh "$PREFLIGHT" 2>&1
}

# Case 1: everything correct.
printf 'ok\n' > "$TMP/net"; printf 'good\n' > "$TMP/render"; printf 'ok\n' > "$TMP/caddy"
rm -f "$TMP/run-calls.log"
out=$(run_case); rc=$?
expect "all-good passes" 0 "$rc" "all checks passed" "$out"

# Case 1b (Batch 06): the caddy-validate run must use the pinned image
# digest — the same digest pinned in tugpt-staging-deploy.sh — and no
# run invocation may carry the bare floating tag. The digest is
# hardcoded here on purpose: changing the pin must be a deliberate act
# that updates this expectation too.
CADDY_PIN_EXPECT='caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0'
if grep -q "$CADDY_PIN_EXPECT caddy validate" "$TMP/run-calls.log" 2>/dev/null; then
    printf 'ok   %s\n' "caddy-validate runs under the pinned image digest (Batch 06)"
else
    printf 'FAIL %s\n' "caddy-validate runs under the pinned image digest (Batch 06)"
    failures=$((failures + 1))
fi
if grep -Eq 'caddy:2-alpine( |$)' "$TMP/run-calls.log" 2>/dev/null; then
    printf 'FAIL %s\n' "no run invocation uses the bare floating caddy tag (Batch 06)"
    failures=$((failures + 1))
else
    printf 'ok   %s\n' "no run invocation uses the bare floating caddy tag (Batch 06)"
fi

# Case 2: staging env points at the production project.
printf 'NEXT_PUBLIC_SUPABASE_URL=https://prodref.supabase.co\n' > "$TMP/staging.env"
chmod 600 "$TMP/staging.env"
out=$(run_case); rc=$?
expect "same Supabase URL fails env-isolation" 1 "$rc" "FAIL env-isolation" "$out"
printf 'NEXT_PUBLIC_SUPABASE_URL=https://stagingref.supabase.co\n' > "$TMP/staging.env"
chmod 600 "$TMP/staging.env"

# Case 3: rendered config puts web on the production network.
printf 'poisoned\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "production network in render fails compose-render" 1 "$rc" "FAIL compose-render" "$out"
printf 'good\n' > "$TMP/render"

# Case 4: edge network missing.
printf 'missing\n' > "$TMP/net"
out=$(run_case); rc=$?
expect "missing edge network fails edge-network" 1 "$rc" "FAIL edge-network" "$out"
printf 'ok\n' > "$TMP/net"

# Case 5: an extra published port (and a non-"no" restart policy) in the render.
printf 'extraport\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "extra published port fails compose-render" 1 "$rc" "FAIL compose-render" "$out"
printf 'good\n' > "$TMP/render"

# Case 6: Caddyfile does not validate.
printf 'bad\n' > "$TMP/caddy"
out=$(run_case); rc=$?
expect "invalid Caddyfile fails caddy-validate" 1 "$rc" "FAIL caddy-validate" "$out"
printf 'ok\n' > "$TMP/caddy"

# Case 7: staging env file with loose permissions.
chmod 644 "$TMP/staging.env"
out=$(run_case); rc=$?
expect "world-readable staging env fails env-file" 1 "$rc" "FAIL env-file" "$out"
chmod 600 "$TMP/staging.env"

# Case 8: staging env file missing entirely.
mv "$TMP/staging.env" "$TMP/staging.env.away"
out=$(run_case); rc=$?
expect "missing staging env fails env-file" 1 "$rc" "FAIL env-file" "$out"
mv "$TMP/staging.env.away" "$TMP/staging.env"

# Case 9: production env file missing. Regression test for the
# fail-open defect: env-isolation and caddy-validate used to SKIP
# here, letting the script exit 0 with two critical checks unrun.
# Both must now FAIL and the script must exit non-zero.
PROD_ENV_OVERRIDE="$TMP/prod-missing.env"
out=$(run_case); rc=$?
expect "missing production env fails env-isolation (no skip)" 1 "$rc" "FAIL env-isolation" "$out"
expect "missing production env fails caddy-validate (no skip)" 1 "$rc" "FAIL caddy-validate" "$out"
case "$out" in
    *"all checks passed"*)
        printf 'FAIL missing production env must never report success\n'
        failures=$((failures + 1))
        ;;
    *) printf 'ok   missing production env never reports success\n' ;;
esac
unset PROD_ENV_OVERRIDE

# Case 10: production env file present but TUGPT_DOMAIN missing —
# caddy-validate must FAIL (validation cannot run), not skip or pass.
printf 'NEXT_PUBLIC_SUPABASE_URL=https://prodref.supabase.co\n' > "$TMP/prod-nodomain.env"
PROD_ENV_OVERRIDE="$TMP/prod-nodomain.env"
out=$(run_case); rc=$?
expect "empty TUGPT_DOMAIN fails caddy-validate" 1 "$rc" "FAIL caddy-validate" "$out"
unset PROD_ENV_OVERRIDE

# Case 11: hostile inherited environment, WITHOUT the test opt-in.
# An "evil" DOCKER_CMD that records its own invocation, plus env-file
# paths pointing at the passing fixtures and a bogus CHECKOUT_DIR.
# In real-use mode the script must ignore all of it: the evil binary
# never runs, the fixture env files (which would pass) are never
# consulted — the forced production paths do not exist in this
# sandbox, so the run fails closed with FAIL env-file.
cat > "$TMP/docker-evil" <<'EVIL'
#!/bin/sh
printf 'evil docker invoked: %s\n' "$*" >> "$FIXTURE_DIR/evil.log"
exit 0
EVIL
chmod +x "$TMP/docker-evil"
rm -f "$TMP/evil.log"
out=$(FIXTURE_DIR="$TMP" DOCKER_CMD="$TMP/docker-evil" \
    DOCKER_HOST="tcp://127.0.0.1:9999" DOCKER_CONTEXT="evil" \
    STAGING_ENV_FILE="$TMP/staging.env" PROD_ENV_FILE="$TMP/prod.env" \
    CHECKOUT_DIR="/nonexistent-dir" \
    sh "$PREFLIGHT" 2>&1); rc=$?
if [ -e "$TMP/evil.log" ]; then
    printf 'FAIL inherited DOCKER_CMD was executed in real-use mode\n'
    failures=$((failures + 1))
else
    printf 'ok   inherited DOCKER_CMD is ignored in real-use mode\n'
fi
expect "hostile inheritance still fails closed (forced env paths)" 1 "$rc" "FAIL env-file" "$out"
case "$out" in
    *"test seams enabled"*)
        printf 'FAIL test seams reported enabled without the opt-in\n'
        failures=$((failures + 1))
        ;;
    *) printf 'ok   test seams stay off without the opt-in\n' ;;
esac

# Case 12: production env file present, TUGPT_DOMAIN present, but
# NEXT_PUBLIC_SUPABASE_URL missing entirely. env-isolation must
# FAIL: differing from an empty production value proves nothing.
printf 'TUGPT_DOMAIN=dashboard.tugpt.pro\n' > "$TMP/prod-nourl.env"
PROD_ENV_OVERRIDE="$TMP/prod-nourl.env"
out=$(run_case); rc=$?
expect "missing production URL fails env-isolation" 1 "$rc" "FAIL env-isolation" "$out"
case "$out" in
    *"all checks passed"*)
        printf 'FAIL missing production URL must never report success\n'
        failures=$((failures + 1))
        ;;
    *) printf 'ok   missing production URL never reports success\n' ;;
esac
unset PROD_ENV_OVERRIDE

# Case 13: same, with the production URL present but empty.
printf 'NEXT_PUBLIC_SUPABASE_URL=\nTUGPT_DOMAIN=dashboard.tugpt.pro\n' > "$TMP/prod-emptyurl.env"
PROD_ENV_OVERRIDE="$TMP/prod-emptyurl.env"
out=$(run_case); rc=$?
expect "empty production URL fails env-isolation" 1 "$rc" "FAIL env-isolation" "$out"
unset PROD_ENV_OVERRIDE

# Case 14: rendered config attaches web to staging-edge AND an
# unexpected second network. The exact-set assertion must reject it
# (presence + tugpt-absence checks would have let this through).
printf 'extranet\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "extra network in render fails compose-render" 1 "$rc" "FAIL compose-render" "$out"
printf 'good\n' > "$TMP/render"

# Case 15: rendered config pins the credential broker to TWO replicas.
# broker-single-instance must FAIL (the pin is exactly 1; the broker
# process's own startup lock is the backstop, not the gate).
printf 'broker2rep\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "two broker replicas fails broker-single-instance" 1 "$rc" "FAIL broker-single-instance" "$out"
printf 'good\n' > "$TMP/render"

# Case 16: rendered config has NO credential-broker service at all.
# Absence is a failure, not a skip: staging is broker-inclusive since
# the broker amendment.
printf 'brokermissing\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "missing broker service fails broker-single-instance" 1 "$rc" "FAIL broker-single-instance" "$out"
printf 'good\n' > "$TMP/render"

# Case 17 (§14.5): a service without resource limits in the render
# fails resource-limits, even though every older check passes it.
printf 'nolimits\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "missing resource limits fails resource-limits" 1 "$rc" "FAIL resource-limits" "$out"
printf 'good\n' > "$TMP/render"

# Case 18 (§14.6): a second ACTIVE service on the production network
# fails network-isolation (the web-only compose-render check cannot
# see it).
printf 'prodnet\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "active service on production network fails network-isolation" 1 "$rc" "FAIL network-isolation" "$out"
printf 'good\n' > "$TMP/render"

# Case 19 (§14.6): an active service bind-mounting a production path
# fails mount-isolation.
printf 'prodmount\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "production path mount fails mount-isolation" 1 "$rc" "FAIL mount-isolation" "$out"
printf 'good\n' > "$TMP/render"

# Case 20 (F1): limits pids: -1 is Compose's unlimited. The keys are all
# present; only value validation can refuse this render.
printf 'pidsunlimited\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "pids_limit -1 (unlimited) fails resource-limits" 1 "$rc" "FAIL resource-limits" "$out"
expect "pids_limit -1 is reported as unbounded, not missing" 1 "$rc" "non-positive (unbounded) limits: pids_limit=-1" "$out"
printf 'good\n' > "$TMP/render"

# Case 21 (F1): cpus "0" / memory "0" are present keys that bound
# nothing. Must fail resource-limits on values.
printf 'zerolimits\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "zero cpus/memory fails resource-limits" 1 "$rc" "FAIL resource-limits" "$out"
expect "zero limits are reported as unbounded, not missing" 1 "$rc" "non-positive (unbounded) limits" "$out"
printf 'good\n' > "$TMP/render"

# Case 22 (F5): an arbitrary active service on staging-broker-int.
# The network is members-only; the rogue service is not a member.
printf 'roguebroker\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "non-member service on staging-broker-int fails network-isolation" 1 "$rc" "FAIL network-isolation" "$out"
printf 'good\n' > "$TMP/render"

# Case 23 (F6): bind mounts of /etc/tugpt-staging (the staging secrets
# directory itself) and /root fail mount-isolation.
printf 'badmounts\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "staging-secrets and /root mounts fail mount-isolation" 1 "$rc" "FAIL mount-isolation" "$out"
printf 'good\n' > "$TMP/render"

# Case 24 (F3): pointed at the INSTALLED definitions, the semantic
# checks judge THAT artifact — the one a deploy would execute — not
# the checkout's own files. Here the checkout render is good but the
# installed definitions render without limits: resource-limits must
# fail. With sound installed definitions, the same setup passes.
cp "$TMP/render-nolimits.yml" "$TMP/render-installed.yml"
DEFINITIONS_DIR_OVERRIDE="$TMP/installed"
out=$(run_case); rc=$?
expect "divergent installed definitions fail resource-limits (F3)" 1 "$rc" "FAIL resource-limits" "$out"
cp "$TMP/render-good.yml" "$TMP/render-installed.yml"
out=$(run_case); rc=$?
expect "sound installed definitions pass with definitions dir set (F3)" 0 "$rc" "all checks passed" "$out"
unset DEFINITIONS_DIR_OVERRIDE

# Case 25 (F1 residual): reservations only, no limits at all. A
# reservation is not a bound; resource-limits must report the keys
# as MISSING, not read the reservation values.
printf 'resonly\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "reservations-only service fails resource-limits" 1 "$rc" "FAIL resource-limits" "$out"
expect "reservations are not read as limits (keys reported missing)" 1 "$rc" "lacks limits: cpus memory" "$out"
printf 'good\n' > "$TMP/render"

# Case 26 (F1 residual): a zero limit masked by a positive
# reservation. The gate must judge the LIMITS value: unbounded.
printf 'maskedzero\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "zero limit masked by reservation fails resource-limits" 1 "$rc" "FAIL resource-limits" "$out"
expect "masked zero limit is reported as unbounded" 1 "$rc" "non-positive (unbounded) limits: cpus=\"0\"" "$out"
printf 'good\n' > "$TMP/render"

# Case 27 (F1 residual): sound limits with zero reservations must
# PASS — reservations are ignored entirely, in both directions.
printf 'respass\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "sound limits with zero reservations passes" 0 "$rc" "all checks passed" "$out"
printf 'good\n' > "$TMP/render"

# Case 28 (F1 residual): split keys — memory exists only under
# reservations, so it is unbounded and reported missing.
printf 'splitlimits\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "memory only in reservations fails resource-limits" 1 "$rc" "FAIL resource-limits" "$out"
expect "split-key memory is reported missing, not reserved" 1 "$rc" "lacks limits: memory" "$out"
printf 'good\n' > "$TMP/render"

# Case 29 (F6 residual): env_file in the real rendered long form —
# path on the dash line — pointing into the staging secrets dir.
printf 'envdashbad\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "dash-line env_file to staging secrets fails mount-isolation" 1 "$rc" "FAIL mount-isolation" "$out"
expect "dash-line env_file path is named in the violation" 1 "$rc" "mounts forbidden host path /etc/tugpt-staging/web.env" "$out"
printf 'good\n' > "$TMP/render"

# Case 30 (F6 residual): the same dash-line shape pointing outside
# the denylist passes; the shape is captured, not refused.
printf 'envdashok\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "dash-line env_file to an allowed path passes" 0 "$rc" "all checks passed" "$out"
printf 'good\n' > "$TMP/render"

# Case 31 (F6 residual): env_file in the short-string form pointing
# at production's env file still fails mount-isolation.
printf 'envshortbad\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "short-string env_file to production env fails mount-isolation" 1 "$rc" "FAIL mount-isolation" "$out"
printf 'good\n' > "$TMP/render"

# Case 32 (F6 residual): a bind mount whose source sits on the dash
# line, pointing at production's env file, fails mount-isolation.
printf 'voldashbad\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "dash-line volume source to production env fails mount-isolation" 1 "$rc" "FAIL mount-isolation" "$out"
printf 'good\n' > "$TMP/render"

# Case 33 (broker egress amendment): an arbitrary active service on
# staging-broker-egress. The egress network is broker-only; the rogue
# service is not the broker.
printf 'rogueegress\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "non-broker service on staging-broker-egress fails network-isolation" 1 "$rc" "FAIL network-isolation" "$out"
printf 'good\n' > "$TMP/render"

# Case 34 (D-1): a PROFILE-GATED worker still carrying the production
# worker env file. mount-isolation exempts gated services (they
# cannot start), but production-paths judges every service in the
# full render: the reference must fail, and the path must be named.
printf 'gatedprod\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "gated worker on production env fails production-paths" 1 "$rc" "FAIL production-paths" "$out"
expect "production path is named in the violation" 1 "$rc" "references production path /etc/tugpt/worker.env" "$out"
printf 'good\n' > "$TMP/render"

# Case 35 (D-1): the corrected shape — gated workers and the gated
# caddy on staging env files — passes every check.
printf 'gatedok\n' > "$TMP/render"
out=$(run_case); rc=$?
expect "gated services on staging env pass" 0 "$rc" "all checks passed" "$out"
printf 'good\n' > "$TMP/render"

# Final (Batch 06): across EVERY case above, no `docker run` invocation
# may have used the bare floating tag — the pin has no fallback path.
if grep -Eq 'caddy:2-alpine( |$)' "$TMP/run-calls.log" 2>/dev/null; then
    printf 'FAIL %s\n' "no case fell back to the bare floating caddy tag (Batch 06)"
    failures=$((failures + 1))
else
    printf 'ok   %s\n' "no case fell back to the bare floating caddy tag (Batch 06)"
fi

if [ "$failures" -gt 0 ]; then
    printf 'staging-preflight.test: %s case(s) FAILED\n' "$failures"
    exit 1
fi
printf 'staging-preflight.test: all cases passed\n'
exit 0
