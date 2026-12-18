-- draft_claim_store_composition.test.sql
--
-- Migration 20261129000054: the unified-accounting claim/store
-- composition (UNIFIED-ACCOUNTING-CUTOVER-DESIGN.md §1.2.5, §1.2.6,
-- §2.1; UNIFIED-ACCOUNTING-MA-REVISED.md §6 item 1; ChatGPT reply
-- #13 §4). Builds on the 053 bridge (migration 20261129000053),
-- whose suite is draft_cutover_bridge.test.sql.
--
-- The claims that carry this file:
--
-- A 041-ONLY JOB EXECUTES END TO END. A job carrying only a 041
-- entitlement reservation -- no legacy hold ever exists for it --
-- begins, claims (the claim itself composes the §1.2.5 flag: no
-- pre-existing flag, no pre-existing legacy 'reserved' hold),
-- records its execution, and stores its draft, settling the 041
-- reservation to 'consumed' with NO remaining hold on either
-- authority.
--
-- NO DOUBLE-CHARGE IS EXPRESSIBLE. Repeat claim, repeat store,
-- repeat begin, and replayed resolution all return the recorded
-- state without a second settlement: the reservation is consumed
-- exactly once, by exactly one path, and a second store raises
-- the same P3B10 the legacy gate raises.
--
-- THE COMPOSITION COVERS THE WHOLE §2.1 OUTCOME TABLE. Pre-
-- submission failure creates the one successor under the SAME
-- reservation; model rotation (claim_next) dispatches under the
-- flag attempt 1's claim wrote; an uncertain attempt resolves to
-- consumed or released through 041's reconcile, exactly once; a
-- resubmit authorization settles nothing and the successor claims
-- under the still-pending reservation; a job archived after a
-- definitive rejection releases its pending reservation, while a
-- job archived with a recorded, linked actual consumes it.
--
-- A LAPSED HOLD CANNOT BE CLAIMED. The claim refuses a lapsed
-- 'reserved' reservation (041's F2 rule, composed into the flag);
-- the refusal's transaction rolls the flag call's expiry write
-- back with it, begin then reports the lapse as
-- RESERVATION_EXPIRED, and the hold revives only through
-- reserve_entitlement's idempotent replay, after which the same
-- attempt claims.
--
-- LEGACY JOBS ARE UNAFFECTED AND DRAIN. An unlinked job is routed
-- away from the entitlement begin (DENIED/DRAFT_ON_LEGACY_
-- AUTHORITY) and completes under the legacy seam in the same
-- organization where a linked job already completed, counted by
-- the legacy meter exactly once; the linked job never entered
-- that meter.

BEGIN;
SELECT plan(84);

-- --- Fixtures ---------------------------------------------------------------

INSERT INTO public.plans (id, key, name) VALUES
  ('cccccccc-5400-0000-0000-000000000001', 'cut54_plan', 'Composition 54 Plan');

INSERT INTO public.plan_entitlements (plan_id, metric, allowance) VALUES
  ('cccccccc-5400-0000-0000-000000000001', 'ai_drafts', 10);

CREATE TEMP TABLE _54_scenarios (
  label TEXT PRIMARY KEY,
  organization_id UUID NOT NULL,
  business_profile_id UUID NOT NULL,
  conversation_id UUID NOT NULL,
  source_message_id UUID NOT NULL,
  job_id UUID NOT NULL,
  pgmq_msg_id BIGINT NOT NULL
);

CREATE FUNCTION pg_temp.setup_54_org(
  p_org UUID, p_profile UUID, p_connection UUID
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (p_org, 'C54 Org', 'c54-' || p_org::text);

  INSERT INTO public.business_profiles (id, organization_id, display_name)
  VALUES (p_profile, p_org, 'C54 Business');

  INSERT INTO public.whatsapp_connections (
    id, organization_id, business_profile_id, phone_number,
    provider_phone_number_id, status
  ) VALUES (
    p_connection, p_org, p_profile, '+34600000054',
    'conn-c54-' || p_org::text, 'active'
  );

  INSERT INTO public.organization_subscriptions
    (organization_id, plan_id, status, current_period_start, current_period_end)
  VALUES
    (p_org, 'cccccccc-5400-0000-0000-000000000001',
     'active', DATE '2026-12-01', DATE '2027-01-01');

  PERFORM public.enable_draft_generation_for_org(p_org, 10);
END;
$$;

CREATE FUNCTION pg_temp.make_54_job(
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
  SELECT webhook_event_id INTO v_event
  FROM public.ingest_whatsapp_message_event(
    'conn-c54-' || p_org::text, 'meta', p_event, 'message',
    pg_catalog.encode(pg_catalog.sha256(p_event::bytea), 'hex'),
    p_event, '34600000054', 'text', 'Hello C54',
    '2026-12-16T10:00:00Z'::timestamptz, 'req-' || p_event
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
    'timestamp', '2026-12-16T10:00:00Z'
  ), 0);

  UPDATE public.draft_generation_jobs
  SET pgmq_msg_id = v_msg_id, attempts = 1, status = 'processing'
  WHERE id = v_job;

  INSERT INTO _54_scenarios VALUES (
    p_label, p_org, p_profile, v_conversation, v_message, v_job, v_msg_id);
  RETURN v_job;
END;
$$;

-- Reserve the job's 041 reservation under its execution identity
-- and store the link, exactly as the worker's shadow lifecycle
-- does (reserve precedes link). Returns the reservation id.
CREATE FUNCTION pg_temp.link_54_job(p_job UUID, p_org UUID)
RETURNS UUID
LANGUAGE plpgsql
AS $$
DECLARE
  v_payload JSONB;
  v_id UUID;
BEGIN
  v_payload := public.reserve_entitlement(
    p_org, 'ai_drafts', 1, private.draft_entitlement_idempotency_key(p_job));
  v_id := (v_payload ->> 'reservation_id')::uuid;
  PERFORM * FROM public.link_draft_entitlement_reservation(p_job);
  RETURN v_id;
END;
$$;

CREATE FUNCTION pg_temp.c54_job(p_label TEXT) RETURNS UUID
LANGUAGE sql AS $$ SELECT job_id FROM _54_scenarios WHERE label = p_label $$;
CREATE FUNCTION pg_temp.c54_org(p_label TEXT) RETURNS UUID
LANGUAGE sql AS $$ SELECT organization_id FROM _54_scenarios WHERE label = p_label $$;
CREATE FUNCTION pg_temp.c54_msg(p_label TEXT) RETURNS BIGINT
LANGUAGE sql AS $$ SELECT pgmq_msg_id FROM _54_scenarios WHERE label = p_label $$;

SELECT pg_temp.setup_54_org(
  'aaaaaaaa-5400-0000-0000-000000000001',
  'bbbbbbbb-5400-0000-0000-000000000001',
  '33333333-5400-0000-0000-000000000001');
SELECT pg_temp.setup_54_org(
  'aaaaaaaa-5400-0000-0000-000000000002',
  'bbbbbbbb-5400-0000-0000-000000000002',
  '33333333-5400-0000-0000-000000000002');
SELECT pg_temp.setup_54_org(
  'aaaaaaaa-5400-0000-0000-000000000003',
  'bbbbbbbb-5400-0000-0000-000000000003',
  '33333333-5400-0000-0000-000000000003');
SELECT pg_temp.setup_54_org(
  'aaaaaaaa-5400-0000-0000-000000000004',
  'bbbbbbbb-5400-0000-0000-000000000004',
  '33333333-5400-0000-0000-000000000004');
SELECT pg_temp.setup_54_org(
  'aaaaaaaa-5400-0000-0000-000000000005',
  'bbbbbbbb-5400-0000-0000-000000000005',
  '33333333-5400-0000-0000-000000000005');
SELECT pg_temp.setup_54_org(
  'aaaaaaaa-5400-0000-0000-000000000006',
  'bbbbbbbb-5400-0000-0000-000000000006',
  '33333333-5400-0000-0000-000000000006');
SELECT pg_temp.setup_54_org(
  'aaaaaaaa-5400-0000-0000-000000000007',
  'bbbbbbbb-5400-0000-0000-000000000007',
  '33333333-5400-0000-0000-000000000007');
SELECT pg_temp.setup_54_org(
  'aaaaaaaa-5400-0000-0000-000000000008',
  'bbbbbbbb-5400-0000-0000-000000000008',
  '33333333-5400-0000-0000-000000000008');
SELECT pg_temp.setup_54_org(
  'aaaaaaaa-5400-0000-0000-000000000009',
  'bbbbbbbb-5400-0000-0000-000000000009',
  '33333333-5400-0000-0000-000000000009');
SELECT pg_temp.setup_54_org(
  'aaaaaaaa-5400-0000-0000-000000000010',
  'bbbbbbbb-5400-0000-0000-000000000010',
  '33333333-5400-0000-0000-000000000010');
SELECT pg_temp.setup_54_org(
  'aaaaaaaa-5400-0000-0000-000000000011',
  'bbbbbbbb-5400-0000-0000-000000000011',
  '33333333-5400-0000-0000-000000000011');

SELECT pg_temp.make_54_job('main',
  'aaaaaaaa-5400-0000-0000-000000000001', 'bbbbbbbb-5400-0000-0000-000000000001',
  '33333333-5400-0000-0000-000000000001', 'wamid.c54-main');
SELECT pg_temp.make_54_job('drain',
  'aaaaaaaa-5400-0000-0000-000000000001', 'bbbbbbbb-5400-0000-0000-000000000001',
  '33333333-5400-0000-0000-000000000001', 'wamid.c54-drain');
SELECT pg_temp.make_54_job('presubmit',
  'aaaaaaaa-5400-0000-0000-000000000002', 'bbbbbbbb-5400-0000-0000-000000000002',
  '33333333-5400-0000-0000-000000000002', 'wamid.c54-presubmit');
SELECT pg_temp.make_54_job('uncertain',
  'aaaaaaaa-5400-0000-0000-000000000003', 'bbbbbbbb-5400-0000-0000-000000000003',
  '33333333-5400-0000-0000-000000000003', 'wamid.c54-uncertain');
SELECT pg_temp.make_54_job('resubmit',
  'aaaaaaaa-5400-0000-0000-000000000004', 'bbbbbbbb-5400-0000-0000-000000000004',
  '33333333-5400-0000-0000-000000000004', 'wamid.c54-resubmit');
SELECT pg_temp.make_54_job('recon',
  'aaaaaaaa-5400-0000-0000-000000000005', 'bbbbbbbb-5400-0000-0000-000000000005',
  '33333333-5400-0000-0000-000000000005', 'wamid.c54-recon');
SELECT pg_temp.make_54_job('rotation',
  'aaaaaaaa-5400-0000-0000-000000000006', 'bbbbbbbb-5400-0000-0000-000000000006',
  '33333333-5400-0000-0000-000000000006', 'wamid.c54-rotation');
SELECT pg_temp.make_54_job('archive',
  'aaaaaaaa-5400-0000-0000-000000000007', 'bbbbbbbb-5400-0000-0000-000000000007',
  '33333333-5400-0000-0000-000000000007', 'wamid.c54-archive');
SELECT pg_temp.make_54_job('a3',
  'aaaaaaaa-5400-0000-0000-000000000008', 'bbbbbbbb-5400-0000-0000-000000000008',
  '33333333-5400-0000-0000-000000000008', 'wamid.c54-a3');
SELECT pg_temp.make_54_job('skip',
  'aaaaaaaa-5400-0000-0000-000000000009', 'bbbbbbbb-5400-0000-0000-000000000009',
  '33333333-5400-0000-0000-000000000009', 'wamid.c54-skip');
SELECT pg_temp.make_54_job('expired',
  'aaaaaaaa-5400-0000-0000-000000000010', 'bbbbbbbb-5400-0000-0000-000000000010',
  '33333333-5400-0000-0000-000000000010', 'wamid.c54-expired');
SELECT pg_temp.make_54_job('mismatch',
  'aaaaaaaa-5400-0000-0000-000000000011', 'bbbbbbbb-5400-0000-0000-000000000011',
  '33333333-5400-0000-0000-000000000011', 'wamid.c54-mismatch');

-- --- 1-5: the begin entry point and its routing -------------------------------

SELECT has_function('public', 'begin_draft_entitlement_execution',
  ARRAY['uuid'], 'C54-01: the entitlement begin RPC exists');

SELECT ok(
  NOT has_function_privilege(
    'anon', 'public.begin_draft_entitlement_execution(uuid)', 'execute'),
  'C54-02: anon cannot execute the begin RPC');

SELECT ok(
  has_function_privilege(
    'service_role', 'public.begin_draft_entitlement_execution(uuid)', 'execute'),
  'C54-03: service_role can execute the begin RPC');

CREATE TEMP TABLE _drain_begin AS
SELECT * FROM public.begin_draft_entitlement_execution(pg_temp.c54_job('drain'));

SELECT is((SELECT status FROM _drain_begin), 'DENIED',
  'C54-04: begin refuses an unlinked job');

SELECT is((SELECT reason FROM _drain_begin), 'DRAFT_ON_LEGACY_AUTHORITY',
  'C54-05: ... with the routing reason: the legacy seam owns unlinked jobs');

-- --- 6-27: the 041-only happy path (main) --------------------------------------

CREATE TEMP TABLE _main_res AS
SELECT pg_temp.link_54_job(pg_temp.c54_job('main'), pg_temp.c54_org('main')) AS id;

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _main_res)),
  'reserved',
  'C54-06: the linked reservation starts in state reserved (no flag yet)');

CREATE TEMP TABLE _main_begin AS
SELECT * FROM public.begin_draft_entitlement_execution(pg_temp.c54_job('main'));

SELECT is((SELECT status FROM _main_begin), 'NEWLY_RESERVED',
  'C54-07: begin creates execution under the 041 reservation');

SELECT is((SELECT execution_attempt_no FROM _main_begin), 1,
  'C54-08: begin created attempt 1');

SELECT is((SELECT execution_idempotency_key FROM _main_begin),
  private.draft_entitlement_idempotency_key(pg_temp.c54_job('main')),
  'C54-09: attempt 1 carries the job execution identity (§1.3)');

CREATE TEMP TABLE _main_begin2 AS
SELECT * FROM public.begin_draft_entitlement_execution(pg_temp.c54_job('main'));

SELECT is((SELECT status FROM _main_begin2), 'ALREADY_RESERVED',
  'C54-10: a repeated begin replays instead of creating');

SELECT is((SELECT execution_attempt_id FROM _main_begin2),
  (SELECT execution_attempt_id FROM _main_begin),
  'C54-11: the replay returns the same attempt');

-- The claim runs with NO pre-existing legacy hold and NO
-- pre-written flag: the reservation is still plain 'reserved'
-- here, and the claim must compose the flag itself (§1.2.5).
CREATE TEMP TABLE _main_claim AS
SELECT * FROM public.claim_draft_model_submission(
  (SELECT execution_attempt_id FROM _main_begin), 'langdock', 'gpt-5-mini', false);

SELECT is((SELECT status FROM _main_claim), 'CLAIMED',
  'C54-12: a 041-only job claims with no legacy reserved hold');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _main_res)),
  'reconciliation_pending',
  'C54-13: the claim composed the dispatch flag in its own transaction');

SELECT is(
  (SELECT provider_ref FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _main_res)),
  private.draft_entitlement_idempotency_key(pg_temp.c54_job('main')),
  'C54-14: the flag reference is the attempt execution identity (§1.2.5)');

CREATE TEMP TABLE _main_claim2 AS
SELECT * FROM public.claim_draft_model_submission(
  (SELECT execution_attempt_id FROM _main_begin), 'langdock', 'gpt-5-mini', false);

SELECT is((SELECT status FROM _main_claim2), 'SUBMITTING',
  'C54-15: a repeated claim returns the in-flight state and cannot dispatch twice');

SELECT is(
  (SELECT count(*)::int FROM public.entitlement_reservations
    WHERE organization_id = pg_temp.c54_org('main') AND metric = 'ai_drafts'
      AND idempotency_key =
        private.draft_entitlement_idempotency_key(pg_temp.c54_job('main'))),
  1,
  'C54-16: still exactly one 041 row for the job identity (I1)');

SELECT is(
  (SELECT status FROM public.record_draft_model_submission_success(
    (SELECT execution_attempt_id FROM _main_begin), 'provider-main-1')),
  'RECORDED',
  'C54-17: claimed success is recorded');

CREATE TEMP TABLE _main_event AS
SELECT private.record_provider_usage(
  pg_temp.c54_org('main'), 'text', 'langdock', 'gpt-5-mini',
  '{"input_tokens":10,"output_tokens":5}'::jsonb,
  'provider-main-1',
  (SELECT execution_idempotency_key FROM _main_begin),
  pg_temp.c54_job('main'),
  (SELECT source_message_id FROM _54_scenarios WHERE label = 'main'),
  '{}'::jsonb, pg_catalog.now(), false
) AS id;

SELECT is(
  (SELECT status FROM public.complete_draft_model_execution(
    (SELECT execution_attempt_id FROM _main_begin), (SELECT id FROM _main_event))),
  'COMPLETED',
  'C54-18: the usage event links to the attempt (actuals stay in provider_usage_events)');

SELECT ok(
  private.store_draft(
    pg_temp.c54_job('main'),
    (SELECT business_profile_id FROM _54_scenarios WHERE label = 'main'),
    (SELECT conversation_id FROM _54_scenarios WHERE label = 'main'),
    (SELECT source_message_id FROM _54_scenarios WHERE label = 'main'),
    'Stored draft', 'langdock', 'gpt-5-mini') IS NOT NULL,
  'C54-19: the 041-only job stores its draft through the composed store');

SELECT is(
  (SELECT status FROM public.draft_generation_jobs
    WHERE id = pg_temp.c54_job('main')),
  'completed',
  'C54-20: the job is completed');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _main_res)),
  'consumed',
  'C54-21: the store consumed the 041 reservation: no remaining hold');

SELECT is(
  (SELECT count(*)::int FROM public.draft_usage_reservations
    WHERE draft_generation_job_id = pg_temp.c54_job('main')),
  0,
  'C54-22: no legacy hold ever existed for the linked job (I10)');

SELECT is(
  private.current_entitlement_usage(pg_temp.c54_org('main'), 'ai_drafts'),
  0,
  'C54-23: the legacy meter never counted the linked job');

SELECT throws_ok(
  format($$SELECT private.store_draft(
    %L, %L, %L, %L, 'Stored draft', 'langdock', 'gpt-5-mini')$$,
    pg_temp.c54_job('main'),
    (SELECT business_profile_id FROM _54_scenarios WHERE label = 'main'),
    (SELECT conversation_id FROM _54_scenarios WHERE label = 'main'),
    (SELECT source_message_id FROM _54_scenarios WHERE label = 'main')),
  'P3B10', NULL,
  'C54-24: a repeated store is refused: the draft cannot be stored (or charged) twice');

CREATE TEMP TABLE _main_begin3 AS
SELECT * FROM public.begin_draft_entitlement_execution(pg_temp.c54_job('main'));

SELECT is((SELECT status FROM _main_begin3), 'ALREADY_CONSUMED',
  'C54-25: begin after the store reports the consumed terminal state');

CREATE TEMP TABLE _main_claim3 AS
SELECT * FROM public.claim_draft_model_submission(
  (SELECT execution_attempt_id FROM _main_begin), 'langdock', 'gpt-5-mini', false);

SELECT is((SELECT status FROM _main_claim3), 'SUCCEEDED',
  'C54-26: a repeated claim after completion replays the terminal attempt state');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _main_res)),
  'consumed',
  'C54-27: after every repeat, the reservation is still consumed exactly once');

-- --- 28-32: pre-cutover drain in the same organization (drain) ------------------

CREATE TEMP TABLE _drain_reserve AS
SELECT * FROM public.reserve_draft_usage(pg_temp.c54_job('drain'));

SELECT is((SELECT status FROM _drain_reserve), 'NEWLY_RESERVED',
  'C54-28: the pre-cutover job still reserves under the legacy seam');

CREATE TEMP TABLE _drain_claim AS
SELECT * FROM public.claim_draft_model_submission(
  (SELECT execution_attempt_id FROM _drain_reserve), 'langdock', 'gpt-5-mini', false);

SELECT is((SELECT status FROM _drain_claim), 'CLAIMED',
  'C54-29: the legacy claim arm is unchanged for unlinked jobs');

SELECT ok(
  private.store_draft(
    pg_temp.c54_job('drain'),
    (SELECT business_profile_id FROM _54_scenarios WHERE label = 'drain'),
    (SELECT conversation_id FROM _54_scenarios WHERE label = 'drain'),
    (SELECT source_message_id FROM _54_scenarios WHERE label = 'drain'),
    'Drained draft', 'langdock', 'gpt-5-mini') IS NOT NULL,
  'C54-30: the pre-cutover job stores and completes under legacy rules (drain)');

SELECT is(
  (SELECT status FROM public.draft_usage_reservations
    WHERE draft_generation_job_id = pg_temp.c54_job('drain')),
  'consumed',
  'C54-31: the legacy hold was consumed by the legacy consume, as before');

SELECT is(
  private.current_entitlement_usage(pg_temp.c54_org('main'), 'ai_drafts'),
  1,
  'C54-32: the legacy meter counts exactly the drained legacy job');

-- --- 33-41: pre-submission successor under the same reservation (presubmit) -----

CREATE TEMP TABLE _pre_res AS
SELECT pg_temp.link_54_job(
  pg_temp.c54_job('presubmit'), pg_temp.c54_org('presubmit')) AS id;

CREATE TEMP TABLE _pre_begin AS
SELECT * FROM public.begin_draft_entitlement_execution(pg_temp.c54_job('presubmit'));

SELECT is((SELECT status FROM _pre_begin), 'NEWLY_RESERVED',
  'C54-33: presubmit job begins under its reservation');

-- The attempt is never claimed in this scenario: a conclusive
-- pre-submission failure happens before dispatch by definition
-- (the claim is the dispatch gate), so attempt 1 is still 'ready'
-- and the reservation still plain 'reserved' when it closes.
SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _pre_res)),
  'reserved',
  'C54-34: nothing claimed yet: the reservation is still plain reserved');

SELECT is(
  (SELECT execution_state FROM public.record_draft_model_pre_submission_failure(
    (SELECT execution_attempt_id FROM _pre_begin),
    'INVALID_CONFIGURATION', 'local validation failed', 'not_dispatched')),
  'not_submitted',
  'C54-35: conclusive pre-submission failure closes attempt 1');

CREATE TEMP TABLE _pre_begin2 AS
SELECT * FROM public.begin_draft_entitlement_execution(pg_temp.c54_job('presubmit'));

SELECT is((SELECT execution_attempt_no FROM _pre_begin2), 2,
  'C54-36: begin creates the one successor attempt');

SELECT is(
  (SELECT status FROM public.claim_draft_model_submission(
    (SELECT execution_attempt_id FROM _pre_begin2), 'langdock', 'gpt-5-mini', false)),
  'CLAIMED',
  'C54-37: the successor claims under the SAME reservation');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _pre_res)),
  'reconciliation_pending',
  'C54-38: the reservation is still the one pending hold (no second unit)');

SELECT is(
  (SELECT count(*)::int FROM public.entitlement_reservations
    WHERE organization_id = pg_temp.c54_org('presubmit') AND metric = 'ai_drafts'),
  1,
  'C54-39: exactly one 041 row exists for the whole job lifecycle (I1)');

SELECT is(
  (SELECT status FROM public.record_draft_model_submission_success(
    (SELECT execution_attempt_id FROM _pre_begin2), 'provider-pre-1')),
  'RECORDED',
  'C54-40: successor success is recorded');

SELECT ok(
  private.store_draft(
    pg_temp.c54_job('presubmit'),
    (SELECT business_profile_id FROM _54_scenarios WHERE label = 'presubmit'),
    (SELECT conversation_id FROM _54_scenarios WHERE label = 'presubmit'),
    (SELECT source_message_id FROM _54_scenarios WHERE label = 'presubmit'),
    'Presubmit draft', 'langdock', 'gpt-5-mini') IS NOT NULL,
  'C54-41: the successor stores its draft');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _pre_res)),
  'consumed',
  'C54-41a: ... and the one reservation is consumed once');

-- --- 42-48: model rotation under the one flag (rotation) -------------------------

CREATE TEMP TABLE _rot_res AS
SELECT pg_temp.link_54_job(
  pg_temp.c54_job('rotation'), pg_temp.c54_org('rotation')) AS id;

CREATE TEMP TABLE _rot_begin AS
SELECT * FROM public.begin_draft_entitlement_execution(pg_temp.c54_job('rotation'));

SELECT is(
  (SELECT status FROM public.claim_draft_model_submission(
    (SELECT execution_attempt_id FROM _rot_begin), 'langdock', 'gpt-5-mini', false)),
  'CLAIMED',
  'C54-42: rotation attempt 1 claims (and flags the reservation)');

SELECT is(
  (SELECT execution_state FROM public.record_draft_model_provider_rejection(
    (SELECT execution_attempt_id FROM _rot_begin), 'HTTP_429',
    'model quota exhausted', 'model_rate_limit')),
  'provider_rejected',
  'C54-43: a definitive rejection closes attempt 1');

CREATE TEMP TABLE _rot_next AS
SELECT * FROM public.claim_next_draft_model_submission(
  (SELECT execution_attempt_id FROM _rot_begin), 'langdock', 'gpt-5.1', false);

SELECT is((SELECT status FROM _rot_next), 'CLAIMED',
  'C54-44: claim_next dispatches the rotation child with no legacy hold');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _rot_res)),
  'reconciliation_pending',
  'C54-45: the reservation remains pending across the rotation');

SELECT is(
  (SELECT provider_ref FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _rot_res)),
  private.draft_entitlement_idempotency_key(pg_temp.c54_job('rotation')),
  'C54-46: the flag reference is still the job identity, written once');

SELECT is(
  (SELECT status FROM public.record_draft_model_submission_success(
    (SELECT execution_attempt_id FROM _rot_next), 'provider-rot-1')),
  'RECORDED',
  'C54-47: rotation child success is recorded');

SELECT ok(
  private.store_draft(
    pg_temp.c54_job('rotation'),
    (SELECT business_profile_id FROM _54_scenarios WHERE label = 'rotation'),
    (SELECT conversation_id FROM _54_scenarios WHERE label = 'rotation'),
    (SELECT source_message_id FROM _54_scenarios WHERE label = 'rotation'),
    'Rotation draft', 'langdock', 'gpt-5.1') IS NOT NULL,
  'C54-48: the rotated job stores its draft');

SELECT ok(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _rot_res)) = 'consumed'
  AND (SELECT count(*)::int FROM public.draft_model_execution_attempts
        WHERE draft_generation_job_id = pg_temp.c54_job('rotation')) = 2,
  'C54-48a: two attempts, one reservation, consumed once');

-- --- 49-56: uncertain then reconciled-released (uncertain) -----------------------

CREATE TEMP TABLE _unc_res AS
SELECT pg_temp.link_54_job(
  pg_temp.c54_job('uncertain'), pg_temp.c54_org('uncertain')) AS id;

CREATE TEMP TABLE _unc_begin AS
SELECT * FROM public.begin_draft_entitlement_execution(pg_temp.c54_job('uncertain'));

SELECT is(
  (SELECT status FROM public.claim_draft_model_submission(
    (SELECT execution_attempt_id FROM _unc_begin), 'langdock', 'gpt-5-mini', false)),
  'CLAIMED',
  'C54-49: uncertain-scenario attempt claims');

CREATE TEMP TABLE _unc_mark AS
SELECT * FROM public.mark_draft_model_submission_uncertain(
  pg_temp.c54_msg('uncertain'), (SELECT execution_attempt_id FROM _unc_begin),
  'TIMEOUT', NULL, NULL);

SELECT is((SELECT marked FROM _unc_mark), true,
  'C54-50: the claimed attempt is marked uncertain (mark needed no change)');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _unc_res)),
  'reconciliation_pending',
  'C54-51: marking settles nothing: the reservation stays pending (I4)');

SELECT is(
  (SELECT execution_state FROM public.resolve_draft_model_submission_uncertain(
    (SELECT execution_attempt_id FROM _unc_begin), 'reconciled_released',
    'operator-1', 'provider-evidence-unc', 'provider confirmed no execution')),
  'reconciled_released',
  'C54-52: evidence-backed resolution records the released outcome');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _unc_res)),
  'released',
  'C54-53: the resolution reconciled the 041 reservation to released');

CREATE TEMP TABLE _unc_replay AS
SELECT * FROM public.resolve_draft_model_submission_uncertain(
  (SELECT execution_attempt_id FROM _unc_begin), 'reconciled_released',
  'operator-1', 'provider-evidence-unc', 'provider confirmed no execution');

SELECT is((SELECT status FROM _unc_replay), 'REPLAYED',
  'C54-54: a replayed resolution returns REPLAYED');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _unc_res)),
  'released',
  'C54-55: the replay settled nothing a second time');

CREATE TEMP TABLE _unc_begin2 AS
SELECT * FROM public.begin_draft_entitlement_execution(pg_temp.c54_job('uncertain'));

SELECT is((SELECT status FROM _unc_begin2), 'RESERVATION_RELEASED',
  'C54-56: begin after release reports the released terminal state');

-- --- 57-60: resubmit authorized settles nothing (resubmit) -----------------------

CREATE TEMP TABLE _resub_res AS
SELECT pg_temp.link_54_job(
  pg_temp.c54_job('resubmit'), pg_temp.c54_org('resubmit')) AS id;

CREATE TEMP TABLE _resub_begin AS
SELECT * FROM public.begin_draft_entitlement_execution(pg_temp.c54_job('resubmit'));

SELECT * FROM public.claim_draft_model_submission(
  (SELECT execution_attempt_id FROM _resub_begin), 'langdock', 'gpt-5-mini', false);
SELECT * FROM public.mark_draft_model_submission_uncertain(
  pg_temp.c54_msg('resubmit'), (SELECT execution_attempt_id FROM _resub_begin),
  'TIMEOUT', NULL, NULL);

CREATE TEMP TABLE _resub_resolve AS
SELECT * FROM public.resolve_draft_model_submission_uncertain(
  (SELECT execution_attempt_id FROM _resub_begin), 'resubmit_authorized',
  'operator-1', NULL, 'provider supports idempotent resubmission');

SELECT is((SELECT execution_state FROM _resub_resolve), 'superseded',
  'C54-57: resubmit authorization supersedes the uncertain attempt');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _resub_res)),
  'reconciliation_pending',
  'C54-58: resubmit settles NOTHING: the reservation stays pending (§1.2.6)');

SELECT is(
  (SELECT status FROM public.claim_draft_model_submission(
    (SELECT successor_attempt_id FROM _resub_resolve), 'langdock', 'gpt-5-mini', false)),
  'CLAIMED',
  'C54-59: the successor claims under the same still-pending reservation');

SELECT is(
  (SELECT status FROM public.record_draft_model_submission_success(
    (SELECT successor_attempt_id FROM _resub_resolve), 'provider-resub-1')),
  'RECORDED',
  'C54-60a: successor success is recorded before storage');

SELECT ok(
  private.store_draft(
    pg_temp.c54_job('resubmit'),
    (SELECT business_profile_id FROM _54_scenarios WHERE label = 'resubmit'),
    (SELECT conversation_id FROM _54_scenarios WHERE label = 'resubmit'),
    (SELECT source_message_id FROM _54_scenarios WHERE label = 'resubmit'),
    'Resubmit draft', 'langdock', 'gpt-5-mini') IS NOT NULL,
  'C54-60: the resubmitted job stores its draft');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _resub_res)),
  'consumed',
  'C54-60b: ... and consumes its one reservation once');

-- --- 61: uncertain then reconciled-consumed (recon) ------------------------------

CREATE TEMP TABLE _recon_res AS
SELECT pg_temp.link_54_job(
  pg_temp.c54_job('recon'), pg_temp.c54_org('recon')) AS id;

CREATE TEMP TABLE _recon_begin AS
SELECT * FROM public.begin_draft_entitlement_execution(pg_temp.c54_job('recon'));

SELECT * FROM public.claim_draft_model_submission(
  (SELECT execution_attempt_id FROM _recon_begin), 'langdock', 'gpt-5-mini', false);
SELECT * FROM public.mark_draft_model_submission_uncertain(
  pg_temp.c54_msg('recon'), (SELECT execution_attempt_id FROM _recon_begin),
  'TIMEOUT', NULL, NULL);

SELECT is(
  (SELECT execution_state FROM public.resolve_draft_model_submission_uncertain(
    (SELECT execution_attempt_id FROM _recon_begin), 'reconciled_consumed',
    'operator-1', 'provider-evidence-recon', 'provider confirmed execution')),
  'reconciled_consumed',
  'C54-61: the reconciled-consumed resolution records its outcome');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _recon_res)),
  'consumed',
  'C54-61a: ... and consumes the 041 reservation exactly once');

-- --- 62-65: archive after a definitive rejection (archive) -----------------------

CREATE TEMP TABLE _arch_res AS
SELECT pg_temp.link_54_job(
  pg_temp.c54_job('archive'), pg_temp.c54_org('archive')) AS id;

CREATE TEMP TABLE _arch_begin AS
SELECT * FROM public.begin_draft_entitlement_execution(pg_temp.c54_job('archive'));

SELECT * FROM public.claim_draft_model_submission(
  (SELECT execution_attempt_id FROM _arch_begin), 'langdock', 'gpt-5-mini', false);

SELECT is(
  (SELECT execution_state FROM public.record_draft_model_provider_rejection(
    (SELECT execution_attempt_id FROM _arch_begin), 'HTTP_400',
    'bad request', 'definitive_rejection')),
  'provider_rejected',
  'C54-62: the definitive rejection is recorded');

CREATE TEMP TABLE _arch AS
SELECT * FROM public.archive_draft_failed_job(
  pg_temp.c54_msg('archive'), pg_temp.c54_job('archive'),
  'DRAFT_PROVIDER_ERROR', NULL);

SELECT is((SELECT archived FROM _arch), true,
  'C54-63: the failed job archives');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _arch_res)),
  'released',
  'C54-64: archiving released the pending reservation (no actual was recorded)');

SELECT is(
  (SELECT status FROM public.draft_generation_jobs
    WHERE id = pg_temp.c54_job('archive')),
  'dead_lettered',
  'C54-65: the job is dead-lettered');

-- --- 66-68: archive with a recorded, linked actual (a3) ---------------------------

CREATE TEMP TABLE _a3_res AS
SELECT pg_temp.link_54_job(pg_temp.c54_job('a3'), pg_temp.c54_org('a3')) AS id;

CREATE TEMP TABLE _a3_begin AS
SELECT * FROM public.begin_draft_entitlement_execution(pg_temp.c54_job('a3'));

SELECT * FROM public.claim_draft_model_submission(
  (SELECT execution_attempt_id FROM _a3_begin), 'langdock', 'gpt-5-mini', false);
SELECT * FROM public.record_draft_model_submission_success(
  (SELECT execution_attempt_id FROM _a3_begin), 'provider-a3-1');

CREATE TEMP TABLE _a3_event AS
SELECT private.record_provider_usage(
  pg_temp.c54_org('a3'), 'text', 'langdock', 'gpt-5-mini',
  '{"input_tokens":10,"output_tokens":5}'::jsonb,
  'provider-a3-1',
  (SELECT execution_idempotency_key FROM _a3_begin),
  pg_temp.c54_job('a3'),
  (SELECT source_message_id FROM _54_scenarios WHERE label = 'a3'),
  '{}'::jsonb, pg_catalog.now(), false
) AS id;

SELECT is(
  (SELECT status FROM public.complete_draft_model_execution(
    (SELECT execution_attempt_id FROM _a3_begin), (SELECT id FROM _a3_event))),
  'COMPLETED',
  'C54-66: the actual is recorded and linked (the A3 shape)');

CREATE TEMP TABLE _a3_arch AS
SELECT * FROM public.archive_draft_failed_job(
  pg_temp.c54_msg('a3'), pg_temp.c54_job('a3'),
  'DRAFT_PROVIDER_ERROR', 'output rejected downstream');

SELECT is((SELECT archived FROM _a3_arch), true,
  'C54-67: the job archives after the recorded execution');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _a3_res)),
  'consumed',
  'C54-68: archiving CONSUMED the reservation: a recorded actual is never released');

-- --- 69-71: skip before execution (skip) -------------------------------------------

CREATE TEMP TABLE _skip_res AS
SELECT pg_temp.link_54_job(pg_temp.c54_job('skip'), pg_temp.c54_org('skip')) AS id;

SELECT is(
  public.skip_draft_job(
    pg_temp.c54_job('skip'), pg_temp.c54_msg('skip'), 'FEATURE_DISABLED'),
  true,
  'C54-69: the unexecuted linked job skips');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _skip_res)),
  'released',
  'C54-70: skipping released the never-claimed reservation');

SELECT is(
  (SELECT status FROM public.draft_generation_jobs
    WHERE id = pg_temp.c54_job('skip')),
  'skipped',
  'C54-71: the job is skipped');

-- --- 72-77: a lapsed hold cannot be claimed (expired) ------------------------------

CREATE TEMP TABLE _exp_res AS
SELECT pg_temp.link_54_job(
  pg_temp.c54_job('expired'), pg_temp.c54_org('expired')) AS id;

CREATE TEMP TABLE _exp_begin AS
SELECT * FROM public.begin_draft_entitlement_execution(pg_temp.c54_job('expired'));

SELECT is((SELECT status FROM _exp_begin), 'NEWLY_RESERVED',
  'C54-72: the expiring job begins while its hold is live');

UPDATE public.entitlement_reservations
SET expires_at = pg_catalog.now() - INTERVAL '1 minute'
WHERE id = (SELECT id FROM _exp_res);

SELECT throws_ok(
  format($$SELECT * FROM public.claim_draft_model_submission(%L, 'langdock', 'gpt-5-mini', false)$$,
    (SELECT execution_attempt_id FROM _exp_begin)),
  'P3B18', 'DRAFT_EXECUTION_CLAIM_STATE_ERROR',
  'C54-73: the claim refuses a lapsed hold instead of dispatching on freed allowance');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE id = (SELECT id FROM _exp_res)),
  'reserved',
  'C54-74: the refused claim changed nothing: the flag call''s expiry '
  'write shared the claim transaction and rolled back with it, leaving '
  'the lapsed hold for begin to report');

CREATE TEMP TABLE _exp_begin2 AS
SELECT * FROM public.begin_draft_entitlement_execution(pg_temp.c54_job('expired'));

SELECT is((SELECT status FROM _exp_begin2), 'RESERVATION_EXPIRED',
  'C54-75: begin reports the expired hold so the caller revives before claiming');

CREATE TEMP TABLE _exp_revive AS
SELECT public.reserve_entitlement(
  pg_temp.c54_org('expired'), 'ai_drafts', 1,
  private.draft_entitlement_idempotency_key(pg_temp.c54_job('expired'))) AS payload;

SELECT ok(
  (_exp_revive.payload ->> 'reserved') = 'true'
  AND (_exp_revive.payload ->> 'reservation_id')::uuid = (SELECT id FROM _exp_res),
  'C54-76: reserve_entitlement replay revives the SAME reservation row')
FROM _exp_revive;

SELECT is(
  (SELECT status FROM public.claim_draft_model_submission(
    (SELECT execution_attempt_id FROM _exp_begin), 'langdock', 'gpt-5-mini', false)),
  'CLAIMED',
  'C54-77: after revival the same attempt claims and flags normally');

-- --- 78-79: a mismatched link is refused by begin (mismatch) -----------------------

SELECT public.reserve_entitlement(
  pg_temp.c54_org('mismatch'), 'ai_drafts', 1,
  'draft-model:00000000-0000-0000-0000-000000000000:1');

UPDATE public.draft_generation_jobs
   SET entitlement_reservation_id = (
     SELECT id FROM public.entitlement_reservations
      WHERE organization_id = pg_temp.c54_org('mismatch')
        AND metric = 'ai_drafts'
        AND idempotency_key = 'draft-model:00000000-0000-0000-0000-000000000000:1')
 WHERE id = pg_temp.c54_job('mismatch');

CREATE TEMP TABLE _mm_begin AS
SELECT * FROM public.begin_draft_entitlement_execution(pg_temp.c54_job('mismatch'));

SELECT is((SELECT status FROM _mm_begin), 'DENIED',
  'C54-78: begin refuses a job whose link names another identity');

SELECT is((SELECT reason FROM _mm_begin), 'DRAFT_ENTITLEMENT_LINK_MISMATCH',
  'C54-79: ... with the mismatch reason (I11)');

SELECT * FROM finish();
ROLLBACK;
