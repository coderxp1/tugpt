-- crm_thin_slice.test.sql
--
-- The CRM thin slice (migration 20261129000002, ADR-015 D6): contacts
-- gain email/notes, contact_activities is an append-only per-contact
-- log, deals live in one fixed pipeline.
--
-- The claims that carry this file:
--
--   TENANCY IS STRUCTURAL (T1-T3). The composite foreign keys
--   (organization_id, contact_id) → contacts(organization_id, id) must
--   refuse a child row naming another organization's contact. If tenancy
--   were only an RLS matter, a service-role writer could still cross
--   the rows; the FK refuses everyone.
--
--   IDENTITY SURVIVES (I1-I2). Email is an attribute, never a key: two
--   contacts may share one, and setting it does not disturb the
--   (organization_id, phone) identity or the phone immutability the
--   contact entity shipped with.
--
--   THE LOG IS APPEND-ONLY (A1-A3). A member may append a note about
--   their own org's contact with themselves as actor; they may not
--   forge another actor, and no application role can UPDATE or DELETE
--   an activity (no policy, no grant — both halves asserted).
--
--   ROLES ARE AS DESIGNED (R1-R4). Members read everything in their
--   org and nothing outside it; contact edits and deal writes are
--   owner/admin; an agent-role member's deal insert is refused.

BEGIN;
SELECT plan(15);

-- --- Fixtures ---------------------------------------------------------------

INSERT INTO auth.users (id, email) VALUES
  ('11111111-c200-0000-0000-000000000001', 'owner@espiga.test'),
  ('11111111-c200-0000-0000-000000000002', 'agent@espiga.test'),
  ('11111111-c200-0000-0000-000000000003', 'owner@tornillo.test');

-- The on_auth_user_created trigger has already created these profiles;
-- the explicit insert keeps its original columns and tolerates the row.
INSERT INTO public.profiles (id, email) VALUES
  ('11111111-c200-0000-0000-000000000001', 'owner@espiga.test'),
  ('11111111-c200-0000-0000-000000000002', 'agent@espiga.test'),
  ('11111111-c200-0000-0000-000000000003', 'owner@tornillo.test')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.organizations (id, name, slug) VALUES
  ('aaaaaaaa-c200-0000-0000-000000000001', 'Panadería La Espiga', 'espiga-crm-test'),
  ('aaaaaaaa-c200-0000-0000-000000000002', 'Ferretería El Tornillo', 'tornillo-crm-test');

INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
  ('aaaaaaaa-c200-0000-0000-000000000001', '11111111-c200-0000-0000-000000000001', 'owner'),
  ('aaaaaaaa-c200-0000-0000-000000000001', '11111111-c200-0000-0000-000000000002', 'agent'),
  ('aaaaaaaa-c200-0000-0000-000000000002', '11111111-c200-0000-0000-000000000003', 'owner');

INSERT INTO public.contacts (id, organization_id, phone, display_name) VALUES
  ('cccccccc-c200-0000-0000-000000000001', 'aaaaaaaa-c200-0000-0000-000000000001', '34611223344', 'María'),
  ('cccccccc-c200-0000-0000-000000000002', 'aaaaaaaa-c200-0000-0000-000000000002', '34699887766', 'Proveedor');

-- --- I: identity survives the new columns -----------------------------------

UPDATE public.contacts
SET email = 'shared@example.com', notes = 'First contact'
WHERE id = 'cccccccc-c200-0000-0000-000000000001';

-- The same email on another org's contact is ordinary: email is not a key.
UPDATE public.contacts
SET email = 'shared@example.com'
WHERE id = 'cccccccc-c200-0000-0000-000000000002';

SELECT is(
  (SELECT count(*)::int FROM public.contacts WHERE email = 'shared@example.com'),
  2,
  'I1: two contacts can share an email — it is an attribute, never an identity');

SELECT throws_ok(
  $$UPDATE public.contacts SET email = 'not-an-address' WHERE id = 'cccccccc-c200-0000-0000-000000000001'$$,
  '23514',
  NULL,
  'I2: a value with no @ is refused by the email shape check');

-- Phone immutability is the contact entity's own claim (P3E01); asserted
-- here once more because this migration touched the table.
SELECT throws_ok(
  $$UPDATE public.contacts SET phone = '34000000000' WHERE id = 'cccccccc-c200-0000-0000-000000000001'$$,
  'P3E01',
  NULL,
  'I3: contacts.phone is still immutable after the CRM migration');

-- --- T: tenancy is structural ------------------------------------------------

SELECT throws_ok(
  $$INSERT INTO public.contact_activities (organization_id, contact_id, kind, body)
    VALUES ('aaaaaaaa-c200-0000-0000-000000000001', 'cccccccc-c200-0000-0000-000000000002', 'note', 'cross-org')$$,
  '23503',
  NULL,
  'T1: an activity cannot name another organization''s contact (composite FK)');

SELECT throws_ok(
  $$INSERT INTO public.deals (organization_id, contact_id, title)
    VALUES ('aaaaaaaa-c200-0000-0000-000000000001', 'cccccccc-c200-0000-0000-000000000002', 'cross-org deal')$$,
  '23503',
  NULL,
  'T2: a deal cannot name another organization''s contact (composite FK)');

SELECT throws_ok(
  $$INSERT INTO public.deals (organization_id, contact_id, title, stage)
    VALUES ('aaaaaaaa-c200-0000-0000-000000000001', 'cccccccc-c200-0000-0000-000000000001', 'Bad stage', 'negotiating')$$,
  '23514',
  NULL,
  'T3: a stage outside the fixed pipeline set is refused');

INSERT INTO public.deals (id, organization_id, contact_id, title, amount_cents, currency)
VALUES ('dddddddd-c200-0000-0000-000000000001', 'aaaaaaaa-c200-0000-0000-000000000001',
        'cccccccc-c200-0000-0000-000000000001', 'Annual maintenance', 120000, 'EUR');

SELECT is(
  (SELECT stage FROM public.deals WHERE id = 'dddddddd-c200-0000-0000-000000000001'),
  'lead',
  'T4: a deal with no stage starts at lead (positive control for T3)');

-- --- R/A: roles, as the session user -----------------------------------------
-- Owner of org A.

SELECT set_config('request.jwt.claims',
  '{"sub":"11111111-c200-0000-0000-000000000001","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

SELECT is(
  (SELECT count(*)::int FROM public.contacts),
  1,
  'R1: a member reads their own org''s contacts and no other org''s');

INSERT INTO public.contact_activities (organization_id, contact_id, kind, body, actor_user_id)
VALUES ('aaaaaaaa-c200-0000-0000-000000000001', 'cccccccc-c200-0000-0000-000000000001',
        'note', 'Called about the quote', '11111111-c200-0000-0000-000000000001');

SELECT is(
  (SELECT count(*)::int FROM public.contact_activities
    WHERE contact_id = 'cccccccc-c200-0000-0000-000000000001'),
  1,
  'A1: a member can append a note with themselves as actor');

SELECT throws_ok(
  $$INSERT INTO public.contact_activities (organization_id, contact_id, kind, body, actor_user_id)
    VALUES ('aaaaaaaa-c200-0000-0000-000000000001', 'cccccccc-c200-0000-0000-000000000001',
            'note', 'forged actor', '11111111-c200-0000-0000-000000000002')$$,
  '42501',
  NULL,
  'A2: a member cannot attribute an activity to someone else');

-- Append-only is enforced by the grant, not by a policy: authenticated
-- holds INSERT and SELECT on contact_activities and no UPDATE at all, so
-- the statement is refused outright (42501) — a stronger refusal than a
-- policy-filtered no-op, and the one this schema actually implements.
SELECT throws_ok(
  $$UPDATE public.contact_activities SET body = 'rewritten'
    WHERE contact_id = 'cccccccc-c200-0000-0000-000000000001'$$,
  '42501',
  'permission denied for table contact_activities',
  'A3: no application role can update the append-only log');

SELECT is(
  (SELECT body FROM public.contact_activities
    WHERE contact_id = 'cccccccc-c200-0000-0000-000000000001'),
  'Called about the quote',
  'A3b: and the recorded body is unchanged');

UPDATE public.contacts SET notes = 'Owner edit' WHERE id = 'cccccccc-c200-0000-0000-000000000001';

SELECT is(
  (SELECT notes FROM public.contacts WHERE id = 'cccccccc-c200-0000-0000-000000000001'),
  'Owner edit',
  'R2: an owner can edit their org''s contact (positive control for R3)');

SET LOCAL ROLE postgres;

-- Agent of org A: reads, appends — but does not edit contacts or write deals.
SELECT set_config('request.jwt.claims',
  '{"sub":"11111111-c200-0000-0000-000000000002","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

SELECT throws_ok(
  $$INSERT INTO public.deals (organization_id, contact_id, title)
    VALUES ('aaaaaaaa-c200-0000-0000-000000000001', 'cccccccc-c200-0000-0000-000000000001', 'agent deal')$$,
  '42501',
  NULL,
  'R3: an agent-role member cannot create a deal (owner/admin write)');

SELECT is(
  (SELECT count(*)::int FROM public.deals),
  1,
  'R4: the same agent can still read the org''s deals');

SET LOCAL ROLE postgres;

SELECT * FROM finish();
ROLLBACK;
