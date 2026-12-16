-- ===========================================================================
-- Manual-reconciliation request keys become a database guarantee:
-- a partial unique index on provider_usage_events (organization_id,
-- request_id) for request keys in the manual-recon namespace.
--
-- Migration: 20261129000046_manual_recon_request_id_unique.sql
-- Coordinator-assigned identifier 20261129000046 (spec: AGENT4-F4-EXECUTION-
-- PATHS.md, migration request M2). Append-only; no earlier migration is
-- modified.
--
-- ---------------------------------------------------------------------------
-- WHY
-- ---------------------------------------------------------------------------
--
-- Part B of the F4 work added an operator-initiated manual reconciliation
-- service (apps/web/src/lib/usage/manual-reconciliation.ts): a provider
-- charge that no reservation path can record -- the F4 case of a hold that
-- lapsed unflagged -- is written to the ledger exactly once under the
-- deterministic request key
--
--     manual-recon:<organization>:<provider>:<providerReference>
--
-- carried in provider_usage_events.request_id. The service enforces
-- exactly-once by checking for an existing event with that key BEFORE
-- writing. Check-then-write has a residual window, stated in the spec and
-- not smoothed over: two operators submitting the same charge in the same
-- instant can both pass the check, and both writes land.
--
-- This index closes the window at the only layer that can: the second
-- concurrent write now violates the unique index and fails, and the
-- service's already_recorded path is what a retry returns. The guarantee
-- is scoped to exactly the namespace the service owns:
--
--   * PARTIAL on request_id LIKE 'manual-recon:%' -- every other request_id
--     vocabulary (chat turn recording identities, draft request ids, NULL)
--     keeps its current semantics untouched. Non-manual request ids are
--     NOT made unique by this migration, deliberately: several of those
--     vocabularies legitimately repeat a request id across rows, and
--     making them unique would be a behaviour change wearing an index's
--     clothes.
--   * Keyed on (organization_id, request_id) -- the same key in two
--     different organizations is two different charges and stays legal,
--     matching the existing provider_usage_events_idempotency index's
--     (organization_id, idempotency_key) shape from 20261121700002.
--
-- The optional `feature` vocabulary value from the spec is NOT taken:
-- manual-reconciliation events already carry source = 'manual_reconciliation'
-- in metadata, and a feature-vocabulary change is a reporting decision, not
-- part of this guarantee.
--
-- No backfill and no data change: if a duplicate manual-recon key somehow
-- already existed, index creation would fail loudly rather than pick a
-- winner, which is the correct failure for a guarantee being established.
-- ===========================================================================

CREATE UNIQUE INDEX provider_usage_events_manual_recon_request
  ON public.provider_usage_events (organization_id, request_id)
  WHERE request_id LIKE 'manual-recon:%';

COMMENT ON INDEX public.provider_usage_events_manual_recon_request IS
  'Exactly-once guarantee for manual reconciliation (F4 Part B): one '
  'provider_usage_events row per (organization_id, manual-recon request '
  'key). Partial: non-manual request_id vocabularies are unaffected.';
