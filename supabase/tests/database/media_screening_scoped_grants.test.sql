-- media_screening_scoped_grants.test.sql
--
-- Migration 20261129000036 (M1): the scoped GPU media worker
-- (tugpt_media_worker) gains EXECUTE on the screening pair —
-- public.record_media_screening and public.is_feature_enabled — so
-- the common screening gate FUNCTIONS in scoped mode, and nothing
-- else widens.
--
-- WHAT THIS FILE IS DEFENDING:
--
--   1. The grants exist for the scoped role and ONLY there: anon and
--      authenticated still cannot execute either function, the private
--      recording implementation stays out of the worker's reach, and
--      the worker still holds zero table grants.
--
--   2. Scoped-mode screening actually executes end to end AS the
--      scoped role (SET ROLE tugpt_media_worker, the identity the GPU
--      host connects with): the flag reader answers, and a HELD
--      screening decision records + parks the job + settles its queue
--      message; a PASSED decision records and leaves the job
--      processing. Before 036 both calls were permission-denied and
--      the flag reader's error-to-false fallback kept screening
--      silently off in scoped mode.

BEGIN;
SELECT plan(22);

-- --- Fixtures --------------------------------------------------------------

INSERT INTO public.organizations (id, name, slug) VALUES
  ('aaaaaaaa-7d36-0000-0000-0000000000a6', 'Clínica Scoped Screening A', 'scoped-screening-org-a');

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, confirmation_token, recovery_token, email_change_token_new, email_change)
VALUES
  ('00000000-0000-0000-0000-000000000000','11111111-7d36-0000-0000-0000000000a6','authenticated','authenticated','scoped-screening-a@example.com','','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','{}','{}',false,'','','','')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (id, email) VALUES
  ('11111111-7d36-0000-0000-0000000000a6', 'scoped-screening-a@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
  ('aaaaaaaa-7d36-0000-0000-0000000000a6', '11111111-7d36-0000-0000-0000000000a6', 'owner');

-- media_generation on (global + org) so jobs can be enqueued.
INSERT INTO public.feature_flags (organization_id, key, is_enabled)
SELECT NULL, 'media_generation', true
WHERE NOT EXISTS (
  SELECT 1 FROM public.feature_flags
  WHERE organization_id IS NULL AND key = 'media_generation'
);
UPDATE public.feature_flags SET is_enabled = true
WHERE organization_id IS NULL AND key = 'media_generation';
INSERT INTO public.feature_flags (organization_id, key, is_enabled) VALUES
  ('aaaaaaaa-7d36-0000-0000-0000000000a6', 'media_generation', true);

-- Image screening ON for org A (global + org rows) — the operator act
-- that scoped mode must be able to honor after this migration.
UPDATE public.feature_flags SET is_enabled = true
WHERE organization_id IS NULL AND key = 'media_image_screening';
INSERT INTO public.feature_flags (organization_id, key, is_enabled) VALUES
  ('aaaaaaaa-7d36-0000-0000-0000000000a6', 'media_image_screening', true);

CREATE OR REPLACE FUNCTION pg_temp.enq_scoped(p_key TEXT)
RETURNS TABLE(job_id UUID, already_exists BOOLEAN, pgmq_msg_id BIGINT)
LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY
  SELECT r.job_id, r.already_exists, r.pgmq_msg_id
  FROM public.enqueue_media_job(
    '11111111-7d36-0000-0000-0000000000a6'::uuid,
    'aaaaaaaa-7d36-0000-0000-0000000000a6'::uuid,
    'image', 'Un cartel para la clínica', '{}'::jsonb, p_key) AS r;
END;
$$;

-- --- G: grant posture --------------------------------------------------------

SELECT ok(has_function_privilege('tugpt_media_worker',
  'public.record_media_screening(uuid, bigint, text, text, numeric, text, text)', 'EXECUTE'),
  'G1: tugpt_media_worker can execute public.record_media_screening');
SELECT ok(has_function_privilege('tugpt_media_worker',
  'public.is_feature_enabled(uuid, text)', 'EXECUTE'),
  'G2: tugpt_media_worker can execute public.is_feature_enabled');
SELECT ok(NOT has_function_privilege('anon',
  'public.record_media_screening(uuid, bigint, text, text, numeric, text, text)', 'EXECUTE'),
  'G3: anon still cannot execute record_media_screening');
SELECT ok(NOT has_function_privilege('authenticated',
  'public.record_media_screening(uuid, bigint, text, text, numeric, text, text)', 'EXECUTE'),
  'G4: authenticated still cannot execute record_media_screening');
SELECT ok(NOT has_function_privilege('anon',
  'public.is_feature_enabled(uuid, text)', 'EXECUTE'),
  'G5: anon still cannot execute is_feature_enabled');
SELECT ok(NOT has_function_privilege('authenticated',
  'public.is_feature_enabled(uuid, text)', 'EXECUTE'),
  'G6: authenticated still cannot execute is_feature_enabled');
SELECT ok(has_function_privilege('service_role',
  'public.record_media_screening(uuid, bigint, text, text, numeric, text, text)', 'EXECUTE'),
  'G7: service_role keeps record_media_screening');
SELECT ok(has_function_privilege('service_role',
  'public.is_feature_enabled(uuid, text)', 'EXECUTE'),
  'G8: service_role keeps is_feature_enabled');
SELECT ok(NOT has_function_privilege('tugpt_media_worker',
  'private.record_media_screening(uuid, bigint, text, text, numeric, text, text)', 'EXECUTE'),
  'G9: the private recording implementation stays out of the scoped role''s reach');
SELECT ok(NOT has_table_privilege('tugpt_media_worker',
  'public.media_generation_jobs', 'SELECT'),
  'G10: the scoped role still holds zero table grants on the jobs table');

-- --- F: scoped-mode screening executes end to end ----------------------------

SELECT lives_ok($$SELECT pg_temp.enq_scoped('w1')$$, 'F1: enqueue w1');
SELECT is((SELECT count(*)::int FROM public.read_media_jobs(600, 10)), 1,
  'F2: w1 claimed (processing)');

-- The scoped role holds zero table grants BY DESIGN, so the job's id /
-- msg id are captured into settings BEFORE the role switch — the calls
-- below name no table at all, exactly like the real scoped client.
SELECT set_config('tugpt.w1_id',
  (SELECT id::text FROM public.media_generation_jobs WHERE idempotency_key = 'w1'), true);
SELECT set_config('tugpt.w1_msg',
  (SELECT pgmq_msg_id::text FROM public.media_generation_jobs WHERE idempotency_key = 'w1'), true);
SELECT set_config('tugpt.w1_key',
  (SELECT organization_id::text || '/' || id::text || '.screening.png'
   FROM public.media_generation_jobs WHERE idempotency_key = 'w1'), true);

SET LOCAL ROLE tugpt_media_worker;

SELECT is(
  public.is_feature_enabled('aaaaaaaa-7d36-0000-0000-0000000000a6'::uuid, 'media_image_screening'),
  true, 'F3: as the scoped role, the enabled image screening flag resolves true');
SELECT is(
  public.is_feature_enabled('aaaaaaaa-7d36-0000-0000-0000000000a6'::uuid, 'media_video_screening'),
  false, 'F4: as the scoped role, the video screening flag still resolves false');
SELECT is(
  public.record_media_screening(
    current_setting('tugpt.w1_id')::uuid,
    current_setting('tugpt.w1_msg')::bigint,
    'MEDIA_SCREENING_HELD', 'review', 0.954,
    'Falconsai/nsfw_image_detection@96cb0d0342c7afb80cab76ecc58b265fa44da256',
    current_setting('tugpt.w1_key')),
  'held', 'F5: as the scoped role, a HELD screening decision executes and returns held');

RESET ROLE;

SELECT is(
  (SELECT status FROM public.media_generation_jobs WHERE idempotency_key = 'w1'),
  'held', 'F6: the scoped-recorded job is parked in held');
SELECT is(
  (SELECT screening_outcome FROM public.media_generation_jobs WHERE idempotency_key = 'w1'),
  'MEDIA_SCREENING_HELD', 'F7: the screening outcome is recorded on the job row');
SELECT is(
  (SELECT count(*)::int FROM pgmq.q_media_jobs
   WHERE msg_id = (SELECT pgmq_msg_id FROM public.media_generation_jobs
                   WHERE idempotency_key = 'w1')),
  0, 'F8: the held job''s queue message is settled in the same transaction');

-- PASSED path as the scoped role: records only, job stays processing.
SELECT lives_ok($$SELECT pg_temp.enq_scoped('w2')$$, 'F9: enqueue w2');
SELECT is((SELECT count(*)::int FROM public.read_media_jobs(600, 10)), 1,
  'F10: w2 claimed (processing)');

SELECT set_config('tugpt.w2_id',
  (SELECT id::text FROM public.media_generation_jobs WHERE idempotency_key = 'w2'), true);
SELECT set_config('tugpt.w2_msg',
  (SELECT pgmq_msg_id::text FROM public.media_generation_jobs WHERE idempotency_key = 'w2'), true);

SET LOCAL ROLE tugpt_media_worker;

SELECT is(
  public.record_media_screening(
    current_setting('tugpt.w2_id')::uuid,
    current_setting('tugpt.w2_msg')::bigint,
    'MEDIA_SCREENING_PASSED', 'pass', 0.001,
    'Falconsai/nsfw_image_detection@96cb0d0342c7afb80cab76ecc58b265fa44da256', NULL),
  'recorded', 'F11: as the scoped role, a PASSED screening decision records');

RESET ROLE;

SELECT is(
  (SELECT status FROM public.media_generation_jobs WHERE idempotency_key = 'w2'),
  'processing', 'F12: a passed job stays processing for delivery');

SELECT * FROM finish();
ROLLBACK;
