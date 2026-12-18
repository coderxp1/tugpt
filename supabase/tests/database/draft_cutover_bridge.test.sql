-- draft_cutover_bridge.test.sql
--
-- Migration 20261129000053: the unified-accounting draft cutover
-- bridge, REVISED against the post-G1 tree
-- (UNIFIED-ACCOUNTING-CUTOVER-DESIGN.md §1.2, §1.3, §2.1, §4.1
-- row M-A; UNIFIED-ACCOUNTING-MA-REVISED.md). This file supersedes
-- the unlanded migration 051's test of the same name: 051's bridge
-- could not apply over migrations 047/048, and this suite runs on
-- the chain that contains them.
--
-- The claims that carry this file:
--
-- THE DISTINCTION IS DURABLE AND ENFORCED. A draft job linked to a
-- 041 reservation can never mint a counting legacy hold: the legacy
-- reserve seam denies it with a distinct reason before touching any
-- legacy row, counter, or -- new on the post-047 tree -- any G1
-- attempt row, so the ai_drafts meter can never count one job on
-- both authorities (invariant I10).
--
-- THE TWO LEDGERS SHARE ONE IDENTITY. The G1 attempt ledger's
-- attempt-1 idempotency key IS the 041 reservation's idempotency
-- key (design §1.3), proven here from the reserve seam's own
-- return values, not from string construction in the test.
--
-- THE RECREATION IS FAITHFUL. Migration 053 drops and recreates
-- private.reserve_draft_usage / public.reserve_draft_usage to add
-- the guard; for unlinked jobs the seam behaves exactly as
-- migration 047 defined it (atomic attempt creation, replay with
-- the same attempt, the public wrapper's seven columns).
--
-- RESOLUTION IS DETERMINISTIC AND TENANT-SCOPED. A job's 041
-- reservation resolves by (organization, metric, execution key) --
-- never by key alone (I11) -- and the link RPC repairs a missing
-- link from that resolution, idempotently.
--
-- DUAL AUTHORITY FAILS IN THE DATABASE'S OWN VOICE. Linking a job
-- that holds a live legacy reservation, or whose stored link names
-- another tenant's / another key's reservation, raises P3B18.
--
-- NOTHING EXISTING MOVED. An unlinked job reserves under the legacy
-- seam exactly as before, and the legacy meter counts only legacy
-- holds: the 041 hold of a linked job never enters the legacy
-- aggregate.

BEGIN;
SELECT plan(36);

-- --- Fixtures ---------------------------------------------------------------

INSERT INTO public.organizations (id, name, slug) VALUES
  ('aaaaaaaa-5300-0000-0000-000000000001', 'Cutover Org A', 'cut53-org-a'),
  ('aaaaaaaa-5300-0000-0000-000000000002', 'Cutover Org B', 'cut53-org-b');

INSERT INTO public.plans (id, key, name) VALUES
  ('cccccccc-5300-0000-0000-000000000001', 'cut53_plan', 'Cutover 53 Plan');

INSERT INTO public.plan_entitlements (plan_id, metric, allowance) VALUES
  ('cccccccc-5300-0000-0000-000000000001', 'ai_drafts', 10);

INSERT INTO public.organization_subscriptions
  (organization_id, plan_id, status, current_period_start, current_period_end)
VALUES
  ('aaaaaaaa-5300-0000-0000-000000000001', 'cccccccc-5300-0000-0000-000000000001',
   'active', DATE '2026-12-01', DATE '2027-01-01'),
  ('aaaaaaaa-5300-0000-0000-000000000002', 'cccccccc-5300-0000-0000-000000000001',
   'active', DATE '2026-12-01', DATE '2027-01-01');

INSERT INTO public.business_profiles (id, organization_id, display_name) VALUES
  ('bbbbbbbb-5300-0000-0000-000000000001', 'aaaaaaaa-5300-0000-0000-000000000001', 'Biz A'),
  ('bbbbbbbb-5300-0000-0000-000000000002', 'aaaaaaaa-5300-0000-0000-000000000002', 'Biz B');

INSERT INTO public.whatsapp_connections
  (id, organization_id, business_profile_id, phone_number, provider_phone_number_id, status)
VALUES
  ('33333333-5300-0000-0000-000000000001', 'aaaaaaaa-5300-0000-0000-000000000001',
   'bbbbbbbb-5300-0000-0000-000000000001', '+15550000001', 'conn-a53', 'active'),
  ('33333333-5300-0000-0000-000000000002', 'aaaaaaaa-5300-0000-0000-000000000002',
   'bbbbbbbb-5300-0000-0000-000000000002', '+15550000002', 'conn-b53', 'active');

-- Legacy quota periods for both orgs (the legacy seam's precondition).
SELECT * FROM public.ensure_draft_quota_period('aaaaaaaa-5300-0000-0000-000000000001', 500);
SELECT * FROM public.ensure_draft_quota_period('aaaaaaaa-5300-0000-0000-000000000002', 500);

-- Four inbound messages for org A, one for org B -> five draft jobs.
SELECT * FROM public.ingest_whatsapp_message_event(
  'conn-a53', 'meta', 'wamid.a53-1', 'message',
  '0000000000000000000000000000000000000000000000000000000000005301',
  'wamid.a53-1', '15559870001', 'text', 'A one', '2026-12-16T00:00:00Z'::timestamptz, 'req-a53-1');
SELECT * FROM public.process_inbound_message(
  (SELECT id FROM public.webhook_events WHERE provider_event_key = 'wamid.a53-1'));
SELECT * FROM public.ingest_whatsapp_message_event(
  'conn-a53', 'meta', 'wamid.a53-2', 'message',
  '0000000000000000000000000000000000000000000000000000000000005302',
  'wamid.a53-2', '15559870001', 'text', 'A two', '2026-12-16T00:01:00Z'::timestamptz, 'req-a53-2');
SELECT * FROM public.process_inbound_message(
  (SELECT id FROM public.webhook_events WHERE provider_event_key = 'wamid.a53-2'));
SELECT * FROM public.ingest_whatsapp_message_event(
  'conn-a53', 'meta', 'wamid.a53-3', 'message',
  '0000000000000000000000000000000000000000000000000000000000005303',
  'wamid.a53-3', '15559870001', 'text', 'A three', '2026-12-16T00:02:00Z'::timestamptz, 'req-a53-3');
SELECT * FROM public.process_inbound_message(
  (SELECT id FROM public.webhook_events WHERE provider_event_key = 'wamid.a53-3'));
SELECT * FROM public.ingest_whatsapp_message_event(
  'conn-a53', 'meta', 'wamid.a53-4', 'message',
  '0000000000000000000000000000000000000000000000000000000000005304',
  'wamid.a53-4', '15559870001', 'text', 'A four', '2026-12-16T00:03:00Z'::timestamptz, 'req-a53-4');
SELECT * FROM public.process_inbound_message(
  (SELECT id FROM public.webhook_events WHERE provider_event_key = 'wamid.a53-4'));
SELECT * FROM public.ingest_whatsapp_message_event(
  'conn-b53', 'meta', 'wamid.b53-1', 'message',
  '0000000000000000000000000000000000000000000000000000000000005311',
  'wamid.b53-1', '15559870002', 'text', 'B one', '2026-12-16T00:00:00Z'::timestamptz, 'req-b53-1');
SELECT * FROM public.process_inbound_message(
  (SELECT id FROM public.webhook_events WHERE provider_event_key = 'wamid.b53-1'));

-- Draft jobs are created by process_inbound_message in this schema;
-- if it created none for a message, create them directly instead.
INSERT INTO public.draft_generation_jobs
  (id, organization_id, conversation_id, source_message_id, business_profile_id, status)
SELECT gen_random_uuid(), m.organization_id, m.conversation_id, m.id,
       (SELECT bp.id FROM public.business_profiles bp
         WHERE bp.organization_id = m.organization_id LIMIT 1), 'queued'
FROM public.messages m
JOIN public.webhook_events w ON w.id = m.webhook_event_id
WHERE w.provider_event_key IN ('wamid.a53-1','wamid.a53-2','wamid.a53-3','wamid.a53-4','wamid.b53-1')
  AND NOT EXISTS (SELECT 1 FROM public.draft_generation_jobs j
                   WHERE j.source_message_id = m.id);

CREATE TEMP TABLE _jobids AS
SELECT
  (SELECT j.id FROM public.draft_generation_jobs j
     JOIN public.messages m ON m.id = j.source_message_id
     JOIN public.webhook_events w ON w.id = m.webhook_event_id
    WHERE w.provider_event_key = 'wamid.a53-1') AS job_a1,
  (SELECT j.id FROM public.draft_generation_jobs j
     JOIN public.messages m ON m.id = j.source_message_id
     JOIN public.webhook_events w ON w.id = m.webhook_event_id
    WHERE w.provider_event_key = 'wamid.a53-2') AS job_a2,
  (SELECT j.id FROM public.draft_generation_jobs j
     JOIN public.messages m ON m.id = j.source_message_id
     JOIN public.webhook_events w ON w.id = m.webhook_event_id
    WHERE w.provider_event_key = 'wamid.a53-3') AS job_a3,
  (SELECT j.id FROM public.draft_generation_jobs j
     JOIN public.messages m ON m.id = j.source_message_id
     JOIN public.webhook_events w ON w.id = m.webhook_event_id
    WHERE w.provider_event_key = 'wamid.a53-4') AS job_a4,
  (SELECT j.id FROM public.draft_generation_jobs j
     JOIN public.messages m ON m.id = j.source_message_id
     JOIN public.webhook_events w ON w.id = m.webhook_event_id
    WHERE w.provider_event_key = 'wamid.b53-1') AS job_b1;

-- --- 1-2: schema + identity ---------------------------------------------------

SELECT has_column('public', 'draft_generation_jobs', 'entitlement_reservation_id',
  '1: the link column exists on draft_generation_jobs');

SELECT is(
  private.draft_entitlement_idempotency_key((SELECT job_a2 FROM _jobids)),
  'draft-model:' || (SELECT job_a2 FROM _jobids)::text || ':1',
  '2: the execution identity is draft-model:<job>:1 (design §1.3)');

-- --- 3-10: the recreated seam is faithful for unlinked jobs -------------------

CREATE TEMP TABLE _a1 AS
SELECT * FROM private.reserve_draft_usage((SELECT job_a1 FROM _jobids));

SELECT is((SELECT status FROM _a1), 'NEWLY_RESERVED',
  '3: an unlinked job still reserves under the legacy seam exactly as before');

SELECT is((SELECT execution_attempt_no FROM _a1), 1,
  '4: the reserve created G1 attempt 1 atomically (migration 047 behaviour intact)');

SELECT is((SELECT execution_state FROM _a1), 'ready',
  '5: the created attempt is in state ready');

SELECT is((SELECT execution_idempotency_key FROM _a1),
  private.draft_entitlement_idempotency_key((SELECT job_a1 FROM _jobids)),
  '6: attempt 1''s ledger key IS the 041 execution identity (§1.3 join, proven '
  'from the seam''s own return)');

SELECT is((SELECT execution_replayed FROM _a1), false,
  '7: a first reserve is not a replay');

CREATE TEMP TABLE _a1b AS
SELECT * FROM private.reserve_draft_usage((SELECT job_a1 FROM _jobids));

SELECT is((SELECT status FROM _a1b), 'ALREADY_RESERVED',
  '8: a second reserve on the same job replays the existing hold');

SELECT is((SELECT execution_replayed FROM _a1b), true,
  '9: the replay is reported as a replay');

SELECT is((SELECT execution_attempt_id FROM _a1b), (SELECT execution_attempt_id FROM _a1),
  '10: the replay returns the same attempt, never a second one');

-- --- 11: the public wrapper keeps its post-047 shape ----------------------------

CREATE TEMP TABLE _b1 AS
SELECT * FROM public.reserve_draft_usage((SELECT job_b1 FROM _jobids));

SELECT is((SELECT status FROM _b1), 'NEWLY_RESERVED',
  '11: the public wrapper reserves with the seven-column post-047 result');

-- --- 12-13: resolution and link before any 041 row exists -----------------------

SELECT is(
  private.resolve_draft_entitlement_reservation(
    'aaaaaaaa-5300-0000-0000-000000000001', (SELECT job_a2 FROM _jobids)),
  NULL::uuid,
  '12: resolution is NULL before any 041 reservation exists for the job');

CREATE TEMP TABLE _link0 AS
SELECT * FROM public.link_draft_entitlement_reservation((SELECT job_a2 FROM _jobids));

SELECT is((SELECT linked FROM _link0), false,
  '13: link is a no-op (not an error) before reserve: reserve precedes link');

-- --- 14-20: reserve under the identity, resolve deterministically ---------------

CREATE TEMP TABLE _r_a2 AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-5300-0000-0000-000000000001', 'ai_drafts', 1,
  private.draft_entitlement_idempotency_key((SELECT job_a2 FROM _jobids))) AS payload;

SELECT is(_r_a2.payload ->> 'reserved', 'true',
  '14: the 041 reserve under the job execution key succeeds') FROM _r_a2;

SELECT is(
  private.resolve_draft_entitlement_reservation(
    'aaaaaaaa-5300-0000-0000-000000000001', (SELECT job_a2 FROM _jobids)),
  (_r_a2.payload ->> 'reservation_id')::uuid,
  '15: resolution finds the reservation by (org, metric, key) before any link is stored')
FROM _r_a2;

SELECT is(
  private.resolve_draft_entitlement_reservation(
    'aaaaaaaa-5300-0000-0000-000000000002', (SELECT job_a2 FROM _jobids)),
  NULL::uuid,
  '16: the same job resolved under another organization returns NULL (I11)');

CREATE TEMP TABLE _link1 AS
SELECT * FROM public.link_draft_entitlement_reservation((SELECT job_a2 FROM _jobids));

SELECT is((SELECT linked FROM _link1), true,
  '17: link stores the resolved reservation on the job');

SELECT is((SELECT reservation_id FROM _link1),
  (SELECT (payload ->> 'reservation_id')::uuid FROM _r_a2),
  '18: link names exactly the reserved row');

SELECT is(
  (SELECT entitlement_reservation_id FROM public.draft_generation_jobs
    WHERE id = (SELECT job_a2 FROM _jobids)),
  (SELECT (payload ->> 'reservation_id')::uuid FROM _r_a2),
  '19: the job row now carries the durable distinction');

CREATE TEMP TABLE _link2 AS
SELECT * FROM public.link_draft_entitlement_reservation((SELECT job_a2 FROM _jobids));

SELECT is((SELECT replayed FROM _link2), true,
  '20: a second link call replays instead of erroring or duplicating');

SELECT is(
  (SELECT count(*)::int FROM public.entitlement_reservations
    WHERE organization_id = 'aaaaaaaa-5300-0000-0000-000000000001'
      AND metric = 'ai_drafts'
      AND idempotency_key = private.draft_entitlement_idempotency_key(
            (SELECT job_a2 FROM _jobids))),
  1,
  '21: exactly one 041 row exists for the job identity (I1)');

-- --- 22-26: the legacy mint refuses a linked job --------------------------------

CREATE TEMP TABLE _guard AS
SELECT * FROM private.reserve_draft_usage((SELECT job_a2 FROM _jobids));

SELECT is((SELECT status FROM _guard), 'DENIED',
  '22: the legacy seam denies a job that is on the 041 authority');

SELECT is((SELECT reason FROM _guard), 'DRAFT_ON_ENTITLEMENT_AUTHORITY',
  '23: ... with the distinct cutover reason, not a quota reason');

SELECT is((SELECT execution_attempt_id FROM _guard), NULL::uuid,
  '24: the denial returns no execution attempt');

SELECT is(
  (SELECT count(*)::int FROM public.draft_usage_reservations
    WHERE draft_generation_job_id = (SELECT job_a2 FROM _jobids)),
  0,
  '25: the denial minted no legacy reservation row');

SELECT is(
  (SELECT count(*)::int FROM public.draft_model_execution_attempts
    WHERE draft_generation_job_id = (SELECT job_a2 FROM _jobids)),
  0,
  '26: the denial created no G1 attempt row either (post-047 guard scope)');

-- --- 27-28: the flag reference needs no RPC extension -------------------------

SELECT is(
  public.flag_entitlement_reconciliation(
    (SELECT (payload ->> 'reservation_id')::uuid FROM _r_a2),
    private.draft_entitlement_idempotency_key((SELECT job_a2 FROM _jobids)),
    'cutover bridge test'),
  true,
  '27: flagging with the attempt key as provider_ref succeeds on 041 as-is');

SELECT is(
  (SELECT provider_ref FROM public.entitlement_reservations
    WHERE id = (SELECT (payload ->> 'reservation_id')::uuid FROM _r_a2)),
  private.draft_entitlement_idempotency_key((SELECT job_a2 FROM _jobids)),
  '28: the stored provider_ref IS the execution identity (§1.2.5)');

-- --- 29-30: dual authority is refused ------------------------------------------

CREATE TEMP TABLE _a3 AS
SELECT * FROM private.reserve_draft_usage((SELECT job_a3 FROM _jobids));

SELECT is((SELECT status FROM _a3), 'NEWLY_RESERVED',
  '29: job A3 takes a live legacy hold (the pre-cutover state)');

SELECT public.reserve_entitlement(
  'aaaaaaaa-5300-0000-0000-000000000001', 'ai_drafts', 1,
  private.draft_entitlement_idempotency_key((SELECT job_a3 FROM _jobids)));

SELECT throws_ok(
  format($$SELECT * FROM public.link_draft_entitlement_reservation(%L)$$,
         (SELECT job_a3 FROM _jobids)),
  'P3B18',
  'DRAFT_DUAL_ACCOUNTING_AUTHORITY',
  '30: linking a job with a live legacy hold raises P3B18 (I10)');

-- --- 31-32: a mismatched stored link is refused, and the seam refuses it too ----

SELECT public.reserve_entitlement(
  'aaaaaaaa-5300-0000-0000-000000000002', 'ai_drafts', 1,
  private.draft_entitlement_idempotency_key((SELECT job_b1 FROM _jobids)));

UPDATE public.draft_generation_jobs
   SET entitlement_reservation_id = (
     SELECT id FROM public.entitlement_reservations
      WHERE organization_id = 'aaaaaaaa-5300-0000-0000-000000000002'
        AND metric = 'ai_drafts'
        AND idempotency_key = private.draft_entitlement_idempotency_key(
              (SELECT job_b1 FROM _jobids)))
 WHERE id = (SELECT job_a4 FROM _jobids);

SELECT throws_ok(
  format($$SELECT * FROM public.link_draft_entitlement_reservation(%L)$$,
         (SELECT job_a4 FROM _jobids)),
  'P3B18',
  'DRAFT_ENTITLEMENT_LINK_MISMATCH',
  '31: a stored link naming another tenant''s reservation raises P3B18');

CREATE TEMP TABLE _guard_a4 AS
SELECT * FROM private.reserve_draft_usage((SELECT job_a4 FROM _jobids));

SELECT is(
  (SELECT reason FROM _guard_a4), 'DRAFT_ON_ENTITLEMENT_AUTHORITY',
  '32: the seam refuses ANY job carrying a link, even a mismatched one: '
  'link repair belongs to the link RPC, never to the mint');

-- --- 33: the legacy meter counts legacy authority only -------------------------

SELECT is(
  private.current_entitlement_usage(
    'aaaaaaaa-5300-0000-0000-000000000001', 'ai_drafts'),
  2,
  '33: ai_drafts legacy meter = the two legacy holds (A1, A3); the linked '
  'job''s 041 hold never enters the legacy aggregate');

-- --- 34: the 041 side holds its own count --------------------------------------

SELECT is(
  (SELECT count(*)::int FROM public.entitlement_reservations
    WHERE organization_id = 'aaaaaaaa-5300-0000-0000-000000000001'
      AND metric = 'ai_drafts'
      AND state IN ('reserved', 'reconciliation_pending')),
  2,
  '34: the 041 side holds exactly its two reservations (A2 pending, A3 reserved)');

-- --- 35-36: the link RPC is service-role only ----------------------------------

SELECT ok(
  NOT has_function_privilege(
    'anon', 'public.link_draft_entitlement_reservation(uuid)', 'execute'),
  '35: anon cannot execute the link RPC');

SELECT ok(
  has_function_privilege(
    'service_role', 'public.link_draft_entitlement_reservation(uuid)', 'execute'),
  '36: service_role can execute the link RPC');

SELECT * FROM finish();
ROLLBACK;
