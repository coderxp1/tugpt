#!/usr/bin/env bash
# hosted-bootstrap-guard-verify.sh — regression verification for the
# hosted-Supabase bootstrap-owner guard correction in migrations
# 20261106000001/2/3 (fix/hosted-bootstrap-guard).
#
# Spins up a DISPOSABLE PostgreSQL 16 cluster (initdb in a mktemp dir,
# bootstrap superuser named `bootstrap_admin` so that a role literally
# named `postgres` can be shaped freely), then runs the guard block
# EXTRACTED FROM THE MIGRATION FILES THEMSELVES (never a hand copy)
# under a matrix of role shapes:
#
#   old guard, hosted-postgres shape (NOSUPERUSER BYPASSRLS CREATEROLE)
#       -> must FAIL 'Reviewed bootstrap owner properties required'
#          (this is the hosted blocker / CI-003 reproduction)
#   new guard, hosted-postgres shape -> must PASS
#   new guard, superuser postgres    -> must PASS (disposable stacks)
#   new guard, service_role shape (BYPASSRLS, not postgres)
#       -> must FAIL 'Reviewed disposable owner required'
#   new guard, supabase_admin shape (superuser, not postgres)
#       -> must FAIL 'Reviewed disposable owner required'
#   new guard, plain application role -> must FAIL (identity)
#   new guard, degraded postgres (NOBYPASSRLS)  -> must FAIL (properties)
#   new guard, degraded postgres (NOCREATEROLE) -> must FAIL (properties)
#
# Finally it applies the FULL corrected 20261106000001 migration as the
# hosted-postgres shape against a stub auth schema, proving the whole
# file — not just the guard — executes under the hosted property set.
#
# Usage: scripts/regression/hosted-bootstrap-guard-verify.sh [repo-root]
# Requires: PostgreSQL 16 binaries (initdb/pg_ctl/psql) on PATH or in
# /usr/lib/postgresql/16/bin. Exit 0 = every expectation met.
set -u

ROOT="${1:-$(cd "$(dirname "$0")/../.." && pwd)}"
MIG="$ROOT/supabase/migrations"
BASE_SHA="f1623073cbf60e87f2a2c5cb582cb8f6ecf38542"
FILES="20261106000001_sso_reconciliation_core.sql 20261106000002_sso_reconciliation_support.sql 20261106000003_sso_reconciliation_business_compatibility.sql"

for d in /usr/lib/postgresql/16/bin "$PATH"; do :; done
if ! command -v initdb >/dev/null 2>&1; then
  export PATH="/usr/lib/postgresql/16/bin:$PATH"
fi
command -v initdb >/dev/null 2>&1 || { echo "FATAL: initdb not found (need PostgreSQL 16)"; exit 2; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/guard-verify.XXXXXX")"
PGDATA="$WORK/data"; SOCK="$WORK/sock"; PORT=55433
mkdir -p "$SOCK"
cleanup() { pg_ctl -D "$PGDATA" -m immediate stop >/dev/null 2>&1; rm -rf "$WORK"; }
trap cleanup EXIT

initdb -D "$PGDATA" -U bootstrap_admin --auth=trust >/dev/null || { echo "FATAL: initdb failed"; exit 2; }
pg_ctl -D "$PGDATA" -o "-k $SOCK -p $PORT -c listen_addresses=''" -l "$WORK/pg.log" -w start >/dev/null \
  || { echo "FATAL: postgres start failed"; cat "$WORK/pg.log"; exit 2; }

PSQL_ADMIN="psql -h $SOCK -p $PORT -U bootstrap_admin -d postgres -v ON_ERROR_STOP=1 -qAt"
PSQL_AS() { psql -h "$SOCK" -p "$PORT" -U "$1" -d postgres -v ON_ERROR_STOP=1 -qAt -f "$2" 2>&1; }

# --- role matrix -----------------------------------------------------
$PSQL_ADMIN -c "CREATE ROLE postgres LOGIN NOSUPERUSER BYPASSRLS CREATEROLE" >/dev/null
$PSQL_ADMIN -c "CREATE ROLE service_role LOGIN NOSUPERUSER BYPASSRLS NOCREATEROLE" >/dev/null
$PSQL_ADMIN -c "CREATE ROLE supabase_admin LOGIN SUPERUSER" >/dev/null
$PSQL_ADMIN -c "CREATE ROLE app_role LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE" >/dev/null
$PSQL_ADMIN -c "CREATE ROLE anon NOLOGIN" >/dev/null
$PSQL_ADMIN -c "CREATE ROLE authenticated NOLOGIN" >/dev/null

# --- guard extraction (from the shipped files, not a copy) -----------
extract_guard() { awk '/^DO \$\$ BEGIN$/{f=1} f{print} f&&/^END \$\$;$/{exit}' "$1" > "$2"; }
FAILURES=0
check() { # name expected_substr_or_PASS actual_output actual_rc
  local name="$1" expect="$2" out="$3" rc="$4"
  if [ "$expect" = "PASS" ]; then
    if [ "$rc" -eq 0 ]; then echo "ok   - $name"; else echo "FAIL - $name: expected PASS, got rc=$rc: $out"; FAILURES=$((FAILURES+1)); fi
  else
    if [ "$rc" -ne 0 ] && printf '%s' "$out" | grep -q "$expect"; then echo "ok   - $name";
    else echo "FAIL - $name: expected error containing '$expect', got rc=$rc: $out"; FAILURES=$((FAILURES+1)); fi
  fi
}

F1="20261106000001_sso_reconciliation_core.sql"
extract_guard "$MIG/$F1" "$WORK/guard_new.sql"
git -c safe.directory='*' -C "$ROOT" show "$BASE_SHA:supabase/migrations/$F1" > "$WORK/old_001.sql"
extract_guard "$WORK/old_001.sql" "$WORK/guard_old.sql"
grep -q "rolsuper OR (rolbypassrls AND rolcreaterole)" "$WORK/guard_new.sql" \
  || { echo "FATAL: corrected predicate not found in extracted guard"; exit 2; }

# 1. OLD guard under the hosted shape reproduces the blocker.
OUT=$(PSQL_AS postgres "$WORK/guard_old.sql"); RC=$?
check "old guard / hosted postgres shape" "Reviewed bootstrap owner properties required" "$OUT" "$RC"
# 2. NEW guard passes for the hosted shape — for all three files.
for f in $FILES; do
  extract_guard "$MIG/$f" "$WORK/guard_cur.sql"
  OUT=$(PSQL_AS postgres "$WORK/guard_cur.sql"); RC=$?
  check "new guard / hosted postgres shape / $f" "PASS" "$OUT" "$RC"
done
# 3. Identity failures: right properties, wrong login — and a superuser
#    whose name is not postgres (the internal-admin shape).
OUT=$(PSQL_AS service_role "$WORK/guard_new.sql"); RC=$?
check "new guard / service_role shape" "Reviewed disposable owner required" "$OUT" "$RC"
OUT=$(PSQL_AS supabase_admin "$WORK/guard_new.sql"); RC=$?
check "new guard / supabase_admin shape" "Reviewed disposable owner required" "$OUT" "$RC"
OUT=$(PSQL_AS app_role "$WORK/guard_new.sql"); RC=$?
check "new guard / plain app role" "Reviewed disposable owner required" "$OUT" "$RC"
# 4. Degraded postgres shapes must fail the property check.
$PSQL_ADMIN -c "ALTER ROLE postgres NOBYPASSRLS" >/dev/null
OUT=$(PSQL_AS postgres "$WORK/guard_new.sql"); RC=$?
check "new guard / postgres without BYPASSRLS" "Reviewed bootstrap owner properties required" "$OUT" "$RC"
$PSQL_ADMIN -c "ALTER ROLE postgres BYPASSRLS NOCREATEROLE" >/dev/null
OUT=$(PSQL_AS postgres "$WORK/guard_new.sql"); RC=$?
check "new guard / postgres without CREATEROLE" "Reviewed bootstrap owner properties required" "$OUT" "$RC"
# 5. Superuser postgres (disposable-stack shape) passes.
$PSQL_ADMIN -c "ALTER ROLE postgres CREATEROLE SUPERUSER" >/dev/null
OUT=$(PSQL_AS postgres "$WORK/guard_new.sql"); RC=$?
check "new guard / superuser postgres" "PASS" "$OUT" "$RC"
$PSQL_ADMIN -c "ALTER ROLE postgres NOSUPERUSER BYPASSRLS CREATEROLE" >/dev/null

# --- full corrected 20261106000001 under the hosted shape -------------
# OWNER postgres mirrors hosted Supabase, where the postgres role owns
# the project database (a db owned by the bootstrap admin would deny
# CREATE SCHEMA to postgres for reasons unrelated to this correction).
$PSQL_ADMIN -c "CREATE DATABASE full001 OWNER postgres" >/dev/null
# The auth stub mirrors the hosted platform grants: on a real project
# the postgres role holds USAGE + REFERENCES on auth.users (the
# documented `... references auth.users` migration pattern runs as
# postgres on every hosted project); without modelling that grant the
# FK at 20261106000001 line ~41 fails for stub reasons only.
psql -h "$SOCK" -p "$PORT" -U bootstrap_admin -d full001 -v ON_ERROR_STOP=1 -qAt \
  -c "CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY);
      GRANT USAGE ON SCHEMA auth TO postgres;
      GRANT REFERENCES ON TABLE auth.users TO postgres;" >/dev/null
OUT=$(psql -h "$SOCK" -p "$PORT" -U postgres -d full001 -v ON_ERROR_STOP=1 -qAt -f "$MIG/$F1" 2>&1); RC=$?
check "full corrected 20261106000001 / hosted postgres shape" "PASS" "$OUT" "$RC"
if [ "$RC" -eq 0 ]; then
  V=$(psql -h "$SOCK" -p "$PORT" -U bootstrap_admin -d full001 -qAt -c \
    "SELECT (SELECT count(*) FROM pg_roles WHERE rolname='sso_control' AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole) + (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='sso' AND p.proname='limit_request' AND p.proowner='postgres'::regrole)")
  [ "$V" = "2" ] && echo "ok   - sso_control created privilege-free; sso.limit_request owned by postgres" \
    || { echo "FAIL - post-apply object checks (got $V, want 2)"; FAILURES=$((FAILURES+1)); }
fi

echo
if [ "$FAILURES" -eq 0 ]; then echo "ALL CHECKS PASSED"; exit 0; else echo "$FAILURES CHECK(S) FAILED"; exit 1; fi
