-- The CRM reusable foundation, second increment (ADR-015 D6).
--
-- Round one (20261129000002) shipped contacts (+email/notes), the
-- append-only contact_activities log, and deals in one fixed pipeline.
-- This increment adds the remaining nouns paul's CRM list names —
-- companies, leads, opportunities — and registers the CRM's read-only
-- agent capabilities. Each noun forced a grain decision; they are
-- recorded here because the schema IS the decision.
--
-- ===========================================================================
-- DECISION 1: LEADS AND OPPORTUNITIES ARE STAGES, NOT TABLES
-- ===========================================================================
--
-- ADR-015 D6's own sentence is "contact, lead/deal, pipeline stage,
-- activity" — lead/deal is ONE noun phrase. A lead is a deal whose stage
-- is 'lead' (named, not yet qualified); an opportunity is the same deal
-- at 'qualified' or 'proposal' (qualified, value-bearing, in flight);
-- 'won'/'lost' close it. The five stages partition the pipeline, so the
-- two words are VIEWS over `deals`, exposed by the API as
-- ?view=leads / ?view=opportunities.
--
-- The alternative — a `leads` table that "converts" into an
-- `opportunities`/`deals` table — was rejected for the same reason the
-- contact entity exists: conversion is copying, and a copied row is a
-- second identity for the same fact. The promotion would need its own
-- anti-drift machinery (which row is real? which activities move?)
-- inside a product whose whole design premise is that identity never
-- forks. A stage move is an UPDATE the schema already audits through
-- updated_at and the deal_event activity kind. If a later slice needs
-- lead-specific fields (source, score), they arrive as nullable columns
-- on `deals` that only have meaning at the lead stage — still one row.
--
-- ===========================================================================
-- DECISION 2: COMPANIES ARE THE ORGANIZATION'S COUNTERPART RECORD
-- ===========================================================================
--
-- A company is the firm a contact works for and a deal is with:
-- org-scoped, named, with the same attribute philosophy as contacts
-- (email is an attribute, never a key; notes are free text; the running
-- history belongs in activities). Contacts and deals link to it through
-- nullable COMPOSITE foreign keys, so the link itself is tenant-checked
-- by the database, exactly like the contact links in round one.
--
-- ===========================================================================
-- DECISION 3: ACTIVITIES STAY A PER-CONTACT LOG — WITH TYPED TAGS
-- ===========================================================================
--
-- contact_activities.contact_id stays NOT NULL. The log's grain is the
-- person's timeline; every round-one invariant (actor pinning,
-- append-only grants, per-contact indexing) is built on it, and deals
-- always have a contact in this schema, so a deal activity always has
-- a home timeline. What this increment adds is TYPED attachment:
--
--   * deal_id — the activity is about a specific deal. The composite
--     FK (organization_id, contact_id, deal_id) → deals(organization_id,
--     contact_id, id) makes the database enforce that the deal belongs
--     to the activity's own contact: a mistyped or cross-contact deal
--     id is refused, not merely filtered. (Round one's kind='deal_event'
--     + source_ref could say this only as an unchecked string.)
--   * company_id — the activity is about a specific company, with the
--     usual composite tenant FK.
--
-- The honest limitation, stated rather than papered over: an activity
-- about a company with NO contact involved cannot be recorded — there
-- is no timeline for it to live on. A company's timeline is therefore
-- a rollup (rows tagged with the company, plus rows on the company's
-- contacts), which is what the API returns. If a future slice produces
-- a real company-only event stream, that is a new table decision, not
-- a silent NULL-able column here.
--
-- ===========================================================================
-- DECISION 4: THE CRM'S AGENT CAPABILITIES ARE REGISTERED, NOT ENABLED
-- ===========================================================================
--
-- §5 seeds the two read capability keys (crm.search_contacts,
-- crm.list_deals) into integration_capabilities, in the registry seed
-- style. Capabilities are provider-independent by design (calendar.*
-- is served by two providers), so the keys belong in the catalogue now.
--
-- There is deliberately NO provider row and NO provider-capability
-- mapping: integration_providers.auth_kind is a closed CHECK
-- ('oauth2','api_key','mcp','openapi','webhook') with no value that
-- truthfully describes a first-party data provider, and writing a false
-- one ('api_key') into a security-relevant catalogue to force the
-- mapping would misdescribe the trust model. Enablement is a future
-- migration that (a) widens the CHECK with 'first_party', (b) seeds
-- provider 'tugpt_crm', (c) maps these capabilities with
-- required_scopes = '{}', and (d) defines how an organization acquires
-- the synthetic org-level connected_accounts row list_chat_capabilities
-- needs to report 'connected'. Until then the keys are invisible in
-- the picker, and an agent configured with them resolves them as
-- not_available at run time — registered, reachable by configuration,
-- enabled for no organization. The tool implementation and the
-- caller-intersection proof live in apps/web/src/lib/crm-api/tools.ts.

-- ---------------------------------------------------------------------------
-- 1. companies
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.companies (
  id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,

  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),

  -- Attributes, never identity — the contacts philosophy, verbatim:
  -- nullable, non-unique, light shape check only.
  email TEXT CHECK (
    email IS NULL
    OR (char_length(email) BETWEEN 3 AND 320 AND position('@' IN email) > 1)
  ),
  notes TEXT CHECK (notes IS NULL OR char_length(notes) <= 5000),

  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

-- The target for composite foreign keys from contacts, deals and
-- contact_activities: (organization_id, id) unique, so a child row must
-- name a company OF ITS OWN organization.
CREATE UNIQUE INDEX IF NOT EXISTS idx_companies_org_id
  ON public.companies (organization_id, id);
CREATE INDEX IF NOT EXISTS idx_companies_org_name
  ON public.companies (organization_id, name);

COMMENT ON TABLE public.companies IS
  'A company the organization does business with (ADR-015 D6, second '
  'increment). Contacts and deals link to it; its activity timeline is '
  'a rollup over contact_activities, not a table of its own.';
COMMENT ON COLUMN public.companies.email IS
  'An attribute, never an identity: nullable, non-unique, never a join key.';

ALTER TABLE public.companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.companies FORCE ROW LEVEL SECURITY;

CREATE POLICY companies_select
  ON public.companies
  FOR SELECT
  TO authenticated
  USING (
    private.is_org_member(organization_id, auth.uid())
  );

CREATE POLICY companies_write
  ON public.companies
  FOR ALL
  TO authenticated
  USING (
    private.has_org_role(organization_id, auth.uid(),
      ARRAY['owner', 'admin']::organization_role[])
  )
  WITH CHECK (
    private.has_org_role(organization_id, auth.uid(),
      ARRAY['owner', 'admin']::organization_role[])
  );

CREATE TRIGGER trigger_companies_updated_at
  BEFORE UPDATE ON public.companies
  FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

REVOKE ALL ON public.companies FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.companies TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.companies TO service_role;

-- ---------------------------------------------------------------------------
-- 2. contacts and deals gain their company link
-- ---------------------------------------------------------------------------
--
-- ON DELETE RESTRICT, unlike the contact links' CASCADE: a company is a
-- shared reference, and deleting one out from under its contacts and
-- deals would silently un-link a web of records. Companies are not
-- deletable through the API at all (no DELETE grant above); the
-- RESTRICT makes even a service-role delete a deliberate, visible act.

ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS company_id UUID;

ALTER TABLE public.contacts
  ADD CONSTRAINT contacts_company_tenant_consistent
  FOREIGN KEY (organization_id, company_id)
  REFERENCES public.companies (organization_id, id)
  ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_contacts_company
  ON public.contacts (organization_id, company_id)
  WHERE company_id IS NOT NULL;

COMMENT ON COLUMN public.contacts.company_id IS
  'The company this contact belongs to, if any. A link, not an '
  'identity: (organization_id, phone) still identifies the contact.';

ALTER TABLE public.deals
  ADD COLUMN IF NOT EXISTS company_id UUID;

ALTER TABLE public.deals
  ADD CONSTRAINT deals_company_tenant_consistent
  FOREIGN KEY (organization_id, company_id)
  REFERENCES public.companies (organization_id, id)
  ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_deals_company
  ON public.deals (organization_id, company_id)
  WHERE company_id IS NOT NULL;

COMMENT ON COLUMN public.deals.company_id IS
  'The company this deal is with, if any. Independent of the contact''s '
  'own company link: a contact can run a deal for a company they are '
  'not recorded under, and neither link rewrites the other.';

-- ---------------------------------------------------------------------------
-- 3. contact_activities: typed company and deal tags
-- ---------------------------------------------------------------------------

-- The target the triple composite FK below requires: a deal is
-- identifiable by (organization, contact, id), so an activity can be
-- bound to "a deal OF THIS CONTACT", not merely "a deal somewhere".
CREATE UNIQUE INDEX IF NOT EXISTS idx_deals_org_contact_id
  ON public.deals (organization_id, contact_id, id);

ALTER TABLE public.contact_activities
  ADD COLUMN IF NOT EXISTS company_id UUID,
  ADD COLUMN IF NOT EXISTS deal_id UUID;

ALTER TABLE public.contact_activities
  ADD CONSTRAINT contact_activities_company_tenant_consistent
  FOREIGN KEY (organization_id, company_id)
  REFERENCES public.companies (organization_id, id)
  ON DELETE RESTRICT,
  ADD CONSTRAINT contact_activities_deal_of_contact
  FOREIGN KEY (organization_id, contact_id, deal_id)
  REFERENCES public.deals (organization_id, contact_id, id)
  ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_contact_activities_company
  ON public.contact_activities (organization_id, company_id, created_at DESC)
  WHERE company_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_contact_activities_deal
  ON public.contact_activities (deal_id, created_at DESC)
  WHERE deal_id IS NOT NULL;

COMMENT ON COLUMN public.contact_activities.company_id IS
  'Optional typed tag: the company this activity is about. The log '
  'remains per-contact (contact_id is NOT NULL); a company timeline '
  'is a rollup, per the migration header.';
COMMENT ON COLUMN public.contact_activities.deal_id IS
  'Optional typed tag: the deal this activity is about. The composite '
  'FK guarantees the deal belongs to this activity''s contact.';

-- ---------------------------------------------------------------------------
-- 4. (reserved — no further schema; the stage views are API-level)
-- ---------------------------------------------------------------------------
--
-- Leads and opportunities need no DDL: they are the deals stage sets
-- {lead} and {qualified, proposal}. The pgTAP suite asserts the
-- partition so a future stage-set change cannot silently blur them.

-- ---------------------------------------------------------------------------
-- 5. Registry seed: the CRM read capabilities (registered, not enabled)
-- ---------------------------------------------------------------------------

INSERT INTO public.integration_capabilities (key, description, permission_class)
VALUES
  ('crm.search_contacts', 'Search the organization''s CRM contacts by name, phone or email', 'read'),
  ('crm.list_deals', 'List the organization''s CRM deals, optionally by pipeline stage', 'read')
ON CONFLICT (key) DO NOTHING;
