-- pgTAP: migration 20261129000047, draft model execution attempts (G1),
-- plus the migration 20261129000048 recovery-linkage cases (G1-49 onward).
--
-- The safety property is transactional: quota reservation and attempt 1 are
-- created together; a committed claim is the last write before dispatch;
-- ambiguous claimed attempts become submission_uncertain and cannot be
-- automatically succeeded, retried, consumed, or released except through an
-- evidence-backed resolution.

BEGIN;
SELECT plan(64);

CREATE TEMP TABLE _g1_scenarios (
  label TEXT PRIMARY KEY,
  organization_id UUID NOT NULL,
  business_profile_id UUID NOT NULL,
  conversation_id UUID NOT NULL,
  source_message_id UUID NOT NULL,
  job_id UUID NOT NULL,
  pgmq_msg_id BIGINT NOT NULL
);

CREATE FUNCTION pg_temp.make_g1_job(
  p_label TEXT, p_org UUID, p_profile UUID, p_connection UUID, p_event TEXT
)
RETURNS UUID
LANGUAGE plpgsql
AS $$
DECLARE
  v_event UUID;
  v_message UUID;
  v_conversation UUID;
  v_job UUID;
  v_msg_id BIGINT;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (p_org, 'G1 ' || p_label, 'g1-' || p_label);

  INSERT INTO public.business_profiles (id, organization_id, display_name)
  VALUES (p_profile, p_org, 'G1 Business');

  INSERT INTO public.whatsapp_connections (
    id, organization_id, business_profile_id, phone_number,
    provider_phone_number_id, status
  ) VALUES (
    p_connection, p_org, p_profile, '+34600000047', 'conn-g1-' || p_label, 'active'
  );

  PERFORM public.enable_draft_generation_for_org(p_org, 10);

  SELECT webhook_event_id INTO v_event
  FROM public.ingest_whatsapp_message_event(
    'conn-g1-' || p_label, 'meta', p_event, 'message',
    pg_catalog.encode(pg_catalog.sha256(p_event::bytea), 'hex'),
    p_event, '34600000047', 'text', 'Hello G1',
    '2026-12-15T10:00:00Z'::timestamptz, 'req-' || p_event
  );

  SELECT message_id INTO v_message FROM public.process_inbound_message(v_event);
  SELECT conversation_id INTO v_conversation FROM public.messages WHERE id = v_message;

  INSERT INTO public.draft_generation_jobs (
    organization_id, conversation_id, source_message_id, business_profile_id, status
  ) VALUES (p_org, v_conversation, v_message, p_profile, 'queued')
  RETURNING id INTO v_job;

  v_msg_id := pgmq.send('draft_generation', pg_catalog.jsonb_build_object(
    'draftGenerationJobId', v_job,
    'requestId', 'draft-' || v_message::text,
    'timestamp', '2026-12-15T10:00:00Z'
  ), 0);

  UPDATE public.draft_generation_jobs
  SET pgmq_msg_id = v_msg_id, attempts = 1, status = 'processing'
  WHERE id = v_job;

  INSERT INTO _g1_scenarios VALUES (
    p_label, p_org, p_profile, v_conversation, v_message, v_job, v_msg_id);
  RETURN v_job;
END;
$$;

SELECT pg_temp.make_g1_job(
  'main', 'aaaaaaaa-4700-0000-0000-000000000001',
  'bbbbbbbb-4700-0000-0000-000000000001',
  'cccccccc-4700-0000-0000-000000000001', 'wamid.g1-main');
SELECT pg_temp.make_g1_job(
  'presubmit', 'aaaaaaaa-4700-0000-0000-000000000002',
  'bbbbbbbb-4700-0000-0000-000000000002',
  'cccccccc-4700-0000-0000-000000000002', 'wamid.g1-presubmit');
SELECT pg_temp.make_g1_job(
  'adopt', 'aaaaaaaa-4700-0000-0000-000000000003',
  'bbbbbbbb-4700-0000-0000-000000000003',
  'cccccccc-4700-0000-0000-000000000003', 'wamid.g1-adopt');
SELECT pg_temp.make_g1_job(
  'consumed', 'aaaaaaaa-4700-0000-0000-000000000004',
  'bbbbbbbb-4700-0000-0000-000000000004',
  'cccccccc-4700-0000-0000-000000000004', 'wamid.g1-consumed');
SELECT pg_temp.make_g1_job(
  'released', 'aaaaaaaa-4700-0000-0000-000000000005',
  'bbbbbbbb-4700-0000-0000-000000000005',
  'cccccccc-4700-0000-0000-000000000005', 'wamid.g1-released');
SELECT pg_temp.make_g1_job(
  'resubmit', 'aaaaaaaa-4700-0000-0000-000000000006',
  'bbbbbbbb-4700-0000-0000-000000000006',
  'cccccccc-4700-0000-0000-000000000006', 'wamid.g1-resubmit');
SELECT pg_temp.make_g1_job(
  'rotation', 'aaaaaaaa-4700-0000-0000-000000000007',
  'bbbbbbbb-4700-0000-0000-000000000007',
  'cccccccc-4700-0000-0000-000000000007', 'wamid.g1-rotation');
SELECT pg_temp.make_g1_job(
  'link', 'aaaaaaaa-4700-0000-0000-000000000008',
  'bbbbbbbb-4700-0000-0000-000000000008',
  'cccccccc-4700-0000-0000-000000000008', 'wamid.g1-link');
SELECT pg_temp.make_g1_job(
  'noevent', 'aaaaaaaa-4700-0000-0000-000000000009',
  'bbbbbbbb-4700-0000-0000-000000000009',
  'cccccccc-4700-0000-0000-000000000009', 'wamid.g1-noevent');
SELECT pg_temp.make_g1_job(
  'linked', 'aaaaaaaa-4700-0000-0000-000000000010',
  'bbbbbbbb-4700-0000-0000-000000000010',
  'cccccccc-4700-0000-0000-000000000010', 'wamid.g1-linked');
SELECT pg_temp.make_g1_job(
  'discoverable', 'aaaaaaaa-4700-0000-0000-000000000011',
  'bbbbbbbb-4700-0000-0000-000000000011',
  'cccccccc-4700-0000-0000-000000000011', 'wamid.g1-discoverable');

CREATE FUNCTION pg_temp.g1_job(p_label TEXT) RETURNS UUID
LANGUAGE sql AS $$ SELECT job_id FROM _g1_scenarios WHERE label = p_label $$;
CREATE FUNCTION pg_temp.g1_org(p_label TEXT) RETURNS UUID
LANGUAGE sql AS $$ SELECT organization_id FROM _g1_scenarios WHERE label = p_label $$;
CREATE FUNCTION pg_temp.g1_msg(p_label TEXT) RETURNS BIGINT
LANGUAGE sql AS $$ SELECT pgmq_msg_id FROM _g1_scenarios WHERE label = p_label $$;

-- ===========================================================================
-- Main: atomic reserve, claim, success, usage link, and one consumption
-- ===========================================================================

CREATE TEMP TABLE _main_reserve AS
SELECT * FROM public.reserve_draft_usage(pg_temp.g1_job('main'));

SELECT is((SELECT status FROM _main_reserve), 'NEWLY_RESERVED',
  'G1-01: first reserve creates the legacy reservation');
SELECT is((SELECT execution_attempt_no FROM _main_reserve), 1,
  'G1-02: first reserve creates attempt 1 in the same transaction');
SELECT is((SELECT execution_idempotency_key FROM _main_reserve),
  'draft-model:' || pg_temp.g1_job('main')::text || ':1',
  'G1-03: attempt 1 has the deterministic identity');
SELECT is(
  (SELECT reserved_count FROM public.draft_usage_tracking
   WHERE organization_id = pg_temp.g1_org('main')), 1,
  'G1-04: quota reserved count increments exactly once');

CREATE TEMP TABLE _main_attempt AS
SELECT * FROM public.draft_model_execution_attempts
WHERE id = (SELECT execution_attempt_id FROM _main_reserve);

CREATE TEMP TABLE _main_replay AS
SELECT * FROM public.reserve_draft_usage(pg_temp.g1_job('main'));

SELECT is((SELECT execution_attempt_id FROM _main_replay),
  (SELECT id FROM _main_attempt),
  'G1-05: reserve replay returns the same attempt');
SELECT is(
  (SELECT reserved_count FROM public.draft_usage_tracking
   WHERE organization_id = pg_temp.g1_org('main')), 1,
  'G1-06: reserve replay does not increment quota again');

CREATE TEMP TABLE _main_claim AS
SELECT * FROM public.claim_draft_model_submission(
  (SELECT id FROM _main_attempt), 'langdock', 'gpt-5-mini', false);

SELECT is((SELECT status FROM _main_claim), 'CLAIMED',
  'G1-07: the first claim wins');

CREATE TEMP TABLE _main_claim_again AS
SELECT * FROM public.claim_draft_model_submission(
  (SELECT id FROM _main_attempt), 'langdock', 'gpt-5-mini', false);

SELECT is((SELECT status FROM _main_claim_again), 'SUBMITTING',
  'G1-08: a repeated claim returns the in-flight state and cannot dispatch');

SELECT throws_ok(
  format($$SELECT * FROM public.record_draft_model_pre_submission_failure(
    %L, 'INVALID_REQUEST', NULL, 'not_dispatched')$$,
    (SELECT id FROM _main_attempt)),
  'P3B18', NULL,
  'G1-09: a submitting attempt cannot be rewritten as not submitted');

SELECT is(
  (SELECT status FROM public.record_draft_model_submission_success(
    (SELECT id FROM _main_attempt), 'provider-main-1')),
  'RECORDED',
  'G1-10: claimed success is recorded before draft storage');
SELECT is(
  (SELECT status FROM public.record_draft_model_submission_success(
    (SELECT id FROM _main_attempt), 'provider-main-1')),
  'REPLAYED',
  'G1-11: success replay with the same provider reference is idempotent');

CREATE TEMP TABLE _main_bad_event AS
WITH inserted AS (
  INSERT INTO public.provider_usage_events (
    organization_id, modality, provider, model, provider_reference,
    request_id, draft_generation_job_id, message_id
  ) VALUES (
    pg_temp.g1_org('main'), 'text', 'langdock', 'gpt-5-mini', 'provider-main-1',
    'wrong-key', pg_temp.g1_job('main'),
    (SELECT source_message_id FROM _g1_scenarios WHERE label = 'main')
  ) RETURNING id
)
SELECT id FROM inserted;

SELECT throws_ok(
  format($$SELECT * FROM public.complete_draft_model_execution(%L, %L)$$,
    (SELECT id FROM _main_attempt), (SELECT id FROM _main_bad_event)),
  'P3B18', NULL,
  'G1-12: a usage event with another request identity cannot be linked');

CREATE TEMP TABLE _main_event AS
SELECT private.record_provider_usage(
  pg_temp.g1_org('main'), 'text', 'langdock', 'gpt-5-mini',
  '{"input_tokens":10,"output_tokens":5}'::jsonb,
  'provider-main-1',
  (SELECT execution_idempotency_key FROM _main_reserve),
  pg_temp.g1_job('main'),
  (SELECT source_message_id FROM _g1_scenarios WHERE label = 'main'),
  '{}'::jsonb, pg_catalog.now(), false
) AS id;

SELECT is(
  (SELECT status FROM public.complete_draft_model_execution(
    (SELECT id FROM _main_attempt), (SELECT id FROM _main_event))),
  'COMPLETED',
  'G1-13: the usage event with the attempt identity links to the attempt');

SELECT lives_ok(
  format($$SELECT private.store_draft(
    %L, %L, %L, %L, 'Stored draft', 'langdock', 'gpt-5-mini')$$,
    pg_temp.g1_job('main'),
    (SELECT business_profile_id FROM _g1_scenarios WHERE label = 'main'),
    (SELECT conversation_id FROM _g1_scenarios WHERE label = 'main'),
    (SELECT source_message_id FROM _g1_scenarios WHERE label = 'main')),
  'G1-14: storage after recorded provider success succeeds');

SELECT is(
  (SELECT status FROM public.draft_usage_reservations
   WHERE draft_generation_job_id = pg_temp.g1_job('main')),
  'consumed',
  'G1-15: storage consumes the one legacy reservation');
SELECT is(
  (SELECT draft_count || ':' || reserved_count FROM public.draft_usage_tracking
   WHERE organization_id = pg_temp.g1_org('main')),
  '1:0',
  'G1-16: quota moves from reserved to consumed exactly once');

-- ===========================================================================
-- Pre-submission failures: exactly one automatic successor
-- ===========================================================================

CREATE TEMP TABLE _pre_first AS
SELECT * FROM public.reserve_draft_usage(pg_temp.g1_job('presubmit'));

SELECT throws_ok(
  format($$SELECT * FROM public.record_draft_model_pre_submission_failure(
    %L, 'INVALID_REQUEST', NULL, 'provider_response')$$,
    (SELECT execution_attempt_id FROM _pre_first)),
  'P3B18', NULL,
  'G1-17: a category alone is not pre-submission evidence');

SELECT is(
  (SELECT execution_state FROM public.record_draft_model_pre_submission_failure(
    (SELECT execution_attempt_id FROM _pre_first),
    'INVALID_CONFIGURATION', 'local validation failed', 'not_dispatched')),
  'not_submitted',
  'G1-18: conclusive local failure closes attempt 1 as not submitted');

CREATE TEMP TABLE _pre_second AS
SELECT * FROM public.reserve_draft_usage(pg_temp.g1_job('presubmit'));

SELECT is((SELECT execution_attempt_no FROM _pre_second), 2,
  'G1-19: reserve creates exactly one successor after the first failure');

SELECT is(
  (SELECT execution_state FROM public.record_draft_model_pre_submission_failure(
    (SELECT execution_attempt_id FROM _pre_second),
    'INVALID_CONFIGURATION', 'local validation failed', 'not_dispatched')),
  'not_submitted',
  'G1-20: the successor can also close as not submitted');

CREATE TEMP TABLE _pre_exhausted AS
SELECT * FROM public.reserve_draft_usage(pg_temp.g1_job('presubmit'));

SELECT is((SELECT status FROM _pre_exhausted), 'PRE_SUBMISSION_RETRY_EXHAUSTED',
  'G1-21: no second automatic successor is created');
SELECT is(
  (SELECT count(*)::int FROM public.draft_model_execution_attempts
   WHERE draft_generation_job_id = pg_temp.g1_job('presubmit')), 2,
  'G1-22: the exhausted reserve created no third attempt');

-- ===========================================================================
-- Adoption of a live pre-migration reservation
-- ===========================================================================

INSERT INTO public.draft_usage_tracking (
  organization_id, quota_limit_id, period_start, period_end, draft_count, reserved_count
)
SELECT pg_temp.g1_org('adopt'), id, period_start, period_end, 0, 1
FROM public.draft_quota_limits
WHERE organization_id = pg_temp.g1_org('adopt')
ORDER BY period_start DESC LIMIT 1;

INSERT INTO public.draft_usage_reservations (
  organization_id, draft_generation_job_id, quota_limit_id, status
)
SELECT pg_temp.g1_org('adopt'), pg_temp.g1_job('adopt'), id, 'reserved'
FROM public.draft_quota_limits
WHERE organization_id = pg_temp.g1_org('adopt')
ORDER BY period_start DESC LIMIT 1;

CREATE TEMP TABLE _adopt AS
SELECT * FROM public.reserve_draft_usage(pg_temp.g1_job('adopt'));

SELECT is((SELECT execution_attempt_no FROM _adopt), 1,
  'G1-23: a live legacy reservation is adopted as attempt 1');
SELECT is(
  (SELECT reserved_count FROM public.draft_usage_tracking
   WHERE organization_id = pg_temp.g1_org('adopt')), 1,
  'G1-24: adoption does not increment quota');

-- ===========================================================================
-- Uncertain resolution: consumed
-- ===========================================================================

CREATE TEMP TABLE _consumed_attempt AS
SELECT execution_attempt_id AS id
FROM public.reserve_draft_usage(pg_temp.g1_job('consumed'));
SELECT * FROM public.claim_draft_model_submission(
  (SELECT id FROM _consumed_attempt), 'langdock', 'gpt-5-mini', false);

CREATE TEMP TABLE _consumed_mark AS
SELECT * FROM public.mark_draft_model_submission_uncertain(
  pg_temp.g1_msg('consumed'), (SELECT id FROM _consumed_attempt),
  'TIMEOUT', NULL, NULL);

SELECT is((SELECT marked FROM _consumed_mark), true,
  'G1-25: a claimed ambiguous attempt can be marked uncertain');
SELECT is(
  (SELECT status FROM public.draft_generation_jobs WHERE id = pg_temp.g1_job('consumed')),
  'submission_uncertain',
  'G1-26: marking sets the draft job recovery status');
SELECT is(
  (SELECT status FROM public.draft_usage_reservations
   WHERE draft_generation_job_id = pg_temp.g1_job('consumed')),
  'reserved',
  'G1-27: marking neither consumes nor releases the legacy reservation');
SELECT is(
  (SELECT count(*)::int FROM public.failed_jobs
   WHERE queue_name = 'draft_generation' AND pgmq_msg_id = pg_temp.g1_msg('consumed')
     AND error_code = 'DRAFT_SUBMISSION_UNCERTAIN'), 1,
  'G1-28: marking writes one failed-job record with the new code');

CREATE TEMP TABLE _consumed_mark_replay AS
SELECT * FROM public.mark_draft_model_submission_uncertain(
  pg_temp.g1_msg('consumed'), (SELECT id FROM _consumed_attempt),
  'TIMEOUT', NULL, NULL);

SELECT is((SELECT already_marked FROM _consumed_mark_replay), true,
  'G1-29: uncertain marking is idempotent');
SELECT is(
  (SELECT count(*)::int FROM public.failed_jobs
   WHERE queue_name = 'draft_generation' AND pgmq_msg_id = pg_temp.g1_msg('consumed')), 1,
  'G1-30: the replay writes no second failed-job record');

SELECT is(
  (SELECT execution_attempt_id FROM public.reserve_draft_usage(pg_temp.g1_job('consumed'))),
  (SELECT id FROM _consumed_attempt),
  'G1-31: reserve replay of an uncertain attempt creates no successor');

SELECT is(
  (SELECT execution_state FROM public.resolve_draft_model_submission_uncertain(
    (SELECT id FROM _consumed_attempt), 'reconciled_consumed',
    'operator-1', 'provider-evidence-consumed', 'provider confirmed execution')),
  'reconciled_consumed',
  'G1-32: evidence-backed resolution records the consumed outcome');
SELECT is(
  (SELECT status FROM public.draft_usage_reservations
   WHERE draft_generation_job_id = pg_temp.g1_job('consumed')),
  'consumed',
  'G1-33: reconciled consumption consumes the legacy reservation once');
SELECT is(
  (SELECT execution_state FROM public.resolve_draft_model_submission_uncertain(
    (SELECT id FROM _consumed_attempt), 'reconciled_consumed',
    'operator-1', 'provider-evidence-consumed', 'provider confirmed execution')),
  'reconciled_consumed',
  'G1-34: resolution replay returns the same outcome');
SELECT is(
  (SELECT draft_count || ':' || reserved_count FROM public.draft_usage_tracking
   WHERE organization_id = pg_temp.g1_org('consumed')),
  '1:0',
  'G1-35: resolution replay has no second quota effect');

-- ===========================================================================
-- Uncertain resolution: released
-- ===========================================================================

CREATE TEMP TABLE _released_attempt AS
SELECT execution_attempt_id AS id
FROM public.reserve_draft_usage(pg_temp.g1_job('released'));
SELECT * FROM public.claim_draft_model_submission(
  (SELECT id FROM _released_attempt), 'langdock', 'gpt-5-mini', false);
SELECT * FROM public.mark_draft_model_submission_uncertain(
  pg_temp.g1_msg('released'), (SELECT id FROM _released_attempt),
  'NETWORK_FAILURE', NULL, NULL);

SELECT is(
  (SELECT execution_state FROM public.resolve_draft_model_submission_uncertain(
    (SELECT id FROM _released_attempt), 'reconciled_released',
    'operator-2', 'provider-evidence-released', 'provider confirmed no execution')),
  'reconciled_released',
  'G1-36: evidence-backed release resolution is recorded');
SELECT is(
  (SELECT status FROM public.draft_usage_reservations
   WHERE draft_generation_job_id = pg_temp.g1_job('released')),
  'released',
  'G1-37: reconciled release releases the legacy reservation once');

-- ===========================================================================
-- Uncertain resolution: authorized resubmission uses the same one hold
-- ===========================================================================

CREATE TEMP TABLE _resubmit_attempt AS
SELECT execution_attempt_id AS id
FROM public.reserve_draft_usage(pg_temp.g1_job('resubmit'));
SELECT * FROM public.claim_draft_model_submission(
  (SELECT id FROM _resubmit_attempt), 'langdock', 'gpt-5-mini', false);
SELECT * FROM public.mark_draft_model_submission_uncertain(
  pg_temp.g1_msg('resubmit'), (SELECT id FROM _resubmit_attempt),
  'HTTP_5XX', NULL, NULL);

CREATE TEMP TABLE _resubmit_resolution AS
SELECT * FROM public.resolve_draft_model_submission_uncertain(
  (SELECT id FROM _resubmit_attempt), 'resubmit_authorized',
  'operator-3', NULL, 'fresh operator authorization');

SELECT is((SELECT successor_attempt_no FROM _resubmit_resolution), 2,
  'G1-38: authorized resubmission creates a linked successor');
SELECT is(
  (SELECT count(*)::int FROM public.draft_usage_reservations
   WHERE draft_generation_job_id = pg_temp.g1_job('resubmit')), 1,
  'G1-39: authorized resubmission creates no second legacy reservation');
SELECT is(
  (SELECT status FROM public.claim_draft_model_submission(
    (SELECT successor_attempt_id FROM _resubmit_resolution),
    'langdock', 'gpt-5-mini', false)),
  'CLAIMED',
  'G1-40: the authorized successor can be claimed');
SELECT is(
  (SELECT status FROM public.record_draft_model_submission_success(
    (SELECT successor_attempt_id FROM _resubmit_resolution), 'provider-resubmit-1')),
  'RECORDED',
  'G1-41: the authorized successor can record success');
SELECT lives_ok(
  format($$SELECT private.store_draft(
    %L, %L, %L, %L, 'Replacement draft', 'langdock', 'gpt-5-mini')$$,
    pg_temp.g1_job('resubmit'),
    (SELECT business_profile_id FROM _g1_scenarios WHERE label = 'resubmit'),
    (SELECT conversation_id FROM _g1_scenarios WHERE label = 'resubmit'),
    (SELECT source_message_id FROM _g1_scenarios WHERE label = 'resubmit')),
  'G1-42: the authorized successor stores against the original hold');
SELECT is(
  (SELECT draft_count || ':' || reserved_count FROM public.draft_usage_tracking
   WHERE organization_id = pg_temp.g1_org('resubmit')),
  '1:0',
  'G1-43: the original hold is consumed exactly once in total');

-- ===========================================================================
-- Rotation: provider rejection closes one model attempt and claims the next
-- ===========================================================================

CREATE TEMP TABLE _rotation_attempt AS
SELECT execution_attempt_id AS id
FROM public.reserve_draft_usage(pg_temp.g1_job('rotation'));
SELECT * FROM public.claim_draft_model_submission(
  (SELECT id FROM _rotation_attempt), 'langdock', 'gpt-5-mini', false);

SELECT is(
  (SELECT execution_state FROM public.record_draft_model_provider_rejection(
    (SELECT id FROM _rotation_attempt), 'HTTP_429',
    'model quota exhausted', 'model_rate_limit')),
  'provider_rejected',
  'G1-44: a model-specific rate limit closes the model attempt');

CREATE TEMP TABLE _rotation_next AS
SELECT * FROM public.claim_next_draft_model_submission(
  (SELECT id FROM _rotation_attempt), 'langdock', 'gpt-5.1', false);

SELECT is((SELECT status FROM _rotation_next), 'CLAIMED',
  'G1-45: the next model dispatch is claimed atomically');
SELECT ok(
  (SELECT execution_idempotency_key FROM _rotation_next) <>
  (SELECT idempotency_key FROM public.draft_model_execution_attempts
   WHERE id = (SELECT id FROM _rotation_attempt)),
  'G1-46: the next model dispatch has a distinct durable identity');

SELECT throws_ok(
  format($$SELECT * FROM public.record_draft_model_provider_rejection(
    %L, 'HTTP_5XX', NULL, 'definitive_rejection')$$,
    (SELECT execution_attempt_id FROM _rotation_next)),
  'P3B18', NULL,
  'G1-47: an ambiguous 5xx cannot be recorded as a provider rejection');

-- ===========================================================================
-- Migration 048, A1: a reconciled-consumed attempt links its usage event
-- ===========================================================================

CREATE TEMP TABLE _link_attempt AS
SELECT execution_attempt_id AS id, execution_idempotency_key AS key
FROM public.reserve_draft_usage(pg_temp.g1_job('link'));
SELECT * FROM public.claim_draft_model_submission(
  (SELECT id FROM _link_attempt), 'langdock', 'gpt-5-mini', false);
SELECT * FROM public.mark_draft_model_submission_uncertain(
  pg_temp.g1_msg('link'), (SELECT id FROM _link_attempt),
  'TIMEOUT', 'provider-link-1', NULL);
SELECT * FROM public.resolve_draft_model_submission_uncertain(
  (SELECT id FROM _link_attempt), 'reconciled_consumed',
  'operator-4', 'provider-evidence-link', 'provider confirmed execution',
  'provider-link-1');

CREATE TEMP TABLE _link_event AS
SELECT private.record_provider_usage(
  pg_temp.g1_org('link'), 'text', 'langdock', 'gpt-5-mini',
  '{"input_tokens":10,"output_tokens":5}'::jsonb,
  'provider-link-1',
  (SELECT key FROM _link_attempt),
  pg_temp.g1_job('link'),
  (SELECT source_message_id FROM _g1_scenarios WHERE label = 'link'),
  '{}'::jsonb, pg_catalog.now(), false
) AS id;

SELECT is(
  (SELECT status FROM public.complete_draft_model_execution(
    (SELECT id FROM _link_attempt), (SELECT id FROM _link_event))),
  'COMPLETED',
  'G1-49: after a reconciled-consumed resolution the usage event links');
SELECT is(
  (SELECT provider_usage_event_id FROM public.draft_model_execution_attempts
   WHERE id = (SELECT id FROM _link_attempt)),
  (SELECT id FROM _link_event),
  'G1-50: the link is stored on the reconciled-consumed attempt');
SELECT is(
  (SELECT status FROM public.complete_draft_model_execution(
    (SELECT id FROM _link_attempt), (SELECT id FROM _link_event))),
  'REPLAYED',
  'G1-51: linking the same event again is a replay');
SELECT throws_ok(
  format($$SELECT * FROM public.complete_draft_model_execution(%L, %L)$$,
    (SELECT id FROM _link_attempt), (SELECT id FROM _main_bad_event)),
  'P3B18', NULL,
  'G1-52: a different event for an already linked attempt is a conflict');
SELECT throws_ok(
  format($$SELECT * FROM public.complete_draft_model_execution(%L, %L)$$,
    (SELECT id FROM _released_attempt), (SELECT id FROM _main_event)),
  'P3B18', NULL,
  'G1-53: completion against a reconciled-released attempt still raises');

-- ===========================================================================
-- Migration 048, A2 remainder: a succeeded attempt with no recorded charge
-- enters the uncertainty flow, and the full chain closes exactly once
-- ===========================================================================

CREATE TEMP TABLE _noevent_attempt AS
SELECT execution_attempt_id AS id, execution_idempotency_key AS key
FROM public.reserve_draft_usage(pg_temp.g1_job('noevent'));
SELECT * FROM public.claim_draft_model_submission(
  (SELECT id FROM _noevent_attempt), 'langdock', 'gpt-5-mini', false);
SELECT * FROM public.record_draft_model_submission_success(
  (SELECT id FROM _noevent_attempt), 'provider-noevent-1');
-- The process died here in the A2 scenario: success is recorded, but no
-- usage event exists anywhere for this attempt.

CREATE TEMP TABLE _noevent_mark AS
SELECT * FROM public.mark_draft_model_submission_uncertain(
  pg_temp.g1_msg('noevent'), (SELECT id FROM _noevent_attempt),
  'UNKNOWN_FAILURE', NULL, 'succeeded attempt recovered with no usage event');

SELECT is((SELECT marked FROM _noevent_mark), true,
  'G1-54: a succeeded attempt with no usage event can be marked uncertain');
SELECT is(
  (SELECT status FROM public.draft_generation_jobs WHERE id = pg_temp.g1_job('noevent')),
  'submission_uncertain',
  'G1-55: marking the succeeded attempt sets the job recovery status');
SELECT is(
  (SELECT count(*)::int FROM public.failed_jobs
   WHERE queue_name = 'draft_generation' AND pgmq_msg_id = pg_temp.g1_msg('noevent')
     AND error_code = 'DRAFT_SUBMISSION_UNCERTAIN'), 1,
  'G1-56: marking the succeeded attempt writes one failed-job record');
SELECT is(
  (SELECT status FROM public.draft_usage_reservations
   WHERE draft_generation_job_id = pg_temp.g1_job('noevent')),
  'reserved',
  'G1-57: the legacy reservation is still reserved after the marking');
SELECT throws_ok(
  format($$SELECT * FROM public.complete_draft_model_execution(%L, %L)$$,
    (SELECT id FROM _noevent_attempt), (SELECT id FROM _main_event)),
  'P3B18', NULL,
  'G1-58: completion against a submission-uncertain attempt still raises');

SELECT is(
  (SELECT execution_state FROM public.resolve_draft_model_submission_uncertain(
    (SELECT id FROM _noevent_attempt), 'reconciled_consumed',
    'operator-5', 'provider-evidence-noevent', 'provider confirmed execution',
    'provider-noevent-1')),
  'reconciled_consumed',
  'G1-59: the recovered attempt resolves as reconciled consumed');

CREATE TEMP TABLE _noevent_event AS
SELECT private.record_provider_usage(
  pg_temp.g1_org('noevent'), 'text', 'langdock', 'gpt-5-mini',
  '{"input_tokens":10,"output_tokens":5}'::jsonb,
  'provider-noevent-1',
  (SELECT key FROM _noevent_attempt),
  pg_temp.g1_job('noevent'),
  (SELECT source_message_id FROM _g1_scenarios WHERE label = 'noevent'),
  '{}'::jsonb, pg_catalog.now(), false
) AS id;

SELECT is(
  (SELECT status FROM public.complete_draft_model_execution(
    (SELECT id FROM _noevent_attempt), (SELECT id FROM _noevent_event))),
  'COMPLETED',
  'G1-60: the full chain links the recovered attempt exactly once');
SELECT is(
  (SELECT draft_count || ':' || reserved_count FROM public.draft_usage_tracking
   WHERE organization_id = pg_temp.g1_org('noevent')),
  '1:0',
  'G1-61: the full chain consumes the legacy hold exactly once in total');
SELECT is(
  (SELECT count(*)::int FROM public.provider_usage_events
   WHERE request_id = (SELECT key FROM _noevent_attempt)),
  1,
  'G1-62: exactly one usage event exists under the attempt identity');

-- ===========================================================================
-- Migration 048, A2 remainder: recorded charges cannot be marked uncertain
-- ===========================================================================

CREATE TEMP TABLE _linked_attempt AS
SELECT execution_attempt_id AS id, execution_idempotency_key AS key
FROM public.reserve_draft_usage(pg_temp.g1_job('linked'));
SELECT * FROM public.claim_draft_model_submission(
  (SELECT id FROM _linked_attempt), 'langdock', 'gpt-5-mini', false);
SELECT * FROM public.record_draft_model_submission_success(
  (SELECT id FROM _linked_attempt), 'provider-linked-1');

CREATE TEMP TABLE _linked_event AS
SELECT private.record_provider_usage(
  pg_temp.g1_org('linked'), 'text', 'langdock', 'gpt-5-mini',
  '{"input_tokens":10,"output_tokens":5}'::jsonb,
  'provider-linked-1',
  (SELECT key FROM _linked_attempt),
  pg_temp.g1_job('linked'),
  (SELECT source_message_id FROM _g1_scenarios WHERE label = 'linked'),
  '{}'::jsonb, pg_catalog.now(), false
) AS id;
SELECT * FROM public.complete_draft_model_execution(
  (SELECT id FROM _linked_attempt), (SELECT id FROM _linked_event));

SELECT throws_ok(
  format($$SELECT * FROM public.mark_draft_model_submission_uncertain(
    %L, %L, 'UNKNOWN_FAILURE', NULL, NULL)$$,
    pg_temp.g1_msg('linked'), (SELECT id FROM _linked_attempt)),
  'P3B18', NULL,
  'G1-63: a succeeded attempt with a linked event cannot be marked uncertain');

CREATE TEMP TABLE _discoverable_attempt AS
SELECT execution_attempt_id AS id, execution_idempotency_key AS key
FROM public.reserve_draft_usage(pg_temp.g1_job('discoverable'));
SELECT * FROM public.claim_draft_model_submission(
  (SELECT id FROM _discoverable_attempt), 'langdock', 'gpt-5-mini', false);
SELECT * FROM public.record_draft_model_submission_success(
  (SELECT id FROM _discoverable_attempt), 'provider-discoverable-1');

CREATE TEMP TABLE _discoverable_event AS
SELECT private.record_provider_usage(
  pg_temp.g1_org('discoverable'), 'text', 'langdock', 'gpt-5-mini',
  '{"input_tokens":10,"output_tokens":5}'::jsonb,
  'provider-discoverable-1',
  (SELECT key FROM _discoverable_attempt),
  pg_temp.g1_job('discoverable'),
  (SELECT source_message_id FROM _g1_scenarios WHERE label = 'discoverable'),
  '{}'::jsonb, pg_catalog.now(), false
) AS id;
-- The event exists but was never linked; the app layer links it itself.

SELECT throws_ok(
  format($$SELECT * FROM public.mark_draft_model_submission_uncertain(
    %L, %L, 'UNKNOWN_FAILURE', NULL, NULL)$$,
    pg_temp.g1_msg('discoverable'), (SELECT id FROM _discoverable_attempt)),
  'P3B18', NULL,
  'G1-64: a succeeded attempt with a discoverable event cannot be marked uncertain');

-- ===========================================================================
-- Permissions and vocabulary
-- ===========================================================================

SELECT ok(
  NOT has_table_privilege('anon', 'public.draft_model_execution_attempts', 'SELECT')
  AND NOT has_table_privilege('authenticated', 'public.draft_model_execution_attempts', 'SELECT'),
  'G1-48: anon and authenticated cannot read execution attempts directly');

SELECT finish();
ROLLBACK;
