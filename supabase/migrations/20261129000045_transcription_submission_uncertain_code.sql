-- ===========================================================================
-- failed_jobs and the transcription archive RPC learn one new code:
-- TRANSCRIPTION_SUBMISSION_UNCERTAIN.
--
-- Migration: 20261129000045_transcription_submission_uncertain_code.sql
-- Coordinator-assigned identifier 20261129000045 (spec: AGENT4-F4-EXECUTION-
-- PATHS.md, migration request M1). Append-only; no earlier migration is
-- modified.
--
-- ---------------------------------------------------------------------------
-- WHY THIS CODE EXISTS
-- ---------------------------------------------------------------------------
--
-- F4 (Agent 8, AGENT8-ENTITLEMENT-ACCEPTANCE.md scenario 5): a billable
-- submission whose outcome is ambiguous -- the provider may have accepted
-- and billed the job, but no provider reference exists to prove or resume
-- it -- must never be auto-resubmitted as a fresh submission. The
-- transcription worker now terminates such a job on the first attempt for
-- manual reconciliation. Until this migration, it archived that termination
-- under TRANSCRIPTION_PROVIDER_ERROR (a code the archive RPC already
-- accepts) with the dead-letter marker `submission_uncertain:<category>` in
-- the provider detail, because emitting a code the RPC rejects is the
-- 2026-08-19 incident: every terminal failure becomes phantom retries and
-- the provider's real complaint is recorded nowhere.
--
-- This migration makes the dedicated code emittable. The worker switches
-- its archive code from TRANSCRIPTION_PROVIDER_ERROR + marker to this code
-- in the app-layer change that follows; the marker stays in the provider
-- detail either way, because it carries the ambiguity category.
--
-- ---------------------------------------------------------------------------
-- THE PATTERN, FOLLOWED EXACTLY
-- ---------------------------------------------------------------------------
--
-- This is the third time the failed_jobs vocabulary has grown by one code
-- for one job family, and it follows the two precedents mechanically:
--
--   * 20260905000001 added the transcription vocabulary: the full
--     failed_jobs CHECK list restated with the new codes inside it, and the
--     archive RPC's own allowlist carrying the same set, because the RPC
--     allowlist is the narrower of the two and the one that actually failed
--     in 2026-08-19.
--   * 20261129000019 §3/§4 did the same for MEDIA_SCREENING_QUARANTINED:
--     CHECK restated whole ("the full list as left by <previous>, plus
--     <new code>"), and the archive function replaced whole with a body
--     identical except the single added allowlist entry.
--
-- So below: §1 restates the CHECK exactly as 20261129000019 left it, plus
-- TRANSCRIPTION_SUBMISSION_UNCERTAIN in the transcription group; §2
-- replaces private.archive_transcription_failed_job with a body identical
-- to 20260905000001's except the single added allowlist entry (marked
-- inline). The worker/database drift test
-- (apps/worker/tests/transcription-rpc-error-codes.test.ts) grows a
-- matching block that compares THIS migration's two lists against the
-- worker vocabulary plus this one code.
--
-- The optional transcription_jobs.status value from the spec is NOT taken:
-- these jobs end 'dead_lettered' with this error_code, which is already
-- queryable, and a status-vocabulary change is a separate decision.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. failed_jobs learns the submission-uncertain code
-- ---------------------------------------------------------------------------
--
-- The full list as left by 20261129000019, plus
-- TRANSCRIPTION_SUBMISSION_UNCERTAIN.

ALTER TABLE public.failed_jobs
  DROP CONSTRAINT IF EXISTS failed_jobs_error_code_check;

ALTER TABLE public.failed_jobs
  ADD CONSTRAINT failed_jobs_error_code_check CHECK (
    error_code IN (
      -- Phase 3A error codes
      'INVALID_QUEUE_PAYLOAD', 'RECEIPT_NOT_FOUND', 'STAGING_NOT_FOUND',
      'INVALID_STAGING', 'UNSUPPORTED_MESSAGE_KIND', 'DB_TRANSIENT',
      -- Phase 3B draft error codes (provider/config)
      'DRAFT_PROVIDER_AUTH_ERROR', 'DRAFT_PROVIDER_CONFIG_ERROR',
      'DRAFT_MALFORMED_RESPONSE', 'DRAFT_EXHAUSTED_RETRIES',
      'DRAFT_INVALID_REQUEST', 'DRAFT_PROVIDER_EMPTY_OUTPUT',
      'DRAFT_PROVIDER_OUTPUT_TOO_LONG', 'DRAFT_INVALID_CONFIG',
      -- Phase 3B draft error codes (archive allowlist)
      'DRAFT_PROVIDER_ERROR', 'DRAFT_GENERATION_TIMEOUT',
      'DRAFT_QUOTA_EXCEEDED', 'DRAFT_INTERNAL_ERROR',
      -- Transcription error codes (20260905000001)
      'TRANSCRIPTION_EXHAUSTED_RETRIES', 'TRANSCRIPTION_MEDIA_TOO_LARGE',
      'TRANSCRIPTION_MEDIA_UNAVAILABLE', 'TRANSCRIPTION_MEDIA_AUTH_ERROR',
      'TRANSCRIPTION_PROVIDER_AUTH_ERROR', 'TRANSCRIPTION_PROVIDER_CONFIG_ERROR',
      'TRANSCRIPTION_PROVIDER_ERROR', 'TRANSCRIPTION_MALFORMED_RESPONSE',
      'TRANSCRIPTION_TIMEOUT', 'TRANSCRIPTION_INTERNAL_ERROR',
      -- Transcription submission-uncertain code (20261129000045): the
      -- submission's outcome is ambiguous and the job is parked for manual
      -- reconciliation. Distinct from TRANSCRIPTION_PROVIDER_ERROR because
      -- the operator action differs: do not just read the provider's
      -- complaint -- establish whether the provider billed a submission
      -- whose reference was never recorded, and reconcile that charge.
      'TRANSCRIPTION_SUBMISSION_UNCERTAIN',
      -- Media error codes (20260927000001)
      'MEDIA_EXHAUSTED_RETRIES', 'MEDIA_PROVIDER_ERROR', 'MEDIA_TIMEOUT',
      'MEDIA_INTERNAL_ERROR', 'MEDIA_MODEL_UNAVAILABLE', 'MEDIA_STORAGE_ERROR',
      -- Outbound delivery error codes (20261022000001)
      'OUTBOUND_SEND_EXHAUSTED', 'OUTBOUND_PROVIDER_REJECTED',
      -- Media screening (20261129000019): the artifact was generated and
      -- then withheld by automated image screening. A policy outcome,
      -- distinguishable from every generation failure above.
      'MEDIA_SCREENING_QUARANTINED'
    )
  );

-- ---------------------------------------------------------------------------
-- 2. private.archive_transcription_failed_job -- allowlist learns the code
-- ---------------------------------------------------------------------------
--
-- CREATE OR REPLACE with a body identical to 20260905000001 except the
-- single added allowlist entry (marked below). The function is replaced
-- whole because that is this repo's convention for RPC changes; the diff
-- against the original is exactly one list element. Grants are preserved
-- by CREATE OR REPLACE and are not restated, as in 20261129000019 §4.

CREATE OR REPLACE FUNCTION private.archive_transcription_failed_job(
  p_msg_id BIGINT,
  p_transcription_job_id UUID,
  p_error_code TEXT,
  p_provider_error_detail TEXT DEFAULT NULL
)
RETURNS TABLE(archived BOOLEAN, already_archived BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_queue_name CONSTANT TEXT := 'transcription';
  v_job_type   CONSTANT TEXT := 'TRANSCRIPTION';
  v_existing_id UUID;
  v_job RECORD;
  v_detail TEXT;
  v_archive_result BOOLEAN;
BEGIN
  SELECT id INTO v_existing_id
  FROM public.failed_jobs
  WHERE queue_name = v_queue_name AND pgmq_msg_id = p_msg_id;

  IF v_existing_id IS NOT NULL THEN
    RETURN QUERY SELECT FALSE, TRUE;
    RETURN;
  END IF;

  SELECT * INTO v_job
  FROM public.transcription_jobs
  WHERE id = p_transcription_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'TRANSCRIPTION_JOB_NOT_FOUND' USING ERRCODE = 'P3I01';
  END IF;

  -- A finished job has nothing to dead-letter. Distinct code from P3I02 so the
  -- worker can recognise a stale queue message and delete it.
  IF v_job.status IN ('completed', 'skipped') THEN
    RAISE EXCEPTION 'TRANSCRIPTION_ARCHIVE_STATE_ERROR' USING ERRCODE = 'P3I05';
  END IF;

  IF v_job.pgmq_msg_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_TRANSCRIPTION_ATTEMPTS' USING ERRCODE = 'P3I04';
  END IF;
  IF v_job.pgmq_msg_id <> p_msg_id THEN
    RAISE EXCEPTION 'TRANSCRIPTION_JOB_IDENTITY_MISMATCH' USING ERRCODE = 'P3I03';
  END IF;

  IF v_job.attempts IS NULL OR v_job.attempts < 1 THEN
    RAISE EXCEPTION 'INVALID_TRANSCRIPTION_ATTEMPTS' USING ERRCODE = 'P3I04';
  END IF;

  -- Must stay a superset of TranscriptionErrorCode in
  -- apps/worker/src/transcription-rpc-error-codes.ts. The draft path learned
  -- this the expensive way on 2026-08-19: a worker producing codes the RPC
  -- rejected turned every terminal failure into three phantom retries.
  IF p_error_code IS NULL OR p_error_code NOT IN (
    'TRANSCRIPTION_EXHAUSTED_RETRIES',
    'TRANSCRIPTION_MEDIA_TOO_LARGE',
    'TRANSCRIPTION_MEDIA_UNAVAILABLE',
    'TRANSCRIPTION_MEDIA_AUTH_ERROR',
    'TRANSCRIPTION_PROVIDER_AUTH_ERROR',
    'TRANSCRIPTION_PROVIDER_CONFIG_ERROR',
    'TRANSCRIPTION_PROVIDER_ERROR',
    'TRANSCRIPTION_MALFORMED_RESPONSE',
    'TRANSCRIPTION_TIMEOUT',
    'TRANSCRIPTION_INTERNAL_ERROR',
    -- Added by 20261129000045: the F4 submission-uncertain termination.
    'TRANSCRIPTION_SUBMISSION_UNCERTAIN'
  ) THEN
    RAISE EXCEPTION 'INVALID_TRANSCRIPTION_FAILURE_CODE' USING ERRCODE = 'P3I06';
  END IF;

  -- Backstop truncation. The adapter sanitizes and caps at 300 chars; this
  -- guarantees the 512-char CHECK cannot be violated if that cap ever drifts.
  v_detail := NULLIF(pg_catalog.left(pg_catalog.btrim(p_provider_error_detail), 512), '');

  UPDATE public.transcription_jobs
  SET status = 'dead_lettered',
      error_code = p_error_code,
      updated_at = pg_catalog.now()
  WHERE id = p_transcription_job_id
    AND status NOT IN ('completed', 'skipped');

  INSERT INTO public.failed_jobs (
    webhook_event_id, job_type, request_id, error_code,
    attempts, queue_name, pgmq_msg_id, provider_error_detail
  )
  VALUES (
    NULL, v_job_type, 'transcribe-' || v_job.source_message_id::text, p_error_code,
    v_job.attempts, v_queue_name, p_msg_id, v_detail
  );

  v_archive_result := pgmq.archive(v_queue_name, p_msg_id);

  IF v_archive_result IS NULL OR v_archive_result = FALSE THEN
    RAISE EXCEPTION 'ARCHIVE_FAILED' USING ERRCODE = '90006';
  END IF;

  RETURN QUERY SELECT TRUE, FALSE;
END;
$$;

COMMENT ON FUNCTION private.archive_transcription_failed_job IS
  'Terminates a transcription job: dead-letters the row, records one '
  'failed_jobs entry, and archives the PGMQ message. Idempotent per queue '
  'message. Attempts are derived from the job row, never supplied.';
