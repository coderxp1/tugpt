-- 20261129000018_media_resolution_audit_immutability.sql
--
-- Single-use resubmit authorization + an append-only resolution
-- audit (paul 2026-12-10 §2 hardening, pre-landing conditions for
-- the uncertain-submission mitigation in 20261129000017).
--
-- Migration 17 already made a resubmit authorization hard to spend
-- twice: resolve_media_submission_uncertain takes the job row FOR
-- UPDATE and refuses unless the job is submission_uncertain, so two
-- concurrent resolutions serialize and the loser is refused (P3M11);
-- and begin_media_submission writes authorized_resubmit = FALSE
-- onto the attempt it accepts, so the same authorization can never
-- begin a second submission. Two audit gaps remained:
--
--   1. OVERWRITTEN AUDIT. uncertainty_resolution is a single object:
--      a job that goes uncertain TWICE (an authorized resubmit whose
--      id record is lost again) had its FIRST resolution — who
--      authorized a billable resubmission, when, and why — silently
--      overwritten by the second. The authorization audit is now
--      append-only: every resolution preserves all prior resolutions
--      in a flat `history` array on the new record (oldest first),
--      and nothing ever rewrites a history entry.
--
--   2. UNSTAMPED CONSUMPTION. The attempt that SPENT an
--      authorization carried the proof only indirectly (the spent
--      attempt survives in its history). begin_media_submission now
--      stamps `consumed_authorization` (by / at / note, copied from
--      the authorized attempt) onto the new attempt in the same
--      UPDATE that flips authorized_resubmit off — the consumption
--      and its audit land atomically, or neither does.
--
-- Both functions are CREATE OR REPLACE with unchanged signatures,
-- grants and error vocabulary; no landed migration is modified.

-- ---------------------------------------------------------------------------
-- 1. public.begin_media_submission — stamp the consumed authorization
-- ---------------------------------------------------------------------------
--
-- Identical to the 20261129000017 body except the final UPDATE: when
-- the previous attempt carried an authorization (only possible on
-- the authorized-resubmit path — any other prior attempt is refused
-- above), the new attempt records it as consumed_authorization.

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
    IF pg_catalog.coalesce((v_prev ->> 'authorized_resubmit')::boolean, FALSE) IS NOT TRUE THEN
      -- An unrecorded prior attempt with no authorization: this job is
      -- in the uncertain window. Refuse — the caller must mark it
      -- uncertain and reconcile, never begin a second submission.
      RAISE EXCEPTION 'INVALID_MEDIA_JOB_STATE' USING ERRCODE = 'P3M11';
    END IF;
    v_history := pg_catalog.coalesce(v_prev -> 'history', '[]'::jsonb)
      || pg_catalog.jsonb_build_array(v_prev - 'history');
    v_attempt_no := pg_catalog.coalesce((v_prev ->> 'attempt_no')::int, 1) + 1;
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

-- ---------------------------------------------------------------------------
-- 2. public.resolve_media_submission_uncertain — append-only audit
-- ---------------------------------------------------------------------------
--
-- Identical to the 20261129000017 body except the resolution record:
-- the new record carries `history` — every prior resolution, flat,
-- oldest first — so a later resolution can never erase an earlier
-- authorization from the audit trail.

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
    v_history := pg_catalog.coalesce(v_job.uncertainty_resolution -> 'history', '[]'::jsonb)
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
            pg_catalog.coalesce(submission_attempt, '{}'::jsonb),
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

-- ---------------------------------------------------------------------------
-- 3. Grants: unchanged surface, re-asserted for the replaced functions
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION public.begin_media_submission(UUID, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.begin_media_submission(UUID, JSONB)
  TO service_role;

REVOKE ALL ON FUNCTION public.resolve_media_submission_uncertain(UUID, TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_media_submission_uncertain(UUID, TEXT, TEXT, TEXT, TEXT)
  TO service_role;
