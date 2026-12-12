-- crm_foundation_expansion.test.sql
--
-- The CRM foundation, second increment (migration 20261129000012,
-- ADR-015 D6): companies, company links on contacts and deals, typed
-- activity tags, and the registered-but-not-enabled crm.* capabilities.
--
-- The claims that carry this file:
--
--   REGISTERED, NOT ENABLED (S1-S3). The crm.* capability keys exist
--   in integration_capabilities as read-class. At this migration
--   nothing mapped them to a provider; migration 20261129000013 has
--   since added the first-party provider and the mappings, with the
--   provider's is_available still false — so the claim these
--   assertions carry is unchanged in substance: no organization can
--   attach them, and an agent configured with them resolves them as
--   not_available. The enablement mechanics themselves are proven by
--   crm_first_party_enablement.test.sql.
--
--   TENANCY IS STRUCTURAL (T1-T5). Every new link is a composite
--   foreign key, so a contact, deal or activity naming another
--   organization's company or deal is refused by the database — and
--   an activity naming a deal of a DIFFERENT CONTACT in the same
--   organization is refused too: the triple FK binds (organization,
--   contact, deal) as one fact.
--
--   LEADS AND OPPORTUNITIES ARE STAGES (V1-V3). The deals stage sets
--   {lead} and {qualified, proposal} plus the closed set {won, lost}
--   partition the pipeline: every deal is in exactly one view. There
--   is no leads table and no opportunities table to drift against.
--
--   THE LOG IS STILL APPEND-ONLY (A1-A2), and roles are as designed
--   (R1-R4): members read their org's companies, owners/admins write
--   them, agents do neither write.

BEGIN;
SELECT plan(22);

-- --- Fixtures ---------------------------------------------------------------

INSERT INTO auth.users (id, email) VALUES
  ('11111111-c300-0000-0000-000000000001', 'owner@espiga.test'),
  ('11111111-c300-0000-0000-000000000002', 'agent@espiga.test'),
  ('11111111-c300-0000-0000-000000000003', 'owner@tornillo.test');

-- The on_auth_user_created trigger has already created these profiles;
-- the explicit insert keeps its original columns and tolerates the row.
INSERT INTO public.profiles (id, email) VALUES
  ('11111111-c300-0000-0000-000000000001', 'owner@espiga.test'),
  ('11111111-c300-0000-0000-000000000002', 'agent@espiga.test'),
  ('11111111-c300-0000-0000-000000000003', 'owner@tornillo.test')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.organizations (id, name, slug) VALUES
  ('aaaaaaaa-c300-0000-0000-000000000001', 'Panadería La Espiga', 'espiga-crm-expansion'),
  ('aaaaaaaa-c300-0000-0000-000000000002', 'Ferretería El Tornillo', 'tornillo-crm-expansion');

INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
  ('aaaaaaaa-c300-0000-0000-000000000001', '11111111-c300-0000-0000-000000000001', 'owner'),
  ('aaaaaaaa-c300-0000-0000-000000000001', '11111111-c300-0000-0000-000000000002', 'agent'),
  ('aaaaaaaa-c300-0000-0000-000000000002', '11111111-c300-0000-0000-000000000003', 'owner');

INSERT INTO public.companies (id, organization_id, name) VALUES
  ('eeeeeeee-c300-0000-0000-000000000001', 'aaaaaaaa-c300-0000-0000-000000000001', 'Harinas del Sur'),
  ('eeeeeeee-c300-0000-0000-000000000002', 'aaaaaaaa-c300-0000-0000-000000000001', 'Distribuidora Norte'),
  ('eeeeeeee-c300-0000-0000-000000000003', 'aaaaaaaa-c300-0000-0000-000000000001', 'Efímera SL'),
  ('eeeeeeee-c300-0000-0000-000000000004', 'aaaaaaaa-c300-0000-0000-000000000002', 'Tornillos SA');

INSERT INTO public.contacts (id, organization_id, phone, display_name, company_id) VALUES
  ('cccccccc-c300-0000-0000-000000000001', 'aaaaaaaa-c300-0000-0000-000000000001', '34611223344', 'María',
   'eeeeeeee-c300-0000-0000-000000000001'),
  ('cccccccc-c300-0000-0000-000000000002', 'aaaaaaaa-c300-0000-0000-000000000001', '34622334455', 'Jorge', NULL),
  ('cccccccc-c300-0000-0000-000000000003', 'aaaaaaaa-c300-0000-0000-000000000002', '34699887766', 'Proveedor', NULL);

INSERT INTO public.deals (id, organization_id, contact_id, title, stage) VALUES
  ('dddddddd-c300-0000-0000-000000000001', 'aaaaaaaa-c300-0000-0000-000000000001',
   'cccccccc-c300-0000-0000-000000000001', 'First order', 'lead'),
  ('dddddddd-c300-0000-0000-000000000002', 'aaaaaaaa-c300-0000-0000-000000000001',
   'cccccccc-c300-0000-0000-000000000002', 'Annual contract', 'qualified'),
  ('dddddddd-c300-0000-0000-000000000003', 'aaaaaaaa-c300-0000-0000-000000000001',
   'cccccccc-c300-0000-0000-000000000001', 'Completed oven install', 'won'),
  ('dddddddd-c300-0000-0000-000000000004', 'aaaaaaaa-c300-0000-0000-000000000002',
   'cccccccc-c300-0000-0000-000000000003', 'Other org deal', 'lead');

-- --- S: registered, not enabled ----------------------------------------------

SELECT is(
  (SELECT count(*)::int FROM public.integration_capabilities WHERE key LIKE 'crm.%'),
  5,
  'S1: the five crm.* capability keys are registered (two here, three by 20261129000013)');

SELECT is(
  (SELECT count(*)::int FROM public.integration_capabilities
    WHERE key LIKE 'crm.%' AND permission_class = 'read'),
  5,
  'S2: all five crm.* capabilities are read-class');

SELECT is(
  (SELECT count(*)::int FROM public.integration_providers
    WHERE key = 'tugpt_crm' AND is_available),
  0,
  'S3: the first-party provider exists (20261129000013) but is not available — enabled for no organization');

-- --- T: tenancy is structural --------------------------------------------------

SELECT throws_ok(
  $$INSERT INTO public.contacts (organization_id, phone, company_id)
    VALUES ('aaaaaaaa-c300-0000-0000-000000000001', '34600000000', 'eeeeeeee-c300-0000-0000-000000000004')$$,
  '23503',
  NULL,
  'T1: a contact cannot link another organization''s company (composite FK)');

SELECT throws_ok(
  $$INSERT INTO public.deals (organization_id, contact_id, title, company_id)
    VALUES ('aaaaaaaa-c300-0000-0000-000000000001', 'cccccccc-c300-0000-0000-000000000001',
            'cross-org company', 'eeeeeeee-c300-0000-0000-000000000004')$$,
  '23503',
  NULL,
  'T2: a deal cannot link another organization''s company (composite FK)');

SELECT throws_ok(
  $$INSERT INTO public.contact_activities (organization_id, contact_id, kind, body, company_id)
    VALUES ('aaaaaaaa-c300-0000-0000-000000000001', 'cccccccc-c300-0000-0000-000000000001',
            'note', 'cross-org tag', 'eeeeeeee-c300-0000-0000-000000000004')$$,
  '23503',
  NULL,
  'T3: an activity cannot tag another organization''s company (composite FK)');

SELECT throws_ok(
  $$INSERT INTO public.contact_activities (organization_id, contact_id, kind, body, deal_id)
    VALUES ('aaaaaaaa-c300-0000-0000-000000000001', 'cccccccc-c300-0000-0000-000000000001',
            'note', 'wrong contact''s deal', 'dddddddd-c300-0000-0000-000000000002')$$,
  '23503',
  NULL,
  'T4: an activity cannot tag a deal of a different contact in the same organization (triple FK)');

SELECT throws_ok(
  $$INSERT INTO public.contact_activities (organization_id, contact_id, kind, body, deal_id)
    VALUES ('aaaaaaaa-c300-0000-0000-000000000001', 'cccccccc-c300-0000-0000-000000000001',
            'note', 'other org''s deal', 'dddddddd-c300-0000-0000-000000000004')$$,
  '23503',
  NULL,
  'T5: an activity cannot tag another organization''s deal (triple FK)');

-- Positive control for T3-T5: the same shapes with this org's own rows.
INSERT INTO public.contact_activities (organization_id, contact_id, kind, body, company_id, deal_id)
VALUES ('aaaaaaaa-c300-0000-0000-000000000001', 'cccccccc-c300-0000-0000-000000000001',
        'deal_event', 'Quote sent', 'eeeeeeee-c300-0000-0000-000000000001',
        'dddddddd-c300-0000-0000-000000000001');

SELECT is(
  (SELECT count(*)::int FROM public.contact_activities
    WHERE deal_id = 'dddddddd-c300-0000-0000-000000000001'
      AND company_id = 'eeeeeeee-c300-0000-0000-000000000001'),
  1,
  'T6: an activity can tag its own contact''s deal and company');

SELECT throws_ok(
  $$INSERT INTO public.companies (organization_id, name, email)
    VALUES ('aaaaaaaa-c300-0000-0000-000000000001', 'Bad Mail SL', 'not-an-address')$$,
  '23514',
  NULL,
  'T7: a company email with no @ is refused by the same shape check contacts use');

-- RESTRICT: a referenced company cannot be deleted out from under its
-- contacts, even by a role that bypasses RLS (the FK is the boundary).
UPDATE public.contacts
SET company_id = 'eeeeeeee-c300-0000-0000-000000000002'
WHERE id = 'cccccccc-c300-0000-0000-000000000002';

SELECT throws_ok(
  $$DELETE FROM public.companies WHERE id = 'eeeeeeee-c300-0000-0000-000000000002'$$,
  '23503',
  NULL,
  'T8: deleting a company a contact references is refused (RESTRICT)');

DELETE FROM public.companies WHERE id = 'eeeeeeee-c300-0000-0000-000000000003';

SELECT is(
  (SELECT count(*)::int FROM public.companies
    WHERE organization_id = 'aaaaaaaa-c300-0000-0000-000000000001'),
  2,
  'T9: an unreferenced company can be deleted (positive control for T8)');

-- --- V: leads and opportunities are stage views --------------------------------

SELECT is(
  (SELECT count(*)::int FROM public.deals
    WHERE organization_id = 'aaaaaaaa-c300-0000-0000-000000000001' AND stage = 'lead'),
  1,
  'V1: the leads view is the deals at stage lead');

SELECT is(
  (SELECT count(*)::int FROM public.deals
    WHERE organization_id = 'aaaaaaaa-c300-0000-0000-000000000001' AND stage IN ('qualified', 'proposal')),
  1,
  'V2: the opportunities view is the deals at qualified/proposal');

SELECT is(
  (SELECT count(*)::int FROM public.deals
    WHERE organization_id = 'aaaaaaaa-c300-0000-0000-000000000001'
      AND stage IN ('lead', 'qualified', 'proposal'))
  + (SELECT count(*)::int FROM public.deals
    WHERE organization_id = 'aaaaaaaa-c300-0000-0000-000000000001'
      AND stage IN ('won', 'lost')),
  (SELECT count(*)::int FROM public.deals
    WHERE organization_id = 'aaaaaaaa-c300-0000-0000-000000000001'),
  'V3: leads + opportunities + closed partition the pipeline — every deal is in exactly one view');

-- --- R/A: roles, as the session user --------------------------------------------
-- Owner of org A.

SELECT set_config('request.jwt.claims',
  '{"sub":"11111111-c300-0000-0000-000000000001","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

SELECT is(
  (SELECT count(*)::int FROM public.companies),
  2,
  'R1: a member reads their own org''s companies and no other org''s');

INSERT INTO public.companies (organization_id, name)
VALUES ('aaaaaaaa-c300-0000-0000-000000000001', 'Nueva Empresa SL');

SELECT is(
  (SELECT count(*)::int FROM public.companies),
  3,
  'R2: an owner can create a company in their org');

SET LOCAL ROLE postgres;

-- Agent of org A: reads, appends — but writes no companies and re-links no contacts.
SELECT set_config('request.jwt.claims',
  '{"sub":"11111111-c300-0000-0000-000000000002","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;

SELECT throws_ok(
  $$INSERT INTO public.companies (organization_id, name)
    VALUES ('aaaaaaaa-c300-0000-0000-000000000001', 'Agent Company')$$,
  '42501',
  NULL,
  'R3: an agent-role member cannot create a company (owner/admin write)');

UPDATE public.contacts SET company_id = NULL
WHERE id = 'cccccccc-c300-0000-0000-000000000001';

SELECT is(
  (SELECT company_id FROM public.contacts WHERE id = 'cccccccc-c300-0000-0000-000000000001'),
  'eeeeeeee-c300-0000-0000-000000000001'::uuid,
  'R4: an agent-role member cannot re-link a contact (the update touched no row)');

INSERT INTO public.contact_activities (organization_id, contact_id, kind, body, actor_user_id, deal_id)
VALUES ('aaaaaaaa-c300-0000-0000-000000000001', 'cccccccc-c300-0000-0000-000000000001',
        'note', 'Agent follow-up', '11111111-c300-0000-0000-000000000002',
        'dddddddd-c300-0000-0000-000000000001');

SELECT is(
  (SELECT count(*)::int FROM public.contact_activities
    WHERE deal_id = 'dddddddd-c300-0000-0000-000000000001'),
  2,
  'A1: a member can append an activity tagged with the contact''s own deal');

SELECT throws_ok(
  $$UPDATE public.contact_activities SET body = 'rewritten'
    WHERE deal_id = 'dddddddd-c300-0000-0000-000000000001'$$,
  '42501',
  'permission denied for table contact_activities',
  'A2: a member''s UPDATE on the append-only log is refused outright (no UPDATE grant)');

SELECT is(
  (SELECT count(*)::int FROM public.contact_activities
    WHERE deal_id = 'dddddddd-c300-0000-0000-000000000001' AND body = 'rewritten'),
  0,
  'A2b: tagged activities are as append-only as untagged ones');

SET LOCAL ROLE postgres;

SELECT * FROM finish();
ROLLBACK;
