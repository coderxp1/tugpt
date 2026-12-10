-- whatsapp_inbound_flag.test.sql
--
-- The gate separation (migration 20261129000001): WhatsApp INBOUND is
-- governed by the per-organization database flag `whatsapp_inbound`,
-- resolved through `is_feature_enabled`; the in-code
-- `whatsapp_integration` kill switch is outbound-only and no database
-- row can open the outbound gate (that half is asserted at the source
-- level in apps/worker/tests/outbound-gate.test.ts).
--
-- Three claims carry this file:
--
--   THE SEED IS OFF (S1-S2). The migration seeds exactly one global row
--   at false. Reception ships disabled; enabling it is an operator
--   action on a specific database, never a migration default.
--
--   OFF IN BOTH DIRECTIONS (G1-G3). `is_feature_enabled` ANDs the global
--   row with the per-org row: an org opting in while the global row is
--   off stays off (G1), the global row alone enables nobody (G2), and
--   both together are the only way in (G3 — the positive control that
--   keeps G1/G2 from passing against an RPC that returns false for
--   everything).
--
--   ONE ORG'S FLAG IS NOT ANOTHER'S (G4). The staging proof enables the
--   test org only; an org with no row of its own resolves false even
--   while the global row and a neighbour org are both on.

BEGIN;
SELECT plan(7);

-- --- Fixtures ---------------------------------------------------------------

INSERT INTO auth.users (id, email) VALUES
  ('aaaaaaaa-2901-0000-0000-000000000001', 'wa-inbound-owner-a@example.invalid'),
  ('aaaaaaaa-2901-0000-0000-000000000002', 'wa-inbound-owner-b@example.invalid');

INSERT INTO public.organizations (id, name, slug) VALUES
  ('aaaaaaaa-2901-0000-0000-000000000101', 'Inbound Org A', 'inbound-org-a'),
  ('aaaaaaaa-2901-0000-0000-000000000102', 'Inbound Org B', 'inbound-org-b');

INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
  ('aaaaaaaa-2901-0000-0000-000000000101', 'aaaaaaaa-2901-0000-0000-000000000001', 'owner'),
  ('aaaaaaaa-2901-0000-0000-000000000102', 'aaaaaaaa-2901-0000-0000-000000000002', 'owner');

-- --- S: the seed ------------------------------------------------------------

SELECT is(
  (SELECT count(*)::int FROM public.feature_flags
    WHERE organization_id IS NULL AND key = 'whatsapp_inbound'),
  1,
  'S1: exactly one global whatsapp_inbound row is seeded');

SELECT is(
  (SELECT is_enabled FROM public.feature_flags
    WHERE organization_id IS NULL AND key = 'whatsapp_inbound'),
  false,
  'S2: the seeded global row is disabled');

-- --- G: the AND, in both directions ------------------------------------------

SELECT is(
  public.is_feature_enabled('aaaaaaaa-2901-0000-0000-000000000101', 'whatsapp_inbound'),
  false,
  'G0: with only the (disabled) global row, the flag resolves false');

INSERT INTO public.feature_flags (organization_id, key, is_enabled)
VALUES ('aaaaaaaa-2901-0000-0000-000000000101', 'whatsapp_inbound', true);

SELECT is(
  public.is_feature_enabled('aaaaaaaa-2901-0000-0000-000000000101', 'whatsapp_inbound'),
  false,
  'G1: an org opting in while the global row is off stays off');

UPDATE public.feature_flags SET is_enabled = true
WHERE organization_id IS NULL AND key = 'whatsapp_inbound';

SELECT is(
  public.is_feature_enabled('aaaaaaaa-2901-0000-0000-000000000102', 'whatsapp_inbound'),
  false,
  'G2/G4: the global row alone enables nobody — an org with no row of its own stays off');

SELECT is(
  public.is_feature_enabled('aaaaaaaa-2901-0000-0000-000000000101', 'whatsapp_inbound'),
  true,
  'G3: global on + org on is the only way the flag resolves true');

-- The org row alone, global back off: still off (the master switch is a
-- switch, not a default).
UPDATE public.feature_flags SET is_enabled = false
WHERE organization_id IS NULL AND key = 'whatsapp_inbound';

SELECT is(
  public.is_feature_enabled('aaaaaaaa-2901-0000-0000-000000000101', 'whatsapp_inbound'),
  false,
  'G5: turning the global row back off disables every org at once');

SELECT * FROM finish();
ROLLBACK;
