-- media_resolution_audit.test.sql
--
-- Migration 20261129000018: a resubmit authorization is single-use
-- and its audit is immutable (paul 2026-12-10 §2 hardening).
--
-- WHAT THIS FILE IS DEFENDING:
--
--   1. Consumption is stamped atomically. When begin_media_submission
--      accepts a begin under a resubmit authorization, the new
--      attempt carries consumed_authorization (who/when/why, copied
--      from the authorized attempt) and authorized_resubmit is FALSE
--      — the spent authorization can never begin a second submission
--      (a further begin is refused P3M11).
--
--   2. The resolution audit is append-only. A job that goes
--      uncertain, is resolved, goes uncertain AGAIN and is resolved
--      again keeps BOTH resolutions: the latest at the top level of
--      uncertainty_resolution, every earlier one preserved flat in
--      its history — actor, note and timestamp intact, never
--      rewritten by the later act.
--
--   3. Replay is refused. Resolving a job that is no longer in the
--      uncertain state (because a concurrent or earlier resolution
--      already landed) throws P3M11: under the RPC's row lock,
--      concurrent resolutions serialize to exactly one winner.
--
-- Fixtures insert job rows directly, mirroring
-- media_submission_uncertainty.test.sql. Owed live with the rest of
-- the gate (no Postgres in the authoring sandbox).

BEGIN;
SELECT plan(16);

-- --- Fixtures --------------------------------------------------------------

INSERT INTO public.organizations (id, name, slug) VALUES
  ('aaaaaaaa-7c18-0000-0000-0000000000a1', 'Auditoría A', 'media-audit-a');

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data, is_super_admin, confirmation_token, recovery_token, email_change_token_new, email_change)
VALUES
  ('00000000-0000-0000-0000-000000000000','11111111-7c18-0000-0000-0000000000a1','authenticated','authenticated','audit-a@example.com','','2026-01-01 00:00:00','2026-01-01 00:00:00','2026-01-01 00:00:00','{}','{}',false,'','','','')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.profiles (id, email) VALUES
  ('11111111-7c18-0000-0000-0000000000a1', 'audit-a@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
  ('aaaaaaaa-7c18-0000-0000-0000000000a1', '11111111-7c18-0000-0000-0000000000a1', 'owner');

INSERT INTO public.media_generation_jobs (id, organization_id, kind, status, prompt, created_by, prompt_id) VALUES
  ('bbbbbbbb-7c18-0000-0000-0000000000d1', 'aaaaaaaa-7c18-0000-0000-0000000000a1', 'video', 'processing', 'Video A', '11111111-7c18-0000-0000-0000000000a1', NULL);

-- --- First uncertain episode: authorize, consume -----------------------------

SELECT lives_ok(
  $$SELECT public.begin_media_submission('bbbbbbbb-7c18-0000-0000-0000000000d1', '{"tool_name": "create_video_agent", "capability": "video.generate"}'::jsonb)$$,
  'the first attempt begins');
SELECT lives_ok(
  $$SELECT public.mark_media_submission_uncertain('bbbbbbbb-7c18-0000-0000-0000000000d1', 'record RPC failed across retries')$$,
  'the job enters the uncertain state');
SELECT lives_ok(
  $$SELECT public.resolve_media_submission_uncertain('bbbbbbbb-7c18-0000-0000-0000000000d1', 'resubmit_authorized', 'operator-1', 'first authorization note')$$,
  'the first resubmit authorization is recorded');
SELECT is(uncertainty_resolution ->> 'resolution', 'resubmit_authorized', 'the resolution kind is on the audit record')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c18-0000-0000-0000000000d1';
SELECT is(uncertainty_resolution ->> 'by', 'operator-1', 'the authorizing actor is on the audit record')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c18-0000-0000-0000000000d1';

SELECT lives_ok(
  $$SELECT public.begin_media_submission('bbbbbbbb-7c18-0000-0000-0000000000d1', '{"tool_name": "create_video_agent", "capability": "video.generate"}'::jsonb)$$,
  'exactly one begin is accepted under the authorization');
SELECT is(submission_attempt -> 'consumed_authorization' ->> 'by', 'operator-1',
  'the consuming attempt is stamped with the authorization it spent')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c18-0000-0000-0000000000d1';
SELECT is((submission_attempt ->> 'authorized_resubmit')::boolean, FALSE,
  'the authorization is flipped off by the begin that consumed it — single-use')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c18-0000-0000-0000000000d1';
SELECT throws_ok(
  $$SELECT public.begin_media_submission('bbbbbbbb-7c18-0000-0000-0000000000d1', '{}'::jsonb)$$,
  'P3M11', NULL, 'a second begin under the same (spent) authorization is refused');

-- --- Second uncertain episode: the first audit survives ------------------------

SELECT lives_ok(
  $$SELECT public.mark_media_submission_uncertain('bbbbbbbb-7c18-0000-0000-0000000000d1', 'the resubmission record was lost again')$$,
  'the job goes uncertain a second time');
SELECT lives_ok(
  $$SELECT public.resolve_media_submission_uncertain('bbbbbbbb-7c18-0000-0000-0000000000d1', 'resubmit_authorized', 'operator-2', 'second authorization note')$$,
  'a second, separate authorization is recorded');
SELECT is(uncertainty_resolution ->> 'by', 'operator-2', 'the latest resolution is at the top level')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c18-0000-0000-0000000000d1';
SELECT is(jsonb_array_length(uncertainty_resolution -> 'history'), 1,
  'the first resolution is preserved in the history — not overwritten')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c18-0000-0000-0000000000d1';
SELECT is(uncertainty_resolution -> 'history' -> 0 ->> 'by', 'operator-1',
  'the first authorizing actor survives the second resolution')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c18-0000-0000-0000000000d1';
SELECT is(uncertainty_resolution -> 'history' -> 0 ->> 'note', 'first authorization note',
  'the first authorization note survives verbatim')
  FROM public.media_generation_jobs WHERE id = 'bbbbbbbb-7c18-0000-0000-0000000000d1';
SELECT throws_ok(
  $$SELECT public.resolve_media_submission_uncertain('bbbbbbbb-7c18-0000-0000-0000000000d1', 'abandoned', 'operator-3')$$,
  'P3M11', NULL, 'a replayed resolution against a job no longer uncertain is refused');

SELECT * FROM finish();
ROLLBACK;
