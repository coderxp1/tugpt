#!/bin/sh
#
# check_pgtap_inventory.sh — fail loudly if the pgTAP files on disk differ
# from the checked-in inventory (scripts/database-tests/pgtap-inventory.txt).
#
# WHY THIS EXISTS (Batch 09, F-30)
#
# `supabase test db` collects *.test.sql RECURSIVELY under supabase/tests/.
# The local runners were scoped to supabase/tests/database/ only, so
# supabase/tests/tool_approvals.test.sql — a mandatory security suite —
# was silently omitted from every local run while CI collected and failed
# it. The runners' collection is fixed; this check is the guard that keeps
# any future omission (or unrecorded addition) from going silent again:
# the set of tests that exist must equal the set the inventory declares,
# or the run aborts before a single test executes.
#
# THE RULE
#
# Adding or removing a pgTAP test requires updating pgtap-inventory.txt
# in the SAME commit as the test change. A mismatch is never resolved by
# regenerating the manifest alone — it means the test tree changed
# without a deliberate inventory update.
#
# Exit 0: on-disk collection matches the manifest; prints the file count.
# Exit 1: mismatch; prints the files missing from disk (declared but
#         absent) and the files not in the inventory (present but
#         undeclared).
#
# No database connection is made. Safe to run anywhere.
set -u

SCRIPT_DIR=$(unset CDPATH; cd -- "$(dirname -- "$0")" && pwd)
REPO_DIR=$(unset CDPATH; cd -- "$SCRIPT_DIR/../.." && pwd)
MANIFEST="$SCRIPT_DIR/pgtap-inventory.txt"
TESTS_DIR="$REPO_DIR/supabase/tests"

if [ ! -f "$MANIFEST" ]; then
  printf 'pgTAP inventory check FAILED: manifest not found: %s\n' "$MANIFEST" >&2
  exit 1
fi
if [ ! -d "$TESTS_DIR" ]; then
  printf 'pgTAP inventory check FAILED: tests directory not found: %s\n' "$TESTS_DIR" >&2
  exit 1
fi

# Declared set: manifest lines minus comments and blanks (already sorted).
declared=$(grep -v -e '^#' -e '^[[:space:]]*$' "$MANIFEST" | LC_ALL=C sort)

# On-disk set: the CLI's collection — recursive *.test.sql under
# supabase/tests/, expressed repo-root-relative to match the manifest.
ondisk=$(cd "$REPO_DIR" && find supabase/tests -type f -name '*.test.sql' | LC_ALL=C sort)

declared_count=$(printf '%s\n' "$declared" | grep -c .)
ondisk_count=$(printf '%s\n' "$ondisk" | grep -c .)

if [ "$declared" = "$ondisk" ]; then
  printf 'pgTAP inventory OK: %s files (matches %s)\n' "$ondisk_count" "${MANIFEST#"$REPO_DIR"/}"
  exit 0
fi

printf 'pgTAP inventory check FAILED: on-disk collection differs from %s\n' "${MANIFEST#"$REPO_DIR"/}" >&2
printf '  declared: %s files; on disk: %s files\n' "$declared_count" "$ondisk_count" >&2

# comm needs files; use temp files (process substitution is not POSIX sh).
tmpdir=$(mktemp -d)
trap 'rm -rf "$tmpdir"' EXIT
printf '%s\n' "$declared" > "$tmpdir/declared"
printf '%s\n' "$ondisk" > "$tmpdir/ondisk"

missing=$(comm -23 "$tmpdir/declared" "$tmpdir/ondisk")
if [ -n "$missing" ]; then
  printf '  declared in inventory but MISSING on disk:\n' >&2
  printf '%s\n' "$missing" | sed 's/^/    - /' >&2
fi
extra=$(comm -13 "$tmpdir/declared" "$tmpdir/ondisk")
if [ -n "$extra" ]; then
  printf '  present on disk but NOT in inventory:\n' >&2
  printf '%s\n' "$extra" | sed 's/^/    + /' >&2
fi
printf '  A test change must update pgtap-inventory.txt in the same commit.\n' >&2
exit 1
