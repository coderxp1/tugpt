#!/bin/bash
# run_onboarding_concurrency_tests.sh — concurrent-submission proof for
# onboarding creation idempotency (G-6, migration 20261129000055).
#
# pgTAP is single-session by construction, so the race scenarios live here:
# N psql sessions are released simultaneously from an advisory-lock
# starting gun and race public.create_organization_with_owner.
#
#   Scenario 1: same owner, SAME key, same slug, 8 sessions.
#     -> all succeed, all return the SAME organization id; exactly one
#        organization, one key row, one audit row exist afterwards.
#   Scenario 2: same owner, SAME key, DIFFERENT slugs, 8 sessions.
#     -> all succeed, all return the same id; exactly one organization
#        was created across all attempted slugs.
#   Scenario 3: same owner, DIFFERENT keys, same slug, 6 sessions.
#     -> exactly one succeeds; the rest fail with SQLSTATE 23505 (the
#        genuine slug conflict must surface, not be replayed away).
#
# Connection comes from the standard libpq environment (PGHOST, PGPORT,
# PGUSER, PGDATABASE), like pg_prove. The connecting role must be able to
# write the fixtures (the local harness superuser). The database is
# disposable; fixtures use fixed synthetic ids and are removed at the end.
# Emits TAP-style results; exit code is non-zero if any check fails.
set -u
PSQL="psql -X -q -tA -v ON_ERROR_STOP=1"
GUN=20261129000055
OWNER_A='11111111-1111-1111-1111-111111111111'
WORKDIR=$(mktemp -d)
trap 'rm -rf "$WORKDIR"' EXIT

CHECK_NO=0; FAILED=0
check() { # check <description> <ok:0|1> [detail]
  CHECK_NO=$((CHECK_NO+1))
  if [ "$2" = "1" ]; then echo "ok $CHECK_NO - $1"; else echo "not ok $CHECK_NO - $1 ${3:-}"; FAILED=$((FAILED+1)); fi
}
sql() { $PSQL -c "$1"; }

cleanup_fixtures() {
  # Organizations are soft-deleted by trigger, so a plain DELETE leaves
  # the slug reserved and the key rows in place; rename the slugs away
  # and drop the fixture owner's key rows so a re-run against the same
  # disposable database starts from the same state as the first run.
  sql "UPDATE public.organizations SET slug='spent-' || substr(id::text,1,8) || '-' || slug WHERE slug LIKE 'race-%'" >/dev/null 2>&1
  sql "DELETE FROM private.organization_creation_keys WHERE owner_id='$OWNER_A'" >/dev/null 2>&1
  sql "DELETE FROM public.organizations WHERE slug LIKE 'spent-%'" >/dev/null 2>&1
  sql "DELETE FROM auth.users WHERE id='$OWNER_A'" >/dev/null 2>&1
}

echo "TAP version 13"
cleanup_fixtures
sql "INSERT INTO auth.users(id,email,email_confirmed_at,role,aud,raw_user_meta_data,raw_app_meta_data) VALUES ('$OWNER_A','race-owner@example.invalid',now(),'authenticated','authenticated','{}','{}') ON CONFLICT(id) DO NOTHING" >/dev/null
sql "INSERT INTO public.profiles(id,email) VALUES ('$OWNER_A','race-owner@example.invalid') ON CONFLICT(id) DO NOTHING" >/dev/null

# start_coordinator: holds the exclusive gun lock for a few seconds while
# the workers line up on the shared lock, then releases them together.
start_coordinator() {
  $PSQL -c "SELECT pg_advisory_lock($GUN)" -c "SELECT pg_sleep(4)" -c "SELECT pg_advisory_unlock($GUN)" >/dev/null 2>&1 &
  COORD_PID=$!
  sleep 1
}

# run_worker <tag> <slug> <key-or-NULL>
run_worker() {
  local tag="$1" slug="$2" key="$3"
  cat > "$WORKDIR/$tag.sql" <<EOF
SELECT set_config('request.jwt.claims', '{"sub":"$OWNER_A","role":"authenticated"}', false);
SELECT pg_advisory_lock_shared($GUN);
SELECT public.create_organization_with_owner('Race Org $tag','$slug','$OWNER_A'::uuid, $key);
EOF
  timeout 60 $PSQL -v VERBOSITY=verbose -f "$WORKDIR/$tag.sql" > "$WORKDIR/$tag.out" 2> "$WORKDIR/$tag.err"
  echo $? > "$WORKDIR/$tag.rc"
}

worker_id() { grep -E '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' "$WORKDIR/$1.out" | head -1; }

# ---------------------------------------------------------------- Scenario 1
start_coordinator
for i in 1 2 3 4 5 6 7 8; do run_worker "s1-$i" "race-one" "'a0000000-0000-4000-8000-000000000111'::uuid" & done
wait; wait $COORD_PID 2>/dev/null
S1_OK=1; S1_ID=""
for i in 1 2 3 4 5 6 7 8; do
  [ "$(cat "$WORKDIR/s1-$i.rc")" = "0" ] || S1_OK=0
  ID=$(worker_id "s1-$i"); [ -n "$ID" ] || S1_OK=0
  if [ -z "$S1_ID" ]; then S1_ID="$ID"; elif [ "$ID" != "$S1_ID" ]; then S1_OK=0; fi
done
check "S1: all 8 same-key submissions succeed and return one identical organization id" "$S1_OK"
check "S1: exactly one organization exists for the raced slug" "$([ "$(sql "SELECT count(*) FROM public.organizations WHERE slug='race-one'")" = "1" ] && echo 1 || echo 0)"
check "S1: exactly one key row recorded for the attempt" "$([ "$(sql "SELECT count(*) FROM private.organization_creation_keys WHERE owner_id='$OWNER_A' AND idempotency_key='a0000000-0000-4000-8000-000000000111'")" = "1" ] && echo 1 || echo 0)"
check "S1: exactly one organization.create audit row exists" "$([ "$(sql "SELECT count(*) FROM public.audit_logs WHERE organization_id='$S1_ID' AND action='organization.create'")" = "1" ] && echo 1 || echo 0)"
check "S1: exactly one owner membership exists" "$([ "$(sql "SELECT count(*) FROM public.organization_members WHERE organization_id='$S1_ID' AND user_id='$OWNER_A' AND role='owner'")" = "1" ] && echo 1 || echo 0)"

# ---------------------------------------------------------------- Scenario 2
start_coordinator
for i in 0 1 2 3 4 5 6 7; do run_worker "s2-$i" "race-two-$i" "'a0000000-0000-4000-8000-000000000121'::uuid" & done
wait; wait $COORD_PID 2>/dev/null
S2_OK=1; S2_ID=""
for i in 0 1 2 3 4 5 6 7; do
  [ "$(cat "$WORKDIR/s2-$i.rc")" = "0" ] || S2_OK=0
  ID=$(worker_id "s2-$i"); [ -n "$ID" ] || S2_OK=0
  if [ -z "$S2_ID" ]; then S2_ID="$ID"; elif [ "$ID" != "$S2_ID" ]; then S2_OK=0; fi
done
check "S2: all 8 same-key different-slug submissions succeed and return one identical organization id" "$S2_OK"
check "S2: exactly one organization was created across all attempted slugs" "$([ "$(sql "SELECT count(*) FROM public.organizations WHERE slug LIKE 'race-two-%'")" = "1" ] && echo 1 || echo 0)"

# ---------------------------------------------------------------- Scenario 3
start_coordinator
for i in 1 2 3 4 5 6; do run_worker "s3-$i" "race-three" "'a0000000-0000-4000-8000-00000000013$i'::uuid" & done
wait; wait $COORD_PID 2>/dev/null
S3_SUCC=0; S3_23505=0
for i in 1 2 3 4 5 6; do
  if [ "$(cat "$WORKDIR/s3-$i.rc")" = "0" ]; then S3_SUCC=$((S3_SUCC+1));
  elif grep -q "23505" "$WORKDIR/s3-$i.err"; then S3_23505=$((S3_23505+1)); fi
done
check "S3: exactly one of 6 different-key submissions succeeds" "$([ "$S3_SUCC" = "1" ] && echo 1 || echo 0)" "(succeeded=$S3_SUCC)"
check "S3: the other five fail with SQLSTATE 23505 (slug conflict surfaces)" "$([ "$S3_23505" = "5" ] && echo 1 || echo 0)" "(saw $S3_23505)"
check "S3: exactly one organization exists for the raced slug" "$([ "$(sql "SELECT count(*) FROM public.organizations WHERE slug='race-three'")" = "1" ] && echo 1 || echo 0)"

cleanup_fixtures
echo "1..$CHECK_NO"
if [ "$FAILED" = "0" ]; then echo "CONCURRENCY RESULT: PASS ($CHECK_NO checks)"; exit 0; else echo "CONCURRENCY RESULT: FAIL ($FAILED of $CHECK_NO checks failed)"; exit 1; fi
