-- ===========================================================================
-- 20261129000037_media_screening_review_rpc.sql
--
-- M3 — atomic held-artifact review decision (AGENT6-MEDIA-REPORT.md §4,
-- M3). REQUIRED before screening is enabled for customers.
--
-- The held-artifact review workflow (Agent 6, c25b157) shipped with a
-- recorded known limit: MediaReviewService performed the job transition
-- and the audit_logs insert as two writes, with a rollback discipline
-- bounding the failure modes — a decision could never be made atomic
-- from the client. This migration is the production form:
--
--   * `public.media_screening_reviews` — a dedicated APPEND-ONLY
--     decision record: one row per decision, carrying the reviewer,
--     the decision, the reason, and a snapshot of the screening record
--     that was judged (outcome / band / score / model / artifact path /
--     screening timestamp), plus the before/after job states. UPDATE
--     and DELETE are revoked from every role and additionally refused
--     by a guard trigger, so a recorded decision cannot be rewritten
--     by any path. RLS is enabled and forced with no customer
--     policies; service_role may SELECT (operator reads through the
--     service client) and nothing more — rows are written only by the
--     review RPC below.
--
--   * `public.review_media_screening_hold(p_job_id, p_reviewer_user_id,
--     p_decision, p_reason, p_result_path DEFAULT NULL)` — a SECURITY
--     DEFINER RPC that performs the transition AND the decision record
--     in ONE transaction:
--       - reviewer authorization is verified SERVER-SIDE inside the
--         function: the caller's role in the JOB'S organization (from
--         organization_members, never a client-supplied claim) must be
--         'owner' or 'admin'. A non-member, a plain member/agent/
--         viewer, and a reviewer from another organization all fail
--         closed with 42501 REVIEW_FORBIDDEN and write nothing.
--       - an unknown job id answers P3M01 MEDIA_JOB_NOT_FOUND; the
--         service layer additionally scopes its reads by organization,
--         so a cross-tenant id answers not-found there and existence
--         never leaks across tenants through the API.
--       - the job row is locked FOR UPDATE and must be 'held'
--         (otherwise P3M11 — the decision race's loser).
--       - release requires the preserved screening artifact
--         (P3M17 when absent) and completes the job with the canonical
--         deliverable key (<org>/<job>.<ext for kind>) as result_path;
--         a caller-supplied p_result_path (the key the service copied
--         the bytes to before calling) must match that key exactly or
--         the call is refused with P3M15 — the storage copy stays a
--         service step, verified here by key shape.
--       - reject dead-letters the job with MEDIA_SCREENING_REJECTED
--         and the reviewer's reason (512-char row discipline, as the
--         archive path); no result_path is ever set.
--       - the review row insert is part of the same transaction: if
--         it fails, the transition rolls back with it — a decision
--         never stands without its record (proven by failure
--         injection in the pgTAP suite).
--
-- MediaReviewService.decideHeldJob swaps its transition+audit pair for
-- this RPC in the same commit set; routes and DTOs do not change. The
-- service keeps its own pre-checks (reason, reviewer, org-scoped held
-- fetch, artifact presence + storage copy on release) so its error
-- vocabulary is unchanged; the RPC re-verifies every one of them
-- server-side, so a direct RPC caller gets no weaker gate.
--
-- Deliberately NOT here (per §4): MEDIA_SCREENING_REJECTED is not
-- added to the failed_jobs error-code CHECK — a rejection writes no
-- failed_jobs row (the held job's queue message was deleted, not
-- archived, at hold time, so there is no queue dead-letter to record).
-- No new job status (M4 remains an optional product decision).
--
-- ERROR CODES: P3M01 (job not found), P3M11 (job not held),
-- P3M15 (result path not the job's deliverable key), P3M16 (review
-- record is append-only), P3M17 (no preserved screening artifact);
-- 42501 REVIEW_FORBIDDEN; 22023 for an invalid decision value or a
-- missing reason.
--
-- Regression: supabase/tests/database/media_screening_review_rpc.test.sql
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. media_screening_reviews — the append-only decision record
-- ---------------------------------------------------------------------------

CREATE TABLE public.media_screening_reviews (
  id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),

  -- Tenant-consistent job reference: the composite FK pins the review
  -- to the job IN its organization, so a review row can never name a
  -- job under the wrong tenant.
  job_id UUID NOT NULL,
  organization_id UUID NOT NULL,
  CONSTRAINT media_screening_reviews_job_org_fk
    FOREIGN KEY (job_id, organization_id)
    REFERENCES public.media_generation_jobs (id, organization_id)
    ON DELETE CASCADE,

  reviewer_user_id UUID NOT NULL REFERENCES public.profiles (id),
  -- The role the reviewer held in the job's organization at decision
  -- time (the RPC only ever writes 'owner' or 'admin').
  reviewer_role TEXT NOT NULL
    CHECK (reviewer_role IN ('owner', 'admin')),

  decision TEXT NOT NULL
    CHECK (decision IN ('release', 'reject')),
  -- A decision without a "why" is refused before any write (the RPC
  -- enforces the same rule; this CHECK is the backstop).
  reason TEXT NOT NULL
    CHECK (pg_catalog.char_length(pg_catalog.btrim(reason)) > 0),

  -- Snapshot of the screening record that was judged, copied from the
  -- job row at decision time so the decision record stands even if the
  -- job row's screening columns are later superseded.
  screening_outcome TEXT,
  screening_band TEXT,
  screening_score NUMERIC,
  screening_model TEXT,
  screening_artifact_path TEXT,
  screening_at TIMESTAMPTZ,

  previous_status TEXT NOT NULL,
  new_status TEXT NOT NULL,
  -- Set on release only: the deliverable key recorded as the job's
  -- result_path. Always NULL on reject — a rejected artifact has no
  -- deliverable.
  result_path TEXT,

  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),

  -- Exactly one decision per job: the status transition already makes
  -- a second decision impossible; this is the structural backstop.
  CONSTRAINT media_screening_reviews_one_decision_per_job UNIQUE (job_id)
);

CREATE INDEX media_screening_reviews_org_created_idx
  ON public.media_screening_reviews (organization_id, created_at DESC);

ALTER TABLE public.media_screening_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.media_screening_reviews FORCE ROW LEVEL SECURITY;

-- Append-only at the grant level: nobody may UPDATE or DELETE, and
-- INSERT is held by no API role — the SECURITY DEFINER RPC (owner
-- postgres) is the only writer.
REVOKE ALL ON TABLE public.media_screening_reviews
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.media_screening_reviews TO service_role;

COMMENT ON TABLE public.media_screening_reviews IS
  'Append-only record of held-artifact screening review decisions '
  '(20261129000037). One row per decision, written only by '
  'public.review_media_screening_hold in the same transaction as the '
  'job transition. UPDATE/DELETE are revoked from all roles and '
  'refused by trigger.';

-- Append-only at the row level too: even a role that somehow gains a
-- write grant cannot rewrite or erase a recorded decision.
CREATE OR REPLACE FUNCTION private.refuse_media_screening_review_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'MEDIA_SCREENING_REVIEW_IMMUTABLE' USING ERRCODE = 'P3M16';
END;
$$;

REVOKE ALL ON FUNCTION private.refuse_media_screening_review_mutation()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER media_screening_reviews_append_only
  BEFORE UPDATE OR DELETE ON public.media_screening_reviews
  FOR EACH ROW
  EXECUTE FUNCTION private.refuse_media_screening_review_mutation();

-- ---------------------------------------------------------------------------
-- 2. private.review_media_screening_hold — decide + record, atomically
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.review_media_screening_hold(
  p_job_id UUID,
  p_reviewer_user_id UUID,
  p_decision TEXT,
  p_reason TEXT,
  p_result_path TEXT DEFAULT NULL
)
RETURNS TABLE(
  o_review_id UUID,
  o_job_id UUID,
  o_organization_id UUID,
  o_decision TEXT,
  o_previous_status TEXT,
  o_new_status TEXT,
  o_result_path TEXT,
  o_reviewer_role TEXT,
  o_created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_job RECORD;
  v_role TEXT;
  v_reason TEXT;
  v_new_status TEXT;
  v_result_path TEXT;
  v_review_id UUID;
  v_created_at TIMESTAMPTZ;
BEGIN
  -- 1. Argument discipline, before any state is read or written: the
  -- decision vocabulary is closed, and a decision without a reason is
  -- refused outright.
  IF p_decision IS NULL OR p_decision NOT IN ('release', 'reject') THEN
    RAISE EXCEPTION 'INVALID_REVIEW_DECISION' USING ERRCODE = '22023';
  END IF;

  v_reason := pg_catalog.btrim(COALESCE(p_reason, ''));
  IF v_reason = '' THEN
    RAISE EXCEPTION 'REVIEW_REASON_REQUIRED' USING ERRCODE = '22023';
  END IF;

  -- 2. Lock the job row: the decision serializes on it, so exactly one
  -- decision can move a job out of 'held'.
  SELECT * INTO v_job
  FROM public.media_generation_jobs j
  WHERE j.id = p_job_id
  FOR UPDATE OF j;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MEDIA_JOB_NOT_FOUND' USING ERRCODE = 'P3M01';
  END IF;

  -- 3. Reviewer authorization, server-side: the caller's role in the
  -- JOB'S organization, resolved from organization_members — never a
  -- client-supplied claim. Non-members, plain members and reviewers
  -- from another organization all fail closed identically.
  SELECT om.role::text INTO v_role
  FROM public.organization_members om
  WHERE om.organization_id = v_job.organization_id
    AND om.user_id = p_reviewer_user_id;

  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'REVIEW_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- 4. Only a held job can be decided.
  IF v_job.status <> 'held' THEN
    RAISE EXCEPTION 'INVALID_MEDIA_JOB_STATE' USING ERRCODE = 'P3M11';
  END IF;

  -- 5. Transition per decision.
  IF p_decision = 'release' THEN
    -- Nothing to deliver if screening preserved no artifact.
    IF v_job.screening_artifact_path IS NULL THEN
      RAISE EXCEPTION 'MEDIA_SCREENING_ARTIFACT_MISSING' USING ERRCODE = 'P3M17';
    END IF;

    -- The deliverable key is derived server-side; a caller-supplied
    -- key (where the service copied the bytes) must match it exactly.
    v_result_path := v_job.organization_id::text || '/' || v_job.id::text ||
      CASE v_job.kind WHEN 'image' THEN '.png' ELSE '.mp4' END;
    IF p_result_path IS NOT NULL AND p_result_path <> v_result_path THEN
      RAISE EXCEPTION 'MEDIA_RESULT_PATH_MISMATCH' USING ERRCODE = 'P3M15';
    END IF;

    v_new_status := 'completed';

    UPDATE public.media_generation_jobs j
    SET status = 'completed',
        result_path = v_result_path,
        finished_at = pg_catalog.now(),
        updated_at = pg_catalog.now()
    WHERE j.id = p_job_id;
  ELSE
    v_result_path := NULL;
    v_new_status := 'dead_lettered';

    UPDATE public.media_generation_jobs j
    SET status = 'dead_lettered',
        error_code = 'MEDIA_SCREENING_REJECTED',
        -- The archive path's 512-char row discipline; the full reason
        -- lives in the review record.
        error_reason = pg_catalog.left(v_reason, 512),
        updated_at = pg_catalog.now()
    WHERE j.id = p_job_id;
  END IF;

  -- 6. The decision record, in the SAME transaction: if this insert
  -- fails, the transition above rolls back with it and the job stays
  -- held — a decision never stands without its record.
  INSERT INTO public.media_screening_reviews (
    job_id, organization_id, reviewer_user_id, reviewer_role,
    decision, reason,
    screening_outcome, screening_band, screening_score, screening_model,
    screening_artifact_path, screening_at,
    previous_status, new_status, result_path
  )
  VALUES (
    v_job.id, v_job.organization_id, p_reviewer_user_id, v_role,
    p_decision, v_reason,
    v_job.screening_outcome, v_job.screening_band, v_job.screening_score,
    v_job.screening_model, v_job.screening_artifact_path, v_job.screening_at,
    'held', v_new_status, v_result_path
  )
  RETURNING id, created_at INTO v_review_id, v_created_at;

  RETURN QUERY SELECT
    v_review_id, v_job.id, v_job.organization_id, p_decision,
    'held'::text, v_new_status, v_result_path, v_role, v_created_at;
END;
$$;

COMMENT ON FUNCTION private.review_media_screening_hold IS
  'Decides one held media job (release -> completed + canonical '
  'result_path; reject -> dead_lettered + MEDIA_SCREENING_REJECTED) '
  'and inserts the append-only media_screening_reviews record in the '
  'same transaction. Verifies owner/admin membership in the job''s '
  'organization server-side; locks the job row FOR UPDATE.';

CREATE OR REPLACE FUNCTION public.review_media_screening_hold(
  p_job_id UUID,
  p_reviewer_user_id UUID,
  p_decision TEXT,
  p_reason TEXT,
  p_result_path TEXT DEFAULT NULL
)
RETURNS TABLE(
  o_review_id UUID,
  o_job_id UUID,
  o_organization_id UUID,
  o_decision TEXT,
  o_previous_status TEXT,
  o_new_status TEXT,
  o_result_path TEXT,
  o_reviewer_role TEXT,
  o_created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY
  SELECT r.o_review_id, r.o_job_id, r.o_organization_id, r.o_decision,
         r.o_previous_status, r.o_new_status, r.o_result_path,
         r.o_reviewer_role, r.o_created_at
  FROM private.review_media_screening_hold(
    p_job_id, p_reviewer_user_id, p_decision, p_reason, p_result_path) AS r;
END;
$$;

COMMENT ON FUNCTION public.review_media_screening_hold IS
  'Thin wrapper: the decision lives in private.review_media_screening_hold. '
  'Exists because PostgREST cannot see the private schema.';

-- ---------------------------------------------------------------------------
-- 3. Grants: service_role only (the review service's client)
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION private.review_media_screening_hold(UUID, UUID, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.review_media_screening_hold(UUID, UUID, TEXT, TEXT, TEXT)
  TO service_role;

REVOKE ALL ON FUNCTION public.review_media_screening_hold(UUID, UUID, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.review_media_screening_hold(UUID, UUID, TEXT, TEXT, TEXT)
  TO service_role;
