-- media_progress_metadata.test.sql
--
-- Migration 20261129000015: provider-reported generation progress and
-- ffprobe ingest metadata on media_generation_jobs.
--
-- WHAT THIS FILE IS DEFENDING:
--
--   1. Honest progress. progress_percent is NULL unless a provider
--      figure was recorded — the column default and the RPC both refuse
--      to invent one — and a recorded figure never moves BACKWARDS: a
--      stale poll reporting less than the recorded value leaves the
--      customer's number where it was (monotonic GREATEST in the RPC).
--
--   2. State discipline. Progress and metadata writes land only on a
--      claimed ('processing') job: a queued job has nothing to report,
--      and a terminal job's record is final — metadata can never be
--      attached after completion, which is what makes the ingest
--      verification record trustworthy.
--
--   3. The media surface stays service_role-only: anon/authenticated
--      hold no EXECUTE on either new RPC.
--
-- Fixtures insert job rows directly in the states under test: the RPCs
-- own no claim/enqueue behaviour (that cycle is media_worker_rpcs'
-- subject), so driving the full queue cycle here would test that file's
-- machinery, not this migration's.

BEGIN;
SELECT plan(33);

-- --- Fixtures --------------------------------------------------------------

INSERT INTO public.organizations (id, name, slug) VALUES
  ('aaaaaaaa-7c15-0000-0000-0000000000a1', 'Clínica Progreso', 'media-progress-org'),
  ('aaaaaaaa-7c15-0000-0000-0000000000a2', 'Clínica Progreso Dos', 'media-progress-org-2');

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, confirmation_token, recovery_token, email_change_token_new, email_change)
VALUES
  ('00000000-0000-0000-0000-000000000000','11111111-7c15-0000-0000-0000000000a1','authenticated','authenticated','progress-a@example.com','','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','{}','{}',false,'','','','')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (id, email) VALUES
  ('11111111-7c15-0000-0000-0000000000a1', 'progress-a@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
  ('aaaaaaaa-7c15-0000-0000-0000000000a1', '11111111-7c15-0000-0000-0000000000a1', 'owner');

-- One job per state the RPCs distinguish. The queued job lives in the second
-- organization: media_generation_jobs_one_active_per_org (20260927000001)
-- allows only ONE active-state (queued/processing/submission_uncertain) job
-- per organization, so a processing and a queued job cannot share one.
INSERT INTO public.media_generation_jobs (id, organization_id, kind, status, prompt, created_by, prompt_id) VALUES
  ('bbbbbbbb-7c15-0000-0000-0000000000d1', 'aaaaaaaa-7c15-0000-0000-0000000000a1', 'video', 'processing', 'Un video de progreso', '11111111-7c15-0000-0000-0000000000a1', 'sess-1'),
  ('bbbbbbbb-7c15-0000-0000-0000000000d2', 'aaaaaaaa-7c15-0000-0000-0000000000a2', 'video', 'queued',     'Un video en cola',     '11111111-7c15-0000-0000-0000000000a1', NULL),
  ('bbbbbbbb-7c15-0000-0000-0000000000d3', 'aaaaaaaa-7c15-0000-0000-0000000000a1', 'video', 'completed',  'Un video terminado',   '11111111-7c15-0000-0000-0000000000a1', 'sess-3');

-- --- Columns ---------------------------------------------------------------

SELECT has_column('public', 'media_generation_jobs', 'progress_percent', 'progress_percent column exists');
SELECT has_column('public', 'media_generation_jobs', 'progress_stage', 'progress_stage column exists');
SELECT has_column('public', 'media_generation_jobs', 'result_metadata', 'result_metadata column exists');

SELECT throws_ok(
  $$INSERT INTO public.media_generation_jobs (organization_id, kind, status, prompt, created_by, progress_percent)
    VALUES ('aaaaaaaa-7c15-0000-0000-0000000000a1', 'video', 'queued', 'x', '11111111-7c15-0000-0000-0000000000a1', 101)$$,
  '23514', NULL, 'the column CHECK refuses a percent above 100 at insert time');

-- --- record_media_progress ---------------------------------------------------

SELECT lives_ok(
  $$SELECT public.record_media_progress('bbbbbbbb-7c15-0000-0000-0000000000d1', 40::smallint, 'generating')$$,
  'progress records on a processing job');
SELECT is(progress_percent, 40::smallint, 'the reported percent is recorded verbatim')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c15-0000-0000-0000000000d1';
SELECT is(progress_stage, 'generating', 'the reported stage is recorded')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c15-0000-0000-0000000000d1';

SELECT lives_ok(
  $$SELECT public.record_media_progress('bbbbbbbb-7c15-0000-0000-0000000000d1', 25::smallint, 'generating')$$,
  'a lower later report is accepted without error');
SELECT is(progress_percent, 40::smallint, '...but the recorded percent never moves backwards')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c15-0000-0000-0000000000d1';

SELECT lives_ok(
  $$SELECT public.record_media_progress('bbbbbbbb-7c15-0000-0000-0000000000d1', 65::smallint, NULL)$$,
  'a higher report records');
SELECT is(progress_percent, 65::smallint, 'the higher percent replaces the lower one')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c15-0000-0000-0000000000d1';

SELECT lives_ok(
  $$SELECT public.record_media_progress('bbbbbbbb-7c15-0000-0000-0000000000d1', NULL, 'delivering')$$,
  'a stage-only update records (provider without a progress figure)');
SELECT is(progress_percent, 65::smallint, 'a stage-only update leaves the percent untouched')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c15-0000-0000-0000000000d1';
SELECT is(progress_stage, 'delivering', '...and updates the stage')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c15-0000-0000-0000000000d1';

SELECT throws_ok(
  $$SELECT public.record_media_progress('bbbbbbbb-7c15-0000-0000-0000000000d1', 101::smallint, NULL)$$,
  'P3M12', 'INVALID_MEDIA_PARAMS', 'a percent above 100 is refused');
SELECT throws_ok(
  $$SELECT public.record_media_progress('bbbbbbbb-7c15-0000-0000-0000000000d1', -1::smallint, NULL)$$,
  'P3M12', 'INVALID_MEDIA_PARAMS', 'a negative percent is refused');
SELECT throws_ok(
  $$SELECT public.record_media_progress('bbbbbbbb-7c15-0000-0000-0000000000d1', NULL, NULL)$$,
  'P3M12', 'INVALID_MEDIA_PARAMS', 'an empty progress write is refused');
SELECT throws_ok(
  $$SELECT public.record_media_progress('bbbbbbbb-7c15-0000-0000-0000000000d1', NULL, repeat('x', 65))$$,
  'P3M12', 'INVALID_MEDIA_PARAMS', 'an over-long stage label is refused');
SELECT throws_ok(
  $$SELECT public.record_media_progress('bbbbbbbb-7c15-0000-0000-0000000000d2', 10::smallint, 'generating')$$,
  'P3M11', 'INVALID_MEDIA_JOB_STATE', 'a queued job accepts no progress');
SELECT throws_ok(
  $$SELECT public.record_media_progress('bbbbbbbb-7c15-0000-0000-0000000000d3', 100::smallint, NULL)$$,
  'P3M11', 'INVALID_MEDIA_JOB_STATE', 'a completed job accepts no progress');
SELECT throws_ok(
  $$SELECT public.record_media_progress('bbbbbbbb-7c15-0000-0000-000000000099', 10::smallint, NULL)$$,
  'P3M01', 'MEDIA_JOB_NOT_FOUND', 'an unknown job is refused');

-- --- record_media_result_metadata --------------------------------------------

SELECT lives_ok(
  $$SELECT public.record_media_result_metadata('bbbbbbbb-7c15-0000-0000-0000000000d1',
      '{"durationSeconds": 30.04, "width": 1080, "height": 1920, "hasAudio": true}'::jsonb)$$,
  'probe metadata records on a processing job');
SELECT is(result_metadata ->> 'hasAudio', 'true', 'the recorded metadata is readable back')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c15-0000-0000-0000000000d1';

SELECT throws_ok(
  $$SELECT public.record_media_result_metadata('bbbbbbbb-7c15-0000-0000-0000000000d1', '[1,2]'::jsonb)$$,
  'P3M12', 'INVALID_MEDIA_PARAMS', 'non-object metadata is refused');
SELECT throws_ok(
  $$SELECT public.record_media_result_metadata('bbbbbbbb-7c15-0000-0000-0000000000d1', NULL)$$,
  'P3M12', 'INVALID_MEDIA_PARAMS', 'NULL metadata is refused');
SELECT throws_ok(
  $$SELECT public.record_media_result_metadata('bbbbbbbb-7c15-0000-0000-0000000000d3', '{}'::jsonb)$$,
  'P3M11', 'INVALID_MEDIA_JOB_STATE', 'a completed job accepts no metadata (its record is final)');
SELECT throws_ok(
  $$SELECT public.record_media_result_metadata('bbbbbbbb-7c15-0000-0000-000000000099', '{}'::jsonb)$$,
  'P3M01', 'MEDIA_JOB_NOT_FOUND', 'an unknown job is refused');

-- --- Grants ------------------------------------------------------------------

SELECT ok(NOT has_function_privilege('anon', 'public.record_media_progress(uuid, smallint, text)', 'EXECUTE'),
  'anon cannot execute record_media_progress');
SELECT ok(NOT has_function_privilege('authenticated', 'public.record_media_progress(uuid, smallint, text)', 'EXECUTE'),
  'authenticated cannot execute record_media_progress');
SELECT ok(has_function_privilege('service_role', 'public.record_media_progress(uuid, smallint, text)', 'EXECUTE'),
  'service_role can execute record_media_progress');
SELECT ok(NOT has_function_privilege('anon', 'public.record_media_result_metadata(uuid, jsonb)', 'EXECUTE'),
  'anon cannot execute record_media_result_metadata');
SELECT ok(NOT has_function_privilege('authenticated', 'public.record_media_result_metadata(uuid, jsonb)', 'EXECUTE'),
  'authenticated cannot execute record_media_result_metadata');
SELECT ok(has_function_privilege('service_role', 'public.record_media_result_metadata(uuid, jsonb)', 'EXECUTE'),
  'service_role can execute record_media_result_metadata');

SELECT * FROM finish();
ROLLBACK;
