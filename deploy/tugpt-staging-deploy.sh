#!/usr/bin/env bash
#
# deploy/tugpt-staging-deploy.sh — installed as /usr/local/sbin/tugpt-staging-deploy
#
# The ONLY privileged program the staging account (tugpt-staging-deploy)
# may run, via the sudoers grant in deploy/sudoers.d/tugpt-staging-deploy.
# It performs exactly six fixed operations — deploy, rollback, preflight,
# status, inspect, caddy-reload — and nothing else. Full design:
# SSH-ACCESS-PACKAGE.md (handover) §§2–7. Summary of the contract:
#
#   * Exactly one argument, one of the six operation names. Anything else
#     is a refusal: non-zero exit, journal entry.
#   * No free-form privileged input. The deploy target arrives ONLY via
#     the one-line request file in the account's home (sha=<40 hex>),
#     read once, strictly validated, required to exist in the root-owned
#     mirror and to be reachable from refs/heads/a5/rc6-candidate, then
#     consumed (deleted) whether the deploy succeeds or fails.
#   * Before every operation except `status`, the script verifies the
#     SHA-256 checksums, ownership and modes of itself, the Compose
#     definitions, the Caddyfile, the manifest and the env directory
#     against the root-owned integrity manifest, and REFUSES on any
#     mismatch. The manifest is never self-updating.
#   * Releases are immutable root-owned exports under
#     /srv/tugpt-staging/releases/<sha>/. A failed deploy or health check
#     automatically rolls back to the previous recorded release through
#     the same validated path.
#   * Every invocation — success, failure, refusal — appends one or more
#     lines to the deployment journal. The journal never contains secret
#     values; this script never reads an env file's contents at all.
#   * Production is never modified. The only production-adjacent acts are
#     read-only: deploy/check-host.sh runs as a guardrail, and
#     caddy-reload reloads the production Caddy container with the
#     root-owned, checksum-verified Caddyfile the operator mounted into
#     it (verified via docker inspect before reloading).
#
# TUGPT_STAGING_ROOT — the test seam, and why it cannot be abused:
#   Setting TUGPT_STAGING_ROOT=<dir> prefixes every path in this script
#   with <dir>, so the test harness (deploy/tugpt-staging-deploy.test.sh)
#   can exercise the script against a fake layout as an unprivileged
#   user. The override is honoured ONLY when the process is NOT running
#   as root. Two independent reasons it cannot reach production:
#     1. The sudoers grant passes no environment: sudo resets the
#        environment for the target command and the drop-in declares no
#        env_keep, so a TUGPT_STAGING_ROOT set by the account is stripped
#        before this script starts.
#     2. Even if a future sudoers edit added env_keep by mistake, this
#        script refuses to start when it is running as root (EUID 0)
#        with a non-default TUGPT_STAGING_ROOT set. Root always gets the
#        compiled-in real paths.
#   In test mode the expected file owner is the invoking user instead of
#   root (the fake layout is user-owned); modes and checksums are
#   verified exactly as in production. Test mode also prepends
#   $TUGPT_STAGING_ROOT/fakebin to PATH when that directory exists, so
#   the harness can stub docker/curl; production always uses the fixed
#   PATH below and nothing else.
#
# Exit codes: 0 success, 1 operation failed/refused, 2 bad invocation,
# 3 unsafe environment (root + test override).
#
# Invoked via the sudoers grant as `tugpt-staging-deploy <op>`; the repo
# copy is the source the operator installs from a pinned commit with
# deploy/install-staging-deploy.sh.

set -eu

# --- environment ---------------------------------------------------------------

if [ -n "${TUGPT_STAGING_ROOT:-}" ] && [ "$(id -u)" -eq 0 ]; then
    printf 'tugpt-staging-deploy: refusing to start: TUGPT_STAGING_ROOT is set but this process runs as root; the test override is unprivileged-only\n' >&2
    exit 3
fi

TEST_MODE=0
ROOT=${TUGPT_STAGING_ROOT:-}
if [ -n "$ROOT" ]; then
    TEST_MODE=1
fi

if [ "$TEST_MODE" -eq 1 ]; then
    EXPECTED_OWNER=$(id -un)
    if [ -d "$ROOT/fakebin" ]; then
        PATH=$ROOT/fakebin:/usr/local/bin:/usr/bin:/bin
    else
        PATH=/usr/local/bin:/usr/bin:/bin
    fi
else
    EXPECTED_OWNER=root
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
fi
export PATH
unset DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG

SELF_PATH=$ROOT/usr/local/sbin/tugpt-staging-deploy
CONFIG_DIR=$ROOT/etc/tugpt-staging-deploy
MANIFEST=$CONFIG_DIR/manifest.sha256
STATE_DIR=$CONFIG_DIR/state
COMPOSE_DIR=$CONFIG_DIR/compose
CADDYFILE=$COMPOSE_DIR/Caddyfile
ENV_DIR=$ROOT/etc/tugpt-staging
MIRROR=$ROOT/srv/tugpt-staging/mirror.git
RELEASES_DIR=$ROOT/srv/tugpt-staging/releases
LOG_DIR=$ROOT/var/log/tugpt-staging-deploy
JOURNAL=$LOG_DIR/journal.log
ACCOUNT_HOME=$ROOT/home/tugpt-staging-deploy
REQUEST_FILE=$ACCOUNT_HOME/deploy-request
DEPLOY_KEY=$CONFIG_DIR/github_deploy_key
RC6_REF=refs/heads/a5/rc6-candidate
PROJECT=tugpt-staging
WEB_HEALTH_URL=http://127.0.0.1:3002/
BROKER_HEALTH_CMD='wget -q -O /dev/null http://127.0.0.1:8080/healthz || curl -fsS http://127.0.0.1:8080/healthz >/dev/null'

# Files covered by the integrity manifest, as paths relative to ROOT
# (the manifest stores them in exactly this relative form).
COVERED_FILES="usr/local/sbin/tugpt-staging-deploy
etc/tugpt-staging-deploy/compose/docker-compose.yml
etc/tugpt-staging-deploy/compose/docker-compose.staging.yml
etc/tugpt-staging-deploy/compose/Caddyfile"

# Expected modes for covered paths and key directories.
expected_mode() {
    case "$1" in
        usr/local/sbin/tugpt-staging-deploy) printf '755' ;;
        etc/tugpt-staging-deploy/manifest.sha256) printf '644' ;;
        etc/tugpt-staging-deploy/compose/*) printf '644' ;;
        etc/tugpt-staging-deploy/state) printf '700' ;;
        etc/tugpt-staging) printf '700' ;;
        *) printf '' ;;
    esac
}

# --- journal -------------------------------------------------------------------

journal() {
    # Best-effort append: a journal failure must never mask the real
    # result, but as root (production) the directory is created by the
    # installer and this always succeeds.
    local line
    line="$(date -u '+%Y-%m-%dT%H:%M:%SZ') user=${SUDO_USER:-$(id -un)} $*"
    if [ -d "$LOG_DIR" ] || mkdir -p "$LOG_DIR" 2>/dev/null; then
        printf '%s\n' "$line" >> "$JOURNAL" 2>/dev/null || true
    fi
    printf '%s\n' "$line" >&2
}

refuse() {
    # refuse <reason> — journal the refusal and exit 1.
    journal "op=${OP:-unknown} result=refused reason=$1"
    exit 1
}

# --- integrity verification ------------------------------------------------------
# Prints one line per mismatch to stdout; returns 0 when clean, 1 otherwise.
integrity_mismatches() {
    local mismatches=0 rel abs mode owner expected

    if [ ! -f "$MANIFEST" ]; then
        printf 'manifest missing: %s\n' "$MANIFEST"
        return 1
    fi
    owner=$(stat -c '%U' "$MANIFEST" 2>/dev/null || printf '?')
    mode=$(stat -c '%a' "$MANIFEST" 2>/dev/null || printf '?')
    if [ "$owner" != "$EXPECTED_OWNER" ] || [ "$mode" != "644" ]; then
        printf 'manifest owner/mode is %s/%s; expected %s/644\n' "$owner" "$mode" "$EXPECTED_OWNER"
        mismatches=$((mismatches + 1))
    fi

    # Checksums. The manifest's paths are relative to ROOT; run the check
    # from ROOT so the same manifest form works in production (ROOT="").
    if ! (cd "${ROOT:-/}" && sha256sum -c "$MANIFEST" >/dev/null 2>&1); then
        printf 'checksum mismatch against %s\n' "$MANIFEST"
        (cd "${ROOT:-/}" && sha256sum -c "$MANIFEST" 2>/dev/null | grep -v ': OK$' | head -5 | sed 's/^/  /' ) || true
        mismatches=$((mismatches + 1))
    fi

    # Ownership and modes of every covered file.
    for rel in $COVERED_FILES; do
        abs=$ROOT/$rel
        if [ ! -f "$abs" ]; then
            printf 'covered file missing: %s\n' "$rel"
            mismatches=$((mismatches + 1))
            continue
        fi
        owner=$(stat -c '%U' "$abs" 2>/dev/null || printf '?')
        mode=$(stat -c '%a' "$abs" 2>/dev/null || printf '?')
        expected=$(expected_mode "$rel")
        if [ "$owner" != "$EXPECTED_OWNER" ]; then
            printf '%s owner is %s; expected %s\n' "$rel" "$owner" "$EXPECTED_OWNER"
            mismatches=$((mismatches + 1))
        fi
        if [ -n "$expected" ] && [ "$mode" != "$expected" ]; then
            printf '%s mode is %s; expected %s\n' "$rel" "$mode" "$expected"
            mismatches=$((mismatches + 1))
        fi
    done

    # State directory ownership/mode.
    if [ -d "$STATE_DIR" ]; then
        owner=$(stat -c '%U' "$STATE_DIR" 2>/dev/null || printf '?')
        mode=$(stat -c '%a' "$STATE_DIR" 2>/dev/null || printf '?')
        if [ "$owner" != "$EXPECTED_OWNER" ] || [ "$mode" != "700" ]; then
            printf 'state dir owner/mode is %s/%s; expected %s/700\n' "$owner" "$mode" "$EXPECTED_OWNER"
            mismatches=$((mismatches + 1))
        fi
    fi

    # Env directory: ownership, mode, and the exact set of file names
    # recorded in the manifest header (`# env: <name>` lines). Contents
    # are never read.
    if [ ! -d "$ENV_DIR" ]; then
        printf 'env directory missing: %s\n' "$ENV_DIR"
        mismatches=$((mismatches + 1))
    else
        owner=$(stat -c '%U' "$ENV_DIR" 2>/dev/null || printf '?')
        mode=$(stat -c '%a' "$ENV_DIR" 2>/dev/null || printf '?')
        if [ "$owner" != "$EXPECTED_OWNER" ] || [ "$mode" != "700" ]; then
            printf 'env dir owner/mode is %s/%s; expected %s/700\n' "$owner" "$mode" "$EXPECTED_OWNER"
            mismatches=$((mismatches + 1))
        fi
        local expected_names actual_names
        expected_names=$(grep '^# env: ' "$MANIFEST" 2>/dev/null | sed 's/^# env: //' | sort || true)
        actual_names=$(ls -1 "$ENV_DIR" 2>/dev/null | sort || true)
        if [ "$expected_names" != "$actual_names" ]; then
            printf 'env directory contents differ from the manifest name list\n'
            mismatches=$((mismatches + 1))
        fi
        # Every env file must be 0600 and owned as expected.
        local f
        for f in "$ENV_DIR"/*; do
            [ -f "$f" ] || continue
            owner=$(stat -c '%U' "$f" 2>/dev/null || printf '?')
            mode=$(stat -c '%a' "$f" 2>/dev/null || printf '?')
            if [ "$owner" != "$EXPECTED_OWNER" ] || [ "$mode" != "600" ]; then
                printf 'env file %s owner/mode is %s/%s; expected %s/600\n' "$(basename "$f")" "$owner" "$mode" "$EXPECTED_OWNER"
                mismatches=$((mismatches + 1))
            fi
        done
    fi

    [ "$mismatches" -eq 0 ]
}

verify_integrity() {
    # Gate for every privileged operation. Refuses (journal + exit 1) on
    # any mismatch.
    local out
    if ! out=$(integrity_mismatches); then
        journal "op=$OP result=refused reason=integrity-mismatch detail=$(printf '%s' "$out" | tr '\n' ';')"
        printf 'tugpt-staging-deploy: integrity verification FAILED; refusing %s\n%s\n' "$OP" "$out" >&2
        exit 1
    fi
    journal "op=$OP integrity=ok"
}

# --- state ---------------------------------------------------------------------

state_read() {
    # state_read <current|previous> — prints the recorded SHA or nothing.
    local f=$STATE_DIR/$1
    if [ -f "$f" ]; then
        cat "$f"
    fi
}

state_write() {
    # state_write <name> <sha>
    mkdir -p "$STATE_DIR"
    printf '%s\n' "$2" > "$STATE_DIR/$1.tmp"
    mv "$STATE_DIR/$1.tmp" "$STATE_DIR/$1"
}

# --- compose / docker helpers ----------------------------------------------------

compose() {
    # compose <release-dir> <args...> — the one fixed Compose invocation
    # shape: hard-coded project name, root-owned definition files,
    # release directory as project directory (build context).
    local release=$1
    shift
    docker compose --project-directory "$release" -p "$PROJECT" \
        -f "$COMPOSE_DIR/docker-compose.yml" \
        -f "$COMPOSE_DIR/docker-compose.staging.yml" "$@"
}

release_preflight() {
    # Runs the release's own staging preflight (which includes the
    # broker-single-instance check on branches that carry it) followed
    # by the production guardrail, read-only. Returns non-zero if either
    # fails.
    local release=$1
    sh "$release/deploy/staging-preflight.sh" || return 1
    sh "$release/deploy/check-host.sh" || return 1
    return 0
}

health_checks() {
    # health_checks <release-dir> — web answers on loopback 3002, broker
    # /healthz answers inside its container, production guardrail green.
    local release=$1 attempt
    attempt=0
    while [ "$attempt" -lt 30 ]; do
        if curl -s -o /dev/null "$WEB_HEALTH_URL" 2>/dev/null; then
            break
        fi
        attempt=$((attempt + 1))
        sleep 2
    done
    if [ "$attempt" -ge 30 ]; then
        journal "op=$OP health=web-failed url=$WEB_HEALTH_URL"
        return 1
    fi
    if ! compose "$release" exec -T credential-broker sh -c "$BROKER_HEALTH_CMD" >/dev/null 2>&1; then
        journal "op=$OP health=broker-failed"
        return 1
    fi
    if ! sh "$release/deploy/check-host.sh" >/dev/null 2>&1; then
        journal "op=$OP health=check-host-failed"
        return 1
    fi
    journal "op=$OP health=ok"
    return 0
}

activate_release() {
    # activate_release <sha> — preflight + compose up + health checks for
    # an already-materialised release. Returns 0 only if all pass. Does
    # NOT touch recorded state; callers do that on success.
    local sha=$1 release=$RELEASES_DIR/$1
    if [ ! -d "$release" ]; then
        journal "op=$OP result=failed reason=release-missing sha=$sha"
        return 1
    fi
    if ! release_preflight "$release"; then
        journal "op=$OP result=failed reason=preflight-failed sha=$sha"
        return 1
    fi
    if ! compose "$release" up -d --build; then
        journal "op=$OP result=failed reason=compose-up-failed sha=$sha"
        return 1
    fi
    if ! health_checks "$release"; then
        return 1
    fi
    return 0
}

materialise_release() {
    # materialise_release <sha> — export the commit from the mirror into
    # an immutable release directory (no-op if it already exists).
    local sha=$1 dest=$RELEASES_DIR/$1 tmp
    if [ -d "$dest" ]; then
        return 0
    fi
    mkdir -p "$RELEASES_DIR"
    tmp=$RELEASES_DIR/.tmp-$sha-$$
    mkdir -p "$tmp"
    if ! git -C "$MIRROR" archive "$sha" | tar -x -C "$tmp"; then
        rm -rf "$tmp"
        journal "op=$OP result=failed reason=archive-failed sha=$sha"
        return 1
    fi
    chmod -R a+rX "$tmp"
    mv "$tmp" "$dest"
    return 0
}

# --- operations ------------------------------------------------------------------

op_deploy() {
    # 1. Read the request file ONCE, then consume it whatever happens.
    if [ ! -f "$REQUEST_FILE" ]; then
        refuse "no deploy request file at $REQUEST_FILE"
    fi
    local content
    content=$(cat "$REQUEST_FILE")
    rm -f "$REQUEST_FILE"
    case "$content" in
        *"
"*) refuse "deploy request is not exactly one line" ;;
    esac
    if ! printf '%s' "$content" | grep -Eq '^sha=[0-9a-f]{40}$'; then
        refuse "deploy request does not match sha=<40 lowercase hex>"
    fi
    local sha=${content#sha=}
    journal "op=deploy request-sha=$sha"

    # 2. Integrity of everything this run will act on.
    verify_integrity

    # 3. The commit must exist in the mirror (fetch once if absent) and
    #    be reachable from the RC6 integration line.
    if ! git -C "$MIRROR" cat-file -e "$sha^{commit}" 2>/dev/null; then
        if [ -f "$DEPLOY_KEY" ]; then
            GIT_SSH_COMMAND="ssh -i $DEPLOY_KEY -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes" \
                git -C "$MIRROR" fetch origin >/dev/null 2>&1 || true
        else
            git -C "$MIRROR" fetch origin >/dev/null 2>&1 || true
        fi
    fi
    if ! git -C "$MIRROR" cat-file -e "$sha^{commit}" 2>/dev/null; then
        refuse "commit $sha not present in the mirror"
    fi
    if ! git -C "$MIRROR" merge-base --is-ancestor "$sha" "$RC6_REF" 2>/dev/null; then
        refuse "commit $sha is not reachable from $RC6_REF"
    fi

    # 4. Materialise, activate, record — or roll back.
    local previous current
    current=$(state_read current || true)
    previous=$current
    if ! materialise_release "$sha"; then
        exit 1
    fi
    if activate_release "$sha"; then
        if [ -n "$previous" ] && [ "$previous" != "$sha" ]; then
            state_write previous "$previous"
        fi
        state_write current "$sha"
        journal "op=deploy result=success sha=$sha previous=${previous:-none}"
        printf 'deployed %s\n' "$sha"
        return 0
    fi

    journal "op=deploy result=failed sha=$sha; attempting rollback"
    if [ -n "$previous" ] && [ "$previous" != "$sha" ]; then
        if activate_release "$previous"; then
            journal "op=deploy result=rolled-back restored=$previous failed-sha=$sha"
            printf 'deploy of %s failed; rolled back to %s\n' "$sha" "$previous" >&2
            exit 1
        fi
        journal "op=deploy result=failed sha=$sha rollback=failed restored=$previous"
        exit 1
    fi
    # First-ever deploy failed: leave the staging project stopped, never
    # half-running.
    compose "$RELEASES_DIR/$sha" down >/dev/null 2>&1 || true
    journal "op=deploy result=failed sha=$sha rollback=none-available project-stopped"
    exit 1
}

op_rollback() {
    verify_integrity
    local current previous
    current=$(state_read current || true)
    previous=$(state_read previous || true)
    if [ -z "$previous" ]; then
        refuse "no previous release recorded"
    fi
    journal "op=rollback from=${current:-none} to=$previous"
    if ! materialise_release "$previous"; then
        exit 1
    fi
    if activate_release "$previous"; then
        if [ -n "$current" ] && [ "$current" != "$previous" ]; then
            state_write previous "$current"
        fi
        state_write current "$previous"
        journal "op=rollback result=success sha=$previous"
        printf 'rolled back to %s\n' "$previous"
        return 0
    fi
    journal "op=rollback result=failed sha=$previous"
    exit 1
}

op_preflight() {
    verify_integrity
    local current release
    current=$(state_read current || true)
    if [ -z "$current" ]; then
        refuse "no current release recorded; nothing to preflight"
    fi
    release=$RELEASES_DIR/$current
    if release_preflight "$release"; then
        journal "op=preflight result=pass sha=$current"
        printf 'preflight passed for %s\n' "$current"
        return 0
    fi
    journal "op=preflight result=fail sha=$current"
    exit 1
}

op_status() {
    # Read-only; the one operation exempt from integrity verification
    # (package §4.1), so status stays available to diagnose a refusal.
    local current previous
    current=$(state_read current || true)
    previous=$(state_read previous || true)
    printf 'current:  %s\n' "${current:-none}"
    printf 'previous: %s\n' "${previous:-none}"
    if [ -n "$current" ] && [ -d "$RELEASES_DIR/$current" ]; then
        compose "$RELEASES_DIR/$current" ps || true
        compose "$RELEASES_DIR/$current" logs --tail=50 web credential-broker 2>/dev/null || true
    fi
    journal "op=status result=ok current=${current:-none} previous=${previous:-none}"
}

op_inspect() {
    verify_integrity
    local out="$LOG_DIR/inspect-$(date -u '+%Y%m%dT%H%M%SZ').log"
    {
        printf '# tugpt-staging-deploy inspect — %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
        printf '\n## free -h\n';        free -h 2>&1 || true
        printf '\n## nproc\n';          nproc 2>&1 || true
        printf '\n## df -h\n';          df -h 2>&1 || true
        printf '\n## uptime\n';         uptime 2>&1 || true
        printf '\n## docker ps\n';      docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Ports}}\t{{.Status}}' 2>&1 || true
        printf '\n## docker stats\n';   docker stats --no-stream 2>&1 || true
        printf '\n## docker compose ls\n'; docker compose ls 2>&1 || true
        printf '\n## docker network ls\n'; docker network ls 2>&1 || true
        printf '\n## ss -tlnp\n';       ss -tlnp 2>&1 || true
        local current release
        current=$(state_read current || true)
        if [ -n "$current" ]; then
            release=$RELEASES_DIR/$current
            printf '\n## check-host (release %s)\n' "$current"
            sh "$release/deploy/check-host.sh" 2>&1 || true
        fi
    } > "$out"
    chmod 644 "$out" 2>/dev/null || true
    journal "op=inspect result=ok file=$out"
    printf 'inspection written to %s\n' "$out"
}

op_caddy_reload() {
    verify_integrity
    # Validate the root-owned Caddyfile under the pinned Caddy image,
    # exactly as staging-preflight does.
    if ! docker run --rm -v "$CADDYFILE:/etc/caddy/Caddyfile:ro" \
            caddy:2-alpine caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
        refuse "Caddyfile failed validation; not reloading"
    fi
    # The running production Caddy must be serving THIS root-owned file:
    # verify the mount source for its /etc/caddy/Caddyfile before asking
    # it to reload, so a rewired mount is a refusal, not a surprise.
    local container mounts
    container=$(docker ps --filter label=com.docker.compose.project=tugpt \
        --filter label=com.docker.compose.service=caddy \
        --format '{{.Names}}' | head -n 1)
    if [ -z "$container" ]; then
        refuse "production caddy container not found"
    fi
    mounts=$(docker inspect --format '{{range .Mounts}}{{.Source}}:{{.Destination}} {{end}}' "$container")
    case "$mounts" in
        *"$CADDYFILE:/etc/caddy/Caddyfile"*) ;;
        *) refuse "caddy container does not mount the root-owned Caddyfile at /etc/caddy/Caddyfile" ;;
    esac
    if ! docker exec "$container" caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
        refuse "caddy reload failed in container $container"
    fi
    journal "op=caddy-reload result=success container=$container"
    printf 'caddy reloaded with the verified root-owned Caddyfile\n'
}

# --- entry point -----------------------------------------------------------------

if [ $# -ne 1 ]; then
    journal "op=invalid result=refused reason=argc-$#"
    printf 'usage: tugpt-staging-deploy {deploy|rollback|preflight|status|inspect|caddy-reload}\n' >&2
    exit 2
fi

OP=$1
# Sanitised copy for journal lines (the case below is the real gate).
OP_LOG=$(printf '%s' "$OP" | tr -cd 'a-zA-Z0-9-' | head -c 40)
OP=$OP_LOG

case "$OP" in
    deploy)       op_deploy ;;
    rollback)     op_rollback ;;
    preflight)    op_preflight ;;
    status)       op_status ;;
    inspect)      op_inspect ;;
    caddy-reload) op_caddy_reload ;;
    *)
        journal "op=${OP:-empty} result=refused reason=unknown-operation"
        printf 'tugpt-staging-deploy: unknown operation\n' >&2
        exit 2
        ;;
esac
