-- crm_first_party_enablement.test.sql
-- Migration 20261129000013: the CRM's first-party provider groundwork.
--
-- The claim that carries this file: THE MIGRATION ENABLES NOTHING.
-- The provider row ships is_available = false, so a stock
-- organization's crm.* rows all report 'not_available' — and they
-- keep reporting it even after the org's owner acquires the synthetic
-- connection through set_crm_agent_access. Only when availability is
-- flipped (a platform decision this suite simulates inside its own
-- rolled-back transaction) do the remaining gates engage, in order:
-- no connection -> requires_connection; connection -> connected;
-- a policy allowlist excluding the provider -> disabled_by_policy.
BEGIN;
SELECT plan(20);

INSERT INTO auth.users (id, email) VALUES
  ('c4000000-0000-4000-8000-0000000000a1', 'c4-owner@example.test'),
  ('c4000000-0000-4000-8000-0000000000a2', 'c4-agent@example.test'),
  ('c4000000-0000-4000-8000-0000000000b1', 'c4-other@example.test');
INSERT INTO public.profiles (id, email) VALUES
  ('c4000000-0000-4000-8000-0000000000a1', 'c4-owner@example.test'),
  ('c4000000-0000-4000-8000-0000000000a2', 'c4-agent@example.test'),
  ('c4000000-0000-4000-8000-0000000000b1', 'c4-other@example.test')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.organizations (id, name, slug) VALUES
  ('c4000000-0000-4000-8000-00000000000a', 'C4 Org', 'c4-org'),
  ('c4000000-0000-4000-8000-00000000000b', 'C4 Other', 'c4-other');
INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
  ('c4000000-0000-4000-8000-00000000000a', 'c4000000-0000-4000-8000-0000000000a1', 'owner'),
  ('c4000000-0000-4000-8000-00000000000a', 'c4000000-0000-4000-8000-0000000000a2', 'agent'),
  ('c4000000-0000-4000-8000-00000000000b', 'c4000000-0000-4000-8000-0000000000b1', 'owner')
ON CONFLICT DO NOTHING;

-- --- The provider row and the widened CHECK -----------------------------------

SELECT is(
  (SELECT auth_kind FROM public.integration_providers WHERE key = 'tugpt_crm'),
  'first_party',
  'P1: the tugpt_crm provider is seeded with the truthful first_party auth kind');

SELECT ok(
  NOT (SELECT is_available FROM public.integration_providers WHERE key = 'tugpt_crm'),
  'P2: the provider ships NOT available — the migration alone enables nothing');

SELECT lives_ok(
  $$INSERT INTO public.integration_providers
      (key, display_name, auth_kind, supports_user_connections, supports_org_connections, is_available)
    VALUES ('probe_fp', 'Probe', 'first_party', false, true, false)$$,
  'P3: the widened CHECK accepts first_party for new providers');
DELETE FROM public.integration_providers WHERE key = 'probe_fp';

SELECT throws_ok(
  $$INSERT INTO public.integration_providers
      (key, display_name, auth_kind, supports_user_connections, supports_org_connections, is_available)
    VALUES ('probe_bad', 'Probe', 'carrier_pigeon', false, true, false)$$,
  '23514',
  'new row for relation "integration_providers" violates check constraint "integration_providers_auth_kind_check"',
  'P4: the CHECK still rejects an unknown auth kind');

SELECT is(
  (SELECT count(*)::int FROM public.integration_provider_capabilities
    WHERE provider_key = 'tugpt_crm'),
  5,
  'P5: all five crm.* capabilities are mapped to the provider');

SELECT is(
  (SELECT count(*)::int FROM public.integration_provider_capabilities
    WHERE provider_key = 'tugpt_crm' AND required_scopes <> '{}'::text[]),
  0,
  'P6: every mapping requires no scopes — a first-party provider holds nothing to grant');

-- --- A stock organization: everything is not_available -------------------------

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"c4000000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

SELECT is(
  (SELECT count(*)::int FROM public.list_chat_capabilities('c4000000-0000-4000-8000-00000000000a')
    WHERE provider_key = 'tugpt_crm'),
  5,
  'P7: a stock org lists all five crm.* capability rows');

SELECT is(
  (SELECT count(*)::int FROM public.list_chat_capabilities('c4000000-0000-4000-8000-00000000000a')
    WHERE provider_key = 'tugpt_crm' AND state = 'not_available'),
  5,
  'P8: every crm.* row is not_available for the stock org');

-- --- set_crm_agent_access: the role gate ---------------------------------------

SELECT set_config('request.jwt.claims', '{"sub":"c4000000-0000-4000-8000-0000000000a2","role":"authenticated"}', true);
SELECT throws_ok(
  $$SELECT public.set_crm_agent_access('c4000000-0000-4000-8000-00000000000a', true)$$,
  '42501',
  'FORBIDDEN',
  'P9: an agent-role member cannot acquire CRM agent access');

SELECT set_config('request.jwt.claims', '{"sub":"c4000000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
SELECT ok(
  public.set_crm_agent_access('c4000000-0000-4000-8000-00000000000a', true),
  'P10: the owner acquires the synthetic connection');

RESET ROLE;
SELECT is(
  (SELECT count(*)::int FROM public.connected_accounts
    WHERE organization_id = 'c4000000-0000-4000-8000-00000000000a'
      AND provider_key = 'tugpt_crm'
      AND owner_type = 'organization'
      AND owner_user_id IS NULL
      AND external_account_id = 'c4000000-0000-4000-8000-00000000000a'
      AND status = 'connected'
      AND scopes = '{}'::text[]
      AND revoked_at IS NULL),
  1,
  'P11: the synthetic connection is org-owned, connected, scopeless and points at the org itself');

-- --- THE proof: connection acquired, still not_available ------------------------

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"c4000000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

SELECT is(
  (SELECT count(*)::int FROM public.list_chat_capabilities('c4000000-0000-4000-8000-00000000000a')
    WHERE provider_key = 'tugpt_crm' AND state <> 'not_available'),
  0,
  'P12: with the connection acquired, every crm.* row is STILL not_available — availability is the gate that remains');

SELECT ok(
  NOT public.set_crm_agent_access('c4000000-0000-4000-8000-00000000000a', false),
  'P13: the owner retires the connection');
RESET ROLE;

SELECT is(
  (SELECT count(*)::int FROM public.connected_accounts
    WHERE organization_id = 'c4000000-0000-4000-8000-00000000000a'
      AND provider_key = 'tugpt_crm'
      AND status = 'disconnected'
      AND revoked_at IS NOT NULL),
  1,
  'P14: retiring revokes the row (disconnected + revoked_at), never deletes it');

-- --- The gate chain, with availability flipped inside this transaction ---------
-- (The flip itself is the platform decision the migration refuses to
-- take; here it only proves what the flip would engage.)

UPDATE public.integration_providers SET is_available = true WHERE key = 'tugpt_crm';

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"c4000000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);

SELECT is(
  (SELECT state FROM public.list_chat_capabilities('c4000000-0000-4000-8000-00000000000a')
    WHERE capability_key = 'crm.search_contacts'),
  'requires_connection',
  'P15: available + no live connection -> requires_connection');

SELECT ok(
  public.set_crm_agent_access('c4000000-0000-4000-8000-00000000000a', true),
  'P16a: the owner re-acquires the connection');
SELECT is(
  (SELECT state FROM public.list_chat_capabilities('c4000000-0000-4000-8000-00000000000a')
    WHERE capability_key = 'crm.search_contacts'),
  'connected',
  'P16b: available + connection -> connected');
RESET ROLE;

INSERT INTO public.organization_integration_policies (organization_id, allowed_provider_keys)
VALUES ('c4000000-0000-4000-8000-00000000000a', ARRAY['google']);

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"c4000000-0000-4000-8000-0000000000a1","role":"authenticated"}', true);
SELECT is(
  (SELECT state FROM public.list_chat_capabilities('c4000000-0000-4000-8000-00000000000a')
    WHERE capability_key = 'crm.search_contacts'),
  'disabled_by_policy',
  'P17: a policy allowlist excluding tugpt_crm disables the capability despite the connection');
RESET ROLE;

-- --- The other organization is untouched by all of it ----------------------------

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"c4000000-0000-4000-8000-0000000000b1","role":"authenticated"}', true);
SELECT is(
  (SELECT state FROM public.list_chat_capabilities('c4000000-0000-4000-8000-00000000000b')
    WHERE capability_key = 'crm.search_contacts'),
  'requires_connection',
  'P18: the other org has no connection of its own — access is per-organization');
SELECT is(
  (SELECT count(*)::int FROM public.list_chat_capabilities('c4000000-0000-4000-8000-00000000000a')),
  0,
  'P19: a non-member listing another org''s capabilities sees nothing at all');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
