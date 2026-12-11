-- 20261129000016_media_worker_identity.sql
--
-- Scoped identity for the GPU media worker (IMAGE-STUDIO-CONSOLIDATION.md
-- §2.2; paul directive 2026-12-10 §5: "worker identity is the correct
-- direction"). Until now the worker on the GPU host has connected with the
-- service_role key — a project-wide superuser-equivalent credential on the
-- least-trusted host in the system. This migration creates the narrow
-- identity that replaces it for the media lane:
--
--   * Role `tugpt_media_worker`: NOLOGIN here (house pattern — the login
--     and its password are provisioned out of band by the operator, never
--     in a migration), NOINHERIT, no DDL/role/replication powers,
--     CONNECTION LIMIT 4, statement_timeout 30s.
--   * EXECUTE on exactly the six worker lifecycle RPCs from
--     20260927000001 (read_media_jobs, set_media_visibility,
--     delete_media_job, record_media_submission, archive_media_failed_job,
--     complete_media_job) — and nothing else in the media surface: no
--     enqueue/submit/cancel/skip, and ZERO grants on any table (the jobs
--     table included) or on the pgmq schema. RLS is irrelevant to this
--     role by construction: it cannot name a table at all.
--   * Two read-only job-state functions (get_media_job_for_worker,
--     list_media_recovery_jobs). The worker's claim follow-up reads and
--     its startup recovery scan were direct table SELECTs; under a
--     zero-table-grant identity they must go through SECURITY DEFINER
--     functions like everything else. They return only the columns the
--     worker renders from.
--   * The per-job upload grant (private.media_upload_grants +
--     request_media_upload / redeem_media_upload_grant). The worker
--     holds no storage credential: when a render finishes it asks, over
--     the job channel, for an upload authorization for the job it is
--     completing; the function verifies the job is processing with a
--     recorded submission and derives the canonical object path
--     server-side (the same <org>/<job>.<ext> complete_media_job
--     enforces), so a grant can never name another organization's
--     prefix. The returned single-use token is stored only as a SHA-256
--     hash, expires in 10 minutes, and is redeemed by the server-side
--     upload gateway (service_role), which performs the actual Storage
--     write with its own credential. The worker never sees a storage key.
--
-- Cross-organization safety does not depend on the worker's honesty:
-- complete_media_job already refuses a non-processing job (P3M11) and
-- any result path that is not the job's own (P3M15); request_media_upload
-- derives the path from the job row, so there is no path input to abuse.
--
-- COORDINATION: this migration is numbered 000016 because the HeyGen
-- platform-media branch (feat/heygen-mcp-adaptation) takes 000015
-- (media_progress_and_result_metadata). The two are independent —
-- neither touches the other's objects — but they must land in numeric
-- order at integration.
--
-- NOT deployed by this change: the migration is staging-shaped and owed
-- the pgTAP gate (supabase/tests/database/media_worker_role.test.sql)
-- plus the rest of the staging acceptance suite before any environment
-- applies it.

-- ---------------------------------------------------------------------------
-- 1. The role
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tugpt_media_worker') THEN
    CREATE ROLE tugpt_media_worker
      NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
      NOBYPASSRLS NOREPLICATION CONNECTION LIMIT 4;
  END IF;
END;
$$;

ALTER ROLE tugpt_media_worker SET statement_timeout = '30s';

COMMENT ON ROLE tugpt_media_worker IS
  'Scoped identity of the GPU media worker (20261129000016): EXECUTE on the '
  'six media lifecycle RPCs plus the worker job-state reads and '
  'request_media_upload; zero table grants. Login provisioned out of band.';

GRANT USAGE ON SCHEMA public TO tugpt_media_worker;

-- ---------------------------------------------------------------------------
-- 2. EXECUTE on exactly the six lifecycle RPCs (service_role keeps its own)
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION public.read_media_jobs(INT, INT) FROM tugpt_media_worker;
GRANT EXECUTE ON FUNCTION public.read_media_jobs(INT, INT) TO tugpt_media_worker;

REVOKE ALL ON FUNCTION public.set_media_visibility(BIGINT, INT) FROM tugpt_media_worker;
GRANT EXECUTE ON FUNCTION public.set_media_visibility(BIGINT, INT) TO tugpt_media_worker;

REVOKE ALL ON FUNCTION public.delete_media_job(BIGINT) FROM tugpt_media_worker;
GRANT EXECUTE ON FUNCTION public.delete_media_job(BIGINT) TO tugpt_media_worker;

REVOKE ALL ON FUNCTION public.record_media_submission(UUID, TEXT) FROM tugpt_media_worker;
GRANT EXECUTE ON FUNCTION public.record_media_submission(UUID, TEXT) TO tugpt_media_worker;

REVOKE ALL ON FUNCTION public.archive_media_failed_job(BIGINT, UUID, TEXT, TEXT) FROM tugpt_media_worker;
GRANT EXECUTE ON FUNCTION public.archive_media_failed_job(BIGINT, UUID, TEXT, TEXT) TO tugpt_media_worker;

REVOKE ALL ON FUNCTION public.complete_media_job(UUID, TEXT, NUMERIC) FROM tugpt_media_worker;
GRANT EXECUTE ON FUNCTION public.complete_media_job(UUID, TEXT, NUMERIC) TO tugpt_media_worker;

-- ---------------------------------------------------------------------------
-- 3. Worker job-state reads (replace the worker's direct table SELECTs)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_media_job_for_worker(p_job_id UUID)
RETURNS TABLE(
  id UUID,
  organization_id UUID,
  kind TEXT,
  status TEXT,
  prompt TEXT,
  params JSONB,
  prompt_id TEXT,
  attempts INTEGER,
  result_path TEXT,
  pgmq_msg_id BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY
  SELECT j.id, j.organization_id, j.kind, j.status, j.prompt, j.params,
         j.prompt_id, j.attempts, j.result_path, j.pgmq_msg_id
  FROM public.media_generation_jobs AS j
  WHERE j.id = p_job_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.list_media_recovery_jobs()
RETURNS TABLE(
  id UUID,
  organization_id UUID,
  kind TEXT,
  status TEXT,
  prompt TEXT,
  params JSONB,
  prompt_id TEXT,
  attempts INTEGER,
  result_path TEXT,
  pgmq_msg_id BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY
  SELECT j.id, j.organization_id, j.kind, j.status, j.prompt, j.params,
         j.prompt_id, j.attempts, j.result_path, j.pgmq_msg_id
  FROM public.media_generation_jobs AS j
  WHERE j.status = 'processing' AND j.prompt_id IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.get_media_job_for_worker(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_media_job_for_worker(UUID) TO tugpt_media_worker, service_role;

REVOKE ALL ON FUNCTION public.list_media_recovery_jobs() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_media_recovery_jobs() TO tugpt_media_worker, service_role;

-- ---------------------------------------------------------------------------
-- 4. Per-job upload grants
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS private.media_upload_grants (
  id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  job_id UUID NOT NULL REFERENCES public.media_generation_jobs(id) ON DELETE CASCADE,
  object_path TEXT NOT NULL,
  token_hash TEXT NOT NULL
    CHECK (pg_catalog.char_length(token_hash) = 64 AND token_hash ~ '^[0-9a-f]{64}$'),
  expires_at TIMESTAMPTZ NOT NULL,
  redeemed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS media_upload_grants_job_idx
  ON private.media_upload_grants (job_id);
CREATE UNIQUE INDEX IF NOT EXISTS media_upload_grants_token_hash_idx
  ON private.media_upload_grants (token_hash);

-- The grants table is touched only by the two SECURITY DEFINER functions
-- below (running as their owner). Nobody holds a direct grant — not the
-- worker, not service_role.
REVOKE ALL ON private.media_upload_grants FROM PUBLIC, anon, authenticated, service_role, tugpt_media_worker;

CREATE OR REPLACE FUNCTION private.request_media_upload(p_job_id UUID)
RETURNS TABLE(bucket TEXT, object_path TEXT, upload_token TEXT, expires_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_job RECORD;
  v_path TEXT;
  v_token TEXT;
  v_expires TIMESTAMPTZ;
BEGIN
  SELECT * INTO v_job
  FROM public.media_generation_jobs
  WHERE id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MEDIA_JOB_NOT_FOUND' USING ERRCODE = 'P3M01';
  END IF;

  -- Only a job mid-render can receive bytes: a queued job has nothing to
  -- upload, and a terminal job must never gain a result retroactively
  -- (a cancelled job's render is discarded, not stored).
  IF v_job.status <> 'processing' THEN
    RAISE EXCEPTION 'INVALID_MEDIA_JOB_STATE' USING ERRCODE = 'P3M11';
  END IF;

  -- A completed render implies ComfyUI accepted the prompt.
  IF v_job.prompt_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_MEDIA_SUBMISSION' USING ERRCODE = 'P3M07';
  END IF;

  -- The path is derived from the job row — the exact key complete_media_job
  -- will demand — so a grant can only ever name the job's own object,
  -- under its own organization's prefix.
  v_path := v_job.organization_id::text || '/' || v_job.id::text ||
            CASE v_job.kind WHEN 'image' THEN '.png' ELSE '.mp4' END;

  -- A fresh request supersedes any unredeemed grant for the job (the
  -- worker may retry after a failed PUT without accumulating tokens).
  DELETE FROM private.media_upload_grants
  WHERE job_id = p_job_id AND redeemed_at IS NULL;

  v_token := pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', '') ||
             pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', '');
  v_expires := pg_catalog.now() + pg_catalog.make_interval(mins => 10);

  INSERT INTO private.media_upload_grants (job_id, object_path, token_hash, expires_at)
  VALUES (
    p_job_id,
    v_path,
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_token, 'UTF8')), 'hex'),
    v_expires
  );

  RETURN QUERY SELECT 'media'::text, v_path, v_token, v_expires;
END;
$$;

CREATE OR REPLACE FUNCTION public.request_media_upload(p_job_id UUID)
RETURNS TABLE(bucket TEXT, object_path TEXT, upload_token TEXT, expires_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY SELECT * FROM private.request_media_upload(p_job_id);
END;
$$;

CREATE OR REPLACE FUNCTION private.redeem_media_upload_grant(p_token TEXT)
RETURNS TABLE(object_path TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_hash TEXT;
  v_path TEXT;
BEGIN
  IF p_token IS NULL OR p_token !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');

  -- Single-use, enforced atomically: the UPDATE only matches an
  -- unredeemed, unexpired grant, and stamps it in the same statement
  -- that reads the path out.
  UPDATE private.media_upload_grants
  SET redeemed_at = pg_catalog.now()
  WHERE token_hash = v_hash
    AND redeemed_at IS NULL
    AND expires_at > pg_catalog.now()
  RETURNING object_path INTO v_path;

  IF v_path IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY SELECT v_path;
END;
$$;

CREATE OR REPLACE FUNCTION public.redeem_media_upload_grant(p_token TEXT)
RETURNS TABLE(object_path TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY SELECT * FROM private.redeem_media_upload_grant(p_token);
END;
$$;

REVOKE ALL ON FUNCTION private.request_media_upload(UUID) FROM PUBLIC, anon, authenticated, service_role, tugpt_media_worker;
REVOKE ALL ON FUNCTION private.redeem_media_upload_grant(TEXT) FROM PUBLIC, anon, authenticated, service_role, tugpt_media_worker;

REVOKE ALL ON FUNCTION public.request_media_upload(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_media_upload(UUID) TO tugpt_media_worker, service_role;

-- Redemption is the server-side gateway's act, never the worker's: the
-- worker holds the token but cannot turn it into a path itself.
REVOKE ALL ON FUNCTION public.redeem_media_upload_grant(TEXT) FROM PUBLIC, anon, authenticated, tugpt_media_worker;
GRANT EXECUTE ON FUNCTION public.redeem_media_upload_grant(TEXT) TO service_role;
