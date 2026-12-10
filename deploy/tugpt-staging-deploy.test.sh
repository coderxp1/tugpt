#!/usr/bin/env bash
#
# deploy/tugpt-staging-deploy.test.sh — exercises deploy/tugpt-staging-deploy.sh
# (and the installer) against a fake directory layout. No root, no docker,
# no network: the script runs unprivileged with TUGPT_STAGING_ROOT pointed
# at a scratch tree, with stub `docker`/`curl` binaries, a fixture git
# repo standing in for the mirror's origin, and stub preflight/check-host
# scripts inside the fixture releases (the real preflight has its own
# fixture suite; here it is a collaborator, not the subject).
#
# When this harness itself runs as root (the Muse sandbox does), it
# drops to uid 65534 (nobody) for every script invocation, because the
# deploy script deliberately refuses TUGPT_STAGING_ROOT when running as
# root — that refusal is itself one of the cases below.
#
# Run:  bash deploy/tugpt-staging-deploy.test.sh
# Exit: 0 = all cases passed.

set -u

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)

# This harness deliberately mixes owners (fixtures are built by the
# invoking user, then handed to the unprivileged test user), which git's
# dubious-ownership guard would otherwise refuse. The deploy script
# itself needs no such exception in production (mirror and script share
# one owner there: root).
export GIT_CONFIG_COUNT=1
export GIT_CONFIG_KEY_0=safe.directory
export GIT_CONFIG_VALUE_0='*'

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

FAKE=$WORK/fakeroot
FIXSRC=$WORK/fixture-src
mkdir -p "$FAKE" "$FIXSRC"
chmod 755 "$WORK" "$FAKE"

PASS=0
FAIL=0
ok()   { PASS=$((PASS + 1)); printf 'ok   %s\n' "$1"; }
bad()  { FAIL=$((FAIL + 1)); printf 'FAIL %s\n' "$1"; }
check() { # check <name> <condition...>
    local name=$1; shift
    if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi
}

# --- privilege dropping -----------------------------------------------------------

AS_USER=()
CHOWN_TO=""
if [ "$(id -u)" -eq 0 ]; then
    AS_USER=(setpriv --reuid=65534 --regid=65534 --clear-groups)
    CHOWN_TO=65534:65534
fi

run_script() {
    # run_script <op...> — invoke the installed deploy script in test mode.
    "${AS_USER[@]}" env TUGPT_STAGING_ROOT="$FAKE" HOME="$FAKE/home/tugpt-staging-deploy" \
        "$FAKE/usr/local/sbin/tugpt-staging-deploy" "$@"
}

# --- fixture source repo ------------------------------------------------------------
# A: base commit. B: RC6 tip (a5/rc6-candidate). C: side-branch commit NOT
# reachable from RC6. D: a later RC6 commit, added mid-test for rollback.

git_init_fixture() {
    git -C "$FIXSRC" init -q -b main
    mkdir -p "$FIXSRC/deploy"
    printf '#!/bin/sh\nexit 0\n' > "$FIXSRC/deploy/staging-preflight.sh"
    printf '#!/bin/sh\nexit 0\n' > "$FIXSRC/deploy/check-host.sh"
    printf 'fixture v1\n' > "$FIXSRC/app.txt"
    git -C "$FIXSRC" add -A
    git -C "$FIXSRC" -c user.email=t@t.invalid -c user.name=t commit -qm 'fixture A'
    git -C "$FIXSRC" checkout -qb a5/rc6-candidate
    printf 'fixture v2\n' > "$FIXSRC/app.txt"
    git -C "$FIXSRC" add -A
    git -C "$FIXSRC" -c user.email=t@t.invalid -c user.name=t commit -qm 'fixture B (rc6 tip)'
    git -C "$FIXSRC" checkout -qb side-branch HEAD~1
    printf 'side\n' > "$FIXSRC/side.txt"
    git -C "$FIXSRC" add -A
    git -C "$FIXSRC" -c user.email=t@t.invalid -c user.name=t commit -qm 'fixture C (side branch)'
    git -C "$FIXSRC" checkout -q a5/rc6-candidate
}
git_init_fixture
SHA_B=$(git -C "$FIXSRC" rev-parse a5/rc6-candidate)
SHA_C=$(git -C "$FIXSRC" rev-parse side-branch)

# --- fake layout ----------------------------------------------------------------------

mkdir -p "$FAKE/usr/local/sbin" \
         "$FAKE/etc/tugpt-staging-deploy/compose" \
         "$FAKE/etc/tugpt-staging-deploy/state" \
         "$FAKE/etc/tugpt-staging" \
         "$FAKE/srv/tugpt-staging/releases" \
         "$FAKE/var/log/tugpt-staging-deploy" \
         "$FAKE/home/tugpt-staging-deploy" \
         "$FAKE/fakebin"

cp "$REPO_ROOT/deploy/tugpt-staging-deploy.sh" "$FAKE/usr/local/sbin/tugpt-staging-deploy"
chmod 755 "$FAKE/usr/local/sbin/tugpt-staging-deploy"
printf 'services: {}\n' > "$FAKE/etc/tugpt-staging-deploy/compose/docker-compose.yml"
printf 'services: {}\n' > "$FAKE/etc/tugpt-staging-deploy/compose/docker-compose.staging.yml"
printf '# fixture caddyfile\n' > "$FAKE/etc/tugpt-staging-deploy/compose/Caddyfile"
chmod 644 "$FAKE/etc/tugpt-staging-deploy/compose/"*
chmod 700 "$FAKE/etc/tugpt-staging-deploy/state"
printf 'NEXT_PUBLIC_SUPABASE_URL=https://staging.invalid\n' > "$FAKE/etc/tugpt-staging/web.env"
printf 'X=1\n' > "$FAKE/etc/tugpt-staging/worker.env"
chmod 700 "$FAKE/etc/tugpt-staging"
chmod 600 "$FAKE/etc/tugpt-staging/"*

printf '#!/bin/sh\nexit 0\n' > "$FAKE/fakebin/docker"
printf '#!/bin/sh\nexit 0\n' > "$FAKE/fakebin/curl"
chmod 755 "$FAKE/fakebin/"*

git clone --bare -q "$FIXSRC" "$FAKE/srv/tugpt-staging/mirror.git"

write_manifest() {
    {
        printf '# test manifest\n'
        printf '# env: web.env\n'
        printf '# env: worker.env\n'
        (cd "$FAKE" && sha256sum \
            usr/local/sbin/tugpt-staging-deploy \
            etc/tugpt-staging-deploy/compose/docker-compose.yml \
            etc/tugpt-staging-deploy/compose/docker-compose.staging.yml \
            etc/tugpt-staging-deploy/compose/Caddyfile)
    } > "$FAKE/etc/tugpt-staging-deploy/manifest.sha256"
    chmod 644 "$FAKE/etc/tugpt-staging-deploy/manifest.sha256"
}
write_manifest

if [ -n "$CHOWN_TO" ]; then
    chown -R "$CHOWN_TO" "$FAKE" "$FIXSRC"
    chmod 755 "$FAKE"
fi

JOURNAL=$FAKE/var/log/tugpt-staging-deploy/journal.log
REQUEST=$FAKE/home/tugpt-staging-deploy/deploy-request

journal_has() { grep -q "$1" "$JOURNAL" 2>/dev/null; }

# --- cases ------------------------------------------------------------------------------

# Root + override must be refused outright (only testable when we are root).
if [ "$(id -u)" -eq 0 ]; then
    if env TUGPT_STAGING_ROOT="$FAKE" "$FAKE/usr/local/sbin/tugpt-staging-deploy" status >/dev/null 2>&1; then
        bad "root with TUGPT_STAGING_ROOT set is refused"
    else
        ok "root with TUGPT_STAGING_ROOT set is refused"
    fi
fi

# Unknown operation.
run_script frobnicate >/dev/null 2>&1
[ $? -ne 0 ] && ok "unknown operation rejected" || bad "unknown operation rejected"
check "journal records the unknown-operation refusal" journal_has "reason=unknown-operation"

# No arguments.
run_script >/dev/null 2>&1
[ $? -eq 2 ] && ok "zero arguments rejected with exit 2" || bad "zero arguments rejected with exit 2"

# Deploy with no request file.
run_script deploy >/dev/null 2>&1
[ $? -ne 0 ] && ok "deploy without a request file is refused" || bad "deploy without a request file is refused"

# Bad SHA formats (each must be refused AND the request consumed).
for payload in 'sha=ABC123' 'sha=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' 'branch=main' 'sha=xyz extra' ; do
    printf '%s\n' "$payload" > "$REQUEST"; chmod 644 "$REQUEST"
    run_script deploy >/dev/null 2>&1
    rc=$?
    if [ $rc -ne 0 ] && [ ! -f "$REQUEST" ]; then
        ok "bad request refused and consumed: $payload"
    else
        bad "bad request refused and consumed: $payload (rc=$rc, request still present: $(test -f "$REQUEST" && echo yes || echo no))"
    fi
done
# Two-line request.
printf 'sha=%s\nsha=%s\n' "$SHA_B" "$SHA_B" > "$REQUEST"; chmod 644 "$REQUEST"
run_script deploy >/dev/null 2>&1
[ $? -ne 0 ] && ok "two-line request refused" || bad "two-line request refused"

# Commit not reachable from RC6.
printf 'sha=%s\n' "$SHA_C" > "$REQUEST"; chmod 644 "$REQUEST"
run_script deploy >/dev/null 2>&1
[ $? -ne 0 ] && ok "non-RC6-reachable commit refused" || bad "non-RC6-reachable commit refused"
check "journal records the ancestry refusal" journal_has "not reachable"

# Happy-path deploy of the RC6 tip.
printf 'sha=%s\n' "$SHA_B" > "$REQUEST"; chmod 644 "$REQUEST"
run_script deploy >/dev/null 2>&1
[ $? -eq 0 ] && ok "deploy of RC6 tip succeeds" || bad "deploy of RC6 tip succeeds"
[ "$(cat "$FAKE/etc/tugpt-staging-deploy/state/current" 2>/dev/null)" = "$SHA_B" ] \
    && ok "state records the deployed release" || bad "state records the deployed release"
check "journal records the successful deploy" journal_has "op=deploy result=success sha=$SHA_B"
[ ! -f "$REQUEST" ] && ok "successful request is consumed" || bad "successful request is consumed"

# Second deploy (D) then rollback to B. The fixture repo and the mirror
# are owned by the test user by now, so the mutation runs as that user
# too (mixed-owner git operations trip git's dubious-ownership guard).
FXHOME=$WORK/fxhome
mkdir -p "$FXHOME"
if [ -n "$CHOWN_TO" ]; then chown "$CHOWN_TO" "$FXHOME"; fi
fxgit() {
    "${AS_USER[@]}" env HOME="$FXHOME" git -C "$FIXSRC" "$@"
}
fxgit checkout -q a5/rc6-candidate
printf 'fixture v3\n' >> "$FIXSRC/app.txt"
fxgit add -A
fxgit -c user.email=t@t.invalid -c user.name=t commit -qm 'fixture D (rc6 next)'
SHA_D=$(fxgit rev-parse HEAD)
fxgit push -q "$FAKE/srv/tugpt-staging/mirror.git" a5/rc6-candidate
printf 'sha=%s\n' "$SHA_D" > "$REQUEST"; chmod 644 "$REQUEST"
run_script deploy >/dev/null 2>&1
[ $? -eq 0 ] && [ "$(cat "$FAKE/etc/tugpt-staging-deploy/state/current")" = "$SHA_D" ] \
    && ok "second deploy advances current and records previous" || bad "second deploy advances current and records previous"
run_script rollback >/dev/null 2>&1
[ $? -eq 0 ] && [ "$(cat "$FAKE/etc/tugpt-staging-deploy/state/current")" = "$SHA_B" ] \
    && ok "rollback restores the previous release" || bad "rollback restores the previous release"

# Status runs without integrity verification (exempt by design) and succeeds.
run_script status >/dev/null 2>&1
[ $? -eq 0 ] && ok "status succeeds" || bad "status succeeds"

# Tampered Compose definition -> refusal.
printf 'tampered: true\n' >> "$FAKE/etc/tugpt-staging-deploy/compose/docker-compose.staging.yml"
run_script preflight >/dev/null 2>&1
[ $? -ne 0 ] && ok "tampered compose file causes refusal" || bad "tampered compose file causes refusal"
check "journal records the integrity refusal" journal_has "reason=integrity-mismatch"
printf 'services: {}\n' > "$FAKE/etc/tugpt-staging-deploy/compose/docker-compose.staging.yml"
run_script preflight >/dev/null 2>&1
[ $? -eq 0 ] && ok "preflight passes again after restore" || bad "preflight passes again after restore"

# Tampered manifest -> refusal (a forged entry for a covered file).
printf '0000000000000000000000000000000000000000000000000000000000000000  etc/tugpt-staging-deploy/compose/Caddyfile\n' \
    >> "$FAKE/etc/tugpt-staging-deploy/manifest.sha256"
run_script preflight >/dev/null 2>&1
[ $? -ne 0 ] && ok "tampered manifest causes refusal" || bad "tampered manifest causes refusal"
write_manifest
if [ -n "$CHOWN_TO" ]; then chown "$CHOWN_TO" "$FAKE/etc/tugpt-staging-deploy/manifest.sha256"; fi

# Journal exists and accumulated entries across all of the above.
[ -s "$JOURNAL" ] && ok "deployment journal was written" || bad "deployment journal was written"

# --- installer --------------------------------------------------------------------------

FAKE2=$WORK/fakeroot2
CLONE=$WORK/checkout-clone
git clone -q "$REPO_ROOT" "$CLONE" 2>/dev/null
PINNED=$(git -C "$CLONE" rev-parse HEAD)
mkdir -p "$FAKE2/home/tugpt-staging-deploy"
# The installer is invoked as the test user, who cannot traverse the
# repo worktree's parent directories in every environment — run a copy.
INSTALLER=$WORK/installer.sh
cp "$REPO_ROOT/deploy/install-staging-deploy.sh" "$INSTALLER"
chmod 755 "$INSTALLER"
if [ -n "$CHOWN_TO" ]; then chown -R "$CHOWN_TO" "$FAKE2" "$CLONE"; chmod 755 "$WORK" "$FAKE2"; fi
"${AS_USER[@]}" env TUGPT_STAGING_ROOT="$FAKE2" HOME="$FAKE2/home/tugpt-staging-deploy" \
    bash "$INSTALLER" --source "$CLONE" --pinned "$PINNED" >/dev/null 2>&1
[ $? -eq 0 ] && ok "installer succeeds from a clean pinned checkout" || bad "installer succeeds from a clean pinned checkout"
[ -f "$FAKE2/usr/local/sbin/tugpt-staging-deploy" ] && [ -f "$FAKE2/etc/tugpt-staging-deploy/manifest.sha256" ] \
    && ok "installer laid down the script and manifest" || bad "installer laid down the script and manifest"
[ -f "$FAKE2/etc/sudoers.d/tugpt-staging-deploy" ] \
    && ok "installer laid down the sudoers drop-in" || bad "installer laid down the sudoers drop-in"

# Installer refuses a dirty checkout.
printf 'dirty\n' >> "$CLONE/README.md"
"${AS_USER[@]}" env TUGPT_STAGING_ROOT="$FAKE2" \
    bash "$INSTALLER" --source "$CLONE" --pinned "$PINNED" >/dev/null 2>&1
[ $? -ne 0 ] && ok "installer refuses a dirty checkout" || bad "installer refuses a dirty checkout"

# Installer refuses a wrong pinned SHA.
"${AS_USER[@]}" env TUGPT_STAGING_ROOT="$FAKE2" \
    bash "$INSTALLER" --source "$CLONE" --pinned "$SHA_B" >/dev/null 2>&1
[ $? -ne 0 ] && ok "installer refuses a HEAD/pinned mismatch" || bad "installer refuses a HEAD/pinned mismatch"

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
