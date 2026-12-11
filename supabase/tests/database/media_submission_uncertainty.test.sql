-- media_submission_uncertainty.test.sql
--
-- Migration 20261129000017: the uncertain-submission state (paul
-- 2026-12-10 §2). A provider submission that may have been accepted
-- while its external id could not be recorded must NEVER be
-- resubmitted automatically; the job waits in a distinct state until
-- reconciliation finds the provider-side job or a human explicitly
-- resolves it.
--
-- WHAT THIS FILE IS DEFENDING:
--
--   1. Intent first. begin_media_submission records the attempt on a
--      claimed job with no recorded submission — and refuses a second
--      begin over an unrecorded attempt (P3M11): that refusal is what
--      turns the crash window into a detectable state instead of a
--      silent double bill.
--
--   2. The state is distinct and sticky. mark_media_submission_uncertain
--      moves only a processing job with no recorded id (a recorded id
--      is resumable, not uncertain), stamps the typed code, and is
--      idempotent. The one-active-per-org guard counts the state, so
--      an org cannot enqueue around its own uncertain job.
--
--   3. Reconciliation is append-only record, never a decision:
--      attempts accumulate with their outcomes, and recording one on a
--      job that is not uncertain is refused.
--
--   4. Resolution is explicit and audited. 'reconciled' requires the
--      discovered id and records it under the never-overwrite rule;
--      'resubmit_authorized' requires a note and writes the
--      authorization onto the attempt, after which exactly one new
--      begin is accepted and the prior attempt is preserved in
--      history; 'abandoned' closes the job as cancelled with its
--      distinct reason. Every other call shape is refused.
--
--   5. Cancellation covers the state (customer-side abandon), and the
--      new RPCs are service_role-only like the rest of the media
--      surface.
--
-- Fixtures insert job rows directly in the states under test (one org
-- per active job, respecting the one-active guard), mirroring
-- media_progress_metadata.test.sql: the claim/enqueue cycle is
-- media_worker_rpcs' subject, not this migration's.

BEGIN;
SELECT plan(50);

-- --- Fixtures --------------------------------------------------------------

INSERT INTO public.organizations (id, name, slug) VALUES
  ('aaaaaaaa-7c17-0000-0000-0000000000a1', 'Incertidumbre A', 'media-uncertain-a'),
  ('aaaaaaaa-7c17-0000-0000-0000000000a2', 'Incertidumbre B', 'media-uncertain-b'),
  ('aaaaaaaa-7c17-0000-0000-0000000000a3', 'Incertidumbre C', 'media-uncertain-c'),
  ('aaaaaaaa-7c17-0000-0000-0000000000a4', 'Incertidumbre D', 'media-uncertain-d'),
  ('aaaaaaaa-7c17-0000-0000-0000000000a5', 'Incertidumbre E', 'media-uncertain-e'),
  ('aaaaaaaa-7c17-0000-0000-0000000000a6', 'Incertidumbre F', 'media-uncertain-f');

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, confirmation_token, recovery_token, email_change_token_new, email_change)
VALUES
  ('00000000-0000-0000-0000-000000000000','11111111-7c17-0000-0000-0000000000a1','authenticated','authenticated','uncertain-a@example.com','','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','{}','{}',false,'','','','')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (id, email) VALUES
  ('11111111-7c17-0000-0000-0000000000a1', 'uncertain-a@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
  ('aaaaaaaa-7c17-0000-0000-0000000000a1', '11111111-7c17-0000-0000-0000000000a1', 'owner'),
  ('aaaaaaaa-7c17-0000-0000-0000000000a2', '11111111-7c17-0000-0000-0000000000a1', 'owner'),
  ('aaaaaaaa-7c17-0000-0000-0000000000a3', '11111111-7c17-0000-0000-0000000000a1', 'owner'),
  ('aaaaaaaa-7c17-0000-0000-0000000000a4', '11111111-7c17-0000-0000-0000000000a1', 'owner'),
  ('aaaaaaaa-7c17-0000-0000-0000000000a5', '11111111-7c17-0000-0000-0000000000a1', 'owner'),
  ('aaaaaaaa-7c17-0000-0000-0000000000a6', '11111111-7c17-0000-0000-0000000000a1', 'owner');

-- One job per org (the one-active guard), each in the state its section needs.
INSERT INTO public.media_generation_jobs (id, organization_id, kind, status, prompt, created_by, prompt_id) VALUES
  ('bbbbbbbb-7c17-0000-0000-0000000000d1', 'aaaaaaaa-7c17-0000-0000-0000000000a1', 'video', 'processing', 'Video A', '11111111-7c17-0000-0000-0000000000a1', NULL),
  ('bbbbbbbb-7c17-0000-0000-0000000000d2', 'aaaaaaaa-7c17-0000-0000-0000000000a2', 'video', 'processing', 'Video B', '11111111-7c17-0000-0000-0000000000a1', 'sess-b'),
  ('bbbbbbbb-7c17-0000-0000-0000000000d3', 'aaaaaaaa-7c17-0000-0000-0000000000a3', 'video', 'queued',     'Video C', '11111111-7c17-0000-0000-0000000000a1', NULL),
  ('bbbbbbbb-7c17-0000-0000-0000000000d4', 'aaaaaaaa-7c17-0000-0000-0000000000a4', 'video', 'processing', 'Video D', '11111111-7c17-0000-0000-0000000000a1', NULL),
  ('bbbbbbbb-7c17-0000-0000-0000000000d5', 'aaaaaaaa-7c17-0000-0000-0000000000a5', 'video', 'processing', 'Video E', '11111111-7c17-0000-0000-0000000000a1', NULL),
  ('bbbbbbbb-7c17-0000-0000-0000000000d6', 'aaaaaaaa-7c17-0000-0000-0000000000a6', 'video', 'processing', 'Video F', '11111111-7c17-0000-0000-0000000000a1', NULL);

-- --- Columns -----------------------------------------------------------------

SELECT has_column('public', 'media_generation_jobs', 'submission_attempt', 'submission_attempt column exists');
SELECT has_column('public', 'media_generation_jobs', 'submission_uncertain_at', 'submission_uncertain_at column exists');
SELECT has_column('public', 'media_generation_jobs', 'reconciliation', 'reconciliation column exists');
SELECT has_column('public', 'media_generation_jobs', 'uncertainty_resolution', 'uncertainty_resolution column exists');

SELECT throws_ok(
  $$INSERT INTO public.media_generation_jobs (organization_id, kind, status, prompt, created_by)
    VALUES ('aaaaaaaa-7c17-0000-0000-0000000000a1', 'video', 'bogus', 'x', '11111111-7c17-0000-0000-0000000000a1')$$,
  '23514', NULL, 'the status CHECK still refuses unknown statuses');

-- --- begin_media_submission ----------------------------------------------------

SELECT lives_ok(
  $$SELECT public.begin_media_submission('bbbbbbbb-7c17-0000-0000-0000000000d1', '{"tool_name": "create_video_agent", "capability": "video.generate"}'::jsonb)$$,
  'the first submission attempt begins on a claimed job');
SELECT is((submission_attempt ->> 'attempt_no')::int, 1, 'the attempt is numbered 1')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d1';
SELECT throws_ok(
  $$SELECT public.begin_media_submission('bbbbbbbb-7c17-0000-0000-0000000000d1', '{}'::jsonb)$$,
  'P3M11', NULL, 'a second begin over an unrecorded attempt is refused — the uncertain window is detectable, never silently resubmitted');

SELECT throws_ok(
  $$SELECT public.begin_media_submission('bbbbbbbb-7c17-0000-0000-0000000000d2', '{}'::jsonb)$$,
  'P3M08', NULL, 'begin over a recorded submission is refused as a conflict');
SELECT throws_ok(
  $$SELECT public.begin_media_submission('bbbbbbbb-7c17-0000-0000-0000000000d3', '{}'::jsonb)$$,
  'P3M11', NULL, 'begin on an unclaimed (queued) job is refused');

-- --- mark_media_submission_uncertain -------------------------------------------

SELECT lives_ok(
  $$SELECT public.mark_media_submission_uncertain('bbbbbbbb-7c17-0000-0000-0000000000d1', 'record RPC failed across retries')$$,
  'marking the wedged job uncertain succeeds');
SELECT is(status, 'submission_uncertain', 'the job is in the distinct uncertain state')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d1';
SELECT is(error_code, 'SUBMISSION_UNCERTAIN', 'the typed code names the state, not a generic failure')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d1';
SELECT ok(submission_uncertain_at IS NOT NULL, 'the entry into the state is timestamped')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d1';
SELECT lives_ok(
  $$SELECT public.mark_media_submission_uncertain('bbbbbbbb-7c17-0000-0000-0000000000d1')$$,
  'marking an already-uncertain job is an idempotent no-op');

SELECT throws_ok(
  $$SELECT public.mark_media_submission_uncertain('bbbbbbbb-7c17-0000-0000-0000000000d2')$$,
  'P3M11', NULL, 'a job with a recorded id is resumable, not uncertain — marking it is refused');

-- --- record_media_reconciliation -------------------------------------------------

SELECT lives_ok(
  $$SELECT public.record_media_reconciliation('bbbbbbbb-7c17-0000-0000-0000000000d1', '{"tool": "list_videos", "outcome": "not_found", "candidate_count": 0}'::jsonb)$$,
  'a not-found reconciliation attempt is recorded');
SELECT is(reconciliation ->> 'last_outcome', 'not_found', 'the last outcome is the recorded one')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d1';
SELECT is(jsonb_array_length(reconciliation -> 'attempts'), 1, 'the attempt is in the append-only record')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d1';
SELECT is(status, 'submission_uncertain', 'not found leaves the job uncertain — reconciliation never resubmits')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d1';

SELECT throws_ok(
  $$SELECT public.record_media_reconciliation('bbbbbbbb-7c17-0000-0000-0000000000d2', '{"outcome": "found"}'::jsonb)$$,
  'P3M11', NULL, 'recording reconciliation on a job that is not uncertain is refused');

-- --- resolve: reconciled ----------------------------------------------------------

SELECT throws_ok(
  $$SELECT public.resolve_media_submission_uncertain('bbbbbbbb-7c17-0000-0000-0000000000d1', 'retry_anyway', 'operator-1')$$,
  'P3M12', NULL, 'an unknown resolution is refused — there is no automatic-retry resolution');
SELECT throws_ok(
  $$SELECT public.resolve_media_submission_uncertain('bbbbbbbb-7c17-0000-0000-0000000000d1', 'reconciled', 'operator-1')$$,
  'P3M12', NULL, 'reconciled without a discovered id is refused');
SELECT lives_ok(
  $$SELECT public.resolve_media_submission_uncertain('bbbbbbbb-7c17-0000-0000-0000000000d1', 'reconciled', 'operator-1', 'found via provider history', 'video:vid-found')$$,
  'reconciled with the discovered id succeeds');
SELECT is(prompt_id, 'video:vid-found', 'the discovered id is recorded as the submission handle')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d1';
SELECT is(status, 'processing', 'the job returns to processing — to be polled, never resubmitted')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d1';
SELECT throws_ok(
  $$SELECT public.resolve_media_submission_uncertain('bbbbbbbb-7c17-0000-0000-0000000000d1', 'abandoned', 'operator-1')$$,
  'P3M11', NULL, 'resolving a job that is no longer uncertain is refused');

-- --- resolve: resubmit_authorized ---------------------------------------------------

SELECT lives_ok(
  $$SELECT public.begin_media_submission('bbbbbbbb-7c17-0000-0000-0000000000d4', '{"tool_name": "create_video_agent"}'::jsonb)$$,
  'job D begins its first attempt');
SELECT lives_ok(
  $$SELECT public.mark_media_submission_uncertain('bbbbbbbb-7c17-0000-0000-0000000000d4')$$,
  'job D enters the uncertain state');
SELECT throws_ok(
  $$SELECT public.resolve_media_submission_uncertain('bbbbbbbb-7c17-0000-0000-0000000000d4', 'resubmit_authorized', 'operator-1')$$,
  'P3M12', NULL, 'a resubmit authorization without a note is refused — unauditable authorization is not authorization');
SELECT lives_ok(
  $$SELECT public.resolve_media_submission_uncertain('bbbbbbbb-7c17-0000-0000-0000000000d4', 'resubmit_authorized', 'operator-1', 'provider history empty; customer approved a second submission')$$,
  'an authorized resubmit with its note succeeds');
SELECT is(status, 'processing', 'the authorized job returns to processing')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d4';
SELECT is((submission_attempt ->> 'authorized_resubmit')::boolean, TRUE, 'the authorization is written onto the attempt itself')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d4';
SELECT lives_ok(
  $$SELECT public.begin_media_submission('bbbbbbbb-7c17-0000-0000-0000000000d4', '{"tool_name": "create_video_agent"}'::jsonb)$$,
  'exactly one new begin is accepted under the authorization');
SELECT is((submission_attempt ->> 'attempt_no')::int, 2, 'the new attempt is numbered 2')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d4';
SELECT is(jsonb_array_length(submission_attempt -> 'history'), 1, 'the first attempt is preserved in history')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d4';

-- --- resolve: abandoned + the one-active guard ---------------------------------------

SELECT lives_ok(
  $$SELECT public.mark_media_submission_uncertain('bbbbbbbb-7c17-0000-0000-0000000000d6')$$,
  'job F enters the uncertain state');
SELECT throws_ok(
  $$INSERT INTO public.media_generation_jobs (organization_id, kind, status, prompt, created_by)
    VALUES ('aaaaaaaa-7c17-0000-0000-0000000000a6', 'video', 'queued', 'otro', '11111111-7c17-0000-0000-0000000000a1')$$,
  '23505', NULL, 'an uncertain job still counts against the one-active-per-org guard');
SELECT lives_ok(
  $$SELECT public.resolve_media_submission_uncertain('bbbbbbbb-7c17-0000-0000-0000000000d6', 'abandoned', 'operator-1', 'customer withdrew the request')$$,
  'abandoning the uncertain job succeeds');
SELECT is(status, 'cancelled', 'abandoned closes the job as cancelled — nothing will ever be submitted for it')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d6';
SELECT is(cancel_reason, 'submission_uncertain_abandoned', 'the abandon reason is distinct from an ordinary cancellation')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d6';
SELECT ok(finished_at IS NOT NULL, 'the abandoned job is finished')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d6';

-- --- cancellation covers the state -----------------------------------------------------

SELECT lives_ok(
  $$SELECT public.mark_media_submission_uncertain('bbbbbbbb-7c17-0000-0000-0000000000d5')$$,
  'job E enters the uncertain state');
SELECT lives_ok(
  $$SELECT public.cancel_media_job('11111111-7c17-0000-0000-0000000000a1', 'bbbbbbbb-7c17-0000-0000-0000000000d5', 'ya no lo necesito')$$,
  'the customer can cancel an uncertain job (the abandon path)');
SELECT is(status, 'cancelled', 'the cancelled uncertain job is terminal')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c17-0000-0000-0000000000d5';

-- --- Grants: service_role only ------------------------------------------------------------

SELECT ok(NOT has_function_privilege('anon', 'public.begin_media_submission(uuid, jsonb)', 'execute'),
  'anon cannot execute begin_media_submission');
SELECT ok(NOT has_function_privilege('anon', 'public.mark_media_submission_uncertain(uuid, text)', 'execute'),
  'anon cannot execute mark_media_submission_uncertain');
SELECT ok(NOT has_function_privilege('anon', 'public.record_media_reconciliation(uuid, jsonb)', 'execute'),
  'anon cannot execute record_media_reconciliation');
SELECT ok(NOT has_function_privilege('anon', 'public.resolve_media_submission_uncertain(uuid, text, text, text, text)', 'execute'),
  'anon cannot execute resolve_media_submission_uncertain');
SELECT ok(has_function_privilege('service_role', 'public.resolve_media_submission_uncertain(uuid, text, text, text, text)', 'execute'),
  'service_role can execute resolve_media_submission_uncertain');

SELECT * FROM finish();
ROLLBACK;
