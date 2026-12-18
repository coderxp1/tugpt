-- ============================================================================
-- pgTAP: WhatsApp durable outbound outbox + runtime settings
-- (migration 20261129000050)
--
-- What is asserted:
--   * both tables and the audit history exist with FORCED row level
--     security;
--   * runtime settings default to the safe values (automation OFF,
--     group replies OFF) and reject a connection from another org;
--   * prepare is idempotent, and a failed_before_submission attempt
--     yields a linked successor attempt;
--   * every transition is fenced on (state, claim_token) in the
--     database: wrong-token and wrong-state transitions return false
--     and change nothing; a stale worker's old token is useless after
--     a stale-claim release and re-claim;
--   * submission_uncertain resolves only explicitly, both ways, with
--     the resolution recorded;
--   * a provider message id reconciles onto at most one delivery per
--     organization (unique violation on the second confirm);
--   * the transition audit history records every state change and
--     refuses UPDATE and DELETE;
--   * the transition RPCs are service_role-only and the deliveries
--     table is closed to the authenticated role;
--   * a delivery cannot point at another organization's connection.
--
-- The transition RPCs are service_role-only in production; these
-- tests run as the suite's owner role, which can always execute —
-- the grant shape is asserted via has_function_privilege, like the
-- other suites.
-- ============================================================================

BEGIN;
SELECT plan(65);

-- --- Fixtures ---------------------------------------------------------------

INSERT INTO auth.users (id, email) VALUES
  ('b0000000-7d50-0000-0000-000000000001', 'owner-a@outbox.test'),
  ('b0000000-7d50-0000-0000-000000000002', 'owner-b@outbox.test');

INSERT INTO public.organizations (id, name, slug) VALUES
  ('aaaaaaaa-7d50-0000-0000-000000000001', 'Outbox A', 'outbox-a'),
  ('aaaaaaaa-7d50-0000-0000-000000000002', 'Outbox B', 'outbox-b');

INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
  ('aaaaaaaa-7d50-0000-0000-000000000001', 'b0000000-7d50-0000-0000-000000000001', 'owner'),
  ('aaaaaaaa-7d50-0000-0000-000000000002', 'b0000000-7d50-0000-0000-000000000002', 'owner');

INSERT INTO public.business_profiles (id, organization_id, display_name) VALUES
  ('bbbbbbbb-7d50-0000-0000-000000000001', 'aaaaaaaa-7d50-0000-0000-000000000001', 'Recepción'),
  ('bbbbbbbb-7d50-0000-0000-000000000002', 'aaaaaaaa-7d50-0000-0000-000000000002', 'Recepción');

INSERT INTO public.whatsapp_connections (
  id, organization_id, business_profile_id, phone_number,
  provider_phone_number_id, status
) VALUES
  ('cccccccc-7d50-0000-0000-000000000001', 'aaaaaaaa-7d50-0000-0000-000000000001',
   'bbbbbbbb-7d50-0000-0000-000000000001', '+34600000011', 'conn-outbox-a', 'active'),
  ('cccccccc-7d50-0000-0000-000000000002', 'aaaaaaaa-7d50-0000-0000-000000000002',
   'bbbbbbbb-7d50-0000-0000-000000000002', '+34600000022', 'conn-outbox-b', 'active');

INSERT INTO public.conversations (
  id, organization_id, whatsapp_connection_id, contact_phone, status
) VALUES
  ('eeeeeeee-7d50-0000-0000-000000000001', 'aaaaaaaa-7d50-0000-0000-000000000001',
   'cccccccc-7d50-0000-0000-000000000001', '+34611223344', 'open'),
  ('eeeeeeee-7d50-0000-0000-000000000002', 'aaaaaaaa-7d50-0000-0000-000000000002',
   'cccccccc-7d50-0000-0000-000000000002', '+34611223355', 'open');

-- --- Tables and forced RLS --------------------------------------------------

SELECT has_table('public', 'whatsapp_outbound_deliveries', 'deliveries table exists');
SELECT has_table('public', 'whatsapp_account_runtime_settings', 'settings table exists');
SELECT has_table('public', 'whatsapp_outbound_delivery_transitions', 'transitions table exists');

SELECT ok(
  (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.whatsapp_outbound_deliveries'::regclass),
  'deliveries has FORCED row level security');
SELECT ok(
  (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.whatsapp_account_runtime_settings'::regclass),
  'settings has FORCED row level security');
SELECT ok(
  (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.whatsapp_outbound_delivery_transitions'::regclass),
  'transitions has FORCED row level security');

-- --- Runtime settings: safe defaults + tenant binding ------------------------

INSERT INTO public.whatsapp_account_runtime_settings (organization_id, whatsapp_connection_id)
VALUES ('aaaaaaaa-7d50-0000-0000-000000000001', 'cccccccc-7d50-0000-0000-000000000001');

SELECT is(
  (SELECT automation_enabled FROM public.whatsapp_account_runtime_settings
    WHERE whatsapp_connection_id = 'cccccccc-7d50-0000-0000-000000000001'),
  false, 'automation defaults OFF');
SELECT is(
  (SELECT group_replies_enabled FROM public.whatsapp_account_runtime_settings
    WHERE whatsapp_connection_id = 'cccccccc-7d50-0000-0000-000000000001'),
  false, 'group replies default OFF');
SELECT is(
  (SELECT max_automated_chain FROM public.whatsapp_account_runtime_settings
    WHERE whatsapp_connection_id = 'cccccccc-7d50-0000-0000-000000000001'),
  3, 'chain limit defaults to 3');
SELECT is(
  (SELECT max_automated_replies_per_hour FROM public.whatsapp_account_runtime_settings
    WHERE whatsapp_connection_id = 'cccccccc-7d50-0000-0000-000000000001'),
  20, 'hourly cap defaults to 20');
SELECT is(
  (SELECT max_automated_replies_per_day FROM public.whatsapp_account_runtime_settings
    WHERE whatsapp_connection_id = 'cccccccc-7d50-0000-0000-000000000001'),
  100, 'daily cap defaults to 100');
SELECT is(
  (SELECT min_automated_reply_interval_seconds FROM public.whatsapp_account_runtime_settings
    WHERE whatsapp_connection_id = 'cccccccc-7d50-0000-0000-000000000001'),
  30, 'minimum interval defaults to 30s');

SELECT throws_ok(
  $$INSERT INTO public.whatsapp_account_runtime_settings (organization_id, whatsapp_connection_id)
    VALUES ('aaaaaaaa-7d50-0000-0000-000000000001', 'cccccccc-7d50-0000-0000-000000000002')$$,
  '23503', NULL,
  'settings row cannot bind org A to org B''s connection');

-- --- Scenario A: full lifecycle ----------------------------------------------

CREATE TEMP TABLE prep_a AS
SELECT * FROM public.openwa_outbox_prepare(
  'aaaaaaaa-7d50-0000-0000-000000000001', 'cccccccc-7d50-0000-0000-000000000001',
  'eeeeeeee-7d50-0000-0000-000000000001', '+34611223344', 'Hola A',
  'reply-a', 'delivery-a1', '2026-12-16T10:00:00Z');

SELECT is((SELECT created FROM prep_a), true, 'A: first prepare creates the attempt');
SELECT is((SELECT state FROM prep_a), 'prepared', 'A: attempt starts prepared');
SELECT is((SELECT attempt_no FROM prep_a), 1, 'A: first attempt is number 1');

CREATE TEMP TABLE prep_a2 AS
SELECT * FROM public.openwa_outbox_prepare(
  'aaaaaaaa-7d50-0000-0000-000000000001', 'cccccccc-7d50-0000-0000-000000000001',
  'eeeeeeee-7d50-0000-0000-000000000001', '+34611223344', 'Hola A',
  'reply-a', 'delivery-aX', '2026-12-16T10:00:10Z');

SELECT is((SELECT created FROM prep_a2), false, 'A: re-prepare creates nothing');
SELECT is((SELECT delivery_id FROM prep_a2), 'delivery-a1', 'A: re-prepare returns the same attempt');

SELECT is(public.openwa_outbox_claim('delivery-a1', 'token-a', '2026-12-16T10:01:00Z'),
  true, 'A: first claim wins');
SELECT is(public.openwa_outbox_claim('delivery-a1', 'token-other', '2026-12-16T10:01:01Z'),
  false, 'A: second claim is refused');
SELECT is(public.openwa_outbox_begin_submission('delivery-a1', 'token-wrong', '2026-12-16T10:02:00Z'),
  false, 'A: begin submission with the wrong token is refused');
SELECT is(public.openwa_outbox_begin_submission('delivery-a1', 'token-a', '2026-12-16T10:02:00Z'),
  true, 'A: begin submission with the claim token succeeds');
SELECT is(public.openwa_outbox_confirm('delivery-a1', 'token-wrong', 'wamid-a1', '2026-12-16T10:03:00Z'),
  false, 'A: confirm with the wrong token is refused');
SELECT is(public.openwa_outbox_confirm('delivery-a1', 'token-a', 'wamid-a1', '2026-12-16T10:03:00Z'),
  true, 'A: confirm with the claim token succeeds');
SELECT is(
  (SELECT state FROM public.whatsapp_outbound_deliveries WHERE delivery_id = 'delivery-a1'),
  'confirmed', 'A: delivery is confirmed');
SELECT is(
  (SELECT provider_message_id FROM public.whatsapp_outbound_deliveries WHERE delivery_id = 'delivery-a1'),
  'wamid-a1', 'A: provider message id reconciled onto the record');

CREATE TEMP TABLE prep_a3 AS
SELECT * FROM public.openwa_outbox_prepare(
  'aaaaaaaa-7d50-0000-0000-000000000001', 'cccccccc-7d50-0000-0000-000000000001',
  'eeeeeeee-7d50-0000-0000-000000000001', '+34611223344', 'Hola A',
  'reply-a', 'delivery-aY', '2026-12-16T10:04:00Z');
SELECT is((SELECT created FROM prep_a3), false, 'A: a confirmed attempt is never duplicated by prepare');

-- --- Scenario B: uncertain, resolved not_submitted, successor attempt --------

SELECT * FROM public.openwa_outbox_prepare(
  'aaaaaaaa-7d50-0000-0000-000000000001', 'cccccccc-7d50-0000-0000-000000000001',
  'eeeeeeee-7d50-0000-0000-000000000001', '+34611223344', 'Hola B',
  'reply-b', 'delivery-b1', '2026-12-16T10:00:00Z');
SELECT is(public.openwa_outbox_claim('delivery-b1', 'token-b', '2026-12-16T10:01:00Z'),
  true, 'B: claim succeeds');
SELECT is(public.openwa_outbox_begin_submission('delivery-b1', 'token-b', '2026-12-16T10:02:00Z'),
  true, 'B: begin submission succeeds');
SELECT is(public.openwa_outbox_mark_uncertain('delivery-b1', 'token-b', 'ambiguous', '2026-12-16T10:03:00Z'),
  true, 'B: ambiguous outcome marks the attempt uncertain');
SELECT is(public.openwa_outbox_resolve_uncertain('delivery-b1', 'not_submitted', NULL, '2026-12-16T10:04:00Z'),
  true, 'B: explicit not_submitted resolution applies');
SELECT is(
  (SELECT state FROM public.whatsapp_outbound_deliveries WHERE delivery_id = 'delivery-b1'),
  'failed_before_submission', 'B: resolved attempt lands in failed_before_submission');
SELECT is(
  (SELECT resolution FROM public.whatsapp_outbound_deliveries WHERE delivery_id = 'delivery-b1'),
  'not_submitted', 'B: the resolution is recorded on the record');

CREATE TEMP TABLE prep_b2 AS
SELECT * FROM public.openwa_outbox_prepare(
  'aaaaaaaa-7d50-0000-0000-000000000001', 'cccccccc-7d50-0000-0000-000000000001',
  'eeeeeeee-7d50-0000-0000-000000000001', '+34611223344', 'Hola B',
  'reply-b', 'delivery-b2', '2026-12-16T10:05:00Z');
SELECT is((SELECT created FROM prep_b2), true, 'B: a fresh attempt is created after the resolution');
SELECT is((SELECT previous_delivery_id FROM prep_b2), 'delivery-b1', 'B: successor links the failed attempt');

-- --- Scenario C: uncertain, resolved confirmed with provider evidence --------

SELECT * FROM public.openwa_outbox_prepare(
  'aaaaaaaa-7d50-0000-0000-000000000001', 'cccccccc-7d50-0000-0000-000000000001',
  'eeeeeeee-7d50-0000-0000-000000000001', '+34611223344', 'Hola C',
  'reply-c', 'delivery-c1', '2026-12-16T10:00:00Z');
SELECT is(public.openwa_outbox_claim('delivery-c1', 'token-c', '2026-12-16T10:01:00Z'),
  true, 'C: claim succeeds');
SELECT is(public.openwa_outbox_begin_submission('delivery-c1', 'token-c', '2026-12-16T10:02:00Z'),
  true, 'C: begin submission succeeds');
SELECT is(public.openwa_outbox_mark_uncertain('delivery-c1', 'token-c', 'ambiguous', '2026-12-16T10:03:00Z'),
  true, 'C: ambiguous outcome marks the attempt uncertain');
SELECT is(public.openwa_outbox_resolve_uncertain('delivery-c1', 'confirmed', 'wamid-c1', '2026-12-16T10:04:00Z'),
  true, 'C: provider-evidence resolution confirms the same attempt');
SELECT is(
  (SELECT resolution FROM public.whatsapp_outbound_deliveries WHERE delivery_id = 'delivery-c1'),
  'confirmed_with_provider_evidence', 'C: the resolution is recorded');

-- --- Scenario D: stale worker fencing -----------------------------------------

SELECT * FROM public.openwa_outbox_prepare(
  'aaaaaaaa-7d50-0000-0000-000000000001', 'cccccccc-7d50-0000-0000-000000000001',
  'eeeeeeee-7d50-0000-0000-000000000001', '+34611223344', 'Hola D',
  'reply-d', 'delivery-d1', '2026-12-16T10:00:00Z');
SELECT is(public.openwa_outbox_claim('delivery-d1', 'token-old', '2026-12-16T10:01:00Z'),
  true, 'D: the original worker claims');
SELECT is(public.openwa_outbox_release_stale_claim('delivery-d1', '2026-12-16T10:00:30Z', '2026-12-16T10:05:00Z'),
  false, 'D: a fresh claim is not stale and is not released');
SELECT is(public.openwa_outbox_release_stale_claim('delivery-d1', '2026-12-16T10:01:00Z', '2026-12-16T10:05:00Z'),
  true, 'D: the stale claim is released by recovery');
SELECT is(public.openwa_outbox_claim('delivery-d1', 'token-new', '2026-12-16T10:05:01Z'),
  true, 'D: a new worker re-claims');
SELECT is(public.openwa_outbox_begin_submission('delivery-d1', 'token-new', '2026-12-16T10:05:02Z'),
  true, 'D: the new worker begins submission');
SELECT is(public.openwa_outbox_confirm('delivery-d1', 'token-old', 'wamid-stale', '2026-12-16T10:05:03Z'),
  false, 'D: the stale worker''s old token cannot confirm after re-claim');

-- --- Scenario E: stale submission settles to uncertain -------------------------

SELECT * FROM public.openwa_outbox_prepare(
  'aaaaaaaa-7d50-0000-0000-000000000001', 'cccccccc-7d50-0000-0000-000000000001',
  'eeeeeeee-7d50-0000-0000-000000000001', '+34611223344', 'Hola E',
  'reply-e', 'delivery-e1', '2026-12-16T10:00:00Z');
SELECT is(public.openwa_outbox_claim('delivery-e1', 'token-e', '2026-12-16T10:01:00Z'),
  true, 'E: claim succeeds');
SELECT is(public.openwa_outbox_begin_submission('delivery-e1', 'token-e', '2026-12-16T10:02:00Z'),
  true, 'E: begin submission succeeds');
SELECT is(public.openwa_outbox_settle_stale_submission(
    'delivery-e1', '2026-12-16T10:02:00Z', 'submission_outcome_unrecorded', '2026-12-16T10:09:00Z'),
  true, 'E: the stale submission settles');
SELECT is(
  (SELECT state FROM public.whatsapp_outbound_deliveries WHERE delivery_id = 'delivery-e1'),
  'submission_uncertain', 'E: the settled state is submission_uncertain');

-- --- Provider id reconciliation uniqueness -------------------------------------

SELECT * FROM public.openwa_outbox_prepare(
  'aaaaaaaa-7d50-0000-0000-000000000001', 'cccccccc-7d50-0000-0000-000000000001',
  'eeeeeeee-7d50-0000-0000-000000000001', '+34611223344', 'Hola F',
  'reply-f', 'delivery-f1', '2026-12-16T10:00:00Z');
SELECT * FROM public.openwa_outbox_prepare(
  'aaaaaaaa-7d50-0000-0000-000000000001', 'cccccccc-7d50-0000-0000-000000000001',
  'eeeeeeee-7d50-0000-0000-000000000001', '+34611223344', 'Hola G',
  'reply-g', 'delivery-g1', '2026-12-16T10:00:00Z');
SELECT is(public.openwa_outbox_claim('delivery-f1', 'token-f', '2026-12-16T10:01:00Z'), true, 'F: claim succeeds');
SELECT is(public.openwa_outbox_begin_submission('delivery-f1', 'token-f', '2026-12-16T10:02:00Z'), true, 'F: begin succeeds');
SELECT is(public.openwa_outbox_claim('delivery-g1', 'token-g', '2026-12-16T10:01:00Z'), true, 'G: claim succeeds');
SELECT is(public.openwa_outbox_begin_submission('delivery-g1', 'token-g', '2026-12-16T10:02:00Z'), true, 'G: begin succeeds');
SELECT is(public.openwa_outbox_confirm('delivery-f1', 'token-f', 'wamid-dup', '2026-12-16T10:03:00Z'),
  true, 'F: first confirm reconciles the provider id');
SELECT throws_ok(
  $$SELECT public.openwa_outbox_confirm('delivery-g1', 'token-g', 'wamid-dup', '2026-12-16T10:03:01Z')$$,
  '23505', NULL,
  'G: the same provider id cannot reconcile onto a second delivery');

-- --- Audit history ---------------------------------------------------------------

SELECT is(
  (SELECT count(*)::int FROM public.whatsapp_outbound_delivery_transitions
    WHERE delivery_id = 'delivery-a1'),
  4, 'audit: scenario A recorded prepare, claim, submit and confirm transitions');
SELECT throws_ok(
  $$UPDATE public.whatsapp_outbound_delivery_transitions
       SET to_state = 'prepared' WHERE delivery_id = 'delivery-a1'$$,
  'P0001', NULL, 'audit: history rows cannot be updated');
SELECT throws_ok(
  $$DELETE FROM public.whatsapp_outbound_delivery_transitions WHERE delivery_id = 'delivery-a1'$$,
  'P0001', NULL, 'audit: history rows cannot be deleted');

-- --- Grants and tenant binding -----------------------------------------------------

SELECT is(
  has_function_privilege('authenticated', 'public.openwa_outbox_claim(text, text, timestamptz)', 'EXECUTE'),
  false, 'grants: authenticated cannot execute the claim RPC');
SELECT is(
  has_function_privilege('service_role', 'public.openwa_outbox_claim(text, text, timestamptz)', 'EXECUTE'),
  true, 'grants: service_role can execute the claim RPC');
SELECT is(
  has_table_privilege('authenticated', 'public.whatsapp_outbound_deliveries', 'SELECT'),
  false, 'grants: authenticated has no direct select on deliveries');
SELECT is(
  has_table_privilege('authenticated', 'public.whatsapp_outbound_deliveries', 'INSERT'),
  false, 'grants: authenticated has no direct insert on deliveries');

SELECT throws_ok(
  $$SELECT * FROM public.openwa_outbox_prepare(
      'aaaaaaaa-7d50-0000-0000-000000000002', 'cccccccc-7d50-0000-0000-000000000001',
      'eeeeeeee-7d50-0000-0000-000000000002', '+34611223355', 'Hola X',
      'reply-x', 'delivery-x1', '2026-12-16T10:00:00Z')$$,
  '23503', NULL,
  'tenancy: a delivery cannot bind org B to org A''s connection');

SELECT is(public.openwa_outbox_claim('delivery-nonexistent', 'token-z', '2026-12-16T10:00:00Z'),
  false, 'claim on a nonexistent delivery returns false');

SELECT * FROM finish();
ROLLBACK;
