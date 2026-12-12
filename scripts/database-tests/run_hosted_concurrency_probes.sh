#!/usr/bin/env bash
# Hosted-concurrency probe runner (paul directive 2026-12-11 §2 addition).
#
# Runs BOTH probe layers against an isolated database that carries the
# release migrations and the HOSTED executor shape:
#   - the executor for the SQL probes is the hosted `postgres` role
#     (rolsuper=false, rolbypassrls=true, rolcreaterole=true), never a
#     superuser, and the broker login (member of connect_broker);
#   - the broker probes connect as that same broker login.
#
# Zero-skipped semantics: if any required env var is missing this
# runner FAILS (exit 2) before running anything, and after the run it
# fails if any probe reports a skip. A gate that silently skips proves
# nothing.
#
# Required env:
#   HOSTED_PROBE_ADMIN_URL          SQL probes: hosted-shape postgres login
#   HOSTED_PROBE_BROKER_URL         SQL probes: broker login (connect_broker member)
#   TUGPT_BROKER_PG_TEST_URL        TS probes: broker login (same as above)
#   TUGPT_BROKER_PG_TEST_ADMIN_URL  TS probes: fixture-admin login
#
# Usage: scripts/database-tests/run_hosted_concurrency_probes.sh
set -u
cd "$(dirname "$0")/../.." || exit 2

missing=0
for var in HOSTED_PROBE_ADMIN_URL HOSTED_PROBE_BROKER_URL TUGPT_BROKER_PG_TEST_URL TUGPT_BROKER_PG_TEST_ADMIN_URL; do
  if [ -z "${!var:-}" ]; then
    echo "FAIL-CLOSED: $var is not set; hosted-concurrency probes refuse to skip." >&2
    missing=1
  fi
done
[ "$missing" -eq 1 ] && exit 2

fail=0

echo "== Layer 1: SQL probes (python harness, TAP) =="
python3 scripts/database-tests/run_hosted_concurrency_probes.py || fail=1

echo "== Layer 2: broker store probes (vitest) =="
ts_log="$(mktemp)"
if [ -x node_modules/.bin/vitest ]; then
  node_modules/.bin/vitest run packages/credential-broker/src/hosted-concurrency.contract.test.ts --root . 2>&1 | tee "$ts_log"
  [ "${PIPESTATUS[0]}" -ne 0 ] && fail=1
else
  echo "FAIL-CLOSED: node_modules/.bin/vitest not found; run pnpm install first." >&2
  fail=1
fi
# Zero-skipped: any skipped test in the TS layer fails the gate.
if grep -Eq "[1-9][0-9]* skipped" "$ts_log"; then
  echo "FAIL: the TS probe layer reported skipped tests; zero-skipped semantics violated." >&2
  fail=1
fi
rm -f "$ts_log"

if [ "$fail" -eq 0 ]; then
  echo "HOSTED-CONCURRENCY PROBES: PASS (all invariants, zero skipped)"
else
  echo "HOSTED-CONCURRENCY PROBES: FAIL" >&2
fi
exit "$fail"
