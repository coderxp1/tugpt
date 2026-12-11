-- 20261129000017_media_submission_uncertainty.sql
--
-- The uncertain-submission state (paul 2026-12-10 §2): when a provider
-- may have ACCEPTED a billable video submission but TuGPT could not
-- persist the external job id (the record RPC failed across every
-- bounded retry during a database outage), the previous discipline had
-- exactly one honest thing to say — the redelivery could not resume,
-- and a naive redelivery would submit a SECOND time and bill twice.
-- That window is no longer classified as accepted residual risk. This
-- migration gives the job a state that makes a second billable
-- submission structurally impossible until a human resolves it:
--
--   1. SUBMISSION INTENT FIRST. begin_media_submission records the
--      attempt (rendered arguments, endpoint, tool, capability) BEFORE
--      the executor makes the billable call. A claimed job that carries
--      an attempt but no prompt_id is therefore KNOWN to be in the
--      danger window — the provider may or may not have been called —
--      and every resume path treats it as uncertain, never as fresh.
--
--   2. A DISTINCT STATE. 'submission_uncertain' joins the status
--      vocabulary. mark_media_submission_uncertain moves a processing
--      job with an attempt and no recorded id into it and ARCHIVES the
--      queue message in the same transaction, so no redelivery can
--      ever re-enter the submit path for this job. The state is not
--      terminal and not a failure: the customer is told TuGPT is
--      confirming the request with the provider and that TuGPT will
--      not automatically submit another generation request — the
--      original submission may already have consumed credits, and
--      the copy must never promise that no charge occurred.
--
--   3. RECONCILIATION IS RECORDED. record_media_reconciliation appends
--      each provider-history discovery attempt (tool, outcome, candidate
--      count, discovered id) to the job. 'not_found' and 'ambiguous'
--      leave the job uncertain — reconciliation never guesses and never
--      resubmits.
--
--   4. LEAVING THE STATE IS AN EXPLICIT, AUDITED ACT.
--      resolve_media_submission_uncertain is the only way out:
--        - 'reconciled'          — a discovered provider id is recorded
--                                  (record_media_submission's
--                                  never-overwrite rule still applies)
--                                  and the job returns to 'processing'
--                                  to be polled, never resubmitted.
--        - 'resubmit_authorized' — requires a non-empty authorization
--                                  note naming why a second billable
--                                  submission is approved; the
--                                  authorization is written onto the
--                                  attempt record itself, and the
--                                  executor submits exactly once more.
--        - 'abandoned'           — the job closes as 'cancelled' with
--                                  a distinct reason; nothing is ever
--                                  submitted for it again.
--      No automatic path calls this RPC: recovery, retry, worker
--      restart and redelivery all stop at the uncertain state.
--
--   5. CANCELLATION COVERS THE STATE. cancel_media_job now also
--      accepts a 'submission_uncertain' job (a customer cancelling an
--      uncertain job IS the abandon resolution), and the claim RPC
--      returns an uncertain job as reconciliation work WITHOUT
--      flipping it to 'processing' and WITHOUT exhaust-archiving it —
--      a reconciliation pass is not a billable delivery.
--
-- The one-active-job-per-org guard also covers the new state: while a
-- submission is uncertain the org cannot enqueue a second job that
-- might double-spend against the same request.
--
-- All new RPCs are SECURITY DEFINER, service_role only, in the
-- established media vocabulary (P3M01 not found / P3M08 submission
-- conflict / P3M11 wrong state / P3M12 invalid params).

-- ---------------------------------------------------------------------------
-- 1. Status vocabulary + concurrency guard
-- ---------------------------------------------------------------------------

ALTER TABLE public.media_generation_jobs
  DROP CONSTRAINT IF EXISTS media_generation_jobs_status_check;

ALTER TABLE public.media_generation_jobs
  ADD CONSTRAINT media_generation_jobs_status_check
  CHECK (status IN ('queued', 'processing', 'completed', 'skipped',
                    'cancelled', 'dead_lettered', 'submission_uncertain'));

DROP INDEX IF EXISTS public.media_generation_jobs_one_active_per_org;

CREATE UNIQUE INDEX media_generation_jobs_one_active_per_org
  ON public.media_generation_jobs (organization_id)
  WHERE status IN ('queued', 'processing', 'submission_uncertain');

-- ---------------------------------------------------------------------------
-- 2. Columns: the preserved attempt, the reconciliation record, the
--    resolution audit. The original request (prompt + params) already
--    lives on the job row; submission_attempt preserves the exact
--    RENDERED submission (arguments as sent) that the row alone cannot
--    reconstruct.
-- ---------------------------------------------------------------------------

ALTER TABLE public.media_generation_jobs
  ADD COLUMN IF NOT EXISTS submission_attempt JSONB
    CHECK (submission_attempt IS NULL OR pg_catalog.jsonb_typeof(submission_attempt) = 'object'),
  ADD COLUMN IF NOT EXISTS submission_uncertain_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reconciliation JSONB
    CHECK (reconciliation IS NULL OR pg_catalog.jsonb_typeof(reconciliation) = 'object'),
  ADD COLUMN IF NOT EXISTS uncertainty_resolution JSONB
    CHECK (uncertainty_resolution IS NULL OR pg_catalog.jsonb_typeof(uncertainty_resolution) = 'object');

COMMENT ON COLUMN public.media_generation_jobs.submission_attempt IS
  'The current billable submission attempt (rendered args, endpoint, tool, capability, attempted_at, attempt_no, history of prior attempts). Written by begin_media_submission BEFORE the provider call; an attempt with no prompt_id marks the uncertain window.';
COMMENT ON COLUMN public.media_generation_jobs.submission_uncertain_at IS
  'When the job entered the submission_uncertain state (provider may have accepted; external id unrecorded). NULL unless the job is or was uncertain.';
COMMENT ON COLUMN public.media_generation_jobs.reconciliation IS
  'Provider-history reconciliation record for an uncertain submission: append-only attempts (tool, outcome, candidate count, discovered id) plus the last outcome. not_found/ambiguous leave the job uncertain.';
COMMENT ON COLUMN public.media_generation_jobs.uncertainty_resolution IS
  'How an uncertain submission was resolved: reconciled | resubmit_authorized | abandoned, by whom, when, and with what note/discovered id. Written only by resolve_media_submission_uncertain.';

-- ---------------------------------------------------------------------------
-- 3. public.begin_media_submission — intent before the billable call
-- ---------------------------------------------------------------------------
--
-- Only a claimed job ('processing') with NO recorded submission and no
-- unresolved prior attempt may begin a submission. A prior attempt is
-- the uncertain window: beginning again is refused (P3M11) unless that
-- attempt carries an explicit resubmit authorization written by
-- resolve_media_submission_uncertain, in which case the authorized
-- attempt replaces it and the old one is preserved in history.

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

  UPDATE public.media_generation_jobs
  SET submission_attempt = p_attempt || pg_catalog.jsonb_build_object(
        'attempted_at', pg_catalog.now(),
        'attempt_no', v_attempt_no,
        'authorized_resubmit', FALSE,
        'history', v_history),
      updated_at = pg_catalog.now()
  WHERE id = p_job_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. public.mark_media_submission_uncertain — enter the state, settle
--    the queue message in the same transaction
-- ---------------------------------------------------------------------------
--
-- Idempotent for a job already in the state (a second caller — the
-- wedged-redelivery path racing the original run — learns nothing new
-- and changes nothing). A job WITH a recorded prompt_id is resumable,
-- not uncertain, and is refused.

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
        pg_catalog.coalesce(p_detail,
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

-- ---------------------------------------------------------------------------
-- 5. public.record_media_reconciliation — append one discovery attempt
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
  v_record := pg_catalog.coalesce(v_job.reconciliation, '{"attempts": []}'::jsonb);
  v_record := v_record || pg_catalog.jsonb_build_object(
    'attempts', pg_catalog.coalesce(v_record -> 'attempts', '[]'::jsonb)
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

-- ---------------------------------------------------------------------------
-- 6. public.resolve_media_submission_uncertain — the only way out
-- ---------------------------------------------------------------------------
--
-- Every resolution records who acted, when, and on what basis. A
-- resubmit authorization without a note is refused: an unauditable
-- authorization is not an authorization.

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

  v_resolution := pg_catalog.jsonb_build_object(
    'resolution', p_resolution,
    'by', v_actor,
    'at', pg_catalog.now(),
    'note', v_note);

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
-- 7. public.cancel_media_job — cancellation covers the uncertain state
-- ---------------------------------------------------------------------------
--
-- CREATE OR REPLACE of the 20260927000001 body with exactly one change:
-- 'submission_uncertain' joins the cancellable statuses. Cancelling an
-- uncertain job is the customer-side abandon resolution — the state is
-- terminal from that moment, and no executor path submits for a
-- cancelled job. The queue message needs no settling here: it was
-- archived when the job entered the uncertain state.

CREATE OR REPLACE FUNCTION public.cancel_media_job(
  p_user_id UUID,
  p_job_id UUID,
  p_reason TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_job RECORD;
  v_reason TEXT;
BEGIN
  v_reason := pg_catalog.btrim(p_reason);
  IF v_reason IS NULL OR pg_catalog.char_length(v_reason) < 1
     OR pg_catalog.char_length(v_reason) > 512 THEN
    RAISE EXCEPTION 'INVALID_MEDIA_PARAMS' USING ERRCODE = 'P3M12';
  END IF;

  SELECT * INTO v_job
  FROM public.media_generation_jobs
  WHERE id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MEDIA_JOB_NOT_FOUND' USING ERRCODE = 'P3M01';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.organization_members
    WHERE organization_id = v_job.organization_id AND user_id = p_user_id
  ) THEN
    RAISE EXCEPTION 'MEDIA_TENANT_MISMATCH' USING ERRCODE = 'P3M13';
  END IF;

  IF v_job.status NOT IN ('queued', 'processing', 'submission_uncertain') THEN
    RAISE EXCEPTION 'INVALID_MEDIA_JOB_STATE' USING ERRCODE = 'P3M11';
  END IF;

  UPDATE public.media_generation_jobs
  SET status = 'cancelled',
      cancel_reason = v_reason,
      finished_at = pg_catalog.now(),
      updated_at = pg_catalog.now()
  WHERE id = p_job_id;

  -- Still queued: remove the message so it is never claimed.
  IF v_job.status = 'queued' AND v_job.pgmq_msg_id IS NOT NULL THEN
    PERFORM pgmq.delete('media_jobs', v_job.pgmq_msg_id);
  END IF;

  RETURN TRUE;
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. public.read_media_jobs — an uncertain job is reconciliation work,
--    never a fresh claim
-- ---------------------------------------------------------------------------
--
-- CREATE OR REPLACE of the 20260927000001 body with one added branch:
-- a 'submission_uncertain' job whose message is somehow delivered again
-- (its message is archived on entering the state, so this is defence in
-- depth) is returned as work with its status PRESERVED — steps 3–5
-- (attempts reconciliation, exhaust-archive, the 'processing' flip)
-- are skipped, because a reconciliation pass is not a billable delivery
-- and the executor routes on the uncertain status itself.

CREATE OR REPLACE FUNCTION public.read_media_jobs(
  p_visibility_timeout_seconds INT DEFAULT 600,
  p_limit INT DEFAULT 1
)
RETURNS TABLE(
  msg_id BIGINT,
  read_ct INT,
  payload JSONB,
  enqueued_at TIMESTAMPTZ,
  vt TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  c_max_deliveries CONSTANT INT := 3;
  v_limit INT := LEAST(GREATEST(p_limit, 1), 10);
  v_row RECORD;
  v_job RECORD;
  v_job_id UUID;
  v_term_archived BOOLEAN;
  v_term_already BOOLEAN;
BEGIN
  IF p_visibility_timeout_seconds < 1 OR p_visibility_timeout_seconds > 3600 THEN
    RAISE EXCEPTION 'INVALID_VISIBILITY_TIMEOUT' USING ERRCODE = '90007';
  END IF;

  CREATE TEMP TABLE _media_claimed ON COMMIT DROP AS
  SELECT r.msg_id, r.read_ct, r.message AS payload, r.enqueued_at, r.vt
  FROM pgmq.read('media_jobs', p_visibility_timeout_seconds, v_limit) AS r;

  FOR v_row IN SELECT * FROM _media_claimed LOOP
    v_job_id := (v_row.payload->>'mediaJobId')::UUID;

    IF v_job_id IS NOT NULL THEN
      SELECT * INTO v_job
      FROM public.media_generation_jobs
      WHERE id = v_job_id
      FOR UPDATE;

      IF NOT FOUND THEN
        -- No job row: return the message and let the worker archive it as an
        -- invalid payload. Same choice the draft path makes.
        CONTINUE;
      END IF;

      -- 1. Queue/job identity
      IF v_job.pgmq_msg_id IS NULL THEN
        UPDATE public.media_generation_jobs
        SET pgmq_msg_id = v_row.msg_id
        WHERE id = v_job_id;
      ELSIF v_job.pgmq_msg_id <> v_row.msg_id THEN
        RAISE EXCEPTION 'MEDIA_JOB_IDENTITY_MISMATCH' USING ERRCODE = 'P3M03';
      END IF;

      -- 2. A terminal (or cancelled) job is not work. Checked BEFORE attempts
      -- reconciliation: a finished job's attempt count is history.
      IF v_job.status IN ('completed', 'skipped', 'cancelled') THEN
        -- Finished or cancelled while queued; the worker died before
        -- deleting, or cancel_media_job ran after enqueue. Not a failure.
        PERFORM pgmq.delete('media_jobs', v_row.msg_id);
        DELETE FROM _media_claimed t WHERE t.msg_id = v_row.msg_id;
        CONTINUE;
      ELSIF v_job.status = 'dead_lettered' THEN
        PERFORM pgmq.archive('media_jobs', v_row.msg_id);
        DELETE FROM _media_claimed t WHERE t.msg_id = v_row.msg_id;
        CONTINUE;
      END IF;

      -- 2b. An uncertain submission is reconciliation work only: keep
      -- the status, skip attempts/exhaust/claim-flip entirely.
      IF v_job.status = 'submission_uncertain' THEN
        CONTINUE;
      END IF;

      -- 3. read_ct is PGMQ's authoritative delivery count.
      IF v_row.read_ct < v_job.attempts THEN
        RAISE EXCEPTION 'INVALID_MEDIA_ATTEMPTS' USING ERRCODE = 'P3M04';
      ELSIF v_row.read_ct > v_job.attempts AND v_row.read_ct <= c_max_deliveries THEN
        UPDATE public.media_generation_jobs
        SET attempts = v_row.read_ct
        WHERE id = v_job_id;
      END IF;

      -- 4. The fourth delivery never becomes a fourth GPU render.
      IF v_row.read_ct > c_max_deliveries THEN
        SELECT archived, already_archived INTO v_term_archived, v_term_already
        FROM private.archive_media_failed_job(
          v_row.msg_id, v_job_id, 'MEDIA_EXHAUSTED_RETRIES', NULL);

        DELETE FROM _media_claimed t WHERE t.msg_id = v_row.msg_id;
        CONTINUE;
      END IF;

      -- 5. Claimed. started_at keeps the FIRST claim time across redeliveries.
      UPDATE public.media_generation_jobs
      SET status = 'processing',
          started_at = COALESCE(started_at, pg_catalog.now()),
          updated_at = pg_catalog.now()
      WHERE id = v_job_id;
    END IF;
  END LOOP;

  RETURN QUERY SELECT * FROM _media_claimed;

  DROP TABLE _media_claimed;
END;
$$;

-- ---------------------------------------------------------------------------
-- 9. Grants: service_role only, on every new or replaced function
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION public.begin_media_submission(UUID, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.begin_media_submission(UUID, JSONB)
  TO service_role;

REVOKE ALL ON FUNCTION public.mark_media_submission_uncertain(UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_media_submission_uncertain(UUID, TEXT)
  TO service_role;

REVOKE ALL ON FUNCTION public.record_media_reconciliation(UUID, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_media_reconciliation(UUID, JSONB)
  TO service_role;

REVOKE ALL ON FUNCTION public.resolve_media_submission_uncertain(UUID, TEXT, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_media_submission_uncertain(UUID, TEXT, TEXT, TEXT, TEXT)
  TO service_role;

REVOKE ALL ON FUNCTION public.cancel_media_job(UUID, UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_media_job(UUID, UUID, TEXT)
  TO service_role;

REVOKE ALL ON FUNCTION public.read_media_jobs(INT, INT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.read_media_jobs(INT, INT) TO service_role;
