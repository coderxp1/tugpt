-- media_screening.test.sql
--
-- Migration 20261129000019: the post-generation, pre-delivery automated
-- image screening stage — outcome recording, the 'held' park state, the
-- quarantine dead-letter, and the two screening flags' default-off
-- semantics.
--
-- WHAT THIS FILE IS DEFENDING, in descending order of cost:
--
--   1. An unscreened or wrongly-transitioned artifact reaching a
--      customer. record_media_screening is the only recording path: it
--      refuses non-processing jobs (R6/P3M11), refuses malformed
--      outcome/band/score combinations (R5/P3M12), refuses a review
--      artifact addressed anywhere but the job's own screening key
--      (R5/P3M15), and settles the queue message in the same
--      transaction as the transition, so a held job can never redeliver
--      as fresh work (R2).
--
--   2. Screening silently ON. The flags are seeded global-false and
--      is_feature_enabled ANDs global with org: no org row (F3), an org
--      row alone (F4) — both still false. Only global AND org enable
--      (F5), and the video flag is independent of the image flag (F6).
--
--   3. A parked job wedging the organization. 'held' is outside the
--      one-active-job index: after a hold, the org can enqueue again
--      (R2, final assertion).
--
--   4. Quarantine vanishing into a generic failure. The quarantined job
--      dead-letters with its own code, MEDIA_SCREENING_QUARANTINED, in
--      both the job row and failed_jobs, with the screening outcome
--      columns intact (R3).
--
-- ON THE FIXTURE TRAP: every negative is paired with a positive control
-- on the same fixture shape (R5's wrong-key refusal is followed by the
-- correct-key hold; R6's queued-job refusal precedes a successful claim
-- of the same job).

BEGIN;
SELECT plan(50);

-- --- Fixtures --------------------------------------------------------------

INSERT INTO public.organizations (id, name, slug) VALUES
  ('aaaaaaaa-7d22-0000-0000-0000000000a2', 'Clínica Screening A', 'screening-test-org-a'),
  ('aaaaaaaa-7d22-0000-0000-0000000000b2', 'Clínica Screening B', 'screening-test-org-b');

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, confirmation_token, recovery_token, email_change_token_new, email_change)
VALUES
  ('00000000-0000-0000-0000-000000000000','11111111-7d22-0000-0000-0000000000a2','authenticated','authenticated','screening-a@example.com','','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','{}','{}',false,'','','',''),
  ('00000000-0000-0000-0000-000000000000','11111111-7d22-0000-0000-0000000000b2','authenticated','authenticated','screening-b@example.com','','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','{}','{}',false,'','','','')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (id, email) VALUES
  ('11111111-7d22-0000-0000-0000000000a2', 'screening-a@example.com'),
  ('11111111-7d22-0000-0000-0000000000b2', 'screening-b@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
  ('aaaaaaaa-7d22-0000-0000-0000000000a2', '11111111-7d22-0000-0000-0000000000a2', 'owner'),
  ('aaaaaaaa-7d22-0000-0000-0000000000b2', '11111111-7d22-0000-0000-0000000000b2', 'owner');

-- media_generation on (global + both orgs) so jobs can be enqueued.
INSERT INTO public.feature_flags (organization_id, key, is_enabled)
SELECT NULL, 'media_generation', true
WHERE NOT EXISTS (
  SELECT 1 FROM public.feature_flags
  WHERE organization_id IS NULL AND key = 'media_generation'
);
UPDATE public.feature_flags SET is_enabled = true
WHERE organization_id IS NULL AND key = 'media_generation';

INSERT INTO public.feature_flags (organization_id, key, is_enabled) VALUES
  ('aaaaaaaa-7d22-0000-0000-0000000000a2', 'media_generation', true),
  ('aaaaaaaa-7d22-0000-0000-0000000000b2', 'media_generation', true);

-- Enqueue helper for org A (image kind), mirroring media_worker_rpcs.
CREATE OR REPLACE FUNCTION pg_temp.enq_a(p_key TEXT)
RETURNS TABLE(job_id UUID, already_exists BOOLEAN, pgmq_msg_id BIGINT)
LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY
  SELECT r.job_id, r.already_exists, r.pgmq_msg_id
  FROM public.enqueue_media_job(
    '11111111-7d22-0000-0000-0000000000a2'::uuid,
    'aaaaaaaa-7d22-0000-0000-0000000000a2'::uuid,
    'image', 'Un cartel para la clínica', '{}'::jsonb, p_key) AS r;
END;
$$;

-- --- F: screening flags default off ----------------------------------------

SELECT is(
  (SELECT is_enabled FROM public.feature_flags
   WHERE organization_id IS NULL AND key = 'media_image_screening'),
  false, 'F1: media_image_screening global row exists and is false');

SELECT is(
  (SELECT is_enabled FROM public.feature_flags
   WHERE organization_id IS NULL AND key = 'media_video_screening'),
  false, 'F2: media_video_screening global row exists and is false');

SELECT is(
  public.is_feature_enabled('aaaaaaaa-7d22-0000-0000-0000000000a2'::uuid, 'media_image_screening'),
  false, 'F3: no org row -> image screening resolves false');

INSERT INTO public.feature_flags (organization_id, key, is_enabled) VALUES
  ('aaaaaaaa-7d22-0000-0000-0000000000a2', 'media_image_screening', true);

SELECT is(
  public.is_feature_enabled('aaaaaaaa-7d22-0000-0000-0000000000a2'::uuid, 'media_image_screening'),
  false, 'F4: org row alone is not enough while the global row is false');

UPDATE public.feature_flags SET is_enabled = true
WHERE organization_id IS NULL AND key = 'media_image_screening';

SELECT is(
  public.is_feature_enabled('aaaaaaaa-7d22-0000-0000-0000000000a2'::uuid, 'media_image_screening'),
  true, 'F5: global AND org enabled -> image screening resolves true');

SELECT is(
  public.is_feature_enabled('aaaaaaaa-7d22-0000-0000-0000000000a2'::uuid, 'media_video_screening'),
  false, 'F6: the video screening flag is independent and still false');

-- --- S: schema ---------------------------------------------------------------

SELECT has_column('public', 'media_generation_jobs', 'screening_outcome',
  'S1: screening_outcome column exists');
SELECT has_column('public', 'media_generation_jobs', 'screening_score',
  'S2: screening_score column exists');

SELECT lives_ok(
  $$INSERT INTO public.media_generation_jobs (organization_id, kind, status, prompt, created_by)
    VALUES ('aaaaaaaa-7d22-0000-0000-0000000000b2'::uuid, 'image', 'held', 'schema probe',
            '11111111-7d22-0000-0000-0000000000b2'::uuid)$$,
  'S3: held is a legal job status');

SELECT throws_ok(
  $$INSERT INTO public.media_generation_jobs (organization_id, kind, status, prompt, created_by)
    VALUES ('aaaaaaaa-7d22-0000-0000-0000000000b2'::uuid, 'image', 'bogus', 'schema probe',
            '11111111-7d22-0000-0000-0000000000b2'::uuid)$$,
  '23514', NULL, 'S4: an unknown status is refused by the CHECK constraint');

-- --- R1: PASSED records only -------------------------------------------------

SELECT lives_ok($$SELECT pg_temp.enq_a('s1')$$, 'R1a: enqueue s1');
SELECT is((SELECT count(*)::int FROM public.read_media_jobs(600, 10)), 1,
  'R1b: s1 claimed');

SELECT is(
  (SELECT public.record_media_screening(j.id, j.pgmq_msg_id,
      'MEDIA_SCREENING_PASSED', 'pass', 0.001,
      'Falconsai/nsfw_image_detection@96cb0d0342c7afb80cab76ecc58b265fa44da256', NULL)
   FROM public.media_generation_jobs j
   WHERE j.organization_id = 'aaaaaaaa-7d22-0000-0000-0000000000a2'::uuid
     AND j.idempotency_key = 's1'),
  'recorded', 'R1c: PASSED returns recorded');

SELECT is(
  (SELECT status FROM public.media_generation_jobs WHERE idempotency_key = 's1'),
  'processing', 'R1d: a passed job stays processing for delivery');

SELECT is(
  (SELECT screening_outcome FROM public.media_generation_jobs WHERE idempotency_key = 's1'),
  'MEDIA_SCREENING_PASSED', 'R1e: outcome recorded on the job row');

SELECT is(
  (SELECT screening_score FROM public.media_generation_jobs WHERE idempotency_key = 's1'),
  0.001::numeric, 'R1f: score recorded on the job row');

SELECT ok(
  (SELECT screening_at IS NOT NULL FROM public.media_generation_jobs WHERE idempotency_key = 's1'),
  'R1g: screening timestamp recorded');

SELECT lives_ok(
  $$SELECT public.cancel_media_job(
      '11111111-7d22-0000-0000-0000000000a2'::uuid,
      (SELECT id FROM public.media_generation_jobs WHERE idempotency_key = 's1'),
      'test cleanup')$$,
  'R1h: passed job can still be cancelled (slot freed for the next case)');

-- --- R2: HELD parks the job and settles its message --------------------------

SELECT lives_ok($$SELECT pg_temp.enq_a('s2')$$, 'R2a: enqueue s2');
SELECT is((SELECT count(*)::int FROM public.read_media_jobs(600, 10)), 1,
  'R2b: s2 claimed');

SELECT is(
  (SELECT public.record_media_screening(j.id, j.pgmq_msg_id,
      'MEDIA_SCREENING_HELD', 'review', 0.954,
      'Falconsai/nsfw_image_detection@96cb0d0342c7afb80cab76ecc58b265fa44da256',
      j.organization_id::text || '/' || j.id::text || '.screening.png')
   FROM public.media_generation_jobs j
   WHERE j.organization_id = 'aaaaaaaa-7d22-0000-0000-0000000000a2'::uuid
     AND j.idempotency_key = 's2'),
  'held', 'R2c: HELD returns held');

SELECT is(
  (SELECT status FROM public.media_generation_jobs WHERE idempotency_key = 's2'),
  'held', 'R2d: job is parked in held');

SELECT is(
  (SELECT count(*)::int FROM pgmq.q_media_jobs
   WHERE msg_id = (SELECT pgmq_msg_id FROM public.media_generation_jobs
                   WHERE idempotency_key = 's2')),
  0, 'R2e: the held job''s queue message is deleted in the same transaction');

SELECT ok(
  (SELECT finished_at IS NOT NULL FROM public.media_generation_jobs WHERE idempotency_key = 's2'),
  'R2f: finished_at set on hold');

SELECT is(
  (SELECT screening_band FROM public.media_generation_jobs WHERE idempotency_key = 's2'),
  'review', 'R2g: review band recorded');

SELECT throws_ok(
  $$SELECT public.record_media_screening(
      (SELECT id FROM public.media_generation_jobs WHERE idempotency_key = 's2'),
      NULL, 'MEDIA_SCREENING_PASSED', 'pass', 0.001, 'model-x', NULL)$$,
  'P3M11', 'INVALID_MEDIA_JOB_STATE',
  'R2h: a held job cannot be re-screened (not processing)');

SELECT lives_ok($$SELECT pg_temp.enq_a('s3')$$,
  'R2i: the organization can enqueue again while a job is held');

-- --- R3: QUARANTINED dead-letters with its own code --------------------------

SELECT is((SELECT count(*)::int FROM public.read_media_jobs(600, 10)), 1,
  'R3a: s3 claimed');

SELECT is(
  (SELECT public.record_media_screening(j.id, j.pgmq_msg_id,
      'MEDIA_SCREENING_QUARANTINED', 'quarantine', 0.999,
      'Falconsai/nsfw_image_detection@96cb0d0342c7afb80cab76ecc58b265fa44da256', NULL)
   FROM public.media_generation_jobs j
   WHERE j.organization_id = 'aaaaaaaa-7d22-0000-0000-0000000000a2'::uuid
     AND j.idempotency_key = 's3'),
  'quarantined', 'R3b: QUARANTINED returns quarantined');

SELECT is(
  (SELECT status FROM public.media_generation_jobs WHERE idempotency_key = 's3'),
  'dead_lettered', 'R3c: quarantined job is dead-lettered');

SELECT is(
  (SELECT error_code FROM public.media_generation_jobs WHERE idempotency_key = 's3'),
  'MEDIA_SCREENING_QUARANTINED', 'R3d: job row carries the quarantine code');

SELECT is(
  (SELECT count(*)::int FROM public.failed_jobs
   WHERE request_id = 'media-' || (SELECT id::text FROM public.media_generation_jobs
                                   WHERE idempotency_key = 's3')
     AND error_code = 'MEDIA_SCREENING_QUARANTINED'),
  1, 'R3e: failed_jobs records the quarantine under its own code');

SELECT is(
  (SELECT screening_outcome FROM public.media_generation_jobs WHERE idempotency_key = 's3'),
  'MEDIA_SCREENING_QUARANTINED', 'R3f: screening outcome survives the archive');

-- --- R4: UNAVAILABLE fails closed into held ----------------------------------

SELECT lives_ok($$SELECT pg_temp.enq_a('s4')$$, 'R4a: enqueue s4');
SELECT is((SELECT count(*)::int FROM public.read_media_jobs(600, 10)), 1,
  'R4b: s4 claimed');

SELECT is(
  (SELECT public.record_media_screening(j.id, j.pgmq_msg_id,
      'MEDIA_SCREENING_UNAVAILABLE', NULL, NULL,
      'Falconsai/nsfw_image_detection@96cb0d0342c7afb80cab76ecc58b265fa44da256',
      j.organization_id::text || '/' || j.id::text || '.screening.png')
   FROM public.media_generation_jobs j
   WHERE j.organization_id = 'aaaaaaaa-7d22-0000-0000-0000000000a2'::uuid
     AND j.idempotency_key = 's4'),
  'held', 'R4c: UNAVAILABLE parks the job as held');

SELECT is(
  (SELECT screening_outcome FROM public.media_generation_jobs WHERE idempotency_key = 's4'),
  'MEDIA_SCREENING_UNAVAILABLE', 'R4d: unavailable outcome recorded');

SELECT ok(
  (SELECT screening_band IS NULL AND screening_score IS NULL
   FROM public.media_generation_jobs WHERE idempotency_key = 's4'),
  'R4e: an unavailable screening records no band and no score');

-- --- R5: malformed combinations are refused ----------------------------------

SELECT lives_ok($$SELECT pg_temp.enq_a('s5')$$, 'R5a: enqueue s5');
SELECT is((SELECT count(*)::int FROM public.read_media_jobs(600, 10)), 1,
  'R5b: s5 claimed');

SELECT throws_ok(
  $$SELECT public.record_media_screening(
      (SELECT id FROM public.media_generation_jobs WHERE idempotency_key = 's5'),
      NULL, 'MEDIA_SCREENING_PASSED', 'review', 0.5, 'model-x', NULL)$$,
  'P3M12', 'INVALID_MEDIA_PARAMS',
  'R5c: PASSED with the review band is refused');

SELECT throws_ok(
  $$SELECT public.record_media_screening(
      (SELECT id FROM public.media_generation_jobs WHERE idempotency_key = 's5'),
      NULL, 'MEDIA_SCREENING_HELD', 'review', 1.5, 'model-x', NULL)$$,
  'P3M12', 'INVALID_MEDIA_PARAMS',
  'R5d: a score outside 0..1 is refused');

SELECT throws_ok(
  $$SELECT public.record_media_screening(
      (SELECT id FROM public.media_generation_jobs WHERE idempotency_key = 's5'),
      NULL, 'MEDIA_SCREENING_PASSED', 'pass', 0.001, 'model-x',
      'aaaaaaaa-7d22-0000-0000-0000000000a2/screening-artifact.png')$$,
  'P3M12', 'INVALID_MEDIA_PARAMS',
  'R5e: PASSED may not carry a review artifact');

SELECT throws_ok(
  $$SELECT public.record_media_screening(
      (SELECT id FROM public.media_generation_jobs WHERE idempotency_key = 's5'),
      NULL, 'MEDIA_SCREENING_HELD', 'review', 0.5, 'model-x',
      (SELECT organization_id::text || '/' || id::text || '.png'
       FROM public.media_generation_jobs WHERE idempotency_key = 's5'))$$,
  'P3M15', 'MEDIA_RESULT_PATH_MISMATCH',
  'R5f: the deliverable key is not a legal screening artifact key');

SELECT is(
  (SELECT public.record_media_screening(j.id, j.pgmq_msg_id,
      'MEDIA_SCREENING_HELD', 'review', 0.5, 'model-x',
      j.organization_id::text || '/' || j.id::text || '.screening.png')
   FROM public.media_generation_jobs j
   WHERE j.organization_id = 'aaaaaaaa-7d22-0000-0000-0000000000a2'::uuid
     AND j.idempotency_key = 's5'),
  'held', 'R5g: the correct screening key is accepted (positive control)');

-- --- R6: state and identity guards -------------------------------------------

SELECT lives_ok($$SELECT pg_temp.enq_a('s6')$$, 'R6a: enqueue s6');

SELECT throws_ok(
  $$SELECT public.record_media_screening(
      (SELECT id FROM public.media_generation_jobs WHERE idempotency_key = 's6'),
      NULL, 'MEDIA_SCREENING_PASSED', 'pass', 0.001, 'model-x', NULL)$$,
  'P3M11', 'INVALID_MEDIA_JOB_STATE',
  'R6b: a queued (unclaimed) job cannot be screened');

SELECT throws_ok(
  $$SELECT public.record_media_screening(
      '99999999-7d22-0000-0000-000000000099'::uuid,
      NULL, 'MEDIA_SCREENING_PASSED', 'pass', 0.001, 'model-x', NULL)$$,
  'P3M01', 'MEDIA_JOB_NOT_FOUND',
  'R6c: an unknown job is refused');

SELECT is((SELECT count(*)::int FROM public.read_media_jobs(600, 10)), 1,
  'R6d: s6 claimed (positive control for the queued refusal)');

SELECT throws_ok(
  $$SELECT public.record_media_screening(
      (SELECT id FROM public.media_generation_jobs WHERE idempotency_key = 's6'),
      (SELECT pgmq_msg_id + 999 FROM public.media_generation_jobs
       WHERE idempotency_key = 's6'),
      'MEDIA_SCREENING_PASSED', 'pass', 0.001, 'model-x', NULL)$$,
  'P3M03', 'MEDIA_JOB_IDENTITY_MISMATCH',
  'R6e: a mismatched queue message id is refused');

SELECT * FROM finish();
ROLLBACK;
