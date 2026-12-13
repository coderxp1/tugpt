-- media_screening_review_rpc.test.sql
--
-- Migration 20261129000037 (M3): the append-only media_screening_reviews
-- table and the review_media_screening_hold SECURITY DEFINER RPC that
-- makes a held-artifact review decision — transition + decision
-- record — atomic, with reviewer authorization enforced SERVER-SIDE.
--
-- WHAT THIS FILE IS DEFENDING, in descending order of cost:
--
--   1. An unauthorized decision. The RPC resolves the caller's role
--      in the JOB'S organization from organization_members: a
--      non-member, a plain (viewer) member, and another org's owner
--      all fail closed with 42501 and write nothing (N1-N3), while
--      the other org's owner deciding their OWN org's job succeeds
--      (X1) — the gate is per-job-org, not a global reviewer list.
--
--   2. A decision without its record, or a record without the
--      decision. Release and reject each produce exactly one review
--      row atomically with the transition (R/V sections); when the
--      record insert is made to fail by injection, the job stays
--      held with no result_path and no review row (A section).
--
--   3. A rewritten history. The reviews table refuses UPDATE and
--      DELETE by trigger (P3M16) for every role, and no API role can
--      insert into it directly — the RPC is the only writer.
--
--   4. State-machine escapes: unknown job (P3M01), non-held job
--      (P3M11), a second decision (P3M11, still exactly one record),
--      release with no preserved artifact (P3M17), release with a
--      result path that is not the job's canonical deliverable key
--      (P3M15), blank reason / unknown decision (22023).

BEGIN;
SELECT plan(53);

-- --- Fixtures --------------------------------------------------------------

INSERT INTO public.organizations (id, name, slug) VALUES
  ('aaaaaaaa-7d37-0000-0000-0000000000a7', 'Clínica Review A', 'review-test-org-a'),
  ('aaaaaaaa-7d37-0000-0000-0000000000b7', 'Clínica Review B', 'review-test-org-b');

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, confirmation_token, recovery_token, email_change_token_new, email_change)
VALUES
  ('00000000-0000-0000-0000-000000000000','11111111-7d37-0000-0000-0000000000a7','authenticated','authenticated','review-owner-a@example.com','','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','{}','{}',false,'','','',''),
  ('00000000-0000-0000-0000-000000000000','22222222-7d37-0000-0000-0000000000a7','authenticated','authenticated','review-admin-a@example.com','','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','{}','{}',false,'','','',''),
  ('00000000-0000-0000-0000-000000000000','33333333-7d37-0000-0000-0000000000a7','authenticated','authenticated','review-viewer-a@example.com','','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','{}','{}',false,'','','',''),
  ('00000000-0000-0000-0000-000000000000','44444444-7d37-0000-0000-0000000000b7','authenticated','authenticated','review-owner-b@example.com','','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','{}','{}',false,'','','',''),
  ('00000000-0000-0000-0000-000000000000','55555555-7d37-0000-0000-0000000000c7','authenticated','authenticated','review-stranger@example.com','','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','{}','{}',false,'','','','')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (id, email) VALUES
  ('11111111-7d37-0000-0000-0000000000a7', 'review-owner-a@example.com'),
  ('22222222-7d37-0000-0000-0000000000a7', 'review-admin-a@example.com'),
  ('33333333-7d37-0000-0000-0000000000a7', 'review-viewer-a@example.com'),
  ('44444444-7d37-0000-0000-0000000000b7', 'review-owner-b@example.com'),
  ('55555555-7d37-0000-0000-0000000000c7', 'review-stranger@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
  ('aaaaaaaa-7d37-0000-0000-0000000000a7', '11111111-7d37-0000-0000-0000000000a7', 'owner'),
  ('aaaaaaaa-7d37-0000-0000-0000000000a7', '22222222-7d37-0000-0000-0000000000a7', 'admin'),
  ('aaaaaaaa-7d37-0000-0000-0000000000a7', '33333333-7d37-0000-0000-0000000000a7', 'viewer'),
  ('aaaaaaaa-7d37-0000-0000-0000000000b7', '44444444-7d37-0000-0000-0000000000b7', 'owner');

-- Held jobs (the state record_media_screening parks them in), plus a
-- completed job and an artifact-less held job.
INSERT INTO public.media_generation_jobs (
  id, organization_id, kind, status, prompt, created_by,
  screening_outcome, screening_band, screening_score, screening_model,
  screening_artifact_path, screening_at, finished_at
) VALUES
  ('7d370000-0000-4000-8000-000000000001', 'aaaaaaaa-7d37-0000-0000-0000000000a7', 'image', 'held',
   'job one', '11111111-7d37-0000-0000-0000000000a7',
   'MEDIA_SCREENING_HELD', 'review', 0.77, 'model-x',
   'aaaaaaaa-7d37-0000-0000-0000000000a7/7d370000-0000-4000-8000-000000000001.screening.png',
   '2026-12-12 10:00:00+00', '2026-12-12 10:00:00+00'),
  ('7d370000-0000-4000-8000-000000000002', 'aaaaaaaa-7d37-0000-0000-0000000000a7', 'image', 'held',
   'job two', '11111111-7d37-0000-0000-0000000000a7',
   'MEDIA_SCREENING_HELD', 'review', 0.81, 'model-x',
   'aaaaaaaa-7d37-0000-0000-0000000000a7/7d370000-0000-4000-8000-000000000002.screening.png',
   '2026-12-12 10:00:00+00', '2026-12-12 10:00:00+00'),
  ('7d370000-0000-4000-8000-000000000003', 'aaaaaaaa-7d37-0000-0000-0000000000a7', 'image', 'held',
   'job three (negatives target)', '11111111-7d37-0000-0000-0000000000a7',
   'MEDIA_SCREENING_HELD', 'review', 0.66, 'model-x',
   'aaaaaaaa-7d37-0000-0000-0000000000a7/7d370000-0000-4000-8000-000000000003.screening.png',
   '2026-12-12 10:00:00+00', '2026-12-12 10:00:00+00'),
  ('7d370000-0000-4000-8000-000000000004', 'aaaaaaaa-7d37-0000-0000-0000000000a7', 'image', 'completed',
   'job four (already terminal)', '11111111-7d37-0000-0000-0000000000a7',
   'MEDIA_SCREENING_PASSED', 'pass', 0.01, 'model-x', NULL,
   '2026-12-12 10:00:00+00', '2026-12-12 10:00:00+00'),
  ('7d370000-0000-4000-8000-000000000005', 'aaaaaaaa-7d37-0000-0000-0000000000a7', 'image', 'held',
   'job five (no preserved artifact)', '11111111-7d37-0000-0000-0000000000a7',
   'MEDIA_SCREENING_UNAVAILABLE', NULL, NULL, 'model-x', NULL,
   '2026-12-12 10:00:00+00', '2026-12-12 10:00:00+00'),
  ('7d370000-0000-4000-8000-000000000006', 'aaaaaaaa-7d37-0000-0000-0000000000a7', 'image', 'held',
   'job six (failure injection)', '11111111-7d37-0000-0000-0000000000a7',
   'MEDIA_SCREENING_HELD', 'review', 0.55, 'model-x',
   'aaaaaaaa-7d37-0000-0000-0000000000a7/7d370000-0000-4000-8000-000000000006.screening.png',
   '2026-12-12 10:00:00+00', '2026-12-12 10:00:00+00'),
  ('7d370000-0000-4000-8000-000000000007', 'aaaaaaaa-7d37-0000-0000-0000000000b7', 'video', 'held',
   'job seven (org B)', '44444444-7d37-0000-0000-0000000000b7',
   'MEDIA_SCREENING_HELD', 'review', 0.91, 'model-x',
   'aaaaaaaa-7d37-0000-0000-0000000000b7/7d370000-0000-4000-8000-000000000007.screening.mp4',
   '2026-12-12 10:00:00+00', '2026-12-12 10:00:00+00');

-- --- S: schema + grant posture ----------------------------------------------

SELECT has_table('public', 'media_screening_reviews',
  'S1: media_screening_reviews exists');
SELECT has_column('public', 'media_screening_reviews', 'decision',
  'S2: decision column exists');
SELECT has_column('public', 'media_screening_reviews', 'reason',
  'S3: reason column exists');
SELECT ok(has_function_privilege('service_role',
  'public.review_media_screening_hold(uuid, uuid, text, text, text)', 'EXECUTE'),
  'S4: service_role can execute the review RPC');
SELECT ok(NOT has_function_privilege('anon',
  'public.review_media_screening_hold(uuid, uuid, text, text, text)', 'EXECUTE'),
  'S5: anon cannot execute the review RPC');
SELECT ok(NOT has_function_privilege('authenticated',
  'public.review_media_screening_hold(uuid, uuid, text, text, text)', 'EXECUTE'),
  'S6: authenticated cannot execute the review RPC');
SELECT ok(NOT has_function_privilege('tugpt_media_worker',
  'public.review_media_screening_hold(uuid, uuid, text, text, text)', 'EXECUTE'),
  'S7: the scoped media worker cannot execute the review RPC (not its surface)');
SELECT ok(has_table_privilege('service_role', 'public.media_screening_reviews', 'SELECT'),
  'S8: service_role may read the review record');
SELECT ok(NOT has_table_privilege('service_role', 'public.media_screening_reviews', 'UPDATE'),
  'S9: service_role may not UPDATE the review record');
SELECT ok(NOT has_table_privilege('service_role', 'public.media_screening_reviews', 'INSERT'),
  'S10: service_role may not INSERT the review record directly (RPC is the only writer)');
SELECT ok(NOT has_table_privilege('anon', 'public.media_screening_reviews', 'SELECT'),
  'S11: anon may not read the review record');

-- --- R: release by the org owner ---------------------------------------------

SELECT is(
  (SELECT o_new_status FROM public.review_media_screening_hold(
    '7d370000-0000-4000-8000-000000000001'::uuid,
    '11111111-7d37-0000-0000-0000000000a7'::uuid,
    'release', 'False positive — editorial photo, approved.',
    'aaaaaaaa-7d37-0000-0000-0000000000a7/7d370000-0000-4000-8000-000000000001.png')),
  'completed', 'R1: release returns the new status completed');
SELECT is(
  (SELECT status FROM public.media_generation_jobs WHERE id = '7d370000-0000-4000-8000-000000000001'),
  'completed', 'R2: the job transitioned to completed');
SELECT is(
  (SELECT result_path FROM public.media_generation_jobs WHERE id = '7d370000-0000-4000-8000-000000000001'),
  'aaaaaaaa-7d37-0000-0000-0000000000a7/7d370000-0000-4000-8000-000000000001.png',
  'R3: result_path is the canonical deliverable key');
SELECT is(
  (SELECT count(*)::int FROM public.media_screening_reviews
   WHERE job_id = '7d370000-0000-4000-8000-000000000001'),
  1, 'R4: exactly one review record for the released job');
SELECT is(
  (SELECT decision FROM public.media_screening_reviews
   WHERE job_id = '7d370000-0000-4000-8000-000000000001'),
  'release', 'R5: the record carries the release decision');
SELECT is(
  (SELECT reviewer_role FROM public.media_screening_reviews
   WHERE job_id = '7d370000-0000-4000-8000-000000000001'),
  'owner', 'R6: the record carries the reviewer role resolved server-side');
SELECT is(
  (SELECT screening_score FROM public.media_screening_reviews
   WHERE job_id = '7d370000-0000-4000-8000-000000000001'),
  0.77::numeric, 'R7: the record snapshots the screening score that was judged');
SELECT is(
  (SELECT previous_status || '/' || new_status FROM public.media_screening_reviews
   WHERE job_id = '7d370000-0000-4000-8000-000000000001'),
  'held/completed', 'R8: the record carries the before/after states');
SELECT is(
  (SELECT result_path FROM public.media_screening_reviews
   WHERE job_id = '7d370000-0000-4000-8000-000000000001'),
  'aaaaaaaa-7d37-0000-0000-0000000000a7/7d370000-0000-4000-8000-000000000001.png',
  'R9: the record carries the released result_path');

-- --- V: reject by an org admin ------------------------------------------------

SELECT is(
  (SELECT o_new_status FROM public.review_media_screening_hold(
    '7d370000-0000-4000-8000-000000000002'::uuid,
    '22222222-7d37-0000-0000-0000000000a7'::uuid,
    'reject', 'Confirmed policy violation on review.', NULL)),
  'dead_lettered', 'V1: reject returns the new status dead_lettered');
SELECT is(
  (SELECT status FROM public.media_generation_jobs WHERE id = '7d370000-0000-4000-8000-000000000002'),
  'dead_lettered', 'V2: the job transitioned to dead_lettered');
SELECT is(
  (SELECT error_code FROM public.media_generation_jobs WHERE id = '7d370000-0000-4000-8000-000000000002'),
  'MEDIA_SCREENING_REJECTED', 'V3: the job row carries the rejection code');
SELECT is(
  (SELECT error_reason FROM public.media_generation_jobs WHERE id = '7d370000-0000-4000-8000-000000000002'),
  'Confirmed policy violation on review.', 'V4: the job row carries the reviewer reason');
SELECT ok(
  (SELECT result_path IS NULL FROM public.media_generation_jobs WHERE id = '7d370000-0000-4000-8000-000000000002'),
  'V5: a rejected job never gains a result_path');
SELECT is(
  (SELECT count(*)::int FROM public.media_screening_reviews
   WHERE job_id = '7d370000-0000-4000-8000-000000000002'),
  1, 'V6: exactly one review record for the rejected job');
SELECT is(
  (SELECT decision || '/' || reviewer_role FROM public.media_screening_reviews
   WHERE job_id = '7d370000-0000-4000-8000-000000000002'),
  'reject/admin', 'V7: the record carries the reject decision and the admin role');

-- --- N: authorization negatives (job three stays untouched) -------------------

SELECT throws_ok(
  $$SELECT * FROM public.review_media_screening_hold(
      '7d370000-0000-4000-8000-000000000003'::uuid,
      '55555555-7d37-0000-0000-0000000000c7'::uuid,
      'release', 'not a member', NULL)$$,
  '42501', 'REVIEW_FORBIDDEN',
  'N1: a non-member cannot decide (42501)');
SELECT throws_ok(
  $$SELECT * FROM public.review_media_screening_hold(
      '7d370000-0000-4000-8000-000000000003'::uuid,
      '33333333-7d37-0000-0000-0000000000a7'::uuid,
      'release', 'plain member', NULL)$$,
  '42501', 'REVIEW_FORBIDDEN',
  'N2: a plain (viewer) member of the job''s org cannot decide (42501)');
SELECT throws_ok(
  $$SELECT * FROM public.review_media_screening_hold(
      '7d370000-0000-4000-8000-000000000003'::uuid,
      '44444444-7d37-0000-0000-0000000000b7'::uuid,
      'release', 'other org owner', NULL)$$,
  '42501', 'REVIEW_FORBIDDEN',
  'N3: an owner of ANOTHER organization cannot decide this org''s job (42501)');
SELECT is(
  (SELECT status FROM public.media_generation_jobs WHERE id = '7d370000-0000-4000-8000-000000000003'),
  'held', 'N4: the negatives left the job held');
SELECT is(
  (SELECT count(*)::int FROM public.media_screening_reviews
   WHERE job_id = '7d370000-0000-4000-8000-000000000003'),
  0, 'N5: the negatives wrote no review record');

-- --- N: state + argument negatives ---------------------------------------------

SELECT throws_ok(
  $$SELECT * FROM public.review_media_screening_hold(
      '7d370000-0000-4000-8000-000000000099'::uuid,
      '11111111-7d37-0000-0000-0000000000a7'::uuid,
      'release', 'no such job', NULL)$$,
  'P3M01', 'MEDIA_JOB_NOT_FOUND',
  'N6: an unknown job id answers not-found (P3M01)');
SELECT throws_ok(
  $$SELECT * FROM public.review_media_screening_hold(
      '7d370000-0000-4000-8000-000000000004'::uuid,
      '11111111-7d37-0000-0000-0000000000a7'::uuid,
      'reject', 'not held', NULL)$$,
  'P3M11', 'INVALID_MEDIA_JOB_STATE',
  'N7: a non-held job cannot be decided (P3M11)');
SELECT throws_ok(
  $$SELECT * FROM public.review_media_screening_hold(
      '7d370000-0000-4000-8000-000000000001'::uuid,
      '11111111-7d37-0000-0000-0000000000a7'::uuid,
      'reject', 'second decision', NULL)$$,
  'P3M11', 'INVALID_MEDIA_JOB_STATE',
  'N8: a second decision on an already-decided job is refused (P3M11)');
SELECT is(
  (SELECT count(*)::int FROM public.media_screening_reviews
   WHERE job_id = '7d370000-0000-4000-8000-000000000001'),
  1, 'N9: the refused second decision added no record (still exactly one)');
SELECT throws_ok(
  $$SELECT * FROM public.review_media_screening_hold(
      '7d370000-0000-4000-8000-000000000003'::uuid,
      '11111111-7d37-0000-0000-0000000000a7'::uuid,
      'release', '   ', NULL)$$,
  '22023', 'REVIEW_REASON_REQUIRED',
  'N10: a blank reason is refused before any write (22023)');
SELECT throws_ok(
  $$SELECT * FROM public.review_media_screening_hold(
      '7d370000-0000-4000-8000-000000000003'::uuid,
      '11111111-7d37-0000-0000-0000000000a7'::uuid,
      'maybe', 'unknown decision', NULL)$$,
  '22023', 'INVALID_REVIEW_DECISION',
  'N11: an unknown decision value is refused (22023)');
SELECT throws_ok(
  $$SELECT * FROM public.review_media_screening_hold(
      '7d370000-0000-4000-8000-000000000005'::uuid,
      '11111111-7d37-0000-0000-0000000000a7'::uuid,
      'release', 'nothing preserved', NULL)$$,
  'P3M17', 'MEDIA_SCREENING_ARTIFACT_MISSING',
  'N12: release with no preserved artifact is refused (P3M17)');
SELECT is(
  (SELECT status FROM public.media_generation_jobs WHERE id = '7d370000-0000-4000-8000-000000000005'),
  'held', 'N13: the artifact-less job stays held');
SELECT throws_ok(
  $$SELECT * FROM public.review_media_screening_hold(
      '7d370000-0000-4000-8000-000000000003'::uuid,
      '11111111-7d37-0000-0000-0000000000a7'::uuid,
      'release', 'wrong key',
      'aaaaaaaa-7d37-0000-0000-0000000000a7/someone-else.png')$$,
  'P3M15', 'MEDIA_RESULT_PATH_MISMATCH',
  'N14: release with a non-canonical result path is refused (P3M15)');
SELECT is(
  (SELECT status FROM public.media_generation_jobs WHERE id = '7d370000-0000-4000-8000-000000000003'),
  'held', 'N15: the wrong-key refusal left the job held');

-- --- X: cross-org positive control ----------------------------------------------

SELECT is(
  (SELECT o_new_status FROM public.review_media_screening_hold(
    '7d370000-0000-4000-8000-000000000007'::uuid,
    '44444444-7d37-0000-0000-0000000000b7'::uuid,
    'release', 'Org B owner releasing org B''s own held video.', NULL)),
  'completed', 'X1: org B''s owner CAN decide org B''s own job (per-job-org gate)');
SELECT is(
  (SELECT result_path FROM public.media_generation_jobs WHERE id = '7d370000-0000-4000-8000-000000000007'),
  'aaaaaaaa-7d37-0000-0000-0000000000b7/7d370000-0000-4000-8000-000000000007.mp4',
  'X2: the video job completed at its kind-matched (.mp4) deliverable key');

-- --- P: append-only enforcement ---------------------------------------------------

SELECT throws_ok(
  $$UPDATE public.media_screening_reviews SET reason = 'rewritten'
    WHERE job_id = '7d370000-0000-4000-8000-000000000001'$$,
  'P3M16', 'MEDIA_SCREENING_REVIEW_IMMUTABLE',
  'P1: a recorded decision cannot be updated (append-only trigger)');
SELECT throws_ok(
  $$DELETE FROM public.media_screening_reviews
    WHERE job_id = '7d370000-0000-4000-8000-000000000001'$$,
  'P3M16', 'MEDIA_SCREENING_REVIEW_IMMUTABLE',
  'P2: a recorded decision cannot be deleted (append-only trigger)');
SELECT throws_ok(
  $$SET LOCAL ROLE service_role;
    INSERT INTO public.media_screening_reviews (
      job_id, organization_id, reviewer_user_id, reviewer_role,
      decision, reason, previous_status, new_status)
    VALUES (
      '7d370000-0000-4000-8000-000000000003',
      'aaaaaaaa-7d37-0000-0000-0000000000a7',
      '11111111-7d37-0000-0000-0000000000a7', 'owner',
      'release', 'forged record', 'held', 'completed');
    RESET ROLE$$,
  '42501', NULL,
  'P3: service_role cannot forge a review record by direct insert');

-- --- A: atomicity under failure injection ------------------------------------------

CREATE OR REPLACE FUNCTION pg_temp.fail_review_insert()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'REVIEW_RECORD_INJECTED_FAILURE';
END;
$$;

SELECT lives_ok(
  $$CREATE TRIGGER inject_review_failure
    BEFORE INSERT ON public.media_screening_reviews
    FOR EACH ROW EXECUTE FUNCTION pg_temp.fail_review_insert()$$,
  'A1: failure-injection trigger installed on the reviews table');
SELECT throws_ok(
  $$SELECT * FROM public.review_media_screening_hold(
      '7d370000-0000-4000-8000-000000000006'::uuid,
      '11111111-7d37-0000-0000-0000000000a7'::uuid,
      'release', 'would-be release', NULL)$$,
  'P0001', 'REVIEW_RECORD_INJECTED_FAILURE',
  'A2: when the decision record insert fails, the RPC call fails');
SELECT is(
  (SELECT status FROM public.media_generation_jobs WHERE id = '7d370000-0000-4000-8000-000000000006'),
  'held', 'A3: the transition rolled back with the record — the job stays held');
SELECT ok(
  (SELECT result_path IS NULL FROM public.media_generation_jobs WHERE id = '7d370000-0000-4000-8000-000000000006'),
  'A4: no result_path leaked from the rolled-back release');
SELECT is(
  (SELECT count(*)::int FROM public.media_screening_reviews
   WHERE job_id = '7d370000-0000-4000-8000-000000000006'),
  0, 'A5: no review record exists for the rolled-back decision');
SELECT lives_ok(
  $$DROP TRIGGER inject_review_failure ON public.media_screening_reviews$$,
  'A6: failure-injection trigger removed');

SELECT * FROM finish();
ROLLBACK;
