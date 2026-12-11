-- 20261129000015_media_progress_and_result_metadata.sql
--
-- Platform video jobs gain two records the customer surface needs
-- (paul 2026-12-10 §3, HeyGen MCP adaptation follow-through):
--
--   1. GENERATION PROGRESS. Orba's proven video line records a progress
--      percentage on the job as the provider reports it. TuGPT's
--      media_generation_jobs had no column for it, so the Workspace card
--      could only show a spinner state. progress_percent stays NULL
--      unless the provider actually reported a figure — a NULL percent
--      is the honest state, and nothing in this migration (or the
--      executor) ever fabricates one. progress_stage carries the
--      stage-level fallback ('generating', 'delivering') for providers
--      whose status payload has no progress field.
--
--   2. INGEST RESULT METADATA. The worker now verifies the delivered
--      MP4 with ffprobe before completing a job (container, streams,
--      duration) and records what the probe measured — duration,
--      dimensions, codecs, audio presence — on the job row, so the
--      artifact's properties are a database fact, not a claim.
--
-- Both write paths are narrow SECURITY DEFINER RPCs in the established
-- media vocabulary (P3M01 not found / P3M11 wrong state / P3M12 invalid
-- params), granted to service_role only, exactly like the rest of the
-- media worker surface (20260927000001). Progress writes are monotonic:
-- a provider poll that reports a LOWER percentage than the one already
-- recorded never moves the customer's number backwards.

-- ---------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------

ALTER TABLE public.media_generation_jobs
  ADD COLUMN IF NOT EXISTS progress_percent SMALLINT
    CHECK (progress_percent IS NULL OR progress_percent BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS progress_stage TEXT
    CHECK (progress_stage IS NULL OR pg_catalog.char_length(progress_stage) BETWEEN 1 AND 64),
  ADD COLUMN IF NOT EXISTS result_metadata JSONB
    CHECK (result_metadata IS NULL OR pg_catalog.jsonb_typeof(result_metadata) = 'object');

COMMENT ON COLUMN public.media_generation_jobs.progress_percent IS
  'Provider-reported generation progress, 0-100. NULL unless the provider reported a figure; never estimated.';
COMMENT ON COLUMN public.media_generation_jobs.progress_stage IS
  'Stage-level progress label (generating, delivering) for providers with no progress figure.';
COMMENT ON COLUMN public.media_generation_jobs.result_metadata IS
  'ffprobe-measured properties of the delivered artifact (duration, dimensions, codecs, audio), recorded at ingest verification.';

-- ---------------------------------------------------------------------------
-- 2. public.record_media_progress — worker progress writes
-- ---------------------------------------------------------------------------
--
-- Only a claimed job ('processing') accepts progress: a queued job has
-- nothing to report and a terminal job's record is final. The percent
-- is monotonic (GREATEST against the recorded value) so a stale or
-- out-of-order poll cannot regress the customer's display; a NULL
-- percent leaves the recorded figure untouched and updates only the
-- stage. A NULL stage likewise leaves the recorded stage untouched.

CREATE OR REPLACE FUNCTION public.record_media_progress(
  p_job_id UUID,
  p_progress_percent SMALLINT DEFAULT NULL,
  p_progress_stage TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_job RECORD;
  v_stage TEXT;
BEGIN
  IF p_progress_percent IS NOT NULL
     AND (p_progress_percent < 0 OR p_progress_percent > 100) THEN
    RAISE EXCEPTION 'INVALID_MEDIA_PARAMS' USING ERRCODE = 'P3M12';
  END IF;

  v_stage := pg_catalog.btrim(p_progress_stage);
  IF v_stage IS NOT NULL AND pg_catalog.char_length(v_stage) = 0 THEN
    v_stage := NULL;
  END IF;
  IF v_stage IS NOT NULL AND pg_catalog.char_length(v_stage) > 64 THEN
    RAISE EXCEPTION 'INVALID_MEDIA_PARAMS' USING ERRCODE = 'P3M12';
  END IF;

  IF p_progress_percent IS NULL AND v_stage IS NULL THEN
    RAISE EXCEPTION 'INVALID_MEDIA_PARAMS' USING ERRCODE = 'P3M12';
  END IF;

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

  UPDATE public.media_generation_jobs
  SET progress_percent = CASE
        WHEN p_progress_percent IS NULL THEN progress_percent
        ELSE pg_catalog.greatest(
          pg_catalog.coalesce(progress_percent, 0), p_progress_percent)
      END,
      progress_stage = pg_catalog.coalesce(v_stage, progress_stage),
      updated_at = pg_catalog.now()
  WHERE id = p_job_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. public.record_media_result_metadata — ingest verification record
-- ---------------------------------------------------------------------------
--
-- Called by the worker AFTER ffprobe verification passes and BEFORE
-- complete_media_job: the job must still be 'processing', so metadata
-- can never be attached to a job whose terminal record is already
-- written. The metadata must be a JSON object (the worker's probe
-- projection); anything else is a worker bug and is refused, not stored.

CREATE OR REPLACE FUNCTION public.record_media_result_metadata(
  p_job_id UUID,
  p_metadata JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_job RECORD;
BEGIN
  IF p_metadata IS NULL OR pg_catalog.jsonb_typeof(p_metadata) <> 'object' THEN
    RAISE EXCEPTION 'INVALID_MEDIA_PARAMS' USING ERRCODE = 'P3M12';
  END IF;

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

  UPDATE public.media_generation_jobs
  SET result_metadata = p_metadata,
      updated_at = pg_catalog.now()
  WHERE id = p_job_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Grants: service_role only, like every media worker RPC
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION public.record_media_progress(UUID, SMALLINT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_media_progress(UUID, SMALLINT, TEXT)
  TO service_role;

REVOKE ALL ON FUNCTION public.record_media_result_metadata(UUID, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_media_result_metadata(UUID, JSONB)
  TO service_role;
