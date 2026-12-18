-- ===========================================================================
-- 20261129000053_draft_cutover_bridge.sql
--
-- Unified accounting cutover, phase M-A REVISED: the draft cutover
-- bridge (UNIFIED-ACCOUNTING-CUTOVER-DESIGN.md §1.2, §1.3, §2.1,
-- §4.1 row M-A), re-authored against the POST-G1 tree.
-- Coordinator-assigned identifier 20261129000053. Append-only; no
-- earlier migration is modified. Enforcement remains DISABLED
-- everywhere; nothing here flips a mode, seeds a price, or changes
-- the behaviour of any existing job.
--
-- SUPERSESSION. This migration supersedes the unlanded migration
-- 20261129000051 (branch feat/unified-accounting-ma) as the landable
-- form of M-A. Migration 051 was authored on the Batch 15 tree
-- (chain to 046) and must NEVER be applied on a chain containing
-- 047/048: its section 4 recreated private.reserve_draft_usage with
-- the pre-G1 two-OUT signature via CREATE OR REPLACE, which
-- PostgreSQL refuses ("cannot change return type of existing
-- function") once migration 047 has replaced that function with
-- the eight-OUT G1 form -- and forcing it past with a DROP would
-- silently revert landed G1 behaviour. That conflict excluded M-A
-- from the Batch 17 candidate (BATCH17-CANDIDATE-REPORT.md §3).
-- Sections 1-3 below carry 051's content over unchanged in
-- substance (the link column, the deterministic resolution, the
-- link RPC -- none of them ever conflicted). Section 4 is the
-- re-authored part: the same base-meter guard, expressed in the
-- post-047 shape. The unlanded 051 file stays untouched on its own
-- branch as history; no database ever applies both.
--
-- WHAT THE REVISED M-A CONTAINS (landed Batch 16 tree, chain to 048)
--
-- 1. THE LINK (design §2.1: "the attempt row gains (or
--    deterministically resolves) its 041 reservation id"; §1.2.3's
--    durable distinction). The durable carrier of the link is the
--    draft JOB row: draft_generation_jobs.entitlement_reservation_id.
--    Its presence on a job is the durable fact that the job's
--    allowance authority is 041 and not the legacy draft
--    reservation. NO link column is added to
--    draft_model_execution_attempts: on the post-047 tree the
--    attempt ledger's own idempotency keys make one redundant.
--    Attempt 1's key IS the reservation's idempotency key
--    ('draft-model:<job>:1', built by
--    private.insert_draft_model_attempt), and any later attempt
--    resolves through its job. Section 2's resolution is therefore
--    the §2.1 "deterministically resolves" shape, for attempts and
--    jobs alike.
--
-- 2. DETERMINISTIC RESOLUTION + LINK. A job's 041 reservation is
--    found by (organization, metric 'ai_drafts', idempotency key
--    'draft-model:<job>:1') -- the §1.3 execution identity for
--    attempt 1, which §2.1 makes the reservation's idempotency
--    key. public.link_draft_entitlement_reservation repairs a
--    missing link from that lookup (the G1 A2 pattern: lookup by
--    (org, job, key), never by key alone -- invariant I11) and
--    refuses, in the database's own voice, the two states that
--    would break invariant I10 (one allowance total):
--      * the job already carries a 'reserved' legacy hold
--        (dual authority), or
--      * the existing link points at a reservation that is not
--        this job's (other org, other metric, other key).
--
-- 3. THE BASE-METER DISTINCTION (§1.2.3). The ai_drafts branch of
--    private.current_entitlement_usage reads the legacy aggregate
--    counters (draft_usage_tracking). The distinction is therefore
--    enforced where those counters are minted. Section 4 recreates
--    private.reserve_draft_usage and its public wrapper EXACTLY as
--    migration 047 defined them -- same eight-OUT / seven-column
--    signatures, same quota logic, same atomic attempt
--    creation/replay -- with ONE added step (Step 1b): a job
--    carrying a 041 link is denied a legacy hold with the distinct
--    reason DRAFT_ON_ENTITLEMENT_AUTHORITY, immediately after the
--    job lock, before any legacy reservation, tracking counter, or
--    attempt row is read or written. Post-cutover jobs never enter
--    the legacy aggregates and never acquire a legacy execution
--    attempt; every existing job has a NULL link, so the guard is
--    inert for all current traffic. Because the signatures are
--    unchanged in shape but the bodies are replaced wholesale,
--    section 4 follows 047's own §4 pattern: both functions are
--    DROPped and recreated inside this migration's transaction
--    (CREATE OR REPLACE alone is not used for them, so no future
--    reader can mistake this for a signature-preserving replace of
--    a different-shaped function).
--
-- 4. THE FLAG REFERENCE (§1.2.5) NEEDS NO EXTENSION. 041's
--    flag_entitlement_reconciliation takes provider_ref as free
--    TEXT and itself refuses an empty one, so the cutover passes
--    the attempt key 'draft-model:<job>:1' as the reference, as the
--    design expressly permits. No 041 function is recreated or
--    altered by this migration.
--
-- SHADOW DISCIPLINE. This migration creates no reservation, flips
-- no flag, and wires no caller. The per-path cutover flag
-- ('draft_entitlement_cutover', read through the sanctioned
-- is_feature_enabled RPC, missing = off = legacy) and the worker
-- lifecycle scaffolding land as code alongside this migration;
-- the seam switch itself additionally requires the claim/store
-- composition (the 047 claim RPCs and private.store_draft still
-- require a legacy 'reserved' hold), which is the sequenced
-- follow-up recorded in UNIFIED-ACCOUNTING-MA-REVISED.md.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. The link column on the job row
-- ---------------------------------------------------------------------------

ALTER TABLE public.draft_generation_jobs
  ADD COLUMN IF NOT EXISTS entitlement_reservation_id UUID
  REFERENCES public.entitlement_reservations(id);

CREATE INDEX IF NOT EXISTS draft_generation_jobs_entitlement_reservation_idx
  ON public.draft_generation_jobs (entitlement_reservation_id)
  WHERE entitlement_reservation_id IS NOT NULL;

COMMENT ON COLUMN public.draft_generation_jobs.entitlement_reservation_id IS
  'Unified accounting cutover (migration 20261129000053): the 041 '
  'entitlement_reservations row that is this job''s allowance authority. '
  'NULL means the job is under the legacy draft reservation authority. '
  'A non-NULL value is the durable §1.2.3 distinction: the legacy '
  'lifecycle must never mint a counting hold for such a job.';

-- ---------------------------------------------------------------------------
-- 2. The execution identity + deterministic resolution
-- ---------------------------------------------------------------------------

-- The §1.3 identity for a draft job's first execution:
-- 'draft-model:<job>:1'. On the post-047 tree this is not a
-- parallel invention: private.insert_draft_model_attempt builds
-- attempt 1's idempotency_key as exactly this string, so the 041
-- reservation, the G1 attempt ledger, and the actuals request_id
-- all name the same execution.
CREATE OR REPLACE FUNCTION private.draft_entitlement_idempotency_key(
  p_draft_generation_job_id UUID
)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT 'draft-model:' || p_draft_generation_job_id::text || ':1'
$$;

REVOKE ALL ON FUNCTION private.draft_entitlement_idempotency_key(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.draft_entitlement_idempotency_key(UUID)
  TO service_role;

COMMENT ON FUNCTION private.draft_entitlement_idempotency_key(UUID) IS
  'The draft path''s durable execution identity for attempt 1 '
  '(UNIFIED-ACCOUNTING-CUTOVER-DESIGN.md §1.3). Identical to the G1 '
  'attempt ledger''s attempt-1 idempotency key by construction. Used '
  'identically as the 041 idempotency key and as the reconciliation '
  'provider reference.';

-- Deterministic resolution: the job's link if set, else the unique
-- 041 row the identity names, else NULL. Scoped by organization on
-- every lookup (I11): the key alone never resolves across tenants.
CREATE OR REPLACE FUNCTION private.resolve_draft_entitlement_reservation(
  p_organization_id UUID,
  p_draft_generation_job_id UUID
)
RETURNS UUID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_linked UUID;
  v_found UUID;
BEGIN
  SELECT j.entitlement_reservation_id INTO v_linked
  FROM public.draft_generation_jobs j
  WHERE j.id = p_draft_generation_job_id
    AND j.organization_id = p_organization_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_linked IS NOT NULL THEN
    RETURN v_linked;
  END IF;

  SELECT r.id INTO v_found
  FROM public.entitlement_reservations r
  WHERE r.organization_id = p_organization_id
    AND r.metric = 'ai_drafts'
    AND r.idempotency_key =
      private.draft_entitlement_idempotency_key(p_draft_generation_job_id);

  RETURN v_found;
END;
$$;

REVOKE ALL ON FUNCTION private.resolve_draft_entitlement_reservation(UUID, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.resolve_draft_entitlement_reservation(UUID, UUID)
  TO service_role;

COMMENT ON FUNCTION private.resolve_draft_entitlement_reservation(UUID, UUID) IS
  'Deterministic (org, job, key) resolution of a draft job''s 041 '
  'reservation: the stored link wins; otherwise the unique row named '
  'by the job''s execution identity; otherwise NULL.';

-- ---------------------------------------------------------------------------
-- 3. The link RPC (public, service-role only, draft wrapper pattern)
-- ---------------------------------------------------------------------------

-- Repairs or confirms the job -> reservation link. Idempotent:
-- an already-consistent link replays. Raises P3B18 on the two
-- dual-authority / mismatched-link states, so a caller can never
-- silently attach a job to the wrong authority.
CREATE OR REPLACE FUNCTION public.link_draft_entitlement_reservation(
  p_draft_generation_job_id UUID,
  OUT reservation_id UUID,
  OUT linked BOOLEAN,
  OUT replayed BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_job RECORD;
  v_existing UUID;
  v_res RECORD;
BEGIN
  reservation_id := NULL;
  linked := false;
  replayed := false;

  -- Lock the job and derive the organization from it (the draft
  -- RPC discipline: the caller never supplies the tenant).
  SELECT * INTO v_job
  FROM public.draft_generation_jobs
  WHERE id = p_draft_generation_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DRAFT_JOB_NOT_FOUND' USING ERRCODE = 'P3B07';
  END IF;

  v_existing :=
    private.resolve_draft_entitlement_reservation(
      v_job.organization_id, p_draft_generation_job_id);

  IF v_job.entitlement_reservation_id IS NOT NULL THEN
    -- A link is stored. It must name THIS job's reservation: same
    -- organization, the ai_drafts metric, this job's identity key.
    SELECT r.id, r.organization_id, r.metric, r.idempotency_key
      INTO v_res
    FROM public.entitlement_reservations r
    WHERE r.id = v_job.entitlement_reservation_id;

    IF NOT FOUND
       OR v_res.organization_id <> v_job.organization_id
       OR v_res.metric <> 'ai_drafts'
       OR v_res.idempotency_key <>
            private.draft_entitlement_idempotency_key(
              p_draft_generation_job_id) THEN
      RAISE EXCEPTION 'DRAFT_ENTITLEMENT_LINK_MISMATCH'
        USING ERRCODE = 'P3B18',
              DETAIL = format(
                'Job %s carries entitlement link %s, which is not its '
                'own (org, ai_drafts, execution-key) reservation.',
                p_draft_generation_job_id,
                v_job.entitlement_reservation_id);
    END IF;

    reservation_id := v_job.entitlement_reservation_id;
    replayed := true;
    RETURN;
  END IF;

  IF v_existing IS NULL THEN
    -- No reservation under this job's identity yet: nothing to
    -- link. Not an error -- reserve precedes link in the lifecycle.
    RETURN;
  END IF;

  -- Dual-authority refusal (I10): a live legacy hold means this job
  -- is accounted by the legacy mechanism; attaching a 041 authority
  -- now would count one draft twice.
  IF EXISTS (
    SELECT 1 FROM public.draft_usage_reservations dur
    WHERE dur.draft_generation_job_id = p_draft_generation_job_id
      AND dur.status = 'reserved'
  ) THEN
    RAISE EXCEPTION 'DRAFT_DUAL_ACCOUNTING_AUTHORITY'
      USING ERRCODE = 'P3B18',
            DETAIL = format(
              'Job %s holds a live legacy draft reservation and cannot '
              'also be linked to entitlement reservation %s.',
              p_draft_generation_job_id, v_existing);
  END IF;

  UPDATE public.draft_generation_jobs
     SET entitlement_reservation_id = v_existing,
         updated_at = pg_catalog.now()
   WHERE id = p_draft_generation_job_id;

  reservation_id := v_existing;
  linked := true;
  RETURN;
END;
$$;

REVOKE ALL ON FUNCTION public.link_draft_entitlement_reservation(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.link_draft_entitlement_reservation(UUID)
  TO service_role;

COMMENT ON FUNCTION public.link_draft_entitlement_reservation(UUID) IS
  'Unified accounting cutover bridge (migration 20261129000053): '
  'deterministically resolves a draft job''s 041 reservation by '
  '(org, ai_drafts, execution key) and stores the link on the job. '
  'Idempotent; raises P3B18 on a mismatched stored link or a live '
  'legacy hold (dual authority). Service-role only.';

-- ---------------------------------------------------------------------------
-- 4. The base-meter distinction at the legacy mint point (post-047 form)
-- ---------------------------------------------------------------------------

-- private.reserve_draft_usage and its public wrapper, recreated
-- EXACTLY as migration 20261129000047 defined them (the 043 quota
-- logic plus atomic G1 attempt creation/replay) with ONE added
-- step: Step 1b, immediately after the job is locked. A job
-- carrying a 041 link is denied a legacy hold with a distinct
-- reason, before the legacy reservation, any tracking counter, or
-- any attempt row is read or written; the execution OUT parameters
-- stay NULL and execution_replayed stays false, because no legacy
-- execution exists for such a job and none is created. Every other
-- step -- statuses, reasons, locking, the ceiling check, attempt
-- adoption and the one permitted pre-submission successor -- is
-- behaviour-identical to the 047 definition.
--
-- PostgreSQL cannot change a function's result type with CREATE OR
-- REPLACE, and this programme does not ask it to: the signatures
-- below are 047's own, and both functions are dropped and recreated
-- in this migration transaction, following 047's own section 4
-- pattern, so the replacement is explicit rather than implied.

DROP FUNCTION IF EXISTS public.reserve_draft_usage(UUID);
DROP FUNCTION IF EXISTS private.reserve_draft_usage(UUID);

CREATE FUNCTION private.reserve_draft_usage(
  p_draft_generation_job_id UUID,
  OUT status TEXT,
  OUT reason TEXT,
  OUT execution_attempt_id UUID,
  OUT execution_attempt_no INTEGER,
  OUT execution_state TEXT,
  OUT execution_idempotency_key TEXT,
  OUT execution_replayed BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  v_job RECORD;
  v_reservation RECORD;
  v_quota_limit RECORD;
  v_usage RECORD;
  v_inserted_id UUID;
  v_org_id UUID;
  v_attempt public.draft_model_execution_attempts;
  v_not_submitted_count INTEGER;
BEGIN
  execution_replayed := false;

  SELECT * INTO v_job
  FROM public.draft_generation_jobs
  WHERE id = p_draft_generation_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    status := 'DENIED';
    reason := 'DRAFT_JOB_NOT_FOUND';
    RETURN;
  END IF;

  v_org_id := v_job.organization_id;

  -- Step 1b (migration 20261129000053, cutover design §1.2.3): a job
  -- whose allowance authority is a 041 reservation must never mint
  -- or replay a counting legacy hold -- that is the I10
  -- double-count. Denied here, before the legacy reservation, any
  -- tracking counter, or any attempt row is read or written.
  IF v_job.entitlement_reservation_id IS NOT NULL THEN
    status := 'DENIED';
    reason := 'DRAFT_ON_ENTITLEMENT_AUTHORITY';
    RETURN;
  END IF;

  SELECT * INTO v_reservation
  FROM public.draft_usage_reservations
  WHERE draft_generation_job_id = p_draft_generation_job_id
  FOR UPDATE;

  IF FOUND THEN
    IF v_reservation.status = 'consumed' THEN
      status := 'ALREADY_CONSUMED';
      reason := NULL;
    ELSIF v_reservation.status = 'released' THEN
      status := 'RESERVATION_RELEASED';
      reason := NULL;
    ELSE
      status := 'ALREADY_RESERVED';
      reason := NULL;
    END IF;

    -- An active attempt is the single flight for this job.
    SELECT * INTO v_attempt
    FROM public.draft_model_execution_attempts
    WHERE draft_generation_job_id = p_draft_generation_job_id
      AND state IN ('ready', 'submitting', 'submission_uncertain')
    ORDER BY attempt_no DESC
    LIMIT 1;

    IF FOUND THEN
      execution_replayed := true;
    ELSIF v_reservation.status = 'reserved' THEN
      v_attempt := private.latest_draft_model_attempt(p_draft_generation_job_id);

      IF v_attempt.id IS NULL THEN
        -- Adoption: a live pre-047 reservation gets attempt 1 without a
        -- second quota increment.
        v_attempt := private.insert_draft_model_attempt(
          p_draft_generation_job_id, v_org_id, NULL);
      ELSIF v_attempt.state = 'not_submitted' THEN
        SELECT pg_catalog.count(*)::INTEGER INTO v_not_submitted_count
        FROM public.draft_model_execution_attempts
        WHERE draft_generation_job_id = p_draft_generation_job_id
          AND state = 'not_submitted';

        IF v_not_submitted_count <= 1 THEN
          -- The one automatic successor permitted after a conclusively
          -- pre-submission failure.
          v_attempt := private.insert_draft_model_attempt(
            p_draft_generation_job_id, v_org_id, v_attempt.id);
        ELSE
          status := 'PRE_SUBMISSION_RETRY_EXHAUSTED';
          reason := 'PRE_SUBMISSION_RETRY_EXHAUSTED';
          execution_replayed := true;
        END IF;
      ELSE
        execution_replayed := true;
      END IF;
    ELSE
      v_attempt := private.latest_draft_model_attempt(p_draft_generation_job_id);
      execution_replayed := v_attempt.id IS NOT NULL;
    END IF;

    IF v_attempt.id IS NOT NULL THEN
      execution_attempt_id := v_attempt.id;
      execution_attempt_no := v_attempt.attempt_no;
      execution_state := v_attempt.state;
      execution_idempotency_key := v_attempt.idempotency_key;
    END IF;
    RETURN;
  END IF;

  -- No reservation yet: the existing quota-period and ceiling logic.
  SELECT id, hard_ceiling, period_start, period_end INTO v_quota_limit
  FROM public.draft_quota_limits
  WHERE organization_id = v_org_id
    AND (pg_catalog.clock_timestamp() AT TIME ZONE 'UTC')::date >= period_start
    AND (pg_catalog.clock_timestamp() AT TIME ZONE 'UTC')::date < period_end
  ORDER BY period_start DESC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    status := 'DENIED';
    reason := 'NO_ACTIVE_QUOTA_PERIOD';
    RETURN;
  END IF;

  INSERT INTO public.draft_usage_tracking (
    organization_id, quota_limit_id, period_start, period_end,
    draft_count, reserved_count
  ) VALUES (
    v_org_id, v_quota_limit.id, v_quota_limit.period_start,
    v_quota_limit.period_end, 0, 0
  )
  ON CONFLICT (organization_id, quota_limit_id) DO NOTHING;

  SELECT * INTO v_usage
  FROM public.draft_usage_tracking
  WHERE organization_id = v_org_id
    AND quota_limit_id = v_quota_limit.id
  FOR UPDATE;

  IF v_usage.draft_count + v_usage.reserved_count >= v_quota_limit.hard_ceiling THEN
    status := 'DENIED';
    reason := 'ENTITLEMENT_EXCEEDED';
    RETURN;
  END IF;

  INSERT INTO public.draft_usage_reservations (
    organization_id, draft_generation_job_id, quota_limit_id, status
  ) VALUES (
    v_org_id, p_draft_generation_job_id, v_quota_limit.id, 'reserved'
  )
  ON CONFLICT (draft_generation_job_id) DO NOTHING
  RETURNING id INTO v_inserted_id;

  IF v_inserted_id IS NOT NULL THEN
    UPDATE public.draft_usage_tracking
    SET reserved_count = reserved_count + 1
    WHERE organization_id = v_org_id
      AND quota_limit_id = v_quota_limit.id;

    v_attempt := private.insert_draft_model_attempt(
      p_draft_generation_job_id, v_org_id, NULL);
    status := 'NEWLY_RESERVED';
    reason := NULL;
  ELSE
    -- Retained from the previous implementation. The job lock above makes
    -- this a defensive path rather than the expected race winner.
    SELECT * INTO v_reservation
    FROM public.draft_usage_reservations
    WHERE draft_generation_job_id = p_draft_generation_job_id
    FOR UPDATE;

    IF v_reservation.status = 'reserved' THEN
      status := 'ALREADY_RESERVED';
      v_attempt := private.latest_draft_model_attempt(p_draft_generation_job_id);
      IF v_attempt.id IS NULL THEN
        v_attempt := private.insert_draft_model_attempt(
          p_draft_generation_job_id, v_org_id, NULL);
      ELSE
        execution_replayed := true;
      END IF;
    ELSIF v_reservation.status = 'consumed' THEN
      status := 'ALREADY_CONSUMED';
    ELSIF v_reservation.status = 'released' THEN
      status := 'RESERVATION_RELEASED';
    END IF;
    reason := NULL;
  END IF;

  IF v_attempt.id IS NOT NULL THEN
    execution_attempt_id := v_attempt.id;
    execution_attempt_no := v_attempt.attempt_no;
    execution_state := v_attempt.state;
    execution_idempotency_key := v_attempt.idempotency_key;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.reserve_draft_usage(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.reserve_draft_usage(UUID) TO service_role;

CREATE FUNCTION public.reserve_draft_usage(
  p_draft_generation_job_id UUID
)
RETURNS TABLE(
  status TEXT, reason TEXT, execution_attempt_id UUID,
  execution_attempt_no INTEGER, execution_state TEXT,
  execution_idempotency_key TEXT, execution_replayed BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY
  SELECT r.status, r.reason, r.execution_attempt_id, r.execution_attempt_no,
         r.execution_state, r.execution_idempotency_key, r.execution_replayed
  FROM private.reserve_draft_usage(p_draft_generation_job_id) r;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_draft_usage(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_draft_usage(UUID) TO service_role;
