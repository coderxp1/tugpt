-- ===========================================================================
-- 20261129000054_draft_claim_store_composition.sql
--
-- Unified accounting cutover, phase M-A COMPOSITION: the claim/store
-- composition (UNIFIED-ACCOUNTING-CUTOVER-DESIGN.md §1.2.5, §1.2.6,
-- §2.1; UNIFIED-ACCOUNTING-MA-REVISED.md §6 item 1; ChatGPT reply
-- #13 §4). Coordinator-assigned identifier 20261129000054.
-- Append-only; no earlier migration is modified. Enforcement remains
-- DISABLED everywhere; nothing here flips a mode, seeds a price, or
-- changes the behaviour of any unlinked (legacy-authority) job.
--
-- THE GAP THIS CLOSES. Migration 20261129000053 built the cutover
-- bridge: a job whose allowance authority is a 041 reservation
-- carries the link on its row, and the legacy reserve seam refuses
-- to mint it a counting legacy hold. But a linked job could not
-- EXECUTE: three landed functions still required a legacy
-- 'reserved' hold --
--   * private.claim_draft_model_submission and
--     private.claim_next_draft_model_submission (migration 047)
--     raise DRAFT_EXECUTION_CLAIM_STATE_ERROR unless a legacy
--     reservation is 'reserved';
--   * private.store_draft (latest form 20260819000003) raises
--     P3B10 at Step 2 unless a legacy reservation is 'reserved',
--     and consumes that hold at Step 6;
-- and three more would have stranded the 041 reservation or refused
-- its settlement:
--   * private.resolve_draft_model_submission_uncertain (047)
--     settles an uncertain attempt by consuming/releasing the
--     LEGACY hold, which a linked job does not have (the helpers
--     return NO_RESERVATION and the resolve raises);
--   * private.archive_draft_failed_job (20260819000001) and
--     private.skip_draft_job (20260805000015) end a job by
--     releasing the legacy hold; for a linked job that release is
--     a no-op and the 041 reservation would dangle forever.
--
-- THE COMPOSITION, per function. Every recreation below is the
-- current landed body with an authority branch added at exactly
-- the point where the legacy hold was required; the legacy arm is
-- the original code verbatim (the battery for this migration diffs
-- the recreated bodies against the base tree's and proves the
-- only differences are the composition blocks):
--
-- 1. BEGIN (new, §1 of this migration).
--    public.begin_draft_entitlement_execution is the entitlement
--    authority's counterpart of the reserve seam: for a linked job
--    it creates attempt 1 (or the one permitted pre-submission
--    successor) and returns the same seven-column descriptor the
--    legacy seam returns, with the same status vocabulary
--    (NEWLY_RESERVED / ALREADY_RESERVED / ALREADY_CONSUMED /
--    RESERVATION_RELEASED / PRE_SUBMISSION_RETRY_EXHAUSTED), plus
--    RESERVATION_EXPIRED for a lapsed 041 hold (the worker revives
--    it through reserve_entitlement's idempotent replay and calls
--    again) and DENIED/DRAFT_ON_LEGACY_AUTHORITY for an unlinked
--    job (a routing signal: the caller uses the legacy seam).
--    Attempt creation goes through 047's own
--    private.insert_draft_model_attempt, so attempt 1's key is the
--    job's execution identity 'draft-model:<job>:1' -- the 041
--    reservation's idempotency key (§1.3). No legacy hold, counter,
--    or quota row is read or written on this path.
--
-- 2. CLAIM (§2). Both claim functions gain an entitlement arm,
--    taken when the job carries a link. The arm verifies the
--    linked reservation is this job's own (organization, metric
--    'ai_drafts', the job's execution key -- I11) in a settleable
--    state, and COMPOSES the §1.2.5 flag write into the claim
--    transaction: private.flag_draft_entitlement_for_claim moves
--    the reservation to 'reconciliation_pending' with the job's
--    execution key as provider_ref (through 041's own
--    flag_entitlement_reconciliation, so the lapse rule and the
--    transition guard apply unchanged) BEFORE the attempt moves
--    to 'submitting'. Claim and flag are one transaction: the
--    claim is not complete until the flag is durable, and no
--    dispatch can happen on an unflagged reservation (I3). A
--    rotation child (claim_next) finds the reservation already
--    pending from attempt 1's claim and verifies the stored
--    provider_ref is the job's key; the job's ONE reservation
--    covers every attempt (§2.1), so no second unit is ever
--    reserved or flagged per attempt.
--
-- 3. STORE (§3). private.store_draft's Step 2 branches on the
--    link: a linked job locks its 041 reservation and requires it
--    in 'reserved' or 'reconciliation_pending' (identity-verified
--    as in the claim); Step 6 settles through 041's
--    consume_entitlement_reservation instead of the legacy
--    consume, so the draft's storage and the reservation's
--    consumption are one transaction, exactly once (a replayed
--    store is impossible -- the job is 'completed' and the
--    reservation 'consumed' -- and 041's consume is itself
--    state-guarded). The legacy arm is untouched: same P3B10,
--    same consume helper, same counters.
--
-- 4. RESOLUTION (§4). private.resolve_draft_model_submission_
--    uncertain branches at its settle point: for a linked job the
--    041 reservation -- pending since the claim -- leaves through
--    041's reconcile_entitlement_reservation in the same
--    transaction as the attempt's resolution (consumed /
--    released); 'resubmit_authorized' settles nothing on either
--    authority, and the successor dispatches under the SAME
--    still-pending reservation (§1.2.6). The attempt-side body --
--    evidence requirements, replay semantics, successor creation
--    -- is 047's verbatim.
--    private.mark_draft_model_submission_uncertain needs NO
--    change and is deliberately not recreated: it never settles
--    the legacy hold (it locks it, untouched, by design), and for
--    a linked job the 041 reservation is already
--    reconciliation_pending from the claim, which is exactly the
--    §1.2.6 ambiguous-outcome mapping.
--
-- 5. JOB-END SETTLEMENT (§5). private.end_draft_entitlement_
--    reservation is the entitlement counterpart of the legacy
--    release the archive/skip functions already call: for a linked
--    job ending without a store, it ends the 041 reservation
--    exactly once -- release from 'reserved'; from
--    'reconciliation_pending', reconcile-consumed ONLY on recorded
--    actuals evidence (a 'succeeded' attempt with a linked usage
--    event: the provider demonstrably executed, the A3 shape) and
--    reconcile-released otherwise (the definitive-failure shape:
--    no actual was recorded). archive_draft_failed_job and
--    skip_draft_job each gain one call to it beside their existing
--    legacy release; both callers ignore its result exactly as
--    they ignore the legacy release's.
--
-- INVARIANTS. I1: one 041 row per job identity -- begin creates
-- attempts, never reservations; the reservation still comes only
-- from reserve_entitlement under the §1.3 key. I2: consumption is
-- exactly once on each authority (041's state-guarded consume /
-- reconcile; the legacy helpers unchanged), and the two are
-- mutually exclusive per job by the durable link (§1.2.3). I3:
-- claim and flag are one transaction. I4: ambiguity settles
-- nothing -- the uncertain path is untouched. I5: no period is
-- captured or re-bucketed here; the reservation keeps the period
-- 041/043 captured at reserve time. I6/I7: no price or actuals
-- logic is touched; provider_usage_events remains the sole
-- actuals ledger and complete_draft_model_execution its only
-- link point. I8: every composition step is replay-safe --
-- begin replays descriptors, claim replays states, store is
-- terminal-state guarded, resolution replays by attempt state,
-- job-end settlement is state-guarded. I9: no new dispatch path
-- is created; the claim remains the last write before dispatch.
-- I10: a linked job acquires no legacy hold, counter, or second
-- authority at any point in the composed lifecycle. I11: every
-- entitlement arm re-verifies (organization, metric, key) under
-- the row locks before acting.
--
-- SHADOW DISCIPLINE. This migration wires no caller and flips no
-- flag. The worker seam switch that calls begin lives in the
-- worker code landing alongside it, behind the per-organization
-- 'draft_entitlement_cutover' flag (missing = off = legacy), and
-- enforcement stays disabled: a 041 denial in shadow mode still
-- never stops a job (the seam falls back for unlinked jobs, and
-- reserve_entitlement's own revive/deny semantics are unchanged).
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Begin: the entitlement authority's execution entry point
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.begin_draft_entitlement_execution(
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
  v_ent public.entitlement_reservations;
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

  -- Not a cutover job: the caller routes it to the legacy seam.
  -- This function never mints, replays, or reads a legacy hold.
  IF v_job.entitlement_reservation_id IS NULL THEN
    status := 'DENIED';
    reason := 'DRAFT_ON_LEGACY_AUTHORITY';
    RETURN;
  END IF;

  SELECT * INTO v_ent
  FROM public.entitlement_reservations
  WHERE id = v_job.entitlement_reservation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    status := 'DENIED';
    reason := 'ENTITLEMENT_RESERVATION_NOT_FOUND';
    RETURN;
  END IF;

  -- The linked row must be THIS job's own reservation (I11): same
  -- organization, the ai_drafts metric, this job's execution key.
  IF v_ent.organization_id <> v_job.organization_id
     OR v_ent.metric <> 'ai_drafts'
     OR v_ent.idempotency_key <>
          private.draft_entitlement_idempotency_key(p_draft_generation_job_id) THEN
    status := 'DENIED';
    reason := 'DRAFT_ENTITLEMENT_LINK_MISMATCH';
    RETURN;
  END IF;

  -- A lapsed 'reserved' hold is reported, never executed on: the
  -- caller revives it through reserve_entitlement's idempotent
  -- replay (which flips/revives the row in its own transaction)
  -- and calls begin again. Begin does not flip the row itself --
  -- a state change here would be invisible to the caller's
  -- recovery, and a claim attempted on the lapsed hold is refused
  -- by the flag composition in any case.
  IF v_ent.state = 'reserved' AND v_ent.expires_at <= pg_catalog.now() THEN
    status := 'RESERVATION_EXPIRED';
    reason := 'ENTITLEMENT_RESERVATION_EXPIRED';
    v_attempt := private.latest_draft_model_attempt(p_draft_generation_job_id);
    execution_replayed := v_attempt.id IS NOT NULL;
    IF v_attempt.id IS NOT NULL THEN
      execution_attempt_id := v_attempt.id;
      execution_attempt_no := v_attempt.attempt_no;
      execution_state := v_attempt.state;
      execution_idempotency_key := v_attempt.idempotency_key;
    END IF;
    RETURN;
  END IF;

  -- An active attempt is the single flight for this job, whatever
  -- the reservation's state: replay its descriptor, exactly as the
  -- legacy seam does. The status follows the reservation so the
  -- caller's terminal branches (consumed / released / expired)
  -- behave identically on both authorities.
  SELECT * INTO v_attempt
  FROM public.draft_model_execution_attempts
  WHERE draft_generation_job_id = p_draft_generation_job_id
    AND state IN ('ready', 'submitting', 'submission_uncertain')
  ORDER BY attempt_no DESC
  LIMIT 1;

  IF FOUND THEN
    execution_replayed := true;
    status := CASE v_ent.state
      WHEN 'consumed' THEN 'ALREADY_CONSUMED'
      WHEN 'released' THEN 'RESERVATION_RELEASED'
      WHEN 'expired' THEN 'RESERVATION_EXPIRED'
      ELSE 'ALREADY_RESERVED'
    END;
    IF status = 'RESERVATION_EXPIRED' THEN
      reason := 'ENTITLEMENT_RESERVATION_EXPIRED';
    END IF;
    execution_attempt_id := v_attempt.id;
    execution_attempt_no := v_attempt.attempt_no;
    execution_state := v_attempt.state;
    execution_idempotency_key := v_attempt.idempotency_key;
    RETURN;
  END IF;

  -- No active attempt: the reservation's terminal states are the
  -- job's terminal states.
  IF v_ent.state = 'consumed' THEN
    status := 'ALREADY_CONSUMED';
    v_attempt := private.latest_draft_model_attempt(p_draft_generation_job_id);
    execution_replayed := v_attempt.id IS NOT NULL;
  ELSIF v_ent.state = 'released' THEN
    status := 'RESERVATION_RELEASED';
    v_attempt := private.latest_draft_model_attempt(p_draft_generation_job_id);
    execution_replayed := v_attempt.id IS NOT NULL;
  ELSIF v_ent.state = 'expired' THEN
    -- The hold lapsed before execution began. Nothing was claimed
    -- or flagged; the caller revives the hold through
    -- reserve_entitlement's idempotent replay and calls again.
    status := 'RESERVATION_EXPIRED';
    reason := 'ENTITLEMENT_RESERVATION_EXPIRED';
    v_attempt := private.latest_draft_model_attempt(p_draft_generation_job_id);
    execution_replayed := v_attempt.id IS NOT NULL;
  ELSE
    -- 'reserved' or 'reconciliation_pending': execution may begin
    -- or continue under this job's one reservation.
    v_attempt := private.latest_draft_model_attempt(p_draft_generation_job_id);

    IF v_attempt.id IS NULL THEN
      -- Attempt 1, created through 047's own insert so its key is
      -- the §1.3 execution identity the reservation is named by.
      v_attempt := private.insert_draft_model_attempt(
        p_draft_generation_job_id, v_job.organization_id, NULL);
      status := 'NEWLY_RESERVED';
    ELSIF v_attempt.state = 'not_submitted' THEN
      SELECT pg_catalog.count(*)::INTEGER INTO v_not_submitted_count
      FROM public.draft_model_execution_attempts
      WHERE draft_generation_job_id = p_draft_generation_job_id
        AND state = 'not_submitted';

      IF v_not_submitted_count <= 1 THEN
        -- The one automatic successor permitted after a conclusively
        -- pre-submission failure, under the SAME reservation (§2.1).
        v_attempt := private.insert_draft_model_attempt(
          p_draft_generation_job_id, v_job.organization_id, v_attempt.id);
        status := 'ALREADY_RESERVED';
      ELSE
        status := 'PRE_SUBMISSION_RETRY_EXHAUSTED';
        reason := 'PRE_SUBMISSION_RETRY_EXHAUSTED';
        execution_replayed := true;
      END IF;
    ELSE
      -- A terminal latest attempt (provider_rejected, succeeded, or
      -- a resolved uncertain attempt): replay its descriptor; the
      -- caller's state branches decide what may happen next, as on
      -- the legacy seam.
      status := 'ALREADY_RESERVED';
      execution_replayed := true;
    END IF;
  END IF;

  IF v_attempt.id IS NOT NULL THEN
    execution_attempt_id := v_attempt.id;
    execution_attempt_no := v_attempt.attempt_no;
    execution_state := v_attempt.state;
    execution_idempotency_key := v_attempt.idempotency_key;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.begin_draft_entitlement_execution(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.begin_draft_entitlement_execution(UUID)
  TO service_role;

COMMENT ON FUNCTION private.begin_draft_entitlement_execution(UUID) IS
  'Unified accounting cutover composition (migration 20261129000054): '
  'the entitlement authority''s counterpart of the legacy reserve seam. '
  'For a job linked to a 041 reservation, creates or replays the G1 '
  'execution attempt under that one reservation and returns the same '
  'descriptor shape as reserve_draft_usage. Never touches a legacy hold.';

CREATE OR REPLACE FUNCTION public.begin_draft_entitlement_execution(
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
  FROM private.begin_draft_entitlement_execution(p_draft_generation_job_id) r;
END;
$$;

REVOKE ALL ON FUNCTION public.begin_draft_entitlement_execution(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.begin_draft_entitlement_execution(UUID)
  TO service_role;

COMMENT ON FUNCTION public.begin_draft_entitlement_execution(UUID) IS
  'Service-role wrapper for private.begin_draft_entitlement_execution '
  '(migration 20261129000054). Same result shape as public.reserve_draft_usage.';

-- ---------------------------------------------------------------------------
-- 2a. The claim's flag composition helper
-- ---------------------------------------------------------------------------

-- Verifies the job's linked reservation is claimable and composes
-- the §1.2.5 flag write. Returns 'FLAGGED' when the reservation is
-- reconciliation_pending with this job's execution key as its
-- provider_ref -- whether this call wrote the flag or an earlier
-- claim in the same job's lifecycle did (rotation children and
-- resubmit successors share the job's one reservation, §2.1).
-- Any other outcome is a refusal token; the claim functions turn
-- it into DRAFT_EXECUTION_CLAIM_STATE_ERROR, so a claim can never
-- complete on an unflagged, lapsed, settled, or foreign
-- reservation (I3, I11). The flag itself is written through 041's
-- public.flag_entitlement_reconciliation, so its lapse rule
-- (a lapsed hold flips to 'expired' and is refused) and the
-- transition guard apply unchanged; the caller must already hold
-- the job row lock, and this function takes the reservation row
-- lock before reading state.
CREATE OR REPLACE FUNCTION private.flag_draft_entitlement_for_claim(
  p_draft_generation_job_id UUID,
  p_organization_id UUID,
  p_reservation_id UUID
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_ent public.entitlement_reservations;
  v_key TEXT;
BEGIN
  v_key := private.draft_entitlement_idempotency_key(p_draft_generation_job_id);

  SELECT * INTO v_ent
  FROM public.entitlement_reservations
  WHERE id = p_reservation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'NOT_FOUND';
  END IF;

  -- The linked row must be THIS job's own reservation (I11).
  IF v_ent.organization_id <> p_organization_id
     OR v_ent.metric <> 'ai_drafts'
     OR v_ent.idempotency_key <> v_key THEN
    RETURN 'MISMATCH';
  END IF;

  IF v_ent.state = 'reconciliation_pending' THEN
    -- Flagged by an earlier claim in this job's lifecycle. The
    -- stored reference must be this job's execution identity; a
    -- different one means the pending state is not this job's
    -- dispatch flag and the claim must not proceed on it.
    IF v_ent.provider_ref IS DISTINCT FROM v_key THEN
      RETURN 'MISMATCH';
    END IF;
    RETURN 'FLAGGED';
  END IF;

  IF v_ent.state <> 'reserved' THEN
    RETURN 'NOT_FLAGGABLE';
  END IF;

  -- 'reserved': write the flag now, in the claim's transaction.
  -- flag_entitlement_reconciliation refuses (and, in its own
  -- transaction, expires) a lapsed hold; here the refusal is what
  -- matters -- the expiry write shares the claim's transaction
  -- and rolls back with it, leaving the lapsed row for begin's
  -- RESERVATION_EXPIRED report and the caller's revive, so a false
  -- return covers the lapse case as well.
  IF NOT public.flag_entitlement_reconciliation(
       v_ent.id, v_key,
       'draft cutover: dispatch claim (migration 20261129000054)') THEN
    RETURN 'NOT_FLAGGABLE';
  END IF;

  RETURN 'FLAGGED';
END;
$$;

REVOKE ALL ON FUNCTION private.flag_draft_entitlement_for_claim(UUID, UUID, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.flag_draft_entitlement_for_claim(UUID, UUID, UUID)
  TO service_role;

COMMENT ON FUNCTION private.flag_draft_entitlement_for_claim(UUID, UUID, UUID) IS
  'Unified accounting cutover composition (migration 20261129000054): '
  'the claim-time §1.2.5 flag composition. Verifies the linked 041 '
  'reservation is the job''s own and flaggable, and writes its '
  'reconciliation_pending flag through 041''s flag RPC, inside the '
  'claim transaction (I3).';

-- ---------------------------------------------------------------------------
-- 2b. Claim composition: the 047 claim functions with the entitlement arm
-- ---------------------------------------------------------------------------
-- Each body below is migration 047's verbatim, with exactly two
-- changes: a v_flag_outcome declaration, and the claim gate gaining
-- an entitlement arm ahead of the untouched legacy condition. The
-- public wrappers are NOT recreated: they delegate to these
-- private functions and inherit the composition.

CREATE OR REPLACE FUNCTION private.claim_draft_model_submission(
  p_attempt_id UUID,
  p_provider TEXT,
  p_requested_model TEXT,
  p_native_idempotency BOOLEAN DEFAULT false
)
RETURNS TABLE(
  status TEXT, execution_attempt_id UUID, execution_attempt_no INTEGER,
  execution_state TEXT, execution_idempotency_key TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  v_job_id UUID;
  v_job RECORD;
  v_reservation RECORD;
  v_attempt public.draft_model_execution_attempts;
  v_flag_outcome TEXT;
BEGIN
  SELECT draft_generation_job_id INTO v_job_id
  FROM public.draft_model_execution_attempts WHERE id = p_attempt_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_ATTEMPT_NOT_FOUND' USING ERRCODE = 'P3B18';
  END IF;

  SELECT * INTO v_job FROM public.draft_generation_jobs
  WHERE id = v_job_id FOR UPDATE;
  SELECT * INTO v_reservation FROM public.draft_usage_reservations
  WHERE draft_generation_job_id = v_job_id FOR UPDATE;
  SELECT * INTO v_attempt FROM public.draft_model_execution_attempts
  WHERE id = p_attempt_id FOR UPDATE;

  IF v_attempt.state <> 'ready' THEN
    status := pg_catalog.upper(v_attempt.state);
    execution_attempt_id := v_attempt.id;
    execution_attempt_no := v_attempt.attempt_no;
    execution_state := v_attempt.state;
    execution_idempotency_key := v_attempt.idempotency_key;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_job.entitlement_reservation_id IS NOT NULL THEN
    -- [054 composition] Entitlement authority: the job carries no
    -- legacy hold and none is required. The claim verifies the
    -- job is processing and composes the §1.2.5 flag write into
    -- this transaction: the linked reservation must end this claim
    -- reconciliation_pending with the job's execution key as its
    -- provider_ref, or the claim fails with the same state error
    -- the legacy gate raises (I3, I11).
    IF v_job.status <> 'processing' THEN
      RAISE EXCEPTION 'DRAFT_EXECUTION_CLAIM_STATE_ERROR' USING ERRCODE = 'P3B18';
    END IF;
    v_flag_outcome := private.flag_draft_entitlement_for_claim(
      v_job_id, v_job.organization_id, v_job.entitlement_reservation_id);
    IF v_flag_outcome <> 'FLAGGED' THEN
      RAISE EXCEPTION 'DRAFT_EXECUTION_CLAIM_STATE_ERROR' USING ERRCODE = 'P3B18';
    END IF;
  ELSE
    IF v_job.status <> 'processing' OR NOT FOUND OR v_reservation.status <> 'reserved' THEN
      RAISE EXCEPTION 'DRAFT_EXECUTION_CLAIM_STATE_ERROR' USING ERRCODE = 'P3B18';
    END IF;
  END IF;

  UPDATE public.draft_model_execution_attempts
  SET state = 'submitting',
      provider = p_provider,
      requested_model = p_requested_model,
      native_idempotency = COALESCE(p_native_idempotency, false),
      dispatch_claimed_at = pg_catalog.clock_timestamp(),
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_attempt_id
  RETURNING * INTO v_attempt;

  status := 'CLAIMED';
  execution_attempt_id := v_attempt.id;
  execution_attempt_no := v_attempt.attempt_no;
  execution_state := v_attempt.state;
  execution_idempotency_key := v_attempt.idempotency_key;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION private.claim_draft_model_submission(UUID, TEXT, TEXT, BOOLEAN)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.claim_draft_model_submission(UUID, TEXT, TEXT, BOOLEAN)
  TO service_role;

CREATE OR REPLACE FUNCTION private.claim_next_draft_model_submission(
  p_predecessor_attempt_id UUID,
  p_provider TEXT,
  p_requested_model TEXT,
  p_native_idempotency BOOLEAN DEFAULT false
)
RETURNS TABLE(
  status TEXT, execution_attempt_id UUID, execution_attempt_no INTEGER,
  execution_state TEXT, execution_idempotency_key TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  v_job_id UUID;
  v_job RECORD;
  v_reservation RECORD;
  v_predecessor public.draft_model_execution_attempts;
  v_attempt public.draft_model_execution_attempts;
  v_flag_outcome TEXT;
BEGIN
  SELECT draft_generation_job_id INTO v_job_id
  FROM public.draft_model_execution_attempts WHERE id = p_predecessor_attempt_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_ATTEMPT_NOT_FOUND' USING ERRCODE = 'P3B18';
  END IF;

  SELECT * INTO v_job FROM public.draft_generation_jobs
  WHERE id = v_job_id FOR UPDATE;
  SELECT * INTO v_reservation FROM public.draft_usage_reservations
  WHERE draft_generation_job_id = v_job_id FOR UPDATE;
  SELECT * INTO v_predecessor FROM public.draft_model_execution_attempts
  WHERE id = p_predecessor_attempt_id FOR UPDATE;

  IF v_job.entitlement_reservation_id IS NOT NULL THEN
    -- [054 composition] Entitlement authority: same gate as the
    -- legacy arm minus the legacy hold, plus the flag composition.
    -- The reservation was flagged by attempt 1's claim and covers
    -- this rotation child too (§2.1): the helper verifies the
    -- pending flag is this job's and writes nothing new.
    IF v_predecessor.state <> 'provider_rejected'
       OR v_job.status <> 'processing' THEN
      RAISE EXCEPTION 'DRAFT_EXECUTION_CLAIM_STATE_ERROR' USING ERRCODE = 'P3B18';
    END IF;
    v_flag_outcome := private.flag_draft_entitlement_for_claim(
      v_job_id, v_job.organization_id, v_job.entitlement_reservation_id);
    IF v_flag_outcome <> 'FLAGGED' THEN
      RAISE EXCEPTION 'DRAFT_EXECUTION_CLAIM_STATE_ERROR' USING ERRCODE = 'P3B18';
    END IF;
  ELSE
    IF v_predecessor.state <> 'provider_rejected'
       OR v_job.status <> 'processing'
       OR v_reservation.status <> 'reserved' THEN
      RAISE EXCEPTION 'DRAFT_EXECUTION_CLAIM_STATE_ERROR' USING ERRCODE = 'P3B18';
    END IF;
  END IF;

  -- A child already created for this predecessor is replayed, never duplicated.
  SELECT * INTO v_attempt
  FROM public.draft_model_execution_attempts
  WHERE predecessor_attempt_id = p_predecessor_attempt_id
  ORDER BY attempt_no DESC LIMIT 1;

  IF NOT FOUND THEN
    v_attempt := private.insert_draft_model_attempt(
      v_job_id, v_job.organization_id, p_predecessor_attempt_id);
  END IF;

  IF v_attempt.state = 'ready' THEN
    UPDATE public.draft_model_execution_attempts
    SET state = 'submitting',
        provider = p_provider,
        requested_model = p_requested_model,
        native_idempotency = COALESCE(p_native_idempotency, false),
        dispatch_claimed_at = pg_catalog.clock_timestamp(),
        updated_at = pg_catalog.clock_timestamp()
    WHERE id = v_attempt.id
    RETURNING * INTO v_attempt;
    status := 'CLAIMED';
  ELSE
    status := pg_catalog.upper(v_attempt.state);
  END IF;

  execution_attempt_id := v_attempt.id;
  execution_attempt_no := v_attempt.attempt_no;
  execution_state := v_attempt.state;
  execution_idempotency_key := v_attempt.idempotency_key;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION private.claim_next_draft_model_submission(UUID, TEXT, TEXT, BOOLEAN)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.claim_next_draft_model_submission(UUID, TEXT, TEXT, BOOLEAN)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 3. Store composition: private.store_draft with the entitlement arm
-- ---------------------------------------------------------------------------
-- The body is the current landed form (migration 20260819000003)
-- verbatim, with exactly three changes: a v_ent declaration, and
-- Steps 2 and 6 branching on the job's link. Steps 1, 1b, 3, 4, 5
-- and 7 are unchanged, and the legacy arm of each branch is the
-- original code. The public wrapper (20260805000018) delegates and
-- is not recreated.

CREATE OR REPLACE FUNCTION private.store_draft(
  p_draft_generation_job_id UUID,
  p_business_profile_id UUID,
  p_conversation_id UUID,
  p_source_message_id UUID,
  p_body TEXT,
  p_provider TEXT,
  p_model TEXT
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_job RECORD;
  v_reservation RECORD;
  v_ent public.entitlement_reservations;
  v_org_id UUID;
  v_draft_id UUID;
  v_revision_id UUID;
  v_consume_result TEXT;
BEGIN
  -- Step 1: Lock the job and derive organization_id from it
  SELECT * INTO v_job
  FROM public.draft_generation_jobs
  WHERE id = p_draft_generation_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DRAFT_JOB_NOT_FOUND' USING ERRCODE = 'P3B07';
  END IF;

  v_org_id := v_job.organization_id;

  -- Step 1b: Validate that supplied identifiers belong to the locked job
  -- business_profile_id must belong to the same organization
  IF p_business_profile_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.business_profiles
    WHERE id = p_business_profile_id AND organization_id = v_org_id
  ) THEN
    RAISE EXCEPTION 'DRAFT_TENANT_MISMATCH' USING ERRCODE = 'P3B14';
  END IF;

  -- conversation_id must belong to the same organization and match the job's conversation
  IF p_conversation_id IS NULL OR p_conversation_id <> v_job.conversation_id OR NOT EXISTS (
    SELECT 1 FROM public.conversations
    WHERE id = p_conversation_id AND organization_id = v_org_id
  ) THEN
    RAISE EXCEPTION 'DRAFT_TENANT_MISMATCH' USING ERRCODE = 'P3B14';
  END IF;

  -- source_message_id must belong to the same organization and match the job's source message
  IF p_source_message_id IS NULL OR p_source_message_id <> v_job.source_message_id OR NOT EXISTS (
    SELECT 1 FROM public.messages
    WHERE id = p_source_message_id AND organization_id = v_org_id
  ) THEN
    RAISE EXCEPTION 'DRAFT_TENANT_MISMATCH' USING ERRCODE = 'P3B14';
  END IF;

  IF v_job.entitlement_reservation_id IS NOT NULL THEN
    -- Step 2 [054 composition]: Lock the authority this job
    -- actually holds -- its 041 reservation -- and require a
    -- settleable state. 'reconciliation_pending' is the normal
    -- case (the claim composed the flag); 'reserved' is accepted
    -- for symmetry with 041's consume, which applies the lapse
    -- rule to it at Step 6. The row must be THIS job's own
    -- reservation (I11); anything else is the same P3B10 the
    -- legacy gate raises.
    SELECT * INTO v_ent
    FROM public.entitlement_reservations
    WHERE id = v_job.entitlement_reservation_id
    FOR UPDATE;

    IF NOT FOUND
       OR v_ent.organization_id <> v_org_id
       OR v_ent.metric <> 'ai_drafts'
       OR v_ent.idempotency_key <>
            private.draft_entitlement_idempotency_key(p_draft_generation_job_id)
       OR v_ent.state NOT IN ('reserved', 'reconciliation_pending') THEN
      RAISE EXCEPTION 'INVALID_DRAFT_JOB_STATE' USING ERRCODE = 'P3B10';
    END IF;
  ELSE
    -- Step 2: Lock the reservation
    SELECT * INTO v_reservation
    FROM public.draft_usage_reservations
    WHERE draft_generation_job_id = p_draft_generation_job_id
    FOR UPDATE;

    IF NOT FOUND OR v_reservation.status <> 'reserved' THEN
      RAISE EXCEPTION 'INVALID_DRAFT_JOB_STATE' USING ERRCODE = 'P3B10';
    END IF;
  END IF;

  -- Step 3: Insert ai_drafts (status='draft', version=1, no current_revision_id yet)
  INSERT INTO public.ai_drafts (
    organization_id, business_profile_id, conversation_id,
    source_message_id, status, version, provider, model
  )
  VALUES (
    v_org_id, p_business_profile_id, p_conversation_id,
    p_source_message_id, 'draft', 1, p_provider, p_model
  )
  RETURNING id INTO v_draft_id;

  -- Step 4: Insert initial revision (version=1, system actor)
  INSERT INTO public.ai_draft_revisions (
    organization_id, draft_id, version, body, created_by_type, created_by_user_id
  )
  VALUES (
    v_org_id, v_draft_id, 1, p_body, 'system', NULL
  )
  RETURNING id INTO v_revision_id;

  -- Step 5: Set current_revision_id on the draft
  UPDATE public.ai_drafts
  SET current_revision_id = v_revision_id
  WHERE id = v_draft_id;

  IF v_job.entitlement_reservation_id IS NOT NULL THEN
    -- Step 6 [054 composition]: Settle against the 041
    -- reservation, in this transaction, exactly once. 041's
    -- consume accepts reconciliation_pending and unexpired
    -- reserved, and refuses a lapsed hold (flipping it to
    -- expired); a refusal fails the store with the same P3B10,
    -- so no draft can persist against an unsettled reservation
    -- and no reservation can be consumed twice (I2).
    IF NOT public.consume_entitlement_reservation(v_ent.id, v_ent.units) THEN
      RAISE EXCEPTION 'INVALID_DRAFT_JOB_STATE' USING ERRCODE = 'P3B10';
    END IF;
  ELSE
    -- Step 6: Consume the reservation (atomically)
    v_consume_result := private.consume_draft_reservation(p_draft_generation_job_id);

    IF v_consume_result NOT IN ('CONSUMED', 'ALREADY_CONSUMED') THEN
      RAISE EXCEPTION 'INVALID_DRAFT_JOB_STATE' USING ERRCODE = 'P3B10';
    END IF;
  END IF;

  -- Step 7: Mark job completed, recording which provider and model produced it.
  --
  -- CHANGED 2026-08-19 (finding #3): provider and model were previously left
  -- NULL on the job row even though this function already had both values.
  -- COALESCE keeps whatever the job already recorded if the caller passes NULL,
  -- so a worker that attributed the job earlier cannot have that erased.
  -- (COALESCE is a SQL construct, not a function: it cannot be schema-qualified
  -- and is unaffected by search_path.)
  UPDATE public.draft_generation_jobs
  SET status = 'completed',
      provider = COALESCE(p_provider, provider),
      model = COALESCE(p_model, model),
      updated_at = pg_catalog.now()
  WHERE id = p_draft_generation_job_id;

  RETURN v_draft_id;
END;
$$;

COMMENT ON FUNCTION private.store_draft(UUID, UUID, UUID, UUID, TEXT, TEXT, TEXT) IS
  'Persists a generated draft, its first revision, and the quota consumption, and marks the job completed with the provider and model that produced it. Since migration 20261129000054, a job linked to a 041 entitlement reservation settles against that reservation (Steps 2 and 6) instead of a legacy hold.';

-- ---------------------------------------------------------------------------
-- 4. Resolution composition: private.resolve_draft_model_submission_uncertain
-- ---------------------------------------------------------------------------
-- The body is migration 047's verbatim, with exactly two changes: a
-- v_ent declaration, and the settle block gaining an entitlement
-- arm ahead of the two untouched legacy branches.
-- private.mark_draft_model_submission_uncertain is NOT recreated
-- (see the header): it settles nothing on either authority, and
-- for a linked job the reservation is already pending from the
-- claim, which is the §1.2.6 mapping. The public wrapper delegates
-- and is not recreated.

CREATE OR REPLACE FUNCTION private.resolve_draft_model_submission_uncertain(
  p_attempt_id UUID,
  p_resolution_outcome TEXT,
  p_actor TEXT,
  p_evidence_reference TEXT DEFAULT NULL,
  p_note TEXT DEFAULT NULL,
  p_provider_reference TEXT DEFAULT NULL
)
RETURNS TABLE(
  status TEXT, execution_attempt_id UUID, execution_state TEXT,
  successor_attempt_id UUID, successor_attempt_no INTEGER,
  successor_idempotency_key TEXT
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  v_job_id UUID;
  v_job RECORD;
  v_attempt public.draft_model_execution_attempts;
  v_successor public.draft_model_execution_attempts;
  v_expected_state TEXT;
  v_reservation_result TEXT;
  v_ent public.entitlement_reservations;
BEGIN
  IF p_resolution_outcome NOT IN (
    'reconciled_consumed', 'reconciled_released', 'resubmit_authorized') THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_RESOLUTION_OUTCOME_ERROR' USING ERRCODE = 'P3B18';
  END IF;
  IF p_actor IS NULL OR pg_catalog.btrim(p_actor) = '' THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_RESOLUTION_ACTOR_REQUIRED' USING ERRCODE = 'P3B18';
  END IF;
  IF p_resolution_outcome IN ('reconciled_consumed', 'reconciled_released')
     AND (p_evidence_reference IS NULL OR pg_catalog.btrim(p_evidence_reference) = '') THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_RESOLUTION_EVIDENCE_REQUIRED' USING ERRCODE = 'P3B18';
  END IF;
  IF p_resolution_outcome = 'resubmit_authorized'
     AND (p_note IS NULL OR pg_catalog.btrim(p_note) = '') THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_RESOLUTION_NOTE_REQUIRED' USING ERRCODE = 'P3B18';
  END IF;

  v_expected_state := CASE p_resolution_outcome
    WHEN 'resubmit_authorized' THEN 'superseded'
    ELSE p_resolution_outcome
  END;

  SELECT draft_generation_job_id INTO v_job_id
  FROM public.draft_model_execution_attempts WHERE id = p_attempt_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_ATTEMPT_NOT_FOUND' USING ERRCODE = 'P3B18';
  END IF;

  SELECT * INTO v_job FROM public.draft_generation_jobs
  WHERE id = v_job_id FOR UPDATE;
  PERFORM 1 FROM public.draft_usage_reservations
  WHERE draft_generation_job_id = v_job_id FOR UPDATE;
  SELECT * INTO v_attempt FROM public.draft_model_execution_attempts
  WHERE id = p_attempt_id FOR UPDATE;

  IF v_attempt.state = v_expected_state
     AND v_attempt.resolution_outcome = p_resolution_outcome THEN
    status := 'REPLAYED';
    execution_attempt_id := v_attempt.id;
    execution_state := v_attempt.state;
    IF p_resolution_outcome = 'resubmit_authorized' THEN
      SELECT * INTO v_successor FROM public.draft_model_execution_attempts
      WHERE predecessor_attempt_id = p_attempt_id
      ORDER BY attempt_no DESC LIMIT 1;
      successor_attempt_id := v_successor.id;
      successor_attempt_no := v_successor.attempt_no;
      successor_idempotency_key := v_successor.idempotency_key;
    END IF;
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_attempt.state <> 'submission_uncertain' THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_RESOLUTION_STATE_ERROR' USING ERRCODE = 'P3B18';
  END IF;

  IF v_job.entitlement_reservation_id IS NOT NULL
     AND p_resolution_outcome IN ('reconciled_consumed', 'reconciled_released') THEN
    -- [054 composition] Entitlement authority: the reservation was
    -- flagged pending at claim time and leaves only through 041's
    -- reconcile, in this same transaction as the attempt's
    -- resolution, exactly once (a replayed resolution returns
    -- above without re-settling). 'resubmit_authorized' settles
    -- nothing on either authority: the successor dispatches under
    -- the SAME still-pending reservation (§1.2.6).
    SELECT * INTO v_ent
    FROM public.entitlement_reservations
    WHERE id = v_job.entitlement_reservation_id
    FOR UPDATE;

    IF NOT FOUND
       OR v_ent.organization_id <> v_job.organization_id
       OR v_ent.metric <> 'ai_drafts'
       OR v_ent.idempotency_key <>
            private.draft_entitlement_idempotency_key(v_job_id)
       OR v_ent.state <> 'reconciliation_pending' THEN
      RAISE EXCEPTION 'DRAFT_EXECUTION_RESOLUTION_RESERVATION_ERROR' USING ERRCODE = 'P3B18';
    END IF;

    IF NOT public.reconcile_entitlement_reservation(
         v_ent.id,
         CASE p_resolution_outcome
           WHEN 'reconciled_consumed' THEN 'consumed'
           ELSE 'released'
         END,
         NULL) THEN
      RAISE EXCEPTION 'DRAFT_EXECUTION_RESOLUTION_RESERVATION_ERROR' USING ERRCODE = 'P3B18';
    END IF;
  ELSIF p_resolution_outcome = 'reconciled_consumed' THEN
    v_reservation_result := private.consume_draft_reservation(v_job_id);
    IF v_reservation_result NOT IN ('CONSUMED', 'ALREADY_CONSUMED') THEN
      RAISE EXCEPTION 'DRAFT_EXECUTION_RESOLUTION_RESERVATION_ERROR' USING ERRCODE = 'P3B18';
    END IF;
  ELSIF p_resolution_outcome = 'reconciled_released' THEN
    v_reservation_result := private.release_draft_reservation_internal(v_job_id);
    IF v_reservation_result NOT IN ('RELEASED', 'ALREADY_RELEASED') THEN
      RAISE EXCEPTION 'DRAFT_EXECUTION_RESOLUTION_RESERVATION_ERROR' USING ERRCODE = 'P3B18';
    END IF;
  END IF;

  UPDATE public.draft_model_execution_attempts
  SET state = v_expected_state,
      provider_reference = COALESCE(provider_reference, p_provider_reference),
      resolution_outcome = p_resolution_outcome,
      resolution_actor = p_actor,
      resolution_evidence_reference = p_evidence_reference,
      resolution_note = p_note,
      resolved_at = pg_catalog.clock_timestamp(),
      outcome_at = pg_catalog.clock_timestamp(),
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_attempt_id
  RETURNING * INTO v_attempt;

  IF p_resolution_outcome = 'resubmit_authorized' THEN
    v_successor := private.insert_draft_model_attempt(
      v_job_id, v_job.organization_id, p_attempt_id);

    UPDATE public.draft_generation_jobs
    SET status = 'processing', error_code = NULL,
        updated_at = pg_catalog.clock_timestamp()
    WHERE id = v_job_id;

    successor_attempt_id := v_successor.id;
    successor_attempt_no := v_successor.attempt_no;
    successor_idempotency_key := v_successor.idempotency_key;
  END IF;

  status := 'RESOLVED';
  execution_attempt_id := v_attempt.id;
  execution_state := v_attempt.state;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION private.resolve_draft_model_submission_uncertain(UUID, TEXT, TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.resolve_draft_model_submission_uncertain(UUID, TEXT, TEXT, TEXT, TEXT, TEXT)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 5a. Job-end settlement for the entitlement authority
-- ---------------------------------------------------------------------------

-- The entitlement counterpart of private.release_draft_reservation_
-- internal, for a job that ends WITHOUT a stored draft (archive or
-- skip): ends the job's 041 reservation exactly once and reports
-- what happened. Unlinked jobs return 'NO_LINK' and nothing is
-- touched. From 'reconciliation_pending' the reservation leaves
-- through 041's reconcile: CONSUMED only on recorded actuals
-- evidence -- a 'succeeded' attempt with a linked usage event,
-- meaning the provider demonstrably executed (the shape the
-- worker's output-rejection settlement produces); otherwise
-- RELEASED, the definitive-failure shape (no actual was recorded,
-- so the unit returns). An uncertain attempt is never archived or
-- skipped by the worker, so no ambiguous state reaches this
-- helper in the wired flow; were one to, the evidence rule still
-- governs (no linked actual -> released). All writes go through
-- 041's public functions; the transition guard backstops every
-- transition. Callers ignore the result, exactly as they ignore
-- the legacy release's.
CREATE OR REPLACE FUNCTION private.end_draft_entitlement_reservation(
  p_draft_generation_job_id UUID
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_link UUID;
  v_ent public.entitlement_reservations;
  v_has_actual BOOLEAN;
BEGIN
  SELECT entitlement_reservation_id INTO v_link
  FROM public.draft_generation_jobs
  WHERE id = p_draft_generation_job_id;

  IF NOT FOUND OR v_link IS NULL THEN
    RETURN 'NO_LINK';
  END IF;

  SELECT * INTO v_ent
  FROM public.entitlement_reservations
  WHERE id = v_link
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'NOT_FOUND';
  END IF;

  IF v_ent.state = 'consumed' THEN
    RETURN 'ALREADY_CONSUMED';
  ELSIF v_ent.state = 'released' THEN
    RETURN 'ALREADY_RELEASED';
  ELSIF v_ent.state = 'expired' THEN
    RETURN 'EXPIRED';
  END IF;

  IF v_ent.state = 'reserved' THEN
    -- Never claimed: a plain release (041's release applies its
    -- own lapse handling; a lapsed hold reads back as expired).
    IF public.release_entitlement_reservation(v_ent.id) THEN
      RETURN 'RELEASED';
    END IF;
    SELECT state INTO v_ent.state
    FROM public.entitlement_reservations
    WHERE id = v_ent.id;
    RETURN CASE WHEN v_ent.state = 'expired' THEN 'EXPIRED' ELSE 'SETTLE_REFUSED' END;
  END IF;

  -- reconciliation_pending: settle by recorded actuals evidence.
  SELECT EXISTS(
    SELECT 1 FROM public.draft_model_execution_attempts
    WHERE draft_generation_job_id = p_draft_generation_job_id
      AND state = 'succeeded'
      AND provider_usage_event_id IS NOT NULL
  ) INTO v_has_actual;

  IF v_has_actual THEN
    IF public.reconcile_entitlement_reservation(v_ent.id, 'consumed', v_ent.units) THEN
      RETURN 'CONSUMED';
    END IF;
    RETURN 'SETTLE_REFUSED';
  END IF;

  IF public.reconcile_entitlement_reservation(v_ent.id, 'released', 0) THEN
    RETURN 'RELEASED';
  END IF;

  RETURN 'SETTLE_REFUSED';
END;
$$;

REVOKE ALL ON FUNCTION private.end_draft_entitlement_reservation(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.end_draft_entitlement_reservation(UUID)
  TO service_role;

COMMENT ON FUNCTION private.end_draft_entitlement_reservation(UUID) IS
  'Unified accounting cutover composition (migration 20261129000054): '
  'ends a linked job''s 041 reservation exactly once when the job ends '
  'without a stored draft (archive / skip). Consumed from '
  'reconciliation_pending only on recorded actuals evidence; released '
  'otherwise. Unlinked jobs are a no-op (''NO_LINK'').';

-- ---------------------------------------------------------------------------
-- 5b. archive_draft_failed_job: the current landed form (migration
-- 20260819000001) plus the entitlement end-settlement beside its
-- legacy release. Signature unchanged; CREATE OR REPLACE suffices.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.archive_draft_failed_job(
  p_msg_id BIGINT,
  p_draft_generation_job_id UUID,
  p_error_code TEXT,
  p_provider_error_detail TEXT DEFAULT NULL
)
RETURNS TABLE(archived BOOLEAN, already_archived BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_existing_id UUID;
  v_archive_result BOOLEAN;
  v_queue_name TEXT := 'draft_generation';
  v_job_type TEXT := 'DRAFT_GENERATION';
  v_release_result TEXT;
  v_entitlement_result TEXT;
  v_job RECORD;
  v_derived_request_id TEXT;
  v_derived_attempts INTEGER;
  v_detail TEXT;
BEGIN
  -- Check for existing failed_jobs record (idempotent)
  SELECT id INTO v_existing_id
  FROM public.failed_jobs
  WHERE queue_name = v_queue_name AND pgmq_msg_id = p_msg_id;

  IF v_existing_id IS NOT NULL THEN
    RETURN QUERY SELECT FALSE, TRUE;
    RETURN;
  END IF;

  -- Lock and validate the job: must exist, must not be completed
  SELECT * INTO v_job
  FROM public.draft_generation_jobs
  WHERE id = p_draft_generation_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DRAFT_JOB_NOT_FOUND' USING ERRCODE = 'P3B07';
  END IF;

  -- Cannot archive a completed job
  IF v_job.status = 'completed' THEN
    RAISE EXCEPTION 'DRAFT_ARCHIVE_STATE_ERROR' USING ERRCODE = 'P3B12';
  END IF;

  -- Cannot archive a skipped job
  IF v_job.status = 'skipped' THEN
    RAISE EXCEPTION 'DRAFT_ARCHIVE_STATE_ERROR' USING ERRCODE = 'P3B12';
  END IF;

  -- Verify supplied p_msg_id equals the job's stored pgmq_msg_id
  -- A NULL pgmq_msg_id means the job was never claimed by a worker
  IF v_job.pgmq_msg_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_DRAFT_ATTEMPTS' USING ERRCODE = 'P3B16';
  END IF;
  IF v_job.pgmq_msg_id <> p_msg_id THEN
    RAISE EXCEPTION 'DRAFT_JOB_IDENTITY_MISMATCH' USING ERRCODE = 'P3B08';
  END IF;

  -- Verify queue is draft_generation (constant, but explicit for audit)
  IF v_queue_name <> 'draft_generation' THEN
    RAISE EXCEPTION 'DRAFT_JOB_IDENTITY_MISMATCH' USING ERRCODE = 'P3B08';
  END IF;

  -- Verify job type/workflow is DRAFT_GENERATION
  IF v_job_type <> 'DRAFT_GENERATION' THEN
    RAISE EXCEPTION 'DRAFT_JOB_IDENTITY_MISMATCH' USING ERRCODE = 'P3B08';
  END IF;

  -- Allowed dead-letter error codes.
  --
  -- Must remain a superset of DraftErrorCode in
  -- apps/worker/src/draft-rpc-error-codes.ts. The first five are the original
  -- set; the rest were added 2026-08-19 because the worker was already
  -- producing them and every archive using them was being rejected. All of
  -- them already satisfy the failed_jobs CHECK from 20260805000014.
  IF p_error_code IS NULL OR p_error_code NOT IN (
    'DRAFT_EXHAUSTED_RETRIES',
    'DRAFT_PROVIDER_ERROR',
    'DRAFT_GENERATION_TIMEOUT',
    'DRAFT_QUOTA_EXCEEDED',
    'DRAFT_INTERNAL_ERROR',
    'DRAFT_PROVIDER_AUTH_ERROR',
    'DRAFT_PROVIDER_CONFIG_ERROR',
    'DRAFT_MALFORMED_RESPONSE',
    'DRAFT_INVALID_REQUEST',
    'DRAFT_PROVIDER_EMPTY_OUTPUT',
    'DRAFT_PROVIDER_OUTPUT_TOO_LONG',
    'DRAFT_INVALID_CONFIG'
  ) THEN
    RAISE EXCEPTION 'INVALID_DRAFT_FAILURE_CODE' USING ERRCODE = 'P3B15';
  END IF;

  -- Backstop truncation. The application sanitizes and caps at 300 chars; this
  -- guarantees the CHECK can never be violated even if that cap changes.
  v_detail := NULLIF(pg_catalog.left(pg_catalog.btrim(p_provider_error_detail), 512), '');

  -- Derive request_id from stored database state
  v_derived_request_id := 'draft-' || v_job.source_message_id::text;

  -- Derive attempt count from stored database state
  v_derived_attempts := v_job.attempts;
  IF v_derived_attempts IS NULL OR v_derived_attempts < 1 THEN
    RAISE EXCEPTION 'INVALID_DRAFT_ATTEMPTS' USING ERRCODE = 'P3B16';
  END IF;

  -- Release the reservation if the job has one (consumed reservations are never released)
  v_release_result := private.release_draft_reservation_internal(p_draft_generation_job_id);

  -- [054 composition] End the job's 041 reservation if it carries
  -- one (a no-op returning 'NO_LINK' for legacy jobs), so a linked
  -- job never leaves its allowance authority dangling.
  v_entitlement_result := private.end_draft_entitlement_reservation(p_draft_generation_job_id);

  -- Mark job as dead_lettered
  UPDATE public.draft_generation_jobs
  SET status = 'dead_lettered',
      error_code = p_error_code,
      updated_at = pg_catalog.now()
  WHERE id = p_draft_generation_job_id AND status NOT IN ('completed', 'skipped');

  -- Insert failed_jobs record and archive pgmq message atomically
  BEGIN
    INSERT INTO public.failed_jobs (
      webhook_event_id, job_type, request_id, error_code,
      attempts, queue_name, pgmq_msg_id, provider_error_detail
    )
    VALUES (
      NULL, v_job_type, v_derived_request_id, p_error_code,
      v_derived_attempts, v_queue_name, p_msg_id, v_detail
    );

    -- Archive the pgmq message
    v_archive_result := pgmq.archive(v_queue_name, p_msg_id);

    IF v_archive_result IS NULL OR v_archive_result = FALSE THEN
      RAISE EXCEPTION 'ARCHIVE_FAILED' USING ERRCODE = '90006';
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE;
  END;

  RETURN QUERY SELECT TRUE, FALSE;
END;
$$;

REVOKE ALL ON FUNCTION private.archive_draft_failed_job(BIGINT, UUID, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.archive_draft_failed_job(BIGINT, UUID, TEXT, TEXT)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 5c. skip_draft_job: the current landed form (migration
-- 20260805000015) plus the entitlement end-settlement beside its
-- legacy release. Signature unchanged.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.skip_draft_job(
  p_draft_generation_job_id UUID,
  p_msg_id BIGINT,
  p_skip_reason TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_job RECORD;
  v_release_result TEXT;
  v_entitlement_result TEXT;
  v_delete_result BOOLEAN;
BEGIN
  -- Lock the job
  SELECT * INTO v_job
  FROM public.draft_generation_jobs
  WHERE id = p_draft_generation_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DRAFT_JOB_NOT_FOUND' USING ERRCODE = 'P3B07';
  END IF;

  -- Release the reservation if one exists
  v_release_result := private.release_draft_reservation_internal(p_draft_generation_job_id);

  -- [054 composition] End the job's 041 reservation if it carries
  -- one (a no-op returning 'NO_LINK' for legacy jobs).
  v_entitlement_result := private.end_draft_entitlement_reservation(p_draft_generation_job_id);

  -- Mark job as skipped
  UPDATE public.draft_generation_jobs
  SET status = 'skipped',
      skip_reason = p_skip_reason,
      updated_at = pg_catalog.now()
  WHERE id = p_draft_generation_job_id;

  -- Delete the PGMQ message
  v_delete_result := pgmq.delete('draft_generation', p_msg_id);

  RETURN TRUE;
END;
$$;

-- ---------------------------------------------------------------------------
-- End of migration 20261129000054.
--
-- What this migration deliberately does NOT do:
--   * recreate private.mark_draft_model_submission_uncertain (it
--     settles nothing on either authority; see the header);
--   * recreate the reserve seam (053's form stands: a linked job
--     is denied there, and begin_draft_entitlement_execution is
--     its entitlement counterpart, not a replacement);
--   * touch any 041 function, counter, trigger, or the legacy
--     consume/release helpers;
--   * flip the cutover flag, any enforcement mode, or seed any
--     plan, price, or catalogue row.
-- ---------------------------------------------------------------------------
