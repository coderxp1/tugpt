-- 20261129000023: D-MEDIA-2 — correct the schema-qualified SQL keyword
-- constructs that crash the media submission functions.
--
-- DEFECT (found by the hosted concurrency probes, HOSTED-CONCURRENCY-
-- PROBES.md): COALESCE, GREATEST and LEAST are SQL keyword constructs,
-- not pg_catalog functions. Schema-qualifying them
-- (pg_catalog.coalesce(...), pg_catalog.greatest(...)) raises
-- 42883 "function pg_catalog.coalesce(boolean, boolean) does not exist"
-- the first time the expression is planned — which for a plpgsql body
-- is the first time the branch EXECUTES, not at CREATE FUNCTION time.
-- Happy paths skip the branches, which is how this survived review.
-- Measured at the pin: every SECOND begin_media_submission — the exact
-- call that must refuse a double submission with P3M11 and the only
-- call that can spend a resubmit authorization — crashed 42883
-- instead, and the resolution path's reconciliation merge with it.
--
-- INVENTORY (whole-tree audit, not only the probe-exercised paths):
-- the migrations tree contains 318 pg_catalog.<name> references. All
-- are genuine pg_catalog functions (now, gen_random_uuid, btrim,
-- char_length, jsonb_*, left, length, to_char, clock_timestamp,
-- pg_advisory_xact_lock, ...) and validly qualified — EXCEPT 15 sites
-- of pg_catalog.coalesce / pg_catalog.greatest (pg_catalog.least: zero
-- occurrences). The 15 sites sit in 7 function definitions:
--
--   LIVE definitions (corrected below by CREATE OR REPLACE):
--     public.record_media_progress                20261129000015  3 sites
--     public.mark_media_submission_uncertain      20261129000017  1 site
--     public.record_media_reconciliation          20261129000017  2 sites
--     public.begin_media_submission               20261129000018  3 sites
--     public.resolve_media_submission_uncertain   20261129000018  2 sites
--   SUPERSEDED definitions (not reachable; no replacement needed —
--   20261129000018 replaced both functions wholesale, and the live
--   replacements above carry their corrected text):
--     public.begin_media_submission               20261129000017  3 sites
--     public.resolve_media_submission_uncertain   20261129000017  1 site
--
-- A repo-wide grep confirms no pg_catalog.coalesce/greatest/least
-- exists in application code (apps/, packages/, scripts/) — the
-- migration chain is the only carrier.
--
-- CORRECTION: each live function is replaced with a body byte-identical
-- to its current definition except that the pg_catalog. qualification
-- is removed from the keyword constructs (coalesce/greatest). The
-- substitution is provably the ONLY change: stripping the qualification
-- from the originals and re-applying it reproduces the originals
-- exactly (mechanical round-trip check at authoring time; the same
-- diff is re-run against pg_get_functiondef in the verification
-- evidence). SECURITY DEFINER, SET search_path = pg_catalog, argument
-- lists, return types, every authorization check (P3M01/P3M08/P3M11/
-- P3M12 paths), and the grants are preserved exactly — the grant blocks
-- are re-asserted verbatim from the defining migrations, as
-- 20261129000018 §3 did. Unqualified coalesce/greatest still resolve
-- under SET search_path = pg_catalog: they are parser-level keyword
-- constructs, not search_path lookups — which is precisely why the
-- qualification was never legal.
--
-- The sandbox shape of this correction (probe record, correction R2)
-- was verified live for the two probe-exercised functions; this
-- migration extends the identical mechanical fix to all five live
-- definitions.


-- ---------------------------------------------------------------------------
-- 1. public.record_media_progress — live definition from 20261129000015
-- ---------------------------------------------------------------------------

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
        ELSE greatest(
          coalesce(progress_percent, 0), p_progress_percent)
      END,
      progress_stage = coalesce(v_stage, progress_stage),
      updated_at = pg_catalog.now()
  WHERE id = p_job_id;
END;
$$;

REVOKE ALL ON FUNCTION public.record_media_progress(UUID, SMALLINT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_media_progress(UUID, SMALLINT, TEXT)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 2. public.mark_media_submission_uncertain — live definition from 20261129000017
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.mark_media_submission_uncertain(
  p_job_id UUID,
  p_detail TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_job RECORD;
BEGIN
  SELECT * INTO v_job
  FROM public.media_generation_jobs
  WHERE id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MEDIA_JOB_NOT_FOUND' USING ERRCODE = 'P3M01';
  END IF;

  IF v_job.status = 'submission_uncertain' THEN
    RETURN;
  END IF;

  IF v_job.status <> 'processing' OR v_job.prompt_id IS NOT NULL THEN
    RAISE EXCEPTION 'INVALID_MEDIA_JOB_STATE' USING ERRCODE = 'P3M11';
  END IF;

  UPDATE public.media_generation_jobs
  SET status = 'submission_uncertain',
      submission_uncertain_at = pg_catalog.now(),
      error_code = 'SUBMISSION_UNCERTAIN',
      error_reason = pg_catalog.left(
        coalesce(p_detail,
          'the provider submission could not be recorded; confirming with the provider before any further action'),
        512),
      updated_at = pg_catalog.now()
  WHERE id = p_job_id;

  -- Settle the queue message NOW, in this transaction: archived (kept
  -- for audit), never redelivered. From here the job is driven only by
  -- reconciliation passes and explicit resolution — no queue delivery
  -- can re-enter a submit path for it.
  IF v_job.pgmq_msg_id IS NOT NULL THEN
    PERFORM pgmq.archive('media_jobs', v_job.pgmq_msg_id);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.mark_media_submission_uncertain(UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_media_submission_uncertain(UUID, TEXT)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 3. public.record_media_reconciliation — live definition from 20261129000017
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_media_reconciliation(
  p_job_id UUID,
  p_attempt JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_job RECORD;
  v_record JSONB;
  v_attempt JSONB;
BEGIN
  IF p_attempt IS NULL OR pg_catalog.jsonb_typeof(p_attempt) <> 'object'
     OR p_attempt ->> 'outcome' IS NULL
     OR p_attempt ->> 'outcome' NOT IN ('found', 'not_found', 'ambiguous', 'error') THEN
    RAISE EXCEPTION 'INVALID_MEDIA_PARAMS' USING ERRCODE = 'P3M12';
  END IF;

  SELECT * INTO v_job
  FROM public.media_generation_jobs
  WHERE id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MEDIA_JOB_NOT_FOUND' USING ERRCODE = 'P3M01';
  END IF;

  IF v_job.status <> 'submission_uncertain' THEN
    RAISE EXCEPTION 'INVALID_MEDIA_JOB_STATE' USING ERRCODE = 'P3M11';
  END IF;

  v_attempt := p_attempt || pg_catalog.jsonb_build_object('at', pg_catalog.now());
  v_record := coalesce(v_job.reconciliation, '{"attempts": []}'::jsonb);
  v_record := v_record || pg_catalog.jsonb_build_object(
    'attempts', coalesce(v_record -> 'attempts', '[]'::jsonb)
      || pg_catalog.jsonb_build_array(v_attempt),
    'last_outcome', v_attempt ->> 'outcome',
    'last_attempt_at', v_attempt ->> 'at');
  IF v_attempt ->> 'discovered_prompt_id' IS NOT NULL THEN
    v_record := v_record || pg_catalog.jsonb_build_object(
      'discovered_prompt_id', v_attempt ->> 'discovered_prompt_id');
  END IF;

  UPDATE public.media_generation_jobs
  SET reconciliation = v_record,
      updated_at = pg_catalog.now()
  WHERE id = p_job_id;
END;
$$;

REVOKE ALL ON FUNCTION public.record_media_reconciliation(UUID, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_media_reconciliation(UUID, JSONB)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 4. public.begin_media_submission — live definition from 20261129000018
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.begin_media_submission(
  p_job_id UUID,
  p_attempt JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_job RECORD;
  v_prev JSONB;
  v_history JSONB;
  v_attempt_no INT;
  v_new JSONB;
BEGIN
  IF p_attempt IS NULL OR pg_catalog.jsonb_typeof(p_attempt) <> 'object' THEN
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

  IF v_job.prompt_id IS NOT NULL THEN
    RAISE EXCEPTION 'MEDIA_SUBMISSION_ALREADY_RECORDED' USING ERRCODE = 'P3M08';
  END IF;

  v_prev := v_job.submission_attempt;
  v_history := '[]'::jsonb;
  v_attempt_no := 1;
  IF v_prev IS NOT NULL THEN
    IF coalesce((v_prev ->> 'authorized_resubmit')::boolean, FALSE) IS NOT TRUE THEN
      -- An unrecorded prior attempt with no authorization: this job is
      -- in the uncertain window. Refuse — the caller must mark it
      -- uncertain and reconcile, never begin a second submission.
      RAISE EXCEPTION 'INVALID_MEDIA_JOB_STATE' USING ERRCODE = 'P3M11';
    END IF;
    v_history := coalesce(v_prev -> 'history', '[]'::jsonb)
      || pg_catalog.jsonb_build_array(v_prev - 'history');
    v_attempt_no := coalesce((v_prev ->> 'attempt_no')::int, 1) + 1;
  END IF;

  v_new := p_attempt || pg_catalog.jsonb_build_object(
        'attempted_at', pg_catalog.now(),
        'attempt_no', v_attempt_no,
        'authorized_resubmit', FALSE,
        'history', v_history);
  IF v_prev IS NOT NULL AND (v_prev -> 'authorization') IS NOT NULL THEN
    -- The authorization is spent by THIS begin: stamp who authorized
    -- it onto the attempt that consumed it, atomically with the
    -- authorized_resubmit flip above.
    v_new := v_new || pg_catalog.jsonb_build_object(
      'consumed_authorization', v_prev -> 'authorization');
  END IF;

  UPDATE public.media_generation_jobs
  SET submission_attempt = v_new,
      updated_at = pg_catalog.now()
  WHERE id = p_job_id;
END;
$$;

REVOKE ALL ON FUNCTION public.begin_media_submission(UUID, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.begin_media_submission(UUID, JSONB)
  TO service_role;

-- ---------------------------------------------------------------------------
-- 5. public.resolve_media_submission_uncertain — live definition from 20261129000018
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.resolve_media_submission_uncertain(
  p_job_id UUID,
  p_resolution TEXT,
  p_actor TEXT,
  p_note TEXT DEFAULT NULL,
  p_discovered_prompt_id TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_job RECORD;
  v_actor TEXT := pg_catalog.btrim(p_actor);
  v_note TEXT := pg_catalog.btrim(p_note);
  v_resolution JSONB;
  v_history JSONB := '[]'::jsonb;
BEGIN
  IF p_resolution NOT IN ('reconciled', 'resubmit_authorized', 'abandoned')
     OR v_actor IS NULL OR pg_catalog.char_length(v_actor) = 0 THEN
    RAISE EXCEPTION 'INVALID_MEDIA_PARAMS' USING ERRCODE = 'P3M12';
  END IF;

  SELECT * INTO v_job
  FROM public.media_generation_jobs
  WHERE id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MEDIA_JOB_NOT_FOUND' USING ERRCODE = 'P3M01';
  END IF;

  IF v_job.status <> 'submission_uncertain' THEN
    RAISE EXCEPTION 'INVALID_MEDIA_JOB_STATE' USING ERRCODE = 'P3M11';
  END IF;

  -- Preserve every earlier resolution before writing this one: the
  -- previous record's own history is spliced in flat, then the
  -- previous record itself (minus its history key) is appended.
  IF v_job.uncertainty_resolution IS NOT NULL THEN
    v_history := coalesce(v_job.uncertainty_resolution -> 'history', '[]'::jsonb)
      || pg_catalog.jsonb_build_array(v_job.uncertainty_resolution - 'history');
  END IF;

  v_resolution := pg_catalog.jsonb_build_object(
    'resolution', p_resolution,
    'by', v_actor,
    'at', pg_catalog.now(),
    'note', v_note,
    'history', v_history);

  IF p_resolution = 'reconciled' THEN
    IF p_discovered_prompt_id IS NULL
       OR pg_catalog.char_length(pg_catalog.btrim(p_discovered_prompt_id)) = 0 THEN
      RAISE EXCEPTION 'INVALID_MEDIA_PARAMS' USING ERRCODE = 'P3M12';
    END IF;
    IF v_job.prompt_id IS NOT NULL THEN
      RAISE EXCEPTION 'MEDIA_SUBMISSION_ALREADY_RECORDED' USING ERRCODE = 'P3M08';
    END IF;
    UPDATE public.media_generation_jobs
    SET prompt_id = p_discovered_prompt_id,
        status = 'processing',
        error_code = NULL,
        error_reason = NULL,
        uncertainty_resolution = v_resolution || pg_catalog.jsonb_build_object(
          'discovered_prompt_id', p_discovered_prompt_id),
        updated_at = pg_catalog.now()
    WHERE id = p_job_id;

  ELSIF p_resolution = 'resubmit_authorized' THEN
    IF v_note IS NULL OR pg_catalog.char_length(v_note) = 0 THEN
      RAISE EXCEPTION 'INVALID_MEDIA_PARAMS' USING ERRCODE = 'P3M12';
    END IF;
    UPDATE public.media_generation_jobs
    SET status = 'processing',
        error_code = NULL,
        error_reason = NULL,
        submission_attempt = pg_catalog.jsonb_set(
          pg_catalog.jsonb_set(
            coalesce(submission_attempt, '{}'::jsonb),
            '{authorized_resubmit}', 'true'::jsonb),
          '{authorization}',
          pg_catalog.jsonb_build_object('by', v_actor, 'at', pg_catalog.now(), 'note', v_note)),
        uncertainty_resolution = v_resolution,
        updated_at = pg_catalog.now()
    WHERE id = p_job_id;

  ELSE -- 'abandoned'
    UPDATE public.media_generation_jobs
    SET status = 'cancelled',
        cancel_reason = 'submission_uncertain_abandoned',
        error_code = NULL,
        error_reason = NULL,
        finished_at = pg_catalog.now(),
        uncertainty_resolution = v_resolution,
        updated_at = pg_catalog.now()
    WHERE id = p_job_id;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_media_submission_uncertain(UUID, TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_media_submission_uncertain(UUID, TEXT, TEXT, TEXT, TEXT)
  TO service_role;
