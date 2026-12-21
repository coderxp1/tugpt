#!/usr/bin/env sh
#
# deploy/staging-preflight.sh
#
# The staging deployment gate, as something that runs.
#
# The staging hosting plan (and PR #9) name three validations that must
# pass on the host before the staging stack is started for the first
# time: the merged Compose configuration must render as intended, the
# Caddyfile must validate, and staging must be provably isolated from
# production's environment. As prose, each of those is a step a tired
# operator can skim. This script performs them and exits non-zero if
# any one fails, so the deploy procedure can chain on its exit code.
#
# It changes nothing on the host. It reads two env files' *values* only
# to compare one field (the Supabase URL) for equality; no value is
# ever printed. Every check either passes or fails — there are no
# skips: a check that cannot run (a missing file, an empty value) is
# a failed check, because a gate that can be bypassed by absence is
# not a gate.
#
# Checks:
#   env-file       /etc/tugpt-staging/web.env exists, mode 600, root-owned
#   env-isolation  staging's Supabase URL is set and differs from
#                  production's — the practical tripwire against
#                  pointing staging at the production database project
#   edge-network   the tugpt-staging-edge network exists (created once
#                  by hand at deploy time; this script never creates it)
#   compose-render the merged staging config renders, and the web
#                  service is exactly as designed: attached to exactly
#                  the staging-edge and staging-broker-int networks
#                  (never the production `tugpt` network), one
#                  published port, loopback 3002 only, restart "no"
#   broker-single-instance
#                  the credential-broker service exists in the rendered
#                  config and is pinned exactly as designed: deploy
#                  replicas exactly 1, no scale key, no published ports,
#                  restart "no", attached to exactly the
#                  staging-broker-int network (the sealed web-to-broker
#                  channel) and the staging-broker-egress network (the
#                  broker-only egress its hosted database requires;
#                  never staging-edge, never the production `tugpt`
#                  network)
#   resource-limits EVERY service in the merged render — active or
#                  profile-gated — carries cpu, memory and pids limits
#                  with POSITIVE values, so nothing staging can start
#                  is unbounded (§14.5). The values are validated, not
#                  just the keys: pids_limit -1 and cpus/memory "0"
#                  are Compose's spellings of *unlimited* and fail
#                  exactly like a missing key (review finding F1).
#                  Only deploy.resources.limits count: reservations
#                  render at the same indents but bound nothing, and
#                  are ignored entirely (F1 residual).
#   network-isolation every ACTIVE (non-profile-gated) service joins
#                  only staging-scoped networks (staging-edge, the
#                  project default, or a *-internal network) — never
#                  the production `tugpt` network (§14.6). Two explicit
#                  exceptions, each scoped to exactly its member
#                  services: staging-broker-int, the broker-internal
#                  network from the broker amendment (internal: true,
#                  members web + credential-broker only), whose name
#                  predates the *-internal convention and is pinned
#                  verbatim by the broker-single-instance check above;
#                  it is allowlisted in the check below for the web and
#                  credential-broker services ONLY — any other service
#                  found on it is a violation (review finding F5). And
#                  staging-broker-egress, the broker-only egress
#                  network (BROKER-STARTUP-CORRECTION.md): allowlisted
#                  for the credential-broker service ONLY — any other
#                  service found on it is a violation, for the same
#                  members-only reason.
#   mount-isolation every ACTIVE service's bind mounts and env files
#                  stay out of production and host-critical paths
#                  (/etc/tugpt, /etc/tugpt-staging, /srv/tugpt-staging,
#                  the deploy definitions directory, the Docker socket,
#                  /, /root, /home) (§14.6, review finding F6). Both
#                  rendered env_file shapes are captured — the plain
#                  string item and the long form, whose path sits on
#                  the list dash line (F6 residual).
#                  Profile-gated services are inert — they cannot
#                  start — and become subject to all three checks the
#                  moment their gate is removed.
#   production-paths no service in the FULL render (every profile
#                  enabled, gated or not) references a host path
#                  under /etc/tugpt/ — env file or bind-mount source
#                  (D-1, STAGING-READINESS-REVIEW.md: the gated
#                  workers carried the production worker env file and
#                  the gated caddy the production web env file; the
#                  profile gate was the only protection). Judged on
#                  a second render (--profile "*",
#                  --no-env-resolution) because the main render omits
#                  gated services entirely and resolves env files
#                  into environment values, hiding the paths.
#   caddy-validate the Caddyfile under validation (the installed
#                  definitions' when the mechanism invokes this script;
#                  the checkout's own otherwise) validates under the
#                  caddy image, with production's TUGPT_DOMAIN
#
# Usage (on the host, from the staging checkout, as root):
#
#   sudo sh deploy/staging-preflight.sh
#
# Invoked as `sh <path>` rather than `./<path>`, like check-host.sh:
# the executable bit does not survive every path this file travels.
#
# Exit codes: 0 nothing failed, 1 at least one FAIL, 2 could not run.
#
# deploy/staging-preflight.test.sh exercises these checks against
# fixtures. Run it after changing anything below.

set -u   # deliberately NOT -e: one failing check must not end the run

# --- environment hardening -----------------------------------------------------
# In real use this gate runs against exactly the production layout:
# the system docker binary (resolved through a pinned PATH), the
# checkout this script ships in, and the two canonical env-file
# paths. Inherited DOCKER_CMD / CHECKOUT_DIR / STAGING_ENV_FILE /
# PROD_ENV_FILE values are discarded, and Docker's own target
# variables (DOCKER_HOST / DOCKER_CONTEXT / DOCKER_CONFIG) are
# unset, so no inherited environment can redirect what is being
# validated or where the validation points.
#
# The seams survive only behind the explicit test opt-in
# (TUGPT_STAGING_PREFLIGHT_TEST_SEAMS=1), which the fixture test sets
# and which prints a warning when active. It is never set by the
# runbook invocation, and there is no reason to set it on the host.
if [ "${TUGPT_STAGING_PREFLIGHT_TEST_SEAMS:-}" = "1" ]; then
    printf 'staging-preflight: WARNING: test seams enabled; not for host use\n' >&2
    # Each is a command line, word-split on use.
    DOCKER_CMD=${DOCKER_CMD:-docker}
    STAGING_ENV_FILE=${STAGING_ENV_FILE:-/etc/tugpt-staging/web.env}
    PROD_ENV_FILE=${PROD_ENV_FILE:-/etc/tugpt/web.env}
    CHECKOUT_DIR=${CHECKOUT_DIR:-$(cd "$(dirname "$0")/.." && pwd)}
else
    unset DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
    export PATH
    DOCKER_CMD=docker
    STAGING_ENV_FILE=/etc/tugpt-staging/web.env
    PROD_ENV_FILE=/etc/tugpt/web.env
    CHECKOUT_DIR=$(cd "$(dirname "$0")/.." && pwd)
fi

# Pinned Caddy image for the caddy-validate check below (Batch 06):
# digest form only, never the bare floating tag — a tag can be
# repointed upstream, which would silently change the validator binary
# this gate trusts. If the pinned image cannot be pulled, the check
# fails; there is no fallback to the tag. The digest is the
# caddy:2-alpine manifest-list (OCI index) digest, read from
# registry-1.docker.io and cross-checked against the Docker Hub tag
# API on 2026-12-11; both agreed. tugpt-staging-deploy.sh carries the
# same pin for its caddy-reload validation.
CADDY_IMAGE_PIN='caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0'

# --- definitions under validation (F3) -------------------------------------------
# The semantic checks below must validate the definitions the deploy
# mechanism actually EXECUTES — the installed, manifest-covered files
# in the deploy config directory — not merely this checkout's copies:
# the two artifact sets are produced by independent operator acts (the
# installer's pinned commit vs the allowlist) and can legitimately
# diverge, and a gate that certifies the artifact that is NOT executed
# certifies nothing. The mechanism names the installed definitions via
# TUGPT_STAGING_DEFINITIONS_DIR when it invokes this script (under a
# scrubbed environment, F2, so the value is the mechanism's own).
# Standalone runbook use leaves it unset and validates the checkout's
# own files, as before.
if [ -n "${TUGPT_STAGING_DEFINITIONS_DIR:-}" ]; then
    COMPOSE_BASE_FILE=$TUGPT_STAGING_DEFINITIONS_DIR/docker-compose.yml
    COMPOSE_STAGING_FILE=$TUGPT_STAGING_DEFINITIONS_DIR/docker-compose.staging.yml
    CADDYFILE_PATH=$TUGPT_STAGING_DEFINITIONS_DIR/Caddyfile
else
    COMPOSE_BASE_FILE=$CHECKOUT_DIR/docker-compose.yml
    COMPOSE_STAGING_FILE=$CHECKOUT_DIR/docker-compose.staging.yml
    CADDYFILE_PATH=$CHECKOUT_DIR/deploy/caddy/Caddyfile
fi

fails=0
pass() { printf 'ok   %s\n' "$1"; }
fail() { printf 'FAIL %s: %s\n' "$1" "$2"; fails=$((fails + 1)); }

# env_value FILE KEY -> prints the value of KEY=... (last assignment wins).
# The caller must treat the result as a secret: compare, never print.
env_value() {
    grep -E "^$2=" "$1" 2>/dev/null | tail -n 1 | cut -d= -f2-
}

# --- env-file ----------------------------------------------------------------
if [ ! -f "$STAGING_ENV_FILE" ]; then
    fail env-file "$STAGING_ENV_FILE does not exist; staging secrets are not provisioned (that is a separate approval gate)"
else
    mode=$(stat -c '%a' "$STAGING_ENV_FILE" 2>/dev/null || echo '?')
    owner=$(stat -c '%U' "$STAGING_ENV_FILE" 2>/dev/null || echo '?')
    if [ "$mode" = "600" ] && [ "$owner" = "root" ]; then
        pass env-file
    else
        fail env-file "$STAGING_ENV_FILE is mode $mode owner $owner; expected 600 root (production env files are held to the same rule)"
    fi
fi

# --- env-isolation -------------------------------------------------------------
# Fail-closed by design: if either file is missing, the comparison
# cannot be made, and an unverifiable isolation is a FAILED isolation
# — never a skip. (The first revision skipped here, which let the
# script exit 0 with this check and caddy-validate unrun when the
# production env file was absent. That was a fail-open defect; the
# fixture test now covers it.)
if [ ! -f "$STAGING_ENV_FILE" ]; then
    fail env-isolation "staging env file is missing, so its Supabase URL cannot be compared against production's"
elif [ ! -f "$PROD_ENV_FILE" ]; then
    fail env-isolation "$PROD_ENV_FILE is missing, so the staging Supabase URL cannot be compared against production's"
else
    staging_url=$(env_value "$STAGING_ENV_FILE" NEXT_PUBLIC_SUPABASE_URL)
    prod_url=$(env_value "$PROD_ENV_FILE" NEXT_PUBLIC_SUPABASE_URL)
    if [ -z "$staging_url" ]; then
        fail env-isolation "NEXT_PUBLIC_SUPABASE_URL is empty in the staging env file"
    elif [ -z "$prod_url" ]; then
        fail env-isolation "NEXT_PUBLIC_SUPABASE_URL is empty in the production env file, so there is no production value to differ from; isolation is unverifiable"
    elif [ "$staging_url" = "$prod_url" ]; then
        fail env-isolation "staging's Supabase URL is IDENTICAL to production's; staging must use its own Supabase project"
    else
        pass env-isolation
    fi
fi

# --- edge-network ---------------------------------------------------------------
# Word-splitting of $DOCKER_CMD is the documented test seam.
# shellcheck disable=SC2086
if $DOCKER_CMD network inspect tugpt-staging-edge >/dev/null 2>&1; then
    pass edge-network
else
    fail edge-network "network tugpt-staging-edge does not exist; create it once (docker network create tugpt-staging-edge) BEFORE starting anything, production included — the base compose file explains why"
fi

# --- compose-render --------------------------------------------------------------
# --project-directory pins the checkout (the release, when the mechanism
# invokes this script) as the project directory — the same invocation
# shape the mechanism's compose() executes with — while the -f files
# are the DEFINITIONS under validation (F3). --env-file supplies the
# interpolation the base file's ${NEXT_PUBLIC_*:?} guards require (F7):
# the values are read by the Compose client for interpolation only and
# are never printed by this script; without a source for them the
# render itself fails, closed.
rendered=$(
    # shellcheck disable=SC2086
    $DOCKER_CMD compose --project-directory "$CHECKOUT_DIR" -p tugpt-staging \
        --env-file "$STAGING_ENV_FILE" \
        -f "$COMPOSE_BASE_FILE" -f "$COMPOSE_STAGING_FILE" config 2>/dev/null
) || rendered=""
if [ -z "$rendered" ]; then
    fail compose-render "docker compose config did not render; run it by hand against $COMPOSE_BASE_FILE + $COMPOSE_STAGING_FILE and read the error"
else
    # The web service's block: from its two-space key to the next one.
    web_block=$(printf '%s\n' "$rendered" | awk '
        /^  web:/ { in_web = 1; print; next }
        /^  [a-z]/ { in_web = 0 }
        in_web { print }
    ')
    render_fails=0
    # The network set must be EXACTLY {staging-edge, staging-broker-int}:
    # presence of staging-edge plus absence of tugpt (the first
    # revision's checks) would still admit any other additional
    # network. Extract the keys of web's networks mapping and compare
    # the whole set.
    nets=$(printf '%s\n' "$web_block" | awk '
        /^    networks:/ { in_nets = 1; next }
        /^    [a-z]/ { in_nets = 0 }
        in_nets && /^      [^ ]/ {
            line = $0
            sub(/^      /, "", line)
            sub(/:.*/, "", line)
            print line
        }
    ')
    nets_joined=$(printf '%s' "$nets" | sort | tr '\n' ' ')
    nets_joined=${nets_joined% }
    if [ "$nets_joined" != "staging-broker-int staging-edge" ]; then
        fail compose-render "web is attached to networks [$nets_joined]; expected exactly [staging-broker-int staging-edge]"
        render_fails=1
    fi
    published_count=$(printf '%s\n' "$web_block" | grep -c 'published:' || true)
    if [ "$published_count" != "1" ]; then
        fail compose-render "web publishes $published_count ports in the rendered config; expected exactly 1"
        render_fails=1
    fi
    if ! printf '%s\n' "$web_block" | grep -q 'host_ip: 127.0.0.1'; then
        fail compose-render "web's published port is not bound to 127.0.0.1 in the rendered config"
        render_fails=1
    fi
    if ! printf '%s\n' "$web_block" | grep -q 'published: "3002"'; then
        fail compose-render "web's published port is not 3002 in the rendered config"
        render_fails=1
    fi
    if ! printf '%s\n' "$web_block" | grep -qE "restart: [\"']no[\"']"; then
        fail compose-render "web's restart policy is not \"no\" in the rendered config"
        render_fails=1
    fi
    [ "$render_fails" = "0" ] && pass compose-render
fi

# --- broker-single-instance ---------------------------------------------------------
# The broker staging amendment (readiness doc §2.2): the credential
# broker must exist in the rendered config, pinned to exactly one
# replica, publishing nothing, on the broker-internal network only.
# Absence is a failure, not a skip — since the amendment, staging is
# broker-inclusive by definition, and a render without the broker means
# the wrong files were merged. The broker process ALSO enforces the
# pin at startup (Postgres advisory lock); this check exists so a bad
# configuration is rejected before anything starts, not after.
if [ -z "$rendered" ]; then
    fail broker-single-instance "docker compose config did not render, so the credential-broker service cannot be verified"
else
    broker_block=$(printf '%s\n' "$rendered" | awk '
        /^  credential-broker:/ { in_broker = 1; print; next }
        /^  [a-z]/ { in_broker = 0 }
        in_broker { print }
    ')
    broker_fails=0
    if [ -z "$broker_block" ]; then
        fail broker-single-instance "no credential-broker service in the rendered config; staging is broker-inclusive since the broker amendment — the wrong compose files were merged"
        broker_fails=1
    else
        replicas=$(printf '%s\n' "$broker_block" | grep -E '^[[:space:]]+replicas:' | head -n 1 | tr -dc '0-9')
        if [ "$replicas" != "1" ]; then
            fail broker-single-instance "credential-broker deploy replicas is [${replicas:-missing}]; expected exactly 1 (paul's staging condition: the broker runs as one replica, pinned)"
            broker_fails=1
        fi
        if printf '%s\n' "$broker_block" | grep -qE '^[[:space:]]+scale:'; then
            fail broker-single-instance "credential-broker carries a scale key; scaling the broker is not a supported configuration"
            broker_fails=1
        fi
        broker_published=$(printf '%s\n' "$broker_block" | grep -c 'published:' || true)
        if [ "$broker_published" != "0" ]; then
            fail broker-single-instance "credential-broker publishes $broker_published port(s) in the rendered config; expected none, ever"
            broker_fails=1
        fi
        if ! printf '%s\n' "$broker_block" | grep -qE "restart: [\"']no[\"']"; then
            fail broker-single-instance "credential-broker restart policy is not \"no\" in the rendered config"
            broker_fails=1
        fi
        broker_nets=$(printf '%s\n' "$broker_block" | awk '
            /^    networks:/ { in_nets = 1; next }
            /^    [a-z]/ { in_nets = 0 }
            in_nets && /^      [^ ]/ {
                line = $0
                sub(/^      /, "", line)
                sub(/:.*/, "", line)
                print line
            }
        ')
        broker_nets_joined=$(printf '%s' "$broker_nets" | sort | tr '\n' ' ')
        broker_nets_joined=${broker_nets_joined% }
        if [ "$broker_nets_joined" != "staging-broker-egress staging-broker-int" ]; then
            fail broker-single-instance "credential-broker is attached to networks [$broker_nets_joined]; expected exactly [staging-broker-egress staging-broker-int] (the sealed broker-internal network plus the broker-only egress its hosted database requires; never staging-edge, never the production tugpt network)"
            broker_fails=1
        fi
    fi
    [ "$broker_fails" = "0" ] && pass broker-single-instance
fi

# --- service isolation & limits (§14.5/§14.6) --------------------------------------
# Two awk passes over the rendered config: the first summarises each
# service (gate state, limit flags, networks, host-path sources), the
# second turns the summary into violations. Evaluating in awk keeps
# the verdicts in one place and out of POSIX sh's pipeline subshells.
# Network allowlist note: alongside staging-edge, the project default
# and *-internal networks, the network-isolation verdict explicitly
# allows staging-broker-int — the broker-internal network (internal:
# true; members web + credential-broker only) whose name predates the
# *-internal convention and is pinned verbatim by the
# broker-single-instance check above. The exception is scoped to those
# two member services (F5): any other service on that network is a
# violation. Allowlisting the exact name for exactly its members
# preserves the isolation property (no production network, nothing
# else) without renaming a network other checks and the Compose file
# already depend on. The same members-only discipline applies to
# staging-broker-egress, the broker-only egress network: it is
# allowlisted for credential-broker alone, so the gate keeps proving
# that no other service can take the broker's one route off the
# staging networks.
if [ -z "$rendered" ]; then
    fail resource-limits "no rendered config to inspect"
    fail network-isolation "no rendered config to inspect"
    fail mount-isolation "no rendered config to inspect"
else
    svc_summary=$(printf '%s\n' "$rendered" | awk '
        function trimq(v) { gsub(/"/, "", v); sub(/^[ ]+/, "", v); sub(/[ ]+$/, "", v); return v }
        # A limit only bounds a service if its VALUE is a positive
        # quantity: pids_limit -1 is Compose unlimited, and a cpus or
        # memory of 0 (or a value that does not parse as a quantity at
        # all) bounds nothing. Presence of the key proves nothing (F1).
        function pos_num(v) { v = trimq(v); return (v ~ /^-?[0-9]+(\.[0-9]+)?$/) && (v + 0) > 0 }
        function pos_mem(v) {
            v = trimq(v)
            if (v ~ /^[0-9]+$/) return (v + 0) > 0
            if (v ~ /^[0-9]+(\.[0-9]+)?[kKmMgG][bB]?$/) { sub(/[kKmMgG][bB]?$/, "", v); return (v + 0) > 0 }
            return 0
        }
        function pos_pids(v) { v = trimq(v); return (v ~ /^[0-9]+$/) && (v + 0) > 0 }
        function flush() {
            if (name == "") return
            printf "SVC %s gated=%d %d:%d:%s %d:%d:%s %d:%d:%s nets=%s\n", name, gated, \
                (cpusv != ""), pos_num(cpusv), (cpusv == "" ? "-" : cpusv), \
                (memv != ""), pos_mem(memv), (memv == "" ? "-" : memv), \
                (pidsv != ""), pos_pids(pidsv), (pidsv == "" ? "-" : pidsv), \
                (nets == "" ? "-" : nets)
            name = ""; gated = 0; cpusv = ""; memv = ""; pidsv = ""; nets = ""; in_nets = 0; in_prof = 0; in_dep = 0; in_res = 0; in_lim = 0
        }
        /^services:/ { in_svc = 1; next }
        /^[^ ]/ { if (in_svc) { flush(); in_svc = 0 } }
        in_svc && /^  [^ ]/ {
            flush()
            name = $0; sub(/^  /, "", name); sub(/:$/, "", name)
            next
        }
        in_svc && name != "" {
            if ($0 ~ /^    profiles:/) { in_prof = 1; in_nets = 0; in_dep = 0; in_res = 0; in_lim = 0; next }
            if ($0 ~ /^    networks:/) { in_nets = 1; in_prof = 0; in_dep = 0; in_res = 0; in_lim = 0; next }
            if ($0 ~ /^    [^ ]/) { in_nets = 0; in_prof = 0; in_dep = ($0 ~ /^    deploy:$/); in_res = 0; in_lim = 0 }
            # Only deploy.resources.limits bound a service.
            # deploy.resources.reservations render at the same indents
            # and bound nothing, so the limits subsection is tracked
            # explicitly and cpus/memory are captured only inside it —
            # a reservations value must never be read as a limit, in
            # either direction (F1 residual: a reservations-only
            # service, and a zero limit masked by a positive
            # reservation, both passed a subsection-blind capture).
            if (in_dep && $0 ~ /^      [^ ]/) { in_res = ($0 ~ /^      resources:$/); in_lim = 0 }
            if (in_res && $0 ~ /^        [^ ]/) in_lim = ($0 ~ /^        limits:$/)
            if (in_prof && $0 ~ /^      - /) gated = 1
            if (in_nets && $0 ~ /^      [^ ]/) {
                k = $0; sub(/^      /, "", k); sub(/:.*/, "", k)
                nets = (nets == "" ? k : nets "," k)
            }
            if (in_lim && $0 ~ /^          cpus:/) cpusv = $NF
            if (in_lim && $0 ~ /^          memory:/) memv = $NF
            if (in_lim && $0 ~ /^          pids:/) pidsv = $NF
            if ($0 ~ /^        source: /) {
                v = $0; sub(/^        source: /, "", v); gsub(/"/, "", v)
                printf "SRC %s %s\n", name, v
            }
            if ($0 ~ /^        path: \//) {
                v = $0; sub(/^        path: /, "", v); gsub(/"/, "", v)
                printf "SRC %s %s\n", name, v
            }
            # Compose renders a list-of-mappings entry with its first
            # key on the dash line: env_file long form renders as
            # "      - path: /abs/path" (path is its first key),
            # which neither the continuation pattern above nor
            # the plain "- /" pattern below can see (F6 residual).
            # A volume entry whose source lands on the dash line has
            # the same shape; capture both so every host-path source
            # reaches the mount-isolation denylist.
            if ($0 ~ /^      - path: \//) {
                v = $0; sub(/^      - path: /, "", v); gsub(/"/, "", v)
                printf "SRC %s %s\n", name, v
            }
            if ($0 ~ /^      - source: \//) {
                v = $0; sub(/^      - source: /, "", v); gsub(/"/, "", v)
                printf "SRC %s %s\n", name, v
            }
            if ($0 ~ /^      - \//) {
                v = $0; sub(/^      - /, "", v); sub(/:.*/, "", v); gsub(/"/, "", v)
                printf "SRC %s %s\n", name, v
            }
        }
        END { if (in_svc) flush() }
    ')
    violations=$(printf '%s\n' "$svc_summary" | awk '
        $1 == "SVC" {
            gated[$2] = ($3 == "gated=1")
            # Limit fields are present:valid:raw triples (F1): a key
            # that is present but non-positive is an UNBOUNDED service
            # wearing a limit costume, and is reported as such, not as
            # a missing key.
            split($4, cp, ":"); split($5, mm, ":"); split($6, pp, ":")
            miss = ""; bad = ""
            if (cp[1] == 0) miss = miss "cpus "; else if (cp[2] == 0) bad = bad "cpus=" cp[3] " "
            if (mm[1] == 0) miss = miss "memory "; else if (mm[2] == 0) bad = bad "memory=" mm[3] " "
            if (pp[1] == 0) miss = miss "pids_limit"; else if (pp[2] == 0) bad = bad "pids_limit=" pp[3]
            if (miss != "") printf "VIOLATION resource-limits service %s lacks limits: %s\n", $2, miss
            if (bad != "") printf "VIOLATION resource-limits service %s has non-positive (unbounded) limits: %s\n", $2, bad
            if (!gated[$2]) {
                nets = $7; sub(/^nets=/, "", nets)
                if (nets != "-") {
                    n = split(nets, parts, ",")
                    for (i = 1; i <= n; i++) {
                        net = parts[i]
                        if (net == "staging-edge" || net == "default" || net ~ /-internal$/) continue
                        # staging-broker-int is members-only (F5): the
                        # broker-internal network is allowlisted for
                        # exactly the two services the design puts on
                        # it, never for an arbitrary service.
                        if (net == "staging-broker-int" && ($2 == "web" || $2 == "credential-broker")) continue
                        # staging-broker-egress is broker-only: the
                        # egress network is allowlisted for exactly
                        # the one service the design puts on it.
                        if (net == "staging-broker-egress" && $2 == "credential-broker") continue
                        printf "VIOLATION network-isolation service %s joins network %s (allowed: staging-edge, default, *-internal; staging-broker-int for web and credential-broker only; staging-broker-egress for credential-broker only)\n", $2, net
                    }
                }
            }
        }
        $1 == "SRC" { count[$2]++; paths[$2, count[$2]] = $3 }
        END {
            for (svc in count) {
                if (gated[svc]) continue
                for (i = 1; i <= count[svc]; i++) {
                    p = paths[svc, i]
                    if (p == "/var/run/docker.sock" || p == "/run/docker.sock" || p == "/" || \
                        p == "/etc/tugpt" || p ~ /^\/etc\/tugpt\// || \
                        p == "/etc/tugpt-staging" || p ~ /^\/etc\/tugpt-staging\// || \
                        p == "/srv/tugpt-staging" || p ~ /^\/srv\/tugpt-staging\// || \
                        p == "/root" || p ~ /^\/root\// || \
                        p == "/home" || p ~ /^\/home\// || \
                        p == "/etc/tugpt-staging-deploy" || p ~ /^\/etc\/tugpt-staging-deploy\//) {
                        printf "VIOLATION mount-isolation service %s mounts forbidden host path %s\n", svc, p
                    }
                }
            }
        }
    ')
    if ! printf '%s\n' "$svc_summary" | grep -q '^SVC '; then
        fail resource-limits "rendered config contains no services"
        fail network-isolation "rendered config contains no services"
        fail mount-isolation "rendered config contains no services"
    else
        for chk in resource-limits network-isolation mount-isolation; do
            msgs=$(printf '%s\n' "$violations" | grep "^VIOLATION $chk " | sed "s/^VIOLATION $chk //" | tr '\n' ';' | sed 's/;$//')
            if [ -n "$msgs" ]; then
                fail "$chk" "$msgs"
            else
                pass "$chk"
            fi
        done
    fi
fi

# --- production-paths --------------------------------------------------------------
# D-1 (STAGING-READINESS-REVIEW.md): no service in the FULL render —
# every profile enabled, gated or not — may reference a host path
# under /etc/tugpt/ (an env file or a bind-mount source there). The
# mount-isolation denylist above judges ACTIVE services only, because
# a gated service cannot start; but a gated definition carrying a
# production env file is a latent cross-environment wire: lift the
# gate and the staging process starts on production's environment.
# That is exactly how the four queue workers came to carry
# /etc/tugpt/worker.env and the gated caddy /etc/tugpt/web.env until
# the D-1 overlay correction. The class, not just the instance, is
# gated here.
#
# This needs its own render for two reasons: the render above omits
# profile-gated services entirely (Compose renders only active
# profiles by default), and it RESOLVES env files into environment
# values, hiding the paths. --profile "*" renders every service;
# --no-env-resolution keeps env_file entries as paths (the long
# dash-line form the F6 capture was built for). The capture reuses
# exactly the mount-isolation host-path source shapes. Fail-closed
# like env-isolation: a full render that cannot be produced is a
# failed check, never a skip.
rendered_all=$(
    # shellcheck disable=SC2086
    $DOCKER_CMD compose --project-directory "$CHECKOUT_DIR" -p tugpt-staging \
        --env-file "$STAGING_ENV_FILE" --profile "*" \
        -f "$COMPOSE_BASE_FILE" -f "$COMPOSE_STAGING_FILE" \
        config --no-env-resolution 2>/dev/null
) || rendered_all=""
if [ -z "$rendered_all" ]; then
    fail production-paths "docker compose config (all profiles, --no-env-resolution) did not render; the full service set cannot be verified"
else
    prod_refs=$(printf '%s\n' "$rendered_all" | awk '
        /^services:/ { in_svc = 1; next }
        /^[^ ]/ { in_svc = 0 }
        in_svc && /^  [^ ]/ {
            name = $0; sub(/^  /, "", name); sub(/:$/, "", name)
            next
        }
        in_svc && name != "" {
            if ($0 ~ /^        source: /) {
                v = $0; sub(/^        source: /, "", v); gsub(/"/, "", v)
                printf "%s %s\n", name, v
            }
            if ($0 ~ /^        path: \//) {
                v = $0; sub(/^        path: /, "", v); gsub(/"/, "", v)
                printf "%s %s\n", name, v
            }
            if ($0 ~ /^      - path: \//) {
                v = $0; sub(/^      - path: /, "", v); gsub(/"/, "", v)
                printf "%s %s\n", name, v
            }
            if ($0 ~ /^      - source: \//) {
                v = $0; sub(/^      - source: /, "", v); gsub(/"/, "", v)
                printf "%s %s\n", name, v
            }
            if ($0 ~ /^      - \//) {
                v = $0; sub(/^      - /, "", v); sub(/:.*/, "", v); gsub(/"/, "", v)
                printf "%s %s\n", name, v
            }
        }
    ' | awk '
        $2 == "/etc/tugpt" || $2 ~ /^\/etc\/tugpt\// {
            printf "service %s references production path %s\n", $1, $2
        }
    ')
    if [ -n "$prod_refs" ]; then
        fail production-paths "$(printf '%s' "$prod_refs" | tr '\n' ';' | sed 's/;$//')"
    else
        pass production-paths
    fi
fi

# --- caddy-validate ---------------------------------------------------------------
# Fail-closed like env-isolation: without the production env file
# there is no TUGPT_DOMAIN to validate under, and an empty domain is
# not a validation — both are failures, not skips.
if [ ! -f "$PROD_ENV_FILE" ]; then
    fail caddy-validate "$PROD_ENV_FILE is missing, so TUGPT_DOMAIN is unknown and the Caddyfile cannot be validated"
else
    domain=$(env_value "$PROD_ENV_FILE" TUGPT_DOMAIN)
    if [ -z "$domain" ]; then
        fail caddy-validate "TUGPT_DOMAIN is empty in $PROD_ENV_FILE, so the Caddyfile cannot be validated"
    else
        # Word-splitting of $DOCKER_CMD is the documented test seam.
        # shellcheck disable=SC2086
        if $DOCKER_CMD run --rm -e "TUGPT_DOMAIN=$domain" \
            -v "$CADDYFILE_PATH:/etc/caddy/Caddyfile:ro" \
            "$CADDY_IMAGE_PIN" caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
            pass caddy-validate
        else
            fail caddy-validate "the checkout's Caddyfile does not validate; do not load it into the running Caddy"
        fi
    fi
fi

# --- summary ------------------------------------------------------------------------
if [ "$fails" -gt 0 ]; then
    printf 'staging-preflight: %s check(s) FAILED — do not start the staging stack.\n' "$fails"
    exit 1
fi
printf 'staging-preflight: all checks passed.\n'
exit 0
