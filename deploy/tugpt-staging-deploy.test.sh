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
# The Batch 06 section exercises caddy-reload against an arg-recording
# docker stub: the Caddyfile validation must run under the pinned image
# digest, never the bare floating tag, and a failed validation must
# refuse after exactly one attempt (no fallback).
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
# A realistic account home: 755. (The sandbox umask would otherwise
# leave it group-writable, which the §14.1 home check rightly refuses.)
chmod 755 "$FAKE/home/tugpt-staging-deploy"
printf 'services: {}\n' > "$FAKE/etc/tugpt-staging-deploy/compose/docker-compose.yml"
printf 'services: {}\n' > "$FAKE/etc/tugpt-staging-deploy/compose/docker-compose.staging.yml"
printf '# fixture caddyfile\n' > "$FAKE/etc/tugpt-staging-deploy/compose/Caddyfile"
chmod 644 "$FAKE/etc/tugpt-staging-deploy/compose/"*
chmod 700 "$FAKE/etc/tugpt-staging-deploy/state"
printf 'NEXT_PUBLIC_SUPABASE_URL=https://staging.invalid\n' > "$FAKE/etc/tugpt-staging/web.env"
printf 'X=1\nFAKE_API_SECRET=sk-test-7f3d9c2b\n' > "$FAKE/etc/tugpt-staging/worker.env"
chmod 700 "$FAKE/etc/tugpt-staging"
chmod 600 "$FAKE/etc/tugpt-staging/"*

printf '#!/bin/sh\nexit 0\n' > "$FAKE/fakebin/docker"
printf '#!/bin/sh\nexit 0\n' > "$FAKE/fakebin/curl"
chmod 755 "$FAKE/fakebin/"*

git clone --bare -q "$FIXSRC" "$FAKE/srv/tugpt-staging/mirror.git"

# The approved-release allowlist starts with only the RC6 tip (B)
# approved; later commits are allowlisted explicitly, modelling the
# operator act (edit the list, then regenerate the manifest).
printf '# fixture allowlist\n%s\n' "$SHA_B" > "$FAKE/etc/tugpt-staging-deploy/approved-releases.txt"
chmod 644 "$FAKE/etc/tugpt-staging-deploy/approved-releases.txt"

write_manifest() {
    {
        printf '# test manifest\n'
        printf '# env: web.env\n'
        printf '# env: worker.env\n'
        (cd "$FAKE" && sha256sum \
            usr/local/sbin/tugpt-staging-deploy \
            etc/tugpt-staging-deploy/compose/docker-compose.yml \
            etc/tugpt-staging-deploy/compose/docker-compose.staging.yml \
            etc/tugpt-staging-deploy/compose/Caddyfile \
            etc/tugpt-staging-deploy/approved-releases.txt)
    } > "$FAKE/etc/tugpt-staging-deploy/manifest.sha256"
    chmod 644 "$FAKE/etc/tugpt-staging-deploy/manifest.sha256"
}
write_manifest

allow_release() {
    # allow_release <sha> — the operator act: append to the allowlist,
    # then regenerate the manifest that covers it.
    printf '%s\n' "$1" >> "$FAKE/etc/tugpt-staging-deploy/approved-releases.txt"
    write_manifest
    if [ -n "$CHOWN_TO" ]; then chown "$CHOWN_TO" "$FAKE/etc/tugpt-staging-deploy/manifest.sha256"; fi
}

fix_request() {
    # The hardened script requires the request file to be owned by the
    # account with no group/other write; the harness writes as its own
    # user, so hand the file over after writing it.
    chmod 644 "$REQUEST"
    if [ -n "$CHOWN_TO" ]; then chown "$CHOWN_TO" "$REQUEST"; fi
}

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
    printf '%s\n' "$payload" > "$REQUEST"; fix_request
    run_script deploy >/dev/null 2>&1
    rc=$?
    if [ $rc -ne 0 ] && [ ! -f "$REQUEST" ]; then
        ok "bad request refused and consumed: $payload"
    else
        bad "bad request refused and consumed: $payload (rc=$rc, request still present: $(test -f "$REQUEST" && echo yes || echo no))"
    fi
done
# Two-line request.
printf 'sha=%s\nsha=%s\n' "$SHA_B" "$SHA_B" > "$REQUEST"; fix_request
run_script deploy >/dev/null 2>&1
[ $? -ne 0 ] && ok "two-line request refused" || bad "two-line request refused"

# Commit not reachable from RC6.
printf 'sha=%s\n' "$SHA_C" > "$REQUEST"; fix_request
run_script deploy >/dev/null 2>&1
[ $? -ne 0 ] && ok "non-RC6-reachable commit refused" || bad "non-RC6-reachable commit refused"
check "journal records the ancestry refusal" journal_has "not reachable"

# Happy-path deploy of the RC6 tip.
printf 'sha=%s\n' "$SHA_B" > "$REQUEST"; fix_request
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
allow_release "$SHA_D"
printf 'sha=%s\n' "$SHA_D" > "$REQUEST"; fix_request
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

# --- §14.4: journal permissions and content --------------------------------------
[ "$(stat -c '%a' "$JOURNAL")" = "640" ] \
    && ok "journal file mode is 640 (not world-readable)" || bad "journal file mode is 640 (not world-readable)"
if grep -q 'sk-test-7f3d9c2b' "$JOURNAL" || grep -q 'staging\.invalid' "$JOURNAL"; then
    bad "journal contains no env file values"
else
    ok "journal contains no env file values"
fi

# --- §14.1: request-file hardening --------------------------------------------------
# Symlinked request: refused, the link consumed, the target untouched.
printf 'sha=%s\n' "$SHA_B" > "$FAKE/home/tugpt-staging-deploy/real-request"
if [ -n "$CHOWN_TO" ]; then chown "$CHOWN_TO" "$FAKE/home/tugpt-staging-deploy/real-request"; fi
ln -s "$FAKE/home/tugpt-staging-deploy/real-request" "$REQUEST"
run_script deploy >/dev/null 2>&1
[ $? -ne 0 ] && ok "symlinked deploy request is refused" || bad "symlinked deploy request is refused"
check "journal records the symlink refusal" journal_has "deploy request is a symlink"
[ -f "$FAKE/home/tugpt-staging-deploy/real-request" ] && [ ! -e "$REQUEST" ] \
    && ok "symlink is consumed and its target untouched" || bad "symlink is consumed and its target untouched"

# Group-writable request (right owner, wrong mode): refused and consumed.
printf 'sha=%s\n' "$SHA_B" > "$REQUEST"; fix_request; chmod 664 "$REQUEST"
run_script deploy >/dev/null 2>&1
rc=$?
if [ $rc -ne 0 ] && [ ! -f "$REQUEST" ]; then
    ok "group-writable deploy request is refused and consumed"
else
    bad "group-writable deploy request is refused and consumed"
fi
check "journal records the request mode refusal" journal_has "no group/other write"

# --- §14.2: RC6-reachable but NOT allowlisted ---------------------------------------
fxgit checkout -q a5/rc6-candidate
printf 'fixture v4\n' >> "$FIXSRC/app.txt"
fxgit add -A
fxgit -c user.email=t@t.invalid -c user.name=t commit -qm 'fixture E (rc6, not allowlisted)'
SHA_E=$(fxgit rev-parse HEAD)
fxgit push -q "$FAKE/srv/tugpt-staging/mirror.git" a5/rc6-candidate
printf 'sha=%s\n' "$SHA_E" > "$REQUEST"; fix_request
run_script deploy >/dev/null 2>&1
[ $? -ne 0 ] && ok "RC6-reachable commit missing from the allowlist is refused" || bad "RC6-reachable commit missing from the allowlist is refused"
check "journal records the allowlist refusal" journal_has "not on the approved-release allowlist"
[ "$(cat "$FAKE/etc/tugpt-staging-deploy/state/current" 2>/dev/null)" = "$SHA_B" ] \
    && ok "allowlist refusal leaves the current release untouched" || bad "allowlist refusal leaves the current release untouched"

# --- §14.3: tampered release script ---------------------------------------------------
REL_B=$FAKE/srv/tugpt-staging/releases/$SHA_B
printf '# tampered after materialisation\n' >> "$REL_B/deploy/check-host.sh"
run_script preflight >/dev/null 2>&1
[ $? -ne 0 ] && ok "tampered release check-host.sh causes refusal" || bad "tampered release check-host.sh causes refusal"
check "journal records the release-scripts mismatch" journal_has "reason=release-scripts-mismatch"
printf '#!/bin/sh\nexit 0\n' > "$REL_B/deploy/check-host.sh"
run_script preflight >/dev/null 2>&1
[ $? -eq 0 ] && ok "preflight passes again after the release script is restored" || bad "preflight passes again after the release script is restored"

# --- F3: preflight validates the INSTALLED definitions --------------------------
# Fixture commit F carries a definitions-aware preflight stub: it
# refuses when the INSTALLED definitions the mechanism points it at
# (TUGPT_STAGING_DEFINITIONS_DIR, set by the mechanism under a scrubbed
# environment) carry the divergence marker. The release's own files are
# sound; only the installed set is bad — a gate that judged the
# release's copies instead would wave this deploy through.
fxgit checkout -q a5/rc6-candidate
cat > "$FIXSRC/deploy/staging-preflight.sh" <<'STUB'
#!/bin/sh
# Fixture preflight (commit F): refuses when the INSTALLED definitions
# carry the divergence marker.
if [ -n "${TUGPT_STAGING_DEFINITIONS_DIR:-}" ] && grep -q DIVERGENT-MARKER "$TUGPT_STAGING_DEFINITIONS_DIR/docker-compose.staging.yml" 2>/dev/null; then
    echo "fixture preflight: installed definitions are divergent" >&2
    exit 1
fi
exit 0
STUB
fxgit add -A
fxgit -c user.email=t@t.invalid -c user.name=t commit -qm 'fixture F (definitions-aware preflight)'
SHA_F=$(fxgit rev-parse HEAD)
fxgit push -q "$FAKE/srv/tugpt-staging/mirror.git" a5/rc6-candidate
allow_release "$SHA_F"
# Mark the installed definitions divergent and regenerate the manifest
# over them, so integrity passes and the refusal must come from the
# preflight's judgement of the installed artifact.
printf '# DIVERGENT-MARKER\n' >> "$FAKE/etc/tugpt-staging-deploy/compose/docker-compose.staging.yml"
write_manifest
if [ -n "$CHOWN_TO" ]; then chown "$CHOWN_TO" "$FAKE/etc/tugpt-staging-deploy/manifest.sha256"; fi
printf 'sha=%s\n' "$SHA_F" > "$REQUEST"; fix_request
run_script deploy >/dev/null 2>&1
[ $? -ne 0 ] && ok "deploy refuses when installed definitions fail preflight (F3)" || bad "deploy refuses when installed definitions fail preflight (F3)"
check "journal records the F3 preflight refusal" journal_has "reason=preflight-failed"
[ "$(cat "$FAKE/etc/tugpt-staging-deploy/state/current" 2>/dev/null)" = "$SHA_B" ] \
    && ok "F3 refusal leaves the current release untouched" || bad "F3 refusal leaves the current release untouched"
# Restore sound installed definitions.
printf 'services: {}\n' > "$FAKE/etc/tugpt-staging-deploy/compose/docker-compose.staging.yml"
write_manifest
if [ -n "$CHOWN_TO" ]; then chown "$CHOWN_TO" "$FAKE/etc/tugpt-staging-deploy/manifest.sha256"; fi

# --- F7: Compose interpolation is supplied, and stays out of the journal --------
# Swap in a docker stub that records the NEXT_PUBLIC_* values from the
# --env-file argument of each compose invocation: proof that the
# interpolation source reaches the Compose client (without it, the
# base file's \${NEXT_PUBLIC_*:?} guards refuse every real render).
# The journal must still contain none of those values.
cat > "$FAKE/fakebin/docker" <<'STUB'
#!/bin/sh
prev=""
for a in "$@"; do
    if [ "$prev" = "--env-file" ] && [ -f "$a" ]; then
        grep '^NEXT_PUBLIC_' "$a" >> "$TUGPT_STAGING_ROOT/docker-capture.log" 2>/dev/null || true
    fi
    prev=$a
done
exit 0
STUB
chmod 755 "$FAKE/fakebin/docker"
rm -f "$FAKE/docker-capture.log"
printf 'sha=%s\n' "$SHA_B" > "$REQUEST"; fix_request
run_script deploy >/dev/null 2>&1
[ $? -eq 0 ] && ok "deploy succeeds with the interpolation env file wired (F7)" || bad "deploy succeeds with the interpolation env file wired (F7)"
if grep -q 'NEXT_PUBLIC_SUPABASE_URL=https://staging.invalid' "$FAKE/docker-capture.log" 2>/dev/null; then
    ok "compose invocations receive the staging env file for interpolation (F7)"
else
    bad "compose invocations receive the staging env file for interpolation (F7)"
fi
if grep -q 'staging\.invalid' "$JOURNAL"; then
    bad "interpolated env values never reach the journal (F7)"
else
    ok "interpolated env values never reach the journal (F7)"
fi
printf '#!/bin/sh\nexit 0\n' > "$FAKE/fakebin/docker"
chmod 755 "$FAKE/fakebin/docker"

# --- F8: dispatch is on the RAW operation argument --------------------------------
# "dep loy" sanitises to "deploy" — it must nevertheless be rejected
# as an unknown operation (exit 2), never routed into op_deploy.
run_script 'dep loy' >/dev/null 2>&1
[ $? -eq 2 ] && ok "operation argument with a space is rejected as unknown (F8)" || bad "operation argument with a space is rejected as unknown (F8)"

# --- F9: a missing state dir is an integrity failure, not a skip -------------------
STATE_DIR_PATH=$FAKE/etc/tugpt-staging-deploy/state
mv "$STATE_DIR_PATH" "$STATE_DIR_PATH.away"
run_script preflight >/dev/null 2>&1
[ $? -ne 0 ] && ok "missing state dir causes an integrity refusal (F9)" || bad "missing state dir causes an integrity refusal (F9)"
check "journal records the missing state dir (F9)" journal_has "state dir missing"
mv "$STATE_DIR_PATH.away" "$STATE_DIR_PATH"
run_script preflight >/dev/null 2>&1
[ $? -eq 0 ] && ok "preflight passes again after the state dir is restored (F9)" || bad "preflight passes again after the state dir is restored (F9)"

# --- F4: a symlinked release script is refused at materialisation ------------------
# Fixture commit G: deploy/check-host.sh is a SYMLINK out of the
# release tree (to a path in the account home, as in the review's
# ADV-1 probe). Checksums alone would record the target's bytes; the
# mechanism must refuse the link itself, before anything executes it.
fxgit checkout -q a5/rc6-candidate
printf '#!/bin/sh\nexit 0\n' > "$FIXSRC/deploy/staging-preflight.sh"
fxgit rm -q deploy/check-host.sh
ln -s /home/tugpt-staging-deploy/payload.sh "$FIXSRC/deploy/check-host.sh"
fxgit add -A
fxgit -c user.email=t@t.invalid -c user.name=t commit -qm 'fixture G (symlinked check-host)'
SHA_G=$(fxgit rev-parse HEAD)
fxgit push -q "$FAKE/srv/tugpt-staging/mirror.git" a5/rc6-candidate
allow_release "$SHA_G"
printf 'sha=%s\n' "$SHA_G" > "$REQUEST"; fix_request
run_script deploy >/dev/null 2>&1
[ $? -ne 0 ] && ok "deploy of a release with a symlinked check-host.sh is refused (F4)" || bad "deploy of a release with a symlinked check-host.sh is refused (F4)"
check "journal records the F4 symlink refusal" journal_has "reason=release-script-symlink"
[ "$(cat "$FAKE/etc/tugpt-staging-deploy/state/current" 2>/dev/null)" = "$SHA_B" ] \
    && ok "F4 refusal leaves the current release untouched" || bad "F4 refusal leaves the current release untouched"
[ ! -d "$FAKE/srv/tugpt-staging/releases/$SHA_G" ] \
    && ok "refused symlinked release tree is removed (F4)" || bad "refused symlinked release tree is removed (F4)"

# --- Batch 06: caddy-reload validates under the pinned image digest ----------------
# Swap in a docker stub that records every invocation and answers the
# caddy-reload probes (ps -> a container name, inspect -> the expected
# root-owned Caddyfile mount, exec -> success). Its `run` answers
# failure while the caddy-validate-bad flag file exists. Assertions:
# the validate invocation carries the pinned digest (hardcoded here on
# purpose — changing the pin must update this expectation too), no
# invocation ever uses the bare floating tag, and a failed validation
# refuses after exactly ONE run attempt (no fallback, no retry under
# another image).
cat > "$FAKE/fakebin/docker" <<'STUB'
#!/bin/sh
printf '%s\n' "$*" >> "$TUGPT_STAGING_ROOT/docker-calls.log"
case "$1" in
    run)
        [ ! -f "$TUGPT_STAGING_ROOT/caddy-validate-bad" ]
        ;;
    ps)
        printf 'tugpt-caddy-1\n'
        ;;
    inspect)
        printf '%s\n' "$TUGPT_STAGING_ROOT/etc/tugpt-staging-deploy/compose/Caddyfile:/etc/caddy/Caddyfile"
        ;;
    *)
        exit 0
        ;;
esac
STUB
chmod 755 "$FAKE/fakebin/docker"
rm -f "$FAKE/docker-calls.log" "$FAKE/caddy-validate-bad"
run_script caddy-reload >/dev/null 2>&1
[ $? -eq 0 ] && ok "caddy-reload succeeds against the stub container (Batch 06)" || bad "caddy-reload succeeds against the stub container (Batch 06)"
if grep -q 'caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 caddy validate' "$FAKE/docker-calls.log" 2>/dev/null; then
    ok "caddy-reload validates under the pinned image digest (Batch 06)"
else
    bad "caddy-reload validates under the pinned image digest (Batch 06)"
fi
if grep -Eq 'caddy:2-alpine( |$)' "$FAKE/docker-calls.log" 2>/dev/null; then
    bad "no caddy-reload invocation uses the bare floating tag (Batch 06)"
else
    ok "no caddy-reload invocation uses the bare floating tag (Batch 06)"
fi
check "journal records the caddy-reload success" journal_has "op=caddy-reload result=success"
# Fail-closed: validation failure refuses, with exactly one run attempt.
touch "$FAKE/caddy-validate-bad"
: > "$FAKE/docker-calls.log"
run_script caddy-reload >/dev/null 2>&1
[ $? -ne 0 ] && ok "caddy-reload refuses when validation fails (Batch 06)" || bad "caddy-reload refuses when validation fails (Batch 06)"
check "journal records the caddy-reload validation refusal" journal_has "op=caddy-reload result=refused reason=Caddyfile failed validation"
[ "$(grep -c '^run ' "$FAKE/docker-calls.log" 2>/dev/null)" = "1" ] \
    && ok "failed validation is not retried under another image (Batch 06)" || bad "failed validation is not retried under another image (Batch 06)"
rm -f "$FAKE/caddy-validate-bad" "$FAKE/docker-calls.log"
printf '#!/bin/sh\nexit 0\n' > "$FAKE/fakebin/docker"
chmod 755 "$FAKE/fakebin/docker"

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
[ -f "$FAKE2/etc/tugpt-staging-deploy/approved-releases.txt" ] \
    && ok "installer created the approved-release allowlist" || bad "installer created the approved-release allowlist"
[ "$(stat -c '%a' "$FAKE2/var/log/tugpt-staging-deploy" 2>/dev/null)" = "750" ] \
    && ok "installer created the journal directory 0750" || bad "installer created the journal directory 0750"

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
