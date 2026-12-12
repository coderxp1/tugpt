-- media_worker_role.test.sql
--
-- Migration 20261129000016: the scoped GPU media worker identity.
--
-- WHAT THIS FILE IS DEFENDING, in descending order of cost:
--
--   1. The GPU host's credential stops being a project-wide master key.
--      tugpt_media_worker can execute the six lifecycle RPCs (and the
--      worker job-state reads + upload-grant request this migration
--      adds) and NOTHING else in the media surface: no enqueue, submit,
--      cancel or skip, no redemption, and zero privileges on any table —
--      asserted both as catalog facts (has_*_privilege) and as live
--      42501 refusals under SET LOCAL ROLE.
--
--   2. Cross-organization completion stays impossible even for the
--      legitimate worker identity: complete_media_job under the worker
--      role refuses another org's result path (P3M15) in both
--      directions, while the job's own path succeeds — every negative
--      is paired with its positive control (the fixture trap rule).
--
--   3. The upload grant cannot be abused: it is refused for a completed
--      job (P3M11) and an unknown job (P3M01), its stored path is the
--      canonical <org>/<job>.<ext> derived server-side, redemption is
--      single-use, and the worker role itself cannot redeem (42501) —
--      redemption is the server-side gateway's act.
--
-- Job fixtures are inserted directly in 'processing' with a recorded
-- prompt_id: this suite's subject is the role, not the enqueue/claim
-- cycle (media_worker_rpcs.test.sql owns that, as service_role).

BEGIN;
SELECT plan(44);

-- --- Fixtures ---------------------------------------------------------------

INSERT INTO public.organizations (id, name, slug) VALUES
  ('aaaaaaaa-7d16-0000-0000-0000000000a1', 'Clínica Worker A', 'worker-role-org-a'),
  ('aaaaaaaa-7d16-0000-0000-0000000000b1', 'Clínica Worker B', 'worker-role-org-b');

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, confirmation_token, recovery_token, email_change_token_new, email_change)
VALUES
  ('00000000-0000-0000-0000-000000000000','11111111-7d16-0000-0000-0000000000a1','authenticated','authenticated','worker-a@example.com','','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','{}','{}',false,'','','',''),
  ('00000000-0000-0000-0000-000000000000','11111111-7d16-0000-0000-0000000000b1','authenticated','authenticated','worker-b@example.com','','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','{}','{}',false,'','','','')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (id, email) VALUES
  ('11111111-7d16-0000-0000-0000000000a1', 'worker-a@example.com'),
  ('11111111-7d16-0000-0000-0000000000b1', 'worker-b@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
  ('aaaaaaaa-7d16-0000-0000-0000000000a1', '11111111-7d16-0000-0000-0000000000a1', 'owner'),
  ('aaaaaaaa-7d16-0000-0000-0000000000b1', '11111111-7d16-0000-0000-0000000000b1', 'owner');

-- Two jobs mid-render: claimed (processing) with a recorded submission.
INSERT INTO public.media_generation_jobs
  (id, organization_id, kind, status, prompt, params, prompt_id, created_by)
VALUES
  ('7d160000-0000-4000-8000-0000000000a1', 'aaaaaaaa-7d16-0000-0000-0000000000a1',
   'image', 'processing', 'Un cartel para la clínica', '{}'::jsonb, 'prompt-a',
   '11111111-7d16-0000-0000-0000000000a1'),
  ('7d160000-0000-4000-8000-0000000000b1', 'aaaaaaaa-7d16-0000-0000-0000000000b1',
   'image', 'processing', 'Un cartel para la clínica', '{}'::jsonb, 'prompt-b',
   '11111111-7d16-0000-0000-0000000000b1');

-- A live upload grant for job B, minted in the owner context, so the
-- redemption assertions below have a real token to spend.
CREATE TEMP TABLE _grant AS
SELECT * FROM public.request_media_upload('7d160000-0000-4000-8000-0000000000b1');

-- Role-switch helpers: set_config('role', ..., true) is SET LOCAL ROLE,
-- usable inside a function (the PostgREST mechanism), so count-shaped
-- assertions can run under the worker identity too.
CREATE OR REPLACE FUNCTION pg_temp.worker_get_count(p_job UUID)
RETURNS INT LANGUAGE plpgsql AS $$
DECLARE v_count INT;
BEGIN
  PERFORM set_config('role', 'tugpt_media_worker', true);
  SELECT count(*)::int INTO v_count FROM public.get_media_job_for_worker(p_job);
  PERFORM set_config('role', 'postgres', true);
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION pg_temp.worker_recovery_count()
RETURNS INT LANGUAGE plpgsql AS $$
DECLARE v_count INT;
BEGIN
  PERFORM set_config('role', 'tugpt_media_worker', true);
  SELECT count(*)::int INTO v_count FROM public.list_media_recovery_jobs();
  PERFORM set_config('role', 'postgres', true);
  RETURN v_count;
END;
$$;

-- --- 1. Role shape ----------------------------------------------------------

SELECT ok(
  (SELECT NOT rolcanlogin AND NOT rolinherit AND NOT rolsuper
          AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolbypassrls
          AND rolconnlimit = 4
     FROM pg_roles WHERE rolname = 'tugpt_media_worker')
  AND NOT EXISTS (
    SELECT 1 FROM pg_auth_members
    WHERE member = (SELECT oid FROM pg_roles WHERE rolname = 'tugpt_media_worker')),
  'role exists: NOLOGIN, NOINHERIT, no powers, connection limit 4, member of nothing');

SELECT ok(
  EXISTS (
    SELECT 1 FROM pg_db_role_setting
    WHERE setrole = (SELECT oid FROM pg_roles WHERE rolname = 'tugpt_media_worker')
      AND setconfig @> ARRAY['statement_timeout=30s']),
  'role carries statement_timeout=30s');

SELECT ok(has_schema_privilege('tugpt_media_worker', 'public', 'USAGE'),
  'worker may use schema public (function resolution only)');
SELECT ok(NOT has_schema_privilege('tugpt_media_worker', 'pgmq', 'USAGE'),
  'worker has no access to schema pgmq');

-- --- 2. Function privileges: the six lifecycle RPCs, and only those ---------

SELECT ok(has_function_privilege('tugpt_media_worker', 'public.read_media_jobs(integer, integer)', 'EXECUTE'),
  'worker can execute read_media_jobs');
SELECT ok(has_function_privilege('tugpt_media_worker', 'public.set_media_visibility(bigint, integer)', 'EXECUTE'),
  'worker can execute set_media_visibility');
SELECT ok(has_function_privilege('tugpt_media_worker', 'public.delete_media_job(bigint)', 'EXECUTE'),
  'worker can execute delete_media_job');
SELECT ok(has_function_privilege('tugpt_media_worker', 'public.record_media_submission(uuid, text)', 'EXECUTE'),
  'worker can execute record_media_submission');
SELECT ok(has_function_privilege('tugpt_media_worker', 'public.archive_media_failed_job(bigint, uuid, text, text)', 'EXECUTE'),
  'worker can execute archive_media_failed_job');
SELECT ok(has_function_privilege('tugpt_media_worker', 'public.complete_media_job(uuid, text, numeric)', 'EXECUTE'),
  'worker can execute complete_media_job');

SELECT ok(has_function_privilege('tugpt_media_worker', 'public.request_media_upload(uuid)', 'EXECUTE'),
  'worker can execute request_media_upload');
SELECT ok(has_function_privilege('tugpt_media_worker', 'public.get_media_job_for_worker(uuid)', 'EXECUTE'),
  'worker can execute get_media_job_for_worker');
SELECT ok(has_function_privilege('tugpt_media_worker', 'public.list_media_recovery_jobs()', 'EXECUTE'),
  'worker can execute list_media_recovery_jobs');

SELECT ok(NOT has_function_privilege('tugpt_media_worker', 'public.enqueue_media_job(uuid, uuid, text, text, jsonb, text)', 'EXECUTE'),
  'worker cannot execute enqueue_media_job');
SELECT ok(NOT has_function_privilege('tugpt_media_worker', 'public.submit_media_job(uuid, uuid, text, text, jsonb, text)', 'EXECUTE'),
  'worker cannot execute submit_media_job');
SELECT ok(NOT has_function_privilege('tugpt_media_worker', 'public.cancel_media_job(uuid, uuid, text)', 'EXECUTE'),
  'worker cannot execute cancel_media_job');
SELECT ok(NOT has_function_privilege('tugpt_media_worker', 'public.skip_media_job(uuid, bigint, text)', 'EXECUTE'),
  'worker cannot execute skip_media_job');
SELECT ok(NOT has_function_privilege('tugpt_media_worker', 'public.redeem_media_upload_grant(text)', 'EXECUTE'),
  'worker cannot execute redeem_media_upload_grant (redemption is the gateway''s act)');
SELECT ok(
  NOT has_function_privilege('authenticated', 'public.request_media_upload(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.request_media_upload(uuid)', 'EXECUTE'),
  'customers cannot request upload grants');

-- --- 3. Zero table privileges ------------------------------------------------

SELECT ok(NOT has_table_privilege('tugpt_media_worker', 'public.media_generation_jobs', 'SELECT'),
  'worker cannot SELECT media_generation_jobs');
SELECT ok(NOT has_table_privilege('tugpt_media_worker', 'public.media_generation_jobs', 'INSERT'),
  'worker cannot INSERT media_generation_jobs');
SELECT ok(NOT has_table_privilege('tugpt_media_worker', 'public.media_generation_jobs', 'UPDATE'),
  'worker cannot UPDATE media_generation_jobs');
SELECT ok(NOT has_table_privilege('tugpt_media_worker', 'public.media_generation_jobs', 'DELETE'),
  'worker cannot DELETE media_generation_jobs');
SELECT ok(NOT has_table_privilege('tugpt_media_worker', 'public.failed_jobs', 'SELECT'),
  'worker cannot SELECT failed_jobs');
SELECT ok(NOT has_table_privilege('tugpt_media_worker', 'private.media_upload_grants', 'SELECT'),
  'worker cannot SELECT the upload grants table');
SELECT ok(NOT has_table_privilege('tugpt_media_worker', 'storage.objects', 'SELECT'),
  'worker cannot SELECT storage.objects (no storage access at all)');

-- --- 4. Redemption is single-use (service context) ---------------------------

SELECT is(
  (SELECT object_path FROM public.redeem_media_upload_grant((SELECT upload_token FROM _grant))),
  'aaaaaaaa-7d16-0000-0000-0000000000b1/7d160000-0000-4000-8000-0000000000b1.png',
  'redeeming a live grant returns the job''s canonical object path');
SELECT is(
  (SELECT count(*)::int FROM public.redeem_media_upload_grant((SELECT upload_token FROM _grant))),
  0,
  'the same token cannot be redeemed twice');

-- --- 5. Live behaviour under the worker role ---------------------------------

SELECT lives_ok(
  $$SET LOCAL ROLE tugpt_media_worker; SELECT * FROM public.read_media_jobs(600, 1); RESET ROLE$$,
  'worker can claim through read_media_jobs');

SELECT throws_ok(
  $$SET LOCAL ROLE tugpt_media_worker; SELECT id FROM public.media_generation_jobs LIMIT 1$$,
  '42501', NULL,
  'worker cannot read the jobs table directly');
SELECT throws_ok(
  $$SET LOCAL ROLE tugpt_media_worker; UPDATE public.media_generation_jobs SET status = 'cancelled' WHERE id = '7d160000-0000-4000-8000-0000000000b1'$$,
  '42501', NULL,
  'worker cannot write the jobs table directly');
SELECT throws_ok(
  $$SET LOCAL ROLE tugpt_media_worker; SELECT id FROM private.media_upload_grants LIMIT 1$$,
  '42501', NULL,
  'worker cannot read the grants table directly');

-- Cross-organization completion: both wrong directions refused by the
-- database (P3M15), not by worker honesty.
SELECT throws_ok(
  $$SET LOCAL ROLE tugpt_media_worker; SELECT public.complete_media_job('7d160000-0000-4000-8000-0000000000b1', 'aaaaaaaa-7d16-0000-0000-0000000000a1/7d160000-0000-4000-8000-0000000000b1.png', NULL)$$,
  'P3M15', NULL,
  'worker cannot complete org B''s job under org A''s prefix');
SELECT throws_ok(
  $$SET LOCAL ROLE tugpt_media_worker; SELECT public.complete_media_job('7d160000-0000-4000-8000-0000000000a1', 'aaaaaaaa-7d16-0000-0000-0000000000b1/7d160000-0000-4000-8000-0000000000b1.png', NULL)$$,
  'P3M15', NULL,
  'worker cannot complete org A''s job with org B''s object key');

-- Positive control: the job's own path completes under the worker role.
SELECT lives_ok(
  $$SET LOCAL ROLE tugpt_media_worker; SELECT public.complete_media_job('7d160000-0000-4000-8000-0000000000a1', 'aaaaaaaa-7d16-0000-0000-0000000000a1/7d160000-0000-4000-8000-0000000000a1.png', 12.5); RESET ROLE$$,
  'worker completes org A''s job with its own canonical path');
SELECT is(
  (SELECT status FROM public.media_generation_jobs WHERE id = '7d160000-0000-4000-8000-0000000000a1'),
  'completed',
  'the completion landed');

-- Upload grants under the worker role.
SELECT throws_ok(
  $$SET LOCAL ROLE tugpt_media_worker; SELECT * FROM public.request_media_upload('7d160000-0000-4000-8000-0000000000a1')$$,
  'P3M11', NULL,
  'no upload grant for a completed job');
SELECT lives_ok(
  $$SET LOCAL ROLE tugpt_media_worker; SELECT * FROM public.request_media_upload('7d160000-0000-4000-8000-0000000000b1'); RESET ROLE$$,
  'worker can request an upload grant for the job it is completing');
SELECT is(
  (SELECT object_path FROM private.media_upload_grants
    WHERE job_id = '7d160000-0000-4000-8000-0000000000b1' AND redeemed_at IS NULL),
  'aaaaaaaa-7d16-0000-0000-0000000000b1/7d160000-0000-4000-8000-0000000000b1.png',
  'the grant''s stored path is the canonical key, derived server-side');
SELECT throws_ok(
  $$SET LOCAL ROLE tugpt_media_worker; SELECT * FROM public.request_media_upload('7d160000-0000-4000-8000-00000000dead')$$,
  'P3M01', NULL,
  'no upload grant for an unknown job');
SELECT throws_ok(
  $$SET LOCAL ROLE tugpt_media_worker; SELECT * FROM public.redeem_media_upload_grant('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')$$,
  '42501', NULL,
  'worker cannot redeem upload grants');

-- Job-state reads under the worker role.
SELECT is(pg_temp.worker_get_count('7d160000-0000-4000-8000-0000000000b1'), 1,
  'worker reads its job state through get_media_job_for_worker');
SELECT is(pg_temp.worker_get_count('7d160000-0000-4000-8000-00000000dead'), 0,
  'an unknown job id reads as no row, not an error');
SELECT is(pg_temp.worker_recovery_count(), 1,
  'recovery scan sees exactly the one still-processing job');

SELECT * FROM finish();
ROLLBACK;
