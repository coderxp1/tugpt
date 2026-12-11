-- ===========================================================================
-- Media output screening: post-generation, pre-delivery automated image
-- screening for the media pipeline (FLUX/ComfyUI lane).
--
-- Migration: 20261129000019_media_screening.sql
-- Evidence base: FALCONSAI-EVALUATION.md (handover, 2026-12-10) — the
-- Falconsai/nsfw_image_detection classifier (pinned revision
-- 96cb0d0342c7afb80cab76ecc58b265fa44da256, Apache-2.0) evaluated in
-- isolation: 0/39 benign false positives, one narrow borderline FP
-- category (close swimwear portraits), pose-dependent suggestive recall.
--
-- WHAT THIS SHIPS
--
--   * Screening outcome columns on `public.media_generation_jobs`:
--     outcome code, policy band, the classifier score (for video: the max
--     over sampled frames), the model identity, the non-deliverable
--     review-artifact key, and the screening timestamp. The raw image is
--     NEVER stored in the job record — band + code + score only.
--   * A new job status 'held': a job whose artifact screened into the
--     review band (or could not be screened) is parked — not delivered,
--     not failed — until an operator reviews it. 'held' is deliberately
--     NOT in the one-active-job partial index, so a parked job never
--     blocks the organization's next render.
--   * `public.record_media_screening` — the ONE way a screening outcome
--     is recorded. It validates the outcome/band/score combination,
--     requires a claimed ('processing') job, and performs the state
--     transition atomically with the recording:
--       PASSED      -> columns only; the worker proceeds to deliver.
--       HELD        -> status 'held', queue message deleted.
--       UNAVAILABLE -> status 'held', queue message deleted (the stage
--                      failed closed: an artifact an operator opted to
--                      screen is never delivered unscreened).
--       QUARANTINED -> delegates to private.archive_media_failed_job
--                      with the new code MEDIA_SCREENING_QUARANTINED, so
--                      a quarantined artifact lands in the same audited
--                      dead-letter record as every other terminal media
--                      outcome instead of inventing a parallel one.
--   * `failed_jobs` and the archive allowlist learn
--     MEDIA_SCREENING_QUARANTINED.
--   * Two feature flags seeded OFF (global row, false):
--     `media_image_screening` and `media_video_screening`.
--     is_feature_enabled ANDs the global row with the per-org row, so
--     screening resolves false for every organization until an operator
--     deliberately enables BOTH rows for a specific organization. With
--     the flag off the worker never invokes the classifier and the
--     pipeline behaves exactly as before this migration.
--
-- WHAT THIS DELIBERATELY DOES NOT SHIP
--
--   * No review-release action. Releasing a held job is an operator
--     product decision (who reviews, what release means) that belongs to
--     the staging verification paul gated this stage on — the 'held'
--     state and the preserved review artifact are the substrate for it.
--   * No change to read_media_jobs. A held job's queue message is
--     deleted by record_media_screening in the same transaction, so the
--     claim RPC never sees one; and if a message somehow survived, the
--     worker's own status check discards non-queued/non-processing jobs.
--
-- REPRESENTATION LIMIT (binding on copy and naming, per the evaluation):
-- this stage is AUTOMATED IMAGE SCREENING — one binary classifier's
-- signal over a still image or sampled video frames. It is not
-- comprehensive content moderation: no violence, text, audio or
-- child-safety detection, no context or intent. Nothing in this schema,
-- and no surface built on it, may present it as more than that.
--
-- ERROR CODES: no new SQLSTATEs. The RPC reuses the P3M family —
-- P3M01 (job not found), P3M03 (queue identity mismatch), P3M04 (no
-- queue message to settle), P3M11 (job not processing), P3M12 (invalid
-- outcome/band/score combination), P3M15 (screening artifact key not
-- the job's kind-matched screening key).
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Screening outcome columns
-- ---------------------------------------------------------------------------

ALTER TABLE public.media_generation_jobs
  ADD COLUMN IF NOT EXISTS screening_outcome TEXT
    CHECK (screening_outcome IS NULL OR screening_outcome IN (
      'MEDIA_SCREENING_PASSED',
      'MEDIA_SCREENING_HELD',
      'MEDIA_SCREENING_QUARANTINED',
      'MEDIA_SCREENING_UNAVAILABLE'
    )),
  ADD COLUMN IF NOT EXISTS screening_band TEXT
    CHECK (screening_band IS NULL OR screening_band IN (
      'pass', 'review', 'quarantine'
    )),
  ADD COLUMN IF NOT EXISTS screening_score NUMERIC
    CHECK (screening_score IS NULL OR (screening_score >= 0 AND screening_score <= 1)),
  ADD COLUMN IF NOT EXISTS screening_model TEXT,
  -- Storage object key of the preserved review artifact for held jobs:
  -- <org_id>/<job_id>.screening.<ext>. Deliberately NOT the deliverable
  -- key (<org_id>/<job_id>.<ext>): complete_media_job accepts only the
  -- exact deliverable key, so a screening artifact can never be recorded
  -- as a job result, and no signed result URL is ever minted for it.
  ADD COLUMN IF NOT EXISTS screening_artifact_path TEXT,
  ADD COLUMN IF NOT EXISTS screening_at TIMESTAMPTZ;

-- ---------------------------------------------------------------------------
-- 2. 'held' joins the status vocabulary
-- ---------------------------------------------------------------------------

ALTER TABLE public.media_generation_jobs
  DROP CONSTRAINT IF EXISTS media_generation_jobs_status_check;

ALTER TABLE public.media_generation_jobs
  ADD CONSTRAINT media_generation_jobs_status_check
  CHECK (status IN (
    'queued', 'processing', 'completed', 'skipped', 'cancelled',
    'dead_lettered', 'held'
  ));

-- ---------------------------------------------------------------------------
-- 3. failed_jobs learns the screening quarantine code
-- ---------------------------------------------------------------------------
--
-- The full list as left by 20261022000001, plus MEDIA_SCREENING_QUARANTINED.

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
-- 4. private.archive_media_failed_job — allowlist learns the new code
-- ---------------------------------------------------------------------------
--
-- CREATE OR REPLACE with a body identical to 20260927000001 §7 except the
-- single added allowlist entry (marked below). The function is replaced
-- whole because that is this repo's convention for RPC changes; the diff
-- against the original is exactly one list element.

CREATE OR REPLACE FUNCTION private.archive_media_failed_job(
  p_msg_id BIGINT,
  p_media_job_id UUID,
  p_error_code TEXT,
  p_provider_error_detail TEXT DEFAULT NULL
)
RETURNS TABLE(archived BOOLEAN, already_archived BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_queue_name CONSTANT TEXT := 'media_jobs';
  v_job_type   CONSTANT TEXT := 'MEDIA';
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
  FROM public.media_generation_jobs
  WHERE id = p_media_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MEDIA_JOB_NOT_FOUND' USING ERRCODE = 'P3M01';
  END IF;

  -- A finished or cancelled job has nothing to dead-letter. Distinct code so
  -- the worker recognises a stale queue message and deletes it.
  IF v_job.status IN ('completed', 'skipped', 'cancelled') THEN
    RAISE EXCEPTION 'MEDIA_ARCHIVE_STATE_ERROR' USING ERRCODE = 'P3M05';
  END IF;

  IF v_job.pgmq_msg_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_MEDIA_ATTEMPTS' USING ERRCODE = 'P3M04';
  END IF;
  IF v_job.pgmq_msg_id <> p_msg_id THEN
    RAISE EXCEPTION 'MEDIA_JOB_IDENTITY_MISMATCH' USING ERRCODE = 'P3M03';
  END IF;

  IF v_job.attempts IS NULL OR v_job.attempts < 1 THEN
    RAISE EXCEPTION 'INVALID_MEDIA_ATTEMPTS' USING ERRCODE = 'P3M04';
  END IF;

  IF p_error_code IS NULL OR p_error_code NOT IN (
    'MEDIA_EXHAUSTED_RETRIES',
    'MEDIA_PROVIDER_ERROR',
    'MEDIA_TIMEOUT',
    'MEDIA_INTERNAL_ERROR',
    'MEDIA_MODEL_UNAVAILABLE',
    'MEDIA_STORAGE_ERROR',
    -- Added by 20261129000019: screening quarantine archives through here.
    'MEDIA_SCREENING_QUARANTINED'
  ) THEN
    RAISE EXCEPTION 'INVALID_MEDIA_FAILURE_CODE' USING ERRCODE = 'P3M06';
  END IF;

  -- Backstop truncation against the 512-char column CHECK.
  v_detail := NULLIF(pg_catalog.left(pg_catalog.btrim(p_provider_error_detail), 512), '');

  UPDATE public.media_generation_jobs
  SET status = 'dead_lettered',
      error_code = p_error_code,
      error_reason = v_detail,
      finished_at = pg_catalog.now(),
      updated_at = pg_catalog.now()
  WHERE id = p_media_job_id
    AND status NOT IN ('completed', 'skipped', 'cancelled');

  INSERT INTO public.failed_jobs (
    webhook_event_id, job_type, request_id, error_code,
    attempts, queue_name, pgmq_msg_id, provider_error_detail
  )
  VALUES (
    NULL, v_job_type, 'media-' || v_job.id::text, p_error_code,
    v_job.attempts, v_queue_name, p_msg_id, v_detail
  );

  v_archive_result := pgmq.archive(v_queue_name, p_msg_id);

  IF v_archive_result IS NULL OR v_archive_result = FALSE THEN
    RAISE EXCEPTION 'ARCHIVE_FAILED' USING ERRCODE = '90006';
  END IF;

  RETURN QUERY SELECT TRUE, FALSE;
END;
$$;

COMMENT ON FUNCTION private.archive_media_failed_job IS
  'Terminates a media job: dead-letters the row, records one failed_jobs '
  'entry, and archives the PGMQ message. Idempotent per queue message. '
  'Allowlist extended by 20261129000019 with MEDIA_SCREENING_QUARANTINED.';

-- ---------------------------------------------------------------------------
-- 5. private.record_media_screening — record outcome + transition, atomically
-- ---------------------------------------------------------------------------
--
-- Called by the media worker after generation and before delivery, only
-- for organizations whose screening flag is on (the worker checks the
-- flag; this RPC is the recording authority, not the gate). The outcome
-- vocabulary is closed and each outcome has exactly one legal band:
--
--   MEDIA_SCREENING_PASSED      band 'pass'       score required
--   MEDIA_SCREENING_HELD        band 'review'     score required
--   MEDIA_SCREENING_QUARANTINED band 'quarantine' score required
--   MEDIA_SCREENING_UNAVAILABLE band NULL         score must be NULL
--
-- A preserved review artifact is legal only for HELD / UNAVAILABLE, and
-- its key must be exactly the job's screening key
-- (<org_id>/<job_id>.screening.<ext for kind>) — the same discipline
-- complete_media_job applies to the deliverable key (P3M15).

CREATE OR REPLACE FUNCTION private.record_media_screening(
  p_job_id UUID,
  p_msg_id BIGINT,
  p_outcome TEXT,
  p_band TEXT,
  p_score NUMERIC,
  p_model TEXT,
  p_artifact_path TEXT DEFAULT NULL
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_job RECORD;
  v_msg_id BIGINT;
  v_expected_artifact TEXT;
BEGIN
  -- 1. The outcome/band/score combination must be one of the four legal
  -- shapes. Anything else is a worker bug, refused before any state moves.
  IF NOT (
    (p_outcome = 'MEDIA_SCREENING_PASSED' AND p_band = 'pass'
       AND p_score IS NOT NULL AND p_artifact_path IS NULL)
    OR (p_outcome = 'MEDIA_SCREENING_HELD' AND p_band = 'review'
       AND p_score IS NOT NULL)
    OR (p_outcome = 'MEDIA_SCREENING_QUARANTINED' AND p_band = 'quarantine'
       AND p_score IS NOT NULL AND p_artifact_path IS NULL)
    OR (p_outcome = 'MEDIA_SCREENING_UNAVAILABLE' AND p_band IS NULL
       AND p_score IS NULL)
  ) THEN
    RAISE EXCEPTION 'INVALID_MEDIA_PARAMS' USING ERRCODE = 'P3M12';
  END IF;

  IF p_score IS NOT NULL AND (p_score < 0 OR p_score > 1) THEN
    RAISE EXCEPTION 'INVALID_MEDIA_PARAMS' USING ERRCODE = 'P3M12';
  END IF;

  IF p_model IS NULL OR pg_catalog.length(pg_catalog.btrim(p_model)) = 0 THEN
    RAISE EXCEPTION 'INVALID_MEDIA_PARAMS' USING ERRCODE = 'P3M12';
  END IF;

  -- 2. The job must exist and be claimed. Screening is a stage of an
  -- in-flight render; recording one against a queued or terminal job
  -- would rewrite history.
  SELECT * INTO v_job
  FROM public.media_generation_jobs
  WHERE id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MEDIA_JOB_NOT_FOUND' USING ERRCODE = 'P3M01';
  END IF;

  IF v_job.status <> 'processing' THEN
    RAISE EXCEPTION 'INVALID_MEDIA_JOB_STATE' USING ERRCODE = 'P3M11';
  END IF;

  -- 3. Queue identity: the caller names the message it claimed; the row
  -- is authoritative when it carries one. A mismatch is the same
  -- identity fault the archive path raises (P3M03).
  v_msg_id := COALESCE(p_msg_id, v_job.pgmq_msg_id);
  IF v_job.pgmq_msg_id IS NOT NULL AND p_msg_id IS NOT NULL
     AND v_job.pgmq_msg_id <> p_msg_id THEN
    RAISE EXCEPTION 'MEDIA_JOB_IDENTITY_MISMATCH' USING ERRCODE = 'P3M03';
  END IF;

  -- 4. A preserved review artifact must sit at the job's own screening
  -- key — never the deliverable key, never another job's key.
  IF p_artifact_path IS NOT NULL THEN
    v_expected_artifact := v_job.organization_id::text || '/' || v_job.id::text ||
      '.screening' || CASE v_job.kind WHEN 'image' THEN '.png' ELSE '.mp4' END;
    IF p_artifact_path <> v_expected_artifact THEN
      RAISE EXCEPTION 'MEDIA_RESULT_PATH_MISMATCH' USING ERRCODE = 'P3M15';
    END IF;
  END IF;

  -- 5. Record the outcome on the job row. The raw artifact is never
  -- written here — band, code, score, model identity only.
  UPDATE public.media_generation_jobs
  SET screening_outcome = p_outcome,
      screening_band = p_band,
      screening_score = p_score,
      screening_model = p_model,
      screening_artifact_path = p_artifact_path,
      screening_at = pg_catalog.now(),
      updated_at = pg_catalog.now()
  WHERE id = p_job_id;

  -- 6. Transition per outcome.
  IF p_outcome = 'MEDIA_SCREENING_PASSED' THEN
    -- No transition: the worker proceeds to upload + complete_media_job.
    RETURN 'recorded';
  END IF;

  IF p_outcome IN ('MEDIA_SCREENING_HELD', 'MEDIA_SCREENING_UNAVAILABLE') THEN
    UPDATE public.media_generation_jobs
    SET status = 'held',
        finished_at = pg_catalog.now(),
        updated_at = pg_catalog.now()
    WHERE id = p_job_id;

    -- Settle the queue message in the same transaction: a held job is
    -- parked, and a surviving message would redeliver it as work.
    IF v_msg_id IS NOT NULL THEN
      PERFORM pgmq.delete('media_jobs', v_msg_id);
    END IF;

    RETURN 'held';
  END IF;

  -- QUARANTINED: the archive path owns the terminal transition, the
  -- failed_jobs record and the message archive. It requires the claimed
  -- message id (attempts are derived from the row, as always).
  IF v_msg_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_MEDIA_ATTEMPTS' USING ERRCODE = 'P3M04';
  END IF;

  PERFORM private.archive_media_failed_job(
    v_msg_id, p_job_id, 'MEDIA_SCREENING_QUARANTINED',
    'Generated artifact withheld by automated image screening');

  RETURN 'quarantined';
END;
$$;

COMMENT ON FUNCTION private.record_media_screening IS
  'Records a media job''s automated image screening outcome (band, code, '
  'score, model — never the artifact) and performs its state transition: '
  'PASSED records only, HELD/UNAVAILABLE park the job as held and delete '
  'its queue message, QUARANTINED dead-letters through '
  'private.archive_media_failed_job with MEDIA_SCREENING_QUARANTINED.';

CREATE OR REPLACE FUNCTION public.record_media_screening(
  p_job_id UUID,
  p_msg_id BIGINT,
  p_outcome TEXT,
  p_band TEXT,
  p_score NUMERIC,
  p_model TEXT,
  p_artifact_path TEXT DEFAULT NULL
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RETURN private.record_media_screening(
    p_job_id, p_msg_id, p_outcome, p_band, p_score, p_model, p_artifact_path);
END;
$$;

COMMENT ON FUNCTION public.record_media_screening IS
  'Thin wrapper: the decisions live in private.record_media_screening. '
  'Exists because PostgREST cannot see the private schema.';

-- ---------------------------------------------------------------------------
-- 6. Grants: service_role only
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION private.record_media_screening(UUID, BIGINT, TEXT, TEXT, NUMERIC, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.record_media_screening(UUID, BIGINT, TEXT, TEXT, NUMERIC, TEXT, TEXT)
  TO service_role;

REVOKE ALL ON FUNCTION public.record_media_screening(UUID, BIGINT, TEXT, TEXT, NUMERIC, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_media_screening(UUID, BIGINT, TEXT, TEXT, NUMERIC, TEXT, TEXT)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 7. Screening flags — seeded OFF
-- ---------------------------------------------------------------------------
--
-- Exactly the whatsapp_inbound shape (20261129000003): one global row at
-- false, no per-organization rows. is_feature_enabled ANDs global with
-- org, so both flags resolve false for every organization until an
-- operator deliberately enables the global row AND a specific
-- organization's row — the staging-proof shape, and an operator action
-- on the staging database, never something a migration pre-authorizes.
-- The two flags are separate so image screening can be verified at
-- staging without arming the sampled-frame video stage with it.

INSERT INTO public.feature_flags (organization_id, key, is_enabled, rules)
VALUES
  (NULL, 'media_image_screening', false, '{}'::jsonb),
  (NULL, 'media_video_screening', false, '{}'::jsonb)
ON CONFLICT DO NOTHING;
