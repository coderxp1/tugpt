-- ===========================================================================
-- Migration: 20261129000047_draft_model_execution_tracking.sql
-- Coordinator-assigned identifier 20261129000047.
-- Spec: AGENT4-G1-REMEDIATION.md section 4.
--
-- G1: a potentially billable draft model dispatch must have a durable
-- execution identity and a committed dispatch claim before the provider is
-- called. Ambiguous post-claim outcomes are submission_uncertain and are
-- never automatically retried. This migration adds the execution ledger,
-- makes quota reservation and attempt creation atomic, adds the claim /
-- record / resolve RPC set, and teaches the draft job and failed-job
-- vocabularies the submission-uncertain state/code.
--
-- Append-only. No existing migration is changed. No prices are seeded, no
-- provider usage is invented, and entitlement enforcement remains disabled.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Draft execution ledger
-- ---------------------------------------------------------------------------

CREATE TABLE public.draft_model_execution_attempts (
  id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  draft_generation_job_id UUID NOT NULL,
  attempt_no INTEGER NOT NULL CHECK (attempt_no > 0),
  predecessor_attempt_id UUID REFERENCES public.draft_model_execution_attempts(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL CHECK (pg_catalog.char_length(idempotency_key) BETWEEN 1 AND 200),
  state TEXT NOT NULL CHECK (state IN (
    'ready', 'submitting', 'not_submitted', 'provider_rejected', 'succeeded',
    'submission_uncertain', 'reconciled_consumed', 'reconciled_released',
    'superseded'
  )),
  provider TEXT,
  requested_model TEXT,
  native_idempotency BOOLEAN NOT NULL DEFAULT false,
  provider_reference TEXT,
  provider_error_category TEXT,
  provider_error_detail TEXT CHECK (
    provider_error_detail IS NULL OR pg_catalog.char_length(provider_error_detail) <= 300
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  dispatch_claimed_at TIMESTAMPTZ,
  outcome_at TIMESTAMPTZ,
  uncertain_at TIMESTAMPTZ,
  provider_usage_event_id UUID REFERENCES public.provider_usage_events(id) ON DELETE SET NULL,
  resolution_outcome TEXT CHECK (
    resolution_outcome IS NULL OR resolution_outcome IN (
      'reconciled_consumed', 'reconciled_released', 'resubmit_authorized'
    )
  ),
  resolution_actor TEXT,
  resolution_evidence_reference TEXT,
  resolution_note TEXT,
  resolved_at TIMESTAMPTZ,

  CONSTRAINT draft_model_attempts_job_attempt_unique
    UNIQUE (draft_generation_job_id, attempt_no),
  CONSTRAINT draft_model_attempts_org_key_unique
    UNIQUE (organization_id, idempotency_key),
  CONSTRAINT draft_model_attempts_job_org_fk
    FOREIGN KEY (draft_generation_job_id, organization_id)
    REFERENCES public.draft_generation_jobs(id, organization_id)
    ON DELETE CASCADE,
  CONSTRAINT draft_model_attempts_dispatch_time_pairing CHECK (
    state NOT IN (
      'submitting', 'succeeded', 'provider_rejected', 'submission_uncertain',
      'reconciled_consumed', 'reconciled_released', 'superseded'
    ) OR dispatch_claimed_at IS NOT NULL
  ),
  CONSTRAINT draft_model_attempts_uncertain_time_pairing CHECK (
    state NOT IN ('submission_uncertain', 'reconciled_consumed', 'reconciled_released', 'superseded')
    OR uncertain_at IS NOT NULL
  ),
  CONSTRAINT draft_model_attempts_terminal_time_pairing CHECK (
    state NOT IN (
      'not_submitted', 'provider_rejected', 'succeeded',
      'reconciled_consumed', 'reconciled_released', 'superseded'
    ) OR outcome_at IS NOT NULL
  ),
  CONSTRAINT draft_model_attempts_resolution_pairing CHECK (
    (state = 'reconciled_consumed' AND resolution_outcome = 'reconciled_consumed' AND resolved_at IS NOT NULL)
    OR (state = 'reconciled_released' AND resolution_outcome = 'reconciled_released' AND resolved_at IS NOT NULL)
    OR (state = 'superseded' AND resolution_outcome = 'resubmit_authorized' AND resolved_at IS NOT NULL)
    OR state NOT IN ('reconciled_consumed', 'reconciled_released', 'superseded')
  ),
  CONSTRAINT draft_model_attempts_usage_state_pairing CHECK (
    provider_usage_event_id IS NULL OR state IN ('succeeded', 'reconciled_consumed')
  )
);

CREATE UNIQUE INDEX draft_model_attempts_one_active_per_job
  ON public.draft_model_execution_attempts (draft_generation_job_id)
  WHERE state IN ('ready', 'submitting', 'submission_uncertain');

CREATE UNIQUE INDEX draft_model_attempts_provider_reference_unique
  ON public.draft_model_execution_attempts (organization_id, provider, provider_reference)
  WHERE provider_reference IS NOT NULL;

CREATE INDEX draft_model_attempts_job_state_idx
  ON public.draft_model_execution_attempts (draft_generation_job_id, state, attempt_no);

CREATE TRIGGER trigger_draft_model_attempts_updated_at
  BEFORE UPDATE ON public.draft_model_execution_attempts
  FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

ALTER TABLE public.draft_model_execution_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.draft_model_execution_attempts FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.draft_model_execution_attempts TO service_role;
REVOKE ALL ON public.draft_model_execution_attempts FROM PUBLIC, anon, authenticated;

COMMENT ON TABLE public.draft_model_execution_attempts IS
  'Durable per-dispatch execution ledger for draft model calls (G1). '
  'One row per provider dispatch; the committed claim in this table is the '
  'last database state before a provider call may start.';

-- ---------------------------------------------------------------------------
-- 2. Vocabularies: draft job status and failed-job code
-- ---------------------------------------------------------------------------

ALTER TABLE public.draft_generation_jobs
  DROP CONSTRAINT IF EXISTS draft_generation_jobs_status_check;

ALTER TABLE public.draft_generation_jobs
  ADD CONSTRAINT draft_generation_jobs_status_check CHECK (
    status IN ('queued', 'processing', 'completed', 'skipped', 'dead_lettered', 'submission_uncertain')
  );

ALTER TABLE public.failed_jobs
  DROP CONSTRAINT IF EXISTS failed_jobs_error_code_check;

ALTER TABLE public.failed_jobs
  ADD CONSTRAINT failed_jobs_error_code_check CHECK (
    error_code IN (
      'INVALID_QUEUE_PAYLOAD', 'RECEIPT_NOT_FOUND', 'STAGING_NOT_FOUND',
      'INVALID_STAGING', 'UNSUPPORTED_MESSAGE_KIND', 'DB_TRANSIENT',
      'DRAFT_PROVIDER_AUTH_ERROR', 'DRAFT_PROVIDER_CONFIG_ERROR',
      'DRAFT_MALFORMED_RESPONSE', 'DRAFT_EXHAUSTED_RETRIES',
      'DRAFT_INVALID_REQUEST', 'DRAFT_PROVIDER_EMPTY_OUTPUT',
      'DRAFT_PROVIDER_OUTPUT_TOO_LONG', 'DRAFT_INVALID_CONFIG',
      'DRAFT_PROVIDER_ERROR', 'DRAFT_GENERATION_TIMEOUT',
      'DRAFT_QUOTA_EXCEEDED', 'DRAFT_INTERNAL_ERROR',
      'DRAFT_SUBMISSION_UNCERTAIN',
      'TRANSCRIPTION_EXHAUSTED_RETRIES', 'TRANSCRIPTION_MEDIA_TOO_LARGE',
      'TRANSCRIPTION_MEDIA_UNAVAILABLE', 'TRANSCRIPTION_MEDIA_AUTH_ERROR',
      'TRANSCRIPTION_PROVIDER_AUTH_ERROR', 'TRANSCRIPTION_PROVIDER_CONFIG_ERROR',
      'TRANSCRIPTION_PROVIDER_ERROR', 'TRANSCRIPTION_MALFORMED_RESPONSE',
      'TRANSCRIPTION_TIMEOUT', 'TRANSCRIPTION_INTERNAL_ERROR',
      'TRANSCRIPTION_SUBMISSION_UNCERTAIN',
      'MEDIA_EXHAUSTED_RETRIES', 'MEDIA_PROVIDER_ERROR', 'MEDIA_TIMEOUT',
      'MEDIA_INTERNAL_ERROR', 'MEDIA_MODEL_UNAVAILABLE', 'MEDIA_STORAGE_ERROR',
      'OUTBOUND_SEND_EXHAUSTED', 'OUTBOUND_PROVIDER_REJECTED',
      'MEDIA_SCREENING_QUARANTINED'
    )
  );

-- ---------------------------------------------------------------------------
-- 3. Internal helpers. Callers must already hold the job row lock.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.insert_draft_model_attempt(
  p_job_id UUID,
  p_organization_id UUID,
  p_predecessor_attempt_id UUID DEFAULT NULL
)
RETURNS public.draft_model_execution_attempts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_attempt public.draft_model_execution_attempts;
  v_attempt_no INTEGER;
BEGIN
  SELECT COALESCE(pg_catalog.max(attempt_no), 0) + 1
    INTO v_attempt_no
  FROM public.draft_model_execution_attempts
  WHERE draft_generation_job_id = p_job_id;

  INSERT INTO public.draft_model_execution_attempts (
    organization_id, draft_generation_job_id, attempt_no,
    predecessor_attempt_id, idempotency_key, state
  ) VALUES (
    p_organization_id, p_job_id, v_attempt_no, p_predecessor_attempt_id,
    'draft-model:' || p_job_id::text || ':' || v_attempt_no::text,
    'ready'
  )
  RETURNING * INTO v_attempt;

  RETURN v_attempt;
END;
$$;

REVOKE ALL ON FUNCTION private.insert_draft_model_attempt(UUID, UUID, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.insert_draft_model_attempt(UUID, UUID, UUID)
  TO service_role;

CREATE OR REPLACE FUNCTION private.latest_draft_model_attempt(p_job_id UUID)
RETURNS public.draft_model_execution_attempts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_attempt public.draft_model_execution_attempts;
BEGIN
  SELECT * INTO v_attempt
  FROM public.draft_model_execution_attempts
  WHERE draft_generation_job_id = p_job_id
  ORDER BY attempt_no DESC
  LIMIT 1;
  RETURN v_attempt;
END;
$$;

REVOKE ALL ON FUNCTION private.latest_draft_model_attempt(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.latest_draft_model_attempt(UUID)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 4. Atomic reserve replacement
--
-- PostgreSQL cannot change a function's result type with CREATE OR REPLACE,
-- so both wrappers are dropped and recreated in this migration transaction.
-- The quota logic is the 20261129000043 version (UTC quota-period lookup);
-- the additions are attempt creation/replay in the same transaction.
-- ---------------------------------------------------------------------------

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

-- ---------------------------------------------------------------------------
-- 5. Claim RPCs: the final database write before a provider dispatch
-- ---------------------------------------------------------------------------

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

  IF v_job.status <> 'processing' OR NOT FOUND OR v_reservation.status <> 'reserved' THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_CLAIM_STATE_ERROR' USING ERRCODE = 'P3B18';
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

CREATE OR REPLACE FUNCTION public.claim_draft_model_submission(
  p_attempt_id UUID,
  p_provider TEXT,
  p_requested_model TEXT,
  p_native_idempotency BOOLEAN DEFAULT false
)
RETURNS TABLE(
  status TEXT, execution_attempt_id UUID, execution_attempt_no INTEGER,
  execution_state TEXT, execution_idempotency_key TEXT
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY SELECT * FROM private.claim_draft_model_submission(
    p_attempt_id, p_provider, p_requested_model, p_native_idempotency);
END;
$$;

REVOKE ALL ON FUNCTION public.claim_draft_model_submission(UUID, TEXT, TEXT, BOOLEAN)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_draft_model_submission(UUID, TEXT, TEXT, BOOLEAN)
  TO service_role;

-- Rotation/fallback child dispatch: create the successor and claim it in
-- one transaction, only after the predecessor was provider_rejected.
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

  IF v_predecessor.state <> 'provider_rejected'
     OR v_job.status <> 'processing'
     OR v_reservation.status <> 'reserved' THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_CLAIM_STATE_ERROR' USING ERRCODE = 'P3B18';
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

CREATE OR REPLACE FUNCTION public.claim_next_draft_model_submission(
  p_predecessor_attempt_id UUID,
  p_provider TEXT,
  p_requested_model TEXT,
  p_native_idempotency BOOLEAN DEFAULT false
)
RETURNS TABLE(
  status TEXT, execution_attempt_id UUID, execution_attempt_no INTEGER,
  execution_state TEXT, execution_idempotency_key TEXT
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY SELECT * FROM private.claim_next_draft_model_submission(
    p_predecessor_attempt_id, p_provider, p_requested_model, p_native_idempotency);
END;
$$;

REVOKE ALL ON FUNCTION public.claim_next_draft_model_submission(UUID, TEXT, TEXT, BOOLEAN)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_next_draft_model_submission(UUID, TEXT, TEXT, BOOLEAN)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 6. Outcome recording RPCs
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.record_draft_model_pre_submission_failure(
  p_attempt_id UUID,
  p_error_category TEXT,
  p_provider_error_detail TEXT,
  p_dispatch_phase_evidence TEXT
)
RETURNS TABLE(status TEXT, execution_attempt_id UUID, execution_state TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  v_job_id UUID;
  v_attempt public.draft_model_execution_attempts;
BEGIN
  SELECT draft_generation_job_id INTO v_job_id
  FROM public.draft_model_execution_attempts WHERE id = p_attempt_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_ATTEMPT_NOT_FOUND' USING ERRCODE = 'P3B18';
  END IF;

  PERFORM 1 FROM public.draft_generation_jobs WHERE id = v_job_id FOR UPDATE;
  SELECT * INTO v_attempt FROM public.draft_model_execution_attempts
  WHERE id = p_attempt_id FOR UPDATE;

  IF v_attempt.state <> 'ready' OR p_dispatch_phase_evidence <> 'not_dispatched' THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_PRE_SUBMISSION_STATE_ERROR' USING ERRCODE = 'P3B18';
  END IF;

  UPDATE public.draft_model_execution_attempts
  SET state = 'not_submitted',
      provider_error_category = p_error_category,
      provider_error_detail = pg_catalog.left(p_provider_error_detail, 300),
      outcome_at = pg_catalog.clock_timestamp(),
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_attempt_id
  RETURNING * INTO v_attempt;

  status := 'RECORDED';
  execution_attempt_id := v_attempt.id;
  execution_state := v_attempt.state;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION private.record_draft_model_pre_submission_failure(UUID, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.record_draft_model_pre_submission_failure(UUID, TEXT, TEXT, TEXT)
  TO service_role;

CREATE OR REPLACE FUNCTION public.record_draft_model_pre_submission_failure(
  p_attempt_id UUID, p_error_category TEXT, p_provider_error_detail TEXT,
  p_dispatch_phase_evidence TEXT
)
RETURNS TABLE(status TEXT, execution_attempt_id UUID, execution_state TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY SELECT * FROM private.record_draft_model_pre_submission_failure(
    p_attempt_id, p_error_category, p_provider_error_detail, p_dispatch_phase_evidence);
END;
$$;

REVOKE ALL ON FUNCTION public.record_draft_model_pre_submission_failure(UUID, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_draft_model_pre_submission_failure(UUID, TEXT, TEXT, TEXT)
  TO service_role;

CREATE OR REPLACE FUNCTION private.record_draft_model_provider_rejection(
  p_attempt_id UUID,
  p_error_category TEXT,
  p_provider_error_detail TEXT,
  p_evidence_classification TEXT
)
RETURNS TABLE(status TEXT, execution_attempt_id UUID, execution_state TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  v_job_id UUID;
  v_attempt public.draft_model_execution_attempts;
  v_accepted BOOLEAN;
BEGIN
  SELECT draft_generation_job_id INTO v_job_id
  FROM public.draft_model_execution_attempts WHERE id = p_attempt_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_ATTEMPT_NOT_FOUND' USING ERRCODE = 'P3B18';
  END IF;

  PERFORM 1 FROM public.draft_generation_jobs WHERE id = v_job_id FOR UPDATE;
  SELECT * INTO v_attempt FROM public.draft_model_execution_attempts
  WHERE id = p_attempt_id FOR UPDATE;

  v_accepted :=
    (p_evidence_classification = 'definitive_rejection'
      AND p_error_category IN ('HTTP_400', 'HTTP_401', 'HTTP_403', 'HTTP_404', 'HTTP_422'))
    OR (p_evidence_classification = 'model_rejection' AND p_error_category = 'HTTP_400')
    OR (p_evidence_classification = 'model_rate_limit' AND p_error_category = 'HTTP_429');

  IF v_attempt.state <> 'submitting' OR NOT v_accepted THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_REJECTION_STATE_ERROR' USING ERRCODE = 'P3B18';
  END IF;

  UPDATE public.draft_model_execution_attempts
  SET state = 'provider_rejected',
      provider_error_category = p_error_category,
      provider_error_detail = pg_catalog.left(p_provider_error_detail, 300),
      outcome_at = pg_catalog.clock_timestamp(),
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_attempt_id
  RETURNING * INTO v_attempt;

  status := 'RECORDED';
  execution_attempt_id := v_attempt.id;
  execution_state := v_attempt.state;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION private.record_draft_model_provider_rejection(UUID, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.record_draft_model_provider_rejection(UUID, TEXT, TEXT, TEXT)
  TO service_role;

CREATE OR REPLACE FUNCTION public.record_draft_model_provider_rejection(
  p_attempt_id UUID, p_error_category TEXT, p_provider_error_detail TEXT,
  p_evidence_classification TEXT
)
RETURNS TABLE(status TEXT, execution_attempt_id UUID, execution_state TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY SELECT * FROM private.record_draft_model_provider_rejection(
    p_attempt_id, p_error_category, p_provider_error_detail, p_evidence_classification);
END;
$$;

REVOKE ALL ON FUNCTION public.record_draft_model_provider_rejection(UUID, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_draft_model_provider_rejection(UUID, TEXT, TEXT, TEXT)
  TO service_role;

CREATE OR REPLACE FUNCTION private.record_draft_model_submission_success(
  p_attempt_id UUID,
  p_provider_reference TEXT
)
RETURNS TABLE(status TEXT, execution_attempt_id UUID, execution_state TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  v_job_id UUID;
  v_attempt public.draft_model_execution_attempts;
BEGIN
  IF p_provider_reference IS NULL OR pg_catalog.btrim(p_provider_reference) = '' THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_PROVIDER_REFERENCE_REQUIRED' USING ERRCODE = 'P3B18';
  END IF;

  SELECT draft_generation_job_id INTO v_job_id
  FROM public.draft_model_execution_attempts WHERE id = p_attempt_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_ATTEMPT_NOT_FOUND' USING ERRCODE = 'P3B18';
  END IF;

  PERFORM 1 FROM public.draft_generation_jobs WHERE id = v_job_id FOR UPDATE;
  SELECT * INTO v_attempt FROM public.draft_model_execution_attempts
  WHERE id = p_attempt_id FOR UPDATE;

  IF v_attempt.state = 'succeeded' THEN
    IF v_attempt.provider_reference = p_provider_reference THEN
      status := 'REPLAYED';
      execution_attempt_id := v_attempt.id;
      execution_state := v_attempt.state;
      RETURN NEXT;
      RETURN;
    END IF;
    RAISE EXCEPTION 'DRAFT_EXECUTION_PROVIDER_REFERENCE_CONFLICT' USING ERRCODE = 'P3B18';
  END IF;

  IF v_attempt.state <> 'submitting' THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_SUCCESS_STATE_ERROR' USING ERRCODE = 'P3B18';
  END IF;

  UPDATE public.draft_model_execution_attempts
  SET state = 'succeeded',
      provider_reference = p_provider_reference,
      outcome_at = pg_catalog.clock_timestamp(),
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_attempt_id
  RETURNING * INTO v_attempt;

  status := 'RECORDED';
  execution_attempt_id := v_attempt.id;
  execution_state := v_attempt.state;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION private.record_draft_model_submission_success(UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.record_draft_model_submission_success(UUID, TEXT)
  TO service_role;

CREATE OR REPLACE FUNCTION public.record_draft_model_submission_success(
  p_attempt_id UUID, p_provider_reference TEXT
)
RETURNS TABLE(status TEXT, execution_attempt_id UUID, execution_state TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY SELECT * FROM private.record_draft_model_submission_success(
    p_attempt_id, p_provider_reference);
END;
$$;

REVOKE ALL ON FUNCTION public.record_draft_model_submission_success(UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_draft_model_submission_success(UUID, TEXT)
  TO service_role;

CREATE OR REPLACE FUNCTION private.complete_draft_model_execution(
  p_attempt_id UUID,
  p_provider_usage_event_id UUID
)
RETURNS TABLE(status TEXT, execution_attempt_id UUID, execution_state TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
#variable_conflict use_column
DECLARE
  v_attempt public.draft_model_execution_attempts;
  v_event RECORD;
BEGIN
  SELECT * INTO v_attempt FROM public.draft_model_execution_attempts
  WHERE id = p_attempt_id FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_ATTEMPT_NOT_FOUND' USING ERRCODE = 'P3B18';
  END IF;

  IF v_attempt.state <> 'succeeded' THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_COMPLETE_STATE_ERROR' USING ERRCODE = 'P3B18';
  END IF;

  IF v_attempt.provider_usage_event_id IS NOT NULL THEN
    IF v_attempt.provider_usage_event_id = p_provider_usage_event_id THEN
      status := 'REPLAYED';
      execution_attempt_id := v_attempt.id;
      execution_state := v_attempt.state;
      RETURN NEXT;
      RETURN;
    END IF;
    RAISE EXCEPTION 'DRAFT_EXECUTION_USAGE_EVENT_CONFLICT' USING ERRCODE = 'P3B18';
  END IF;

  SELECT * INTO v_event FROM public.provider_usage_events
  WHERE id = p_provider_usage_event_id;

  IF NOT FOUND
     OR v_event.organization_id <> v_attempt.organization_id
     OR v_event.draft_generation_job_id <> v_attempt.draft_generation_job_id
     OR v_event.request_id <> v_attempt.idempotency_key THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_USAGE_EVENT_MISMATCH' USING ERRCODE = 'P3B18';
  END IF;

  UPDATE public.draft_model_execution_attempts
  SET provider_usage_event_id = p_provider_usage_event_id,
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_attempt_id;

  status := 'COMPLETED';
  execution_attempt_id := p_attempt_id;
  execution_state := v_attempt.state;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION private.complete_draft_model_execution(UUID, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.complete_draft_model_execution(UUID, UUID)
  TO service_role;

CREATE OR REPLACE FUNCTION public.complete_draft_model_execution(
  p_attempt_id UUID, p_provider_usage_event_id UUID
)
RETURNS TABLE(status TEXT, execution_attempt_id UUID, execution_state TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY SELECT * FROM private.complete_draft_model_execution(
    p_attempt_id, p_provider_usage_event_id);
END;
$$;

REVOKE ALL ON FUNCTION public.complete_draft_model_execution(UUID, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_draft_model_execution(UUID, UUID)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 7. Submission-uncertain marking and resolution
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.mark_draft_model_submission_uncertain(
  p_msg_id BIGINT,
  p_attempt_id UUID,
  p_error_category TEXT,
  p_provider_reference TEXT DEFAULT NULL,
  p_provider_error_detail TEXT DEFAULT NULL
)
RETURNS TABLE(marked BOOLEAN, already_marked BOOLEAN)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  v_job_id UUID;
  v_job RECORD;
  v_attempt public.draft_model_execution_attempts;
  v_existing_id UUID;
  v_archive_result BOOLEAN;
  v_marker TEXT;
BEGIN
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

  SELECT id INTO v_existing_id FROM public.failed_jobs
  WHERE queue_name = 'draft_generation' AND pgmq_msg_id = p_msg_id;

  IF v_attempt.state = 'submission_uncertain' AND v_existing_id IS NOT NULL THEN
    RETURN QUERY SELECT false, true;
    RETURN;
  END IF;

  IF v_attempt.state <> 'submitting' THEN
    RAISE EXCEPTION 'DRAFT_EXECUTION_UNCERTAIN_STATE_ERROR' USING ERRCODE = 'P3B18';
  END IF;

  IF v_job.pgmq_msg_id IS NULL OR v_job.pgmq_msg_id <> p_msg_id THEN
    RAISE EXCEPTION 'DRAFT_JOB_IDENTITY_MISMATCH' USING ERRCODE = 'P3B08';
  END IF;
  IF v_job.attempts IS NULL OR v_job.attempts < 1 THEN
    RAISE EXCEPTION 'INVALID_DRAFT_ATTEMPTS' USING ERRCODE = 'P3B16';
  END IF;

  v_marker := 'submission_uncertain:' || COALESCE(p_error_category, 'UNKNOWN_FAILURE');
  IF p_provider_reference IS NOT NULL AND pg_catalog.btrim(p_provider_reference) <> '' THEN
    v_marker := v_marker || ':' || p_provider_reference;
  END IF;
  IF p_provider_error_detail IS NOT NULL
     AND pg_catalog.btrim(p_provider_error_detail) <> '' THEN
    v_marker := pg_catalog.left(
      v_marker || ' ' || pg_catalog.left(p_provider_error_detail, 300), 512);
  END IF;

  UPDATE public.draft_model_execution_attempts
  SET state = 'submission_uncertain',
      provider_error_category = p_error_category,
      provider_error_detail = pg_catalog.left(p_provider_error_detail, 300),
      provider_reference = COALESCE(provider_reference, p_provider_reference),
      uncertain_at = pg_catalog.clock_timestamp(),
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = p_attempt_id;

  UPDATE public.draft_generation_jobs
  SET status = 'submission_uncertain',
      error_code = 'DRAFT_SUBMISSION_UNCERTAIN',
      updated_at = pg_catalog.clock_timestamp()
  WHERE id = v_job_id;

  -- The legacy reservation is deliberately untouched: it is neither
  -- consumed nor released until an evidence-backed resolution.
  IF v_existing_id IS NULL THEN
    INSERT INTO public.failed_jobs (
      webhook_event_id, job_type, request_id, error_code,
      attempts, queue_name, pgmq_msg_id, provider_error_detail
    ) VALUES (
      NULL, 'DRAFT_GENERATION', 'draft-' || v_job.source_message_id::text,
      'DRAFT_SUBMISSION_UNCERTAIN', v_job.attempts,
      'draft_generation', p_msg_id, v_marker
    );
  END IF;

  v_archive_result := pgmq.archive('draft_generation', p_msg_id);
  IF v_archive_result IS NULL OR v_archive_result = false THEN
    RAISE EXCEPTION 'ARCHIVE_FAILED' USING ERRCODE = '90006';
  END IF;

  RETURN QUERY SELECT true, false;
END;
$$;

REVOKE ALL ON FUNCTION private.mark_draft_model_submission_uncertain(BIGINT, UUID, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.mark_draft_model_submission_uncertain(BIGINT, UUID, TEXT, TEXT, TEXT)
  TO service_role;

CREATE OR REPLACE FUNCTION public.mark_draft_model_submission_uncertain(
  p_msg_id BIGINT, p_attempt_id UUID, p_error_category TEXT,
  p_provider_reference TEXT DEFAULT NULL, p_provider_error_detail TEXT DEFAULT NULL
)
RETURNS TABLE(marked BOOLEAN, already_marked BOOLEAN)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY SELECT * FROM private.mark_draft_model_submission_uncertain(
    p_msg_id, p_attempt_id, p_error_category, p_provider_reference, p_provider_error_detail);
END;
$$;

REVOKE ALL ON FUNCTION public.mark_draft_model_submission_uncertain(BIGINT, UUID, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_draft_model_submission_uncertain(BIGINT, UUID, TEXT, TEXT, TEXT)
  TO service_role;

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

  IF p_resolution_outcome = 'reconciled_consumed' THEN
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

CREATE OR REPLACE FUNCTION public.resolve_draft_model_submission_uncertain(
  p_attempt_id UUID, p_resolution_outcome TEXT, p_actor TEXT,
  p_evidence_reference TEXT DEFAULT NULL, p_note TEXT DEFAULT NULL,
  p_provider_reference TEXT DEFAULT NULL
)
RETURNS TABLE(
  status TEXT, execution_attempt_id UUID, execution_state TEXT,
  successor_attempt_id UUID, successor_attempt_no INTEGER,
  successor_idempotency_key TEXT
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY SELECT * FROM private.resolve_draft_model_submission_uncertain(
    p_attempt_id, p_resolution_outcome, p_actor, p_evidence_reference,
    p_note, p_provider_reference);
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_draft_model_submission_uncertain(UUID, TEXT, TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_draft_model_submission_uncertain(UUID, TEXT, TEXT, TEXT, TEXT, TEXT)
  TO service_role;
