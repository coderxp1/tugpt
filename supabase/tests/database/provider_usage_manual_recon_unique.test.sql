-- provider_usage_manual_recon_unique.test.sql
--
-- Migration 20261129000046: the partial unique index
-- provider_usage_events_manual_recon_request on
-- provider_usage_events (organization_id, request_id)
-- WHERE request_id LIKE 'manual-recon:%' (F4 Part B, migration request M2
-- in AGENT4-F4-EXECUTION-PATHS.md).
--
-- WHAT THIS FILE IS DEFENDING:
--
--   1. The guarantee itself: the manual reconciliation service's
--      check-then-write becomes a database guarantee. A second event with
--      the same manual-recon key for the same organization is refused by
--      THIS index (asserted by name, not just by SQLSTATE: a 23505 from
--      some other constraint would be a pass-shaped failure).
--
--   2. The scoping: the same key in a DIFFERENT organization is a
--      different charge and stays legal; a different key in the same
--      organization stays legal; and request ids outside the manual-recon
--      namespace -- repeated chat recording identities, repeated NULLs --
--      are entirely unaffected. A full unique index on request_id would
--      pass assertion group 1 and silently break real vocabularies; the
--      negative space is the point of the partial predicate.
--
-- Events are inserted directly with NULL cost and NULL currency (an
-- unpriced row, the ledger's standing representation of an unknown cost),
-- because the index is what is under test, not the recorder.

BEGIN;
SELECT plan(9);

INSERT INTO public.organizations (id, name, slug) VALUES
  ('e7a00000-0000-4000-8000-00000000046a', 'Recon A', 'recon-a-046'),
  ('e7b00000-0000-4000-8000-00000000046b', 'Recon B', 'recon-b-046');

-- The key the service derives for one charge (manual-reconciliation.ts):
-- manual-recon:<organization>:<provider>:<providerReference>.
CREATE TEMP TABLE _k AS
SELECT 'manual-recon:e7a00000-0000-4000-8000-00000000046a:gladia:job-123' AS key_a,
       'manual-recon:e7a00000-0000-4000-8000-00000000046a:gladia:job-124' AS key_a2;

CREATE FUNCTION pg_temp.insert_event(p_org UUID, p_request_id TEXT)
RETURNS VOID
LANGUAGE sql
AS $$
  INSERT INTO public.provider_usage_events
    (organization_id, modality, provider, model, cost_micros, currency, request_id)
  VALUES (p_org, 'audio', 'gladia', NULL, NULL, NULL, p_request_id);
$$;

-- Returns the constraint/index name a duplicate insert violates, or NULL
-- when the insert unexpectedly succeeds -- so the refusal can be pinned to
-- this index rather than to any unique constraint that happens to fire.
CREATE FUNCTION pg_temp.violated_constraint(p_org UUID, p_request_id TEXT)
RETURNS TEXT
LANGUAGE plpgsql
AS $$
DECLARE
  v_name TEXT;
BEGIN
  PERFORM pg_temp.insert_event(p_org, p_request_id);
  RETURN NULL;
EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS v_name = CONSTRAINT_NAME;
  RETURN v_name;
END;
$$;

-- ===========================================================================
-- I: the index is what the migration says it is
-- ===========================================================================

SELECT ok(
  EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    WHERE c.relname = 'provider_usage_events_manual_recon_request'
      AND i.indisunique
      AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) LIKE '%manual-recon:%'
  ),
  'I1: a unique partial index on the manual-recon namespace exists'
);

-- ===========================================================================
-- D: the duplicate is refused, by this index
-- ===========================================================================

SELECT lives_ok(
  format($$SELECT pg_temp.insert_event(
    'e7a00000-0000-4000-8000-00000000046a'::uuid, %L)$$, (SELECT key_a FROM _k)),
  'D1: the first manual-recon event for a charge is recorded'
);

SELECT throws_ok(
  format($$SELECT pg_temp.insert_event(
    'e7a00000-0000-4000-8000-00000000046a'::uuid, %L)$$, (SELECT key_a FROM _k)),
  '23505',
  NULL,
  'D2: the same manual-recon key for the same organization is refused'
);

SELECT is(
  pg_temp.violated_constraint(
    'e7a00000-0000-4000-8000-00000000046a'::uuid, (SELECT key_a FROM _k)),
  'provider_usage_events_manual_recon_request',
  'D3: the refusal comes from the manual-recon index, by name'
);

SELECT is(
  (SELECT count(*)::int FROM public.provider_usage_events
   WHERE organization_id = 'e7a00000-0000-4000-8000-00000000046a'
     AND request_id = (SELECT key_a FROM _k)),
  1,
  'D4: exactly one row for the charge exists after the refused duplicates'
);

-- ===========================================================================
-- S: the scoping -- what the index must NOT touch
-- ===========================================================================

SELECT lives_ok(
  format($$SELECT pg_temp.insert_event(
    'e7b00000-0000-4000-8000-00000000046b'::uuid, %L)$$, (SELECT key_a FROM _k)),
  'S1: the same key under a different organization is a different charge'
);

SELECT lives_ok(
  format($$SELECT pg_temp.insert_event(
    'e7a00000-0000-4000-8000-00000000046a'::uuid, %L)$$, (SELECT key_a2 FROM _k)),
  'S2: a different manual-recon key in the same organization is recorded'
);

SELECT lives_ok(
  $$SELECT pg_temp.insert_event(
      'e7a00000-0000-4000-8000-00000000046a'::uuid, 'chat:turn-1:call-0'),
           pg_temp.insert_event(
      'e7a00000-0000-4000-8000-00000000046a'::uuid, 'chat:turn-1:call-0')$$,
  'S3: a repeated non-manual request id is unaffected (two rows, no refusal)'
);

SELECT lives_ok(
  $$SELECT pg_temp.insert_event(
      'e7a00000-0000-4000-8000-00000000046a'::uuid, NULL),
           pg_temp.insert_event(
      'e7a00000-0000-4000-8000-00000000046a'::uuid, NULL)$$,
  'S4: repeated NULL request ids are unaffected'
);

SELECT finish();
ROLLBACK;
