-- ===========================================================================
-- Migration: 20261129000048_draft_model_execution_recovery_linkage.sql
-- Coordinator-assigned identifier 20261129000048.
-- Spec: AGENT4-G1-REMEDIATION.md section 10.3.
--
-- G1 findings A1 and the A2 remainder: two state gates inside migration
-- 047's private functions made two recovery paths impossible, and both
-- gates live in database functions, so no app-layer change could close
-- them.
--
--   A1: private.complete_draft_model_execution accepted only the
--       'succeeded' state. After resolve_draft_model_submission_uncertain
--       moved an attempt to 'reconciled_consumed', no implemented path
--       could link its provider usage event: completion before the
--       resolution is rejected (the attempt is 'submission_uncertain')
--       and the resolve RPC accepts no event. Part 1 widens the gate to
--       ('succeeded', 'reconciled_consumed'), the exact pair the table
--       constraint draft_model_attempts_usage_state_pairing already
--       permits a usage link in.
--
--   A2 remainder: private.mark_draft_model_submission_uncertain accepted
--       only 'submitting'. A 'succeeded' attempt with no usage event
--       anywhere (the process died after store_draft, or after success
--       was recorded and before any usage recording) could not enter
--       the uncertainty/resolution flow; the app layer could only leave
--       it visibly unsettled. Part 2 additionally accepts a 'succeeded'
--       attempt when it has no linked event AND no usage event is
--       discoverable under (organization, attempt idempotency key),
--       checked inside the function under the existing row locks. A
--       'succeeded' attempt with a linked or discoverable event still
--       raises the state error: the app layer links discoverable events
--       itself, and marking such an attempt uncertain would orphan a
--       recorded charge.
--
-- Both functions are recreated identical to their 047 definitions
-- except for the gates above. The public wrappers delegate to the
-- private functions and are unchanged. Append-only: no existing
-- migration is changed, no prices are seeded, no provider usage is
-- invented, and entitlement enforcement remains disabled.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. A1: a reconciled-consumed attempt can link its usage event
-- ---------------------------------------------------------------------------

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

  -- Migration 048 (A1): 'reconciled_consumed' is accepted alongside
  -- 'succeeded'. An attempt reaches 'reconciled_consumed' only through
  -- the evidence-backed resolution of a submission_uncertain attempt;
  -- its actual charge is recorded afterwards through
  -- record_provider_usage under the attempt's idempotency key, and this
  -- RPC is the exactly-once link for it. Every other state, including
  -- 'submission_uncertain' and 'reconciled_released', is still refused.
  IF v_attempt.state NOT IN ('succeeded', 'reconciled_consumed') THEN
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

-- ---------------------------------------------------------------------------
-- 2. A2 remainder: a succeeded attempt with no recorded charge can enter
--    the uncertainty flow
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

  -- Migration 048 (A2 remainder): a 'succeeded' attempt is accepted
  -- only when its provider charge is genuinely unrecorded: no event is
  -- linked and no event is discoverable under the attempt's durable
  -- identity (organization, idempotency key), checked here under the
  -- row locks above so the decision cannot race a concurrent recorder.
  -- A linked or discoverable event is a recorded charge; it still
  -- raises the state error, because the app layer links discoverable
  -- events itself and marking such an attempt uncertain would orphan
  -- that charge.
  IF v_attempt.state = 'succeeded' THEN
    IF v_attempt.provider_usage_event_id IS NOT NULL THEN
      RAISE EXCEPTION 'DRAFT_EXECUTION_UNCERTAIN_STATE_ERROR' USING ERRCODE = 'P3B18';
    END IF;
    PERFORM 1 FROM public.provider_usage_events
    WHERE organization_id = v_attempt.organization_id
      AND request_id = v_attempt.idempotency_key;
    IF FOUND THEN
      RAISE EXCEPTION 'DRAFT_EXECUTION_UNCERTAIN_STATE_ERROR' USING ERRCODE = 'P3B18';
    END IF;
  ELSIF v_attempt.state <> 'submitting' THEN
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
