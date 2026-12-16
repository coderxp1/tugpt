-- transcription_submission_uncertain.test.sql
--
-- Migration 20261129000045: TRANSCRIPTION_SUBMISSION_UNCERTAIN joins the
-- failed_jobs CHECK and the archive RPC allowlist (F4, migration request
-- M1 in AGENT4-F4-EXECUTION-PATHS.md).
--
-- WHAT THIS FILE IS DEFENDING:
--
--   1. The new code is emittable end to end: the archive RPC accepts it,
--      the failed_jobs CHECK stores it, and the job row records it. All
--      three are asserted separately, because the 2026-08-19 defect was
--      precisely a code accepted by one list and rejected by another.
--
--   2. Nothing else moved: an unknown code is still refused by BOTH the
--      RPC (P3I06) and the CHECK (23514), a NULL code is still refused,
--      and every one of the ten pre-existing codes is still accepted --
--      asserted one at a time through the archive path, mirroring A12 in
--      transcription_worker_rpcs.test.sql with the set grown by one.
--
-- Fixtures are built through ingest and process, exactly as in
-- transcription_worker_rpcs.test.sql, so the jobs are the rows production
-- produces. This file uses its own organization (suffix 7c12) so it can
-- share a database with that file without touching its rows.

BEGIN;
SELECT plan(12);

-- --- Fixtures --------------------------------------------------------------

INSERT INTO public.organizations (id, name, slug) VALUES
  ('aaaaaaaa-7c12-0000-0000-000000000001', 'Clínica Uncertain', 'transcription-uncertain-test');

INSERT INTO public.business_profiles (id, organization_id, display_name) VALUES
  ('bbbbbbbb-7c12-0000-0000-000000000001', 'aaaaaaaa-7c12-0000-0000-000000000001', 'Recepción');

INSERT INTO public.whatsapp_connections (
  id, organization_id, business_profile_id, phone_number,
  provider_phone_number_id, status
) VALUES (
  'cccccccc-7c12-0000-0000-000000000001', 'aaaaaaaa-7c12-0000-0000-000000000001',
  'bbbbbbbb-7c12-0000-0000-000000000001', '+34600000012', 'conn-su', 'active'
);

UPDATE public.feature_flags SET is_enabled = true
WHERE organization_id IS NULL AND key IN ('voice_transcription', 'ai_draft_generation');

INSERT INTO public.feature_flags (organization_id, key, is_enabled) VALUES
  ('aaaaaaaa-7c12-0000-0000-000000000001', 'voice_transcription', true);

SELECT public.enable_draft_generation_for_org(
  'aaaaaaaa-7c12-0000-0000-000000000001', 1000);

CREATE FUNCTION pg_temp.deliver_audio(p_key TEXT)
RETURNS UUID
LANGUAGE plpgsql
AS $$
DECLARE
  v_event_id UUID;
  v_message_id UUID;
  v_job_id UUID;
BEGIN
  SELECT webhook_event_id INTO v_event_id
  FROM public.ingest_whatsapp_message_event(
    'conn-su', 'meta', p_key, 'message',
    pg_catalog.encode(pg_catalog.sha256(p_key::bytea), 'hex'),
    p_key, '34600999012', 'audio', NULL,
    '2026-09-05T10:00:00Z'::timestamptz, 'req-' || p_key,
    'media-' || p_key, 'audio/ogg'
  );

  SELECT message_id INTO v_message_id
  FROM public.process_inbound_message(v_event_id);

  SELECT id INTO v_job_id
  FROM public.transcription_jobs
  WHERE source_message_id = v_message_id;

  RETURN v_job_id;
END;
$$;

CREATE FUNCTION pg_temp.only(p_msg_id BIGINT)
RETURNS VOID
LANGUAGE sql
AS $$
  UPDATE pgmq.q_transcription
  SET vt = pg_catalog.now() + interval '1 hour'
  WHERE msg_id <> p_msg_id;

  UPDATE pgmq.q_transcription
  SET vt = pg_catalog.now() - interval '1 second'
  WHERE msg_id = p_msg_id;
$$;

-- ===========================================================================
-- S: the CHECK constraint itself
-- ===========================================================================

SELECT ok(
  pg_catalog.pg_get_constraintdef(oid) LIKE '%TRANSCRIPTION_SUBMISSION_UNCERTAIN%',
  'S1: the failed_jobs CHECK names the new code'
) FROM pg_catalog.pg_constraint
WHERE conname = 'failed_jobs_error_code_check'
  AND conrelid = 'public.failed_jobs'::regclass;

SELECT lives_ok(
  $$INSERT INTO public.failed_jobs (
      job_type, request_id, error_code, attempts, queue_name, pgmq_msg_id)
    VALUES ('TRANSCRIPTION', 'transcribe-su-check', 'TRANSCRIPTION_SUBMISSION_UNCERTAIN',
            1, 'transcription', 9000000045)$$,
  'S2: a direct failed_jobs insert with the new code is stored'
);

SELECT throws_ok(
  $$INSERT INTO public.failed_jobs (
      job_type, request_id, error_code, attempts, queue_name, pgmq_msg_id)
    VALUES ('TRANSCRIPTION', 'transcribe-su-check-bad', 'TRANSCRIPTION_NOT_A_CODE',
            1, 'transcription', 9000000046)$$,
  '23514',
  NULL,
  'S3: a direct failed_jobs insert with an unknown code is refused by the CHECK'
);

-- ===========================================================================
-- U: the archive RPC with the new code, end to end
-- ===========================================================================

CREATE TEMP TABLE _u_job AS SELECT pg_temp.deliver_audio('wamid.su001') AS id;

SELECT pg_temp.only((SELECT pgmq_msg_id FROM public.transcription_jobs
                     WHERE id = (SELECT id FROM _u_job)));

CREATE TEMP TABLE _u_claim AS
SELECT msg_id FROM public.read_transcription_jobs(120, 1) LIMIT 1;

SELECT is(
  (SELECT msg_id FROM _u_claim),
  (SELECT pgmq_msg_id FROM public.transcription_jobs WHERE id = (SELECT id FROM _u_job)),
  'U1: the claim bound the message (control: U2-U4 are about this job)'
);

SELECT results_eq(
  format($$SELECT archived, already_archived
           FROM private.archive_transcription_failed_job(
             %L::bigint, %L::uuid, 'TRANSCRIPTION_SUBMISSION_UNCERTAIN',
             'submission_uncertain:NETWORK_FAILURE')$$,
    (SELECT msg_id FROM _u_claim), (SELECT id FROM _u_job)),
  $$VALUES (true, false)$$,
  'U2: the archive RPC accepts the new code and archives'
);

SELECT is(
  (SELECT error_code FROM public.failed_jobs
   WHERE queue_name = 'transcription' AND pgmq_msg_id = (SELECT msg_id FROM _u_claim)),
  'TRANSCRIPTION_SUBMISSION_UNCERTAIN',
  'U3: the failed_jobs row stores the new code'
);

SELECT is(
  (SELECT error_code FROM public.transcription_jobs WHERE id = (SELECT id FROM _u_job)),
  'TRANSCRIPTION_SUBMISSION_UNCERTAIN',
  'U4: the job row records the new code'
);

SELECT is(
  (SELECT status FROM public.transcription_jobs WHERE id = (SELECT id FROM _u_job)),
  'dead_lettered',
  'U5: the job is dead-lettered, not left in a live state'
);

-- ===========================================================================
-- R: refusals are unchanged
-- ===========================================================================

CREATE TEMP TABLE _r_job AS SELECT pg_temp.deliver_audio('wamid.su002') AS id;

SELECT pg_temp.only((SELECT pgmq_msg_id FROM public.transcription_jobs
                     WHERE id = (SELECT id FROM _r_job)));

CREATE TEMP TABLE _r_claim AS
SELECT msg_id FROM public.read_transcription_jobs(120, 1) LIMIT 1;

SELECT throws_ok(
  format($$SELECT * FROM private.archive_transcription_failed_job(
    %L::bigint, %L::uuid, 'TRANSCRIPTION_NOT_A_CODE')$$,
    (SELECT msg_id FROM _r_claim), (SELECT id FROM _r_job)),
  'P3I06',
  'INVALID_TRANSCRIPTION_FAILURE_CODE',
  'R1: an unknown code is still refused by the RPC allowlist'
);

SELECT throws_ok(
  format($$SELECT * FROM private.archive_transcription_failed_job(
    %L::bigint, %L::uuid, NULL)$$,
    (SELECT msg_id FROM _r_claim), (SELECT id FROM _r_job)),
  'P3I06',
  'INVALID_TRANSCRIPTION_FAILURE_CODE',
  'R2: a NULL code is still refused rather than stored'
);

-- ===========================================================================
-- A: every code, one at a time (A12 of the original file, grown by one)
-- ===========================================================================

CREATE TEMP TABLE _a_codes(code TEXT);
INSERT INTO _a_codes VALUES
  ('TRANSCRIPTION_EXHAUSTED_RETRIES'), ('TRANSCRIPTION_MEDIA_TOO_LARGE'),
  ('TRANSCRIPTION_MEDIA_UNAVAILABLE'), ('TRANSCRIPTION_MEDIA_AUTH_ERROR'),
  ('TRANSCRIPTION_PROVIDER_AUTH_ERROR'), ('TRANSCRIPTION_PROVIDER_CONFIG_ERROR'),
  ('TRANSCRIPTION_PROVIDER_ERROR'), ('TRANSCRIPTION_MALFORMED_RESPONSE'),
  ('TRANSCRIPTION_TIMEOUT'), ('TRANSCRIPTION_INTERNAL_ERROR'),
  ('TRANSCRIPTION_SUBMISSION_UNCERTAIN');

CREATE FUNCTION pg_temp.archive_accepts(p_code TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
DECLARE
  v_job_id UUID;
  v_msg_id BIGINT;
BEGIN
  v_job_id := pg_temp.deliver_audio('wamid.su-code-' || p_code);
  SELECT pgmq_msg_id INTO v_msg_id FROM public.transcription_jobs WHERE id = v_job_id;
  PERFORM pg_temp.only(v_msg_id);
  PERFORM public.read_transcription_jobs(120, 1);
  PERFORM private.archive_transcription_failed_job(v_msg_id, v_job_id, p_code);
  RETURN EXISTS (
    SELECT 1 FROM public.failed_jobs
    WHERE queue_name = 'transcription' AND pgmq_msg_id = v_msg_id AND error_code = p_code);
END;
$$;

SELECT is(
  (SELECT count(*)::int FROM _a_codes WHERE pg_temp.archive_accepts(code)),
  11,
  'A1: all eleven codes (the original ten plus the new one) are accepted and stored'
);

-- ===========================================================================
-- W: the public wrapper the worker actually calls
-- ===========================================================================

CREATE TEMP TABLE _w_job AS SELECT pg_temp.deliver_audio('wamid.su003') AS id;

SELECT pg_temp.only((SELECT pgmq_msg_id FROM public.transcription_jobs
                     WHERE id = (SELECT id FROM _w_job)));

CREATE TEMP TABLE _w_claim AS
SELECT msg_id FROM public.read_transcription_jobs(120, 1) LIMIT 1;

SELECT results_eq(
  format($$SELECT archived, already_archived
           FROM public.archive_transcription_failed_job(
             %L::bigint, %L::uuid, 'TRANSCRIPTION_SUBMISSION_UNCERTAIN')$$,
    (SELECT msg_id FROM _w_claim), (SELECT id FROM _w_job)),
  $$VALUES (true, false)$$,
  'W1: the public wrapper accepts the new code'
);

SELECT finish();
ROLLBACK;
