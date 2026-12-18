#!/bin/bash
# run_self_binding_concurrency_tests.sh — concurrent first-handoff proof
# for scoped identity self-binding (G-2, migration 20261129000056).
#
# pgTAP is single-session by construction, so the race scenarios live
# here: N psql sessions are released simultaneously from an advisory-lock
# starting gun and race sso.ensure_self_binding.
#
#   Scenario 1: same identity, 8 sessions, same (staging) issuer.
#     -> all succeed; exactly one reports created=true; exactly one
#        binding row exists; every result names the same binding.
#   Scenario 2: same identity, 6 self-binding sessions race ONE manual
#        operator INSERT of the same binding.
#     -> exactly one binding row exists at the end, whichever writer
#        won; self-binding calls never error and never alter the
#        winner's row (source and reviewed_at survive intact).
#   Scenario 3: two identities, 4 sessions each, interleaved.
#     -> each identity ends with exactly one binding, its own
#        (no cross-identity row, no shared row).
#
# Connection comes from the standard libpq environment (PGHOST, PGPORT,
# PGUSER, PGDATABASE), like pg_prove. The connecting role must be able
# to write the fixtures (the local harness superuser). The database is
# disposable; fixtures use fixed synthetic ids and are removed at the
# end. Emits TAP-style results; exit code is non-zero on any failure.
set -u
PSQL="psql -X -q -tA -v ON_ERROR_STOP=1"
GUN=20261129000056
ISSUER='https://andyyuwynkwivuwuhxab.supabase.co/auth/v1'
USER_A='11111111-1111-1111-1111-111111111111'
USER_B='22222222-2222-2222-2222-222222222222'
USER_C='33333333-3333-3333-3333-333333333333'
WORKDIR=$(mktemp -d)
trap 'rm -rf "$WORKDIR"' EXIT

CHECK_NO=0; FAILED=0
check() { # check <description> <ok:0|1> [detail]
  CHECK_NO=$((CHECK_NO+1))
  if [ "$2" = "1" ]; then echo "ok $CHECK_NO - $1"; else echo "not ok $CHECK_NO - $1 ${3:-}"; FAILED=$((FAILED+1)); fi
}
sql() { $PSQL -c "$1"; }

cleanup_fixtures() {
  sql "DELETE FROM sso.identity_bindings WHERE canonical_sub IN ('$USER_A','$USER_B','$USER_C')" >/dev/null 2>&1
  sql "DELETE FROM public.profiles WHERE id IN ('$USER_A','$USER_B','$USER_C')" >/dev/null 2>&1
  sql "DELETE FROM auth.users WHERE id IN ('$USER_A','$USER_B','$USER_C')" >/dev/null 2>&1
}

echo "TAP version 13"
cleanup_fixtures
for u in $USER_A $USER_B $USER_C; do
  sql "INSERT INTO auth.users(id,email,email_confirmed_at,role,aud,raw_user_meta_data,raw_app_meta_data) VALUES ('$u','race-$u@example.invalid',now(),'authenticated','authenticated','{}','{}') ON CONFLICT(id) DO NOTHING" >/dev/null
  sql "INSERT INTO public.profiles(id,email) VALUES ('$u','race-$u@example.invalid') ON CONFLICT(id) DO NOTHING" >/dev/null
done

start_coordinator() {
  $PSQL -c "SELECT pg_advisory_lock($GUN)" -c "SELECT pg_sleep(4)" -c "SELECT pg_advisory_unlock($GUN)" >/dev/null 2>&1 &
  COORD_PID=$!
  sleep 1
}

# run_worker <tag> <subject>
run_worker() {
  local tag="$1" subject="$2"
  cat > "$WORKDIR/$tag.sql" <<EOF
SELECT pg_advisory_lock_shared($GUN);
SELECT sso.ensure_self_binding('$subject','$ISSUER');
EOF
  timeout 60 $PSQL -f "$WORKDIR/$tag.sql" > "$WORKDIR/$tag.out" 2> "$WORKDIR/$tag.err"
  echo $? > "$WORKDIR/$tag.rc"
}

# run_operator <tag> <subject>: a manual operator insert, no lock taken
# beyond the starting gun (operators do not take the RPC's lock).
run_operator() {
  local tag="$1" subject="$2"
  cat > "$WORKDIR/$tag.sql" <<EOF
SELECT pg_advisory_lock_shared($GUN);
INSERT INTO sso.identity_bindings(canonical_sub,dashboard_user_id,canonical_issuer,reviewed_at)
VALUES ('$subject','$subject','$ISSUER','2026-01-01T00:00:00Z');
EOF
  timeout 60 $PSQL -f "$WORKDIR/$tag.sql" > "$WORKDIR/$tag.out" 2> "$WORKDIR/$tag.err"
  echo $? > "$WORKDIR/$tag.rc"
}

# ---------------------------------------------------------------- Scenario 1
start_coordinator
for i in 1 2 3 4 5 6 7 8; do run_worker "s1-$i" "$USER_A" & done
wait; wait $COORD_PID 2>/dev/null
S1_OK=1; S1_CREATED=0
for i in 1 2 3 4 5 6 7 8; do
  [ "$(cat "$WORKDIR/s1-$i.rc")" = "0" ] || S1_OK=0
  grep -q "\"canonical_sub\": \"$USER_A\"" "$WORKDIR/s1-$i.out" || S1_OK=0
  grep -q "\"binding_source\": \"self\"" "$WORKDIR/s1-$i.out" || S1_OK=0
  if grep -q "\"created\": true" "$WORKDIR/s1-$i.out"; then S1_CREATED=$((S1_CREATED+1)); fi
done
check "S1: all 8 concurrent first handoffs succeed and return the same self binding" "$S1_OK"
check "S1: exactly one of the 8 reports created=true" "$([ "$S1_CREATED" = "1" ] && echo 1 || echo 0)" "(created=$S1_CREATED)"
check "S1: exactly one binding row exists for the identity" "$([ "$(sql "SELECT count(*) FROM sso.identity_bindings WHERE canonical_sub='$USER_A'")" = "1" ] && echo 1 || echo 0)"

# ---------------------------------------------------------------- Scenario 2
start_coordinator
for i in 1 2 3 4 5 6; do run_worker "s2-$i" "$USER_B" & done
run_operator "s2-op" "$USER_B" &
wait; wait $COORD_PID 2>/dev/null
S2_OK=1; S2_CREATED=0
for i in 1 2 3 4 5 6; do
  [ "$(cat "$WORKDIR/s2-$i.rc")" = "0" ] || S2_OK=0
  if grep -q "\"created\": true" "$WORKDIR/s2-$i.out"; then S2_CREATED=$((S2_CREATED+1)); fi
done
OP_OK=0; [ "$(cat "$WORKDIR/s2-op.rc")" = "0" ] && OP_OK=1
SOURCE=$(sql "SELECT binding_source FROM sso.identity_bindings WHERE canonical_sub='$USER_B'")
check "S2: all 6 self-binding calls succeed even while racing a manual insert" "$S2_OK"
check "S2: exactly one binding row exists for the identity" "$([ "$(sql "SELECT count(*) FROM sso.identity_bindings WHERE canonical_sub='$USER_B'")" = "1" ] && echo 1 || echo 0)"
if [ "$SOURCE" = "manual" ]; then
  check "S2: manual insert won; no self-binding call reports created=true" "$([ "$S2_CREATED" = "0" ] && echo 1 || echo 0)" "(created=$S2_CREATED)"
  check "S2: manual row unaltered (reviewed_at survives)" "$([ "$(sql "SELECT reviewed_at='2026-01-01T00:00:00Z'::timestamptz FROM sso.identity_bindings WHERE canonical_sub='$USER_B'")" = "t" ] && echo 1 || echo 0)"
else
  check "S2: self-binding won; exactly one call reports created=true and the operator insert was refused by the PK" "$([ "$S2_CREATED" = "1" ] && [ "$OP_OK" = "0" ] && echo 1 || echo 0)" "(created=$S2_CREATED op_ok=$OP_OK)"
fi

# ---------------------------------------------------------------- Scenario 3
start_coordinator
for i in 1 2 3 4; do run_worker "s3-a$i" "$USER_A" & run_worker "s3-c$i" "$USER_C" & done
wait; wait $COORD_PID 2>/dev/null
# USER_A already holds its scenario-1 binding: its workers must all see
# created=false. USER_C is fresh: exactly one created=true.
S3_OK=1; S3_CREATED=0
for i in 1 2 3 4; do
  [ "$(cat "$WORKDIR/s3-a$i.rc")" = "0" ] || S3_OK=0
  grep -q "\"created\": true" "$WORKDIR/s3-a$i.out" && S3_OK=0
  [ "$(cat "$WORKDIR/s3-c$i.rc")" = "0" ] || S3_OK=0
  if grep -q "\"created\": true" "$WORKDIR/s3-c$i.out"; then S3_CREATED=$((S3_CREATED+1)); fi
done
check "S3: interleaved races for two identities all succeed; the bound identity only replays" "$S3_OK"
check "S3: exactly one created=true for the fresh identity" "$([ "$S3_CREATED" = "1" ] && echo 1 || echo 0)" "(created=$S3_CREATED)"
check "S3: each identity holds exactly one binding, its own" "$([ "$(sql "SELECT count(*) FROM sso.identity_bindings WHERE canonical_sub IN ('$USER_A','$USER_C') AND canonical_sub=dashboard_user_id")" = "2" ] && echo 1 || echo 0)"

cleanup_fixtures
echo "1..$CHECK_NO"
if [ "$FAILED" = "0" ]; then echo "SELF-BINDING CONCURRENCY RESULT: PASS ($CHECK_NO checks)"; exit 0; else echo "SELF-BINDING CONCURRENCY RESULT: FAIL ($FAILED of $CHECK_NO checks failed)"; exit 1; fi
