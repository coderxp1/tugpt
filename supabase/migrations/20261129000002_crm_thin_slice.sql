-- The CRM thin slice (ADR-015 D6, first increment).
--
-- ===========================================================================
-- WHAT D6 DECIDED, AND WHAT THIS MIGRATION IS
-- ===========================================================================
--
-- ADR-015 D6: "Build a deliberately thin owned CRM — contact, lead/deal,
-- pipeline stage, activity — and treat HubSpot as one connector." This
-- migration is that sentence at its smallest honest size:
--
--   * `contacts` gains `email` and `notes` — the two fields whose absence
--     made the existing table unusable as a CRM record (20260902000002
--     shipped five columns: id, organization, phone, display_name,
--     timestamps).
--   * `contact_activities` — one append-only log per contact: what
--     happened, in what order, written by the system (a WhatsApp message
--     arrived, a deal moved) or by a person (a note).
--   * `deals` — a contact, a title, an amount, and a stage from a small
--     FIXED set. One pipeline, no custom stages, no custom objects.
--
-- "Thin" is policed by omission, on purpose: no tags, no custom fields,
-- no lead scoring, no import/export, no sync state. D6 names reporting
-- depth, custom objects and marketing automation as non-goals; every one
-- of them would arrive as a column or a table here, and none has. The
-- HubSpot sync D6 defers is a later Connect milestone — it will map this
-- model outward; nothing in this migration anticipates it.
--
-- ===========================================================================
-- WHAT THIS MIGRATION MUST NOT BREAK: THE CONTACT IDENTITY DESIGN
-- ===========================================================================
--
-- 20260902000002 made three load-bearing claims, and all three survive:
--
--   * Identity is (organization_id, phone). Nothing here adds a second
--     identity: email is an ATTRIBUTE (nullable, non-unique — two
--     contacts can share an inbox, one contact can change address) and
--     is never a join key.
--   * `contacts.phone` stays immutable (trigger untouched), and the
--     conversations↔contacts anti-drift triggers are untouched.
--   * Tenant consistency is structural, not conventional: the new tables
--     reference contacts through the COMPOSITE foreign key
--     (organization_id, contact_id) → contacts(organization_id, id), the
--     same shape whatsapp_connections uses for business_profiles, so a
--     row naming another organization's contact is refused by the
--     database rather than by a careful caller. §1 adds the unique index
--     that composite key requires.

-- ---------------------------------------------------------------------------
-- 1. contacts: email, notes, and the composite-key target
-- ---------------------------------------------------------------------------

ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS email TEXT,
  ADD COLUMN IF NOT EXISTS notes TEXT;

-- A light shape check, not a validation regime: this column holds what a
-- human typed into a CRM form. The check exists to catch the two shapes
-- that are never an address (no @, absurd length), not to litigate RFC
-- 5322 — deliverability is the mail system's problem, and a stricter
-- pattern here would refuse real addresses the business already uses.
ALTER TABLE public.contacts
  ADD CONSTRAINT contacts_email_shape CHECK (
    email IS NULL
    OR (char_length(email) BETWEEN 3 AND 320 AND position('@' IN email) > 1)
  ),
  ADD CONSTRAINT contacts_notes_length CHECK (
    notes IS NULL OR char_length(notes) <= 5000
  );

-- The target for composite foreign keys from contact_activities and
-- deals: (organization_id, id) unique, so a child row must name a
-- contact OF ITS OWN organization.
CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_org_id
  ON public.contacts (organization_id, id);

COMMENT ON COLUMN public.contacts.email IS
  'An attribute, never an identity: nullable, non-unique, and never a '
  'join key. Contact identity remains (organization_id, phone).';
COMMENT ON COLUMN public.contacts.notes IS
  'Free-text notes maintained by the organization. The running history '
  'of what happened belongs in contact_activities, not here.';

-- Contacts were read-only from the application (20260902000002 §7: the
-- grant was the boundary). The CRM slice is the first legitimate writer,
-- so the write path opens exactly as far as the API needs and no
-- further: UPDATE for owners/admins only, enforced by policy AND grant
-- together, the same pairing the original migration insisted on. There
-- is still no INSERT or DELETE policy for authenticated: contacts are
-- born from resolve_contact on the ingest path, and a contact with
-- history is not deletable (conversations.contact_id is ON DELETE
-- RESTRICT).
CREATE POLICY contacts_update
  ON public.contacts
  FOR UPDATE
  TO authenticated
  USING (
    private.has_org_role(organization_id, auth.uid(),
      ARRAY['owner', 'admin']::organization_role[])
  )
  WITH CHECK (
    private.has_org_role(organization_id, auth.uid(),
      ARRAY['owner', 'admin']::organization_role[])
  );

GRANT UPDATE ON public.contacts TO authenticated;

-- ---------------------------------------------------------------------------
-- 2. contact_activities: the append-only log
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.contact_activities (
  id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL,

  -- A closed set, spelled as a CHECK so the values are visible in the
  -- schema rather than in a lookup table nobody can enumerate from the
  -- catalogue. New kinds are a migration, deliberately.
  kind TEXT NOT NULL CHECK (kind IN ('message', 'call', 'note', 'deal_event', 'appointment')),

  -- Nullable: a deal_event recorded by the system may carry its whole
  -- meaning in kind + source_ref. A note with no body is refused by the
  -- API layer, not here, because the database cannot tell a human note
  -- from a system event.
  body TEXT CHECK (body IS NULL OR char_length(body) <= 10000),

  -- Who did it, when a person did. NULL for system-written rows (an
  -- inbound message, an automatic deal event). SET NULL on profile
  -- deletion: the activity happened; the person leaving must not take
  -- the customer's history with them.
  actor_user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,

  -- Where the fact came from, as an opaque reference the writer owns
  -- (a conversation id, a deal id, a provider message id). Not a foreign
  -- key: activities outlive and cross-reference several tables, and a
  -- polymorphic FK is a constraint that lies.
  source_ref TEXT,

  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT contact_activities_contact_tenant_consistent
    FOREIGN KEY (organization_id, contact_id)
    REFERENCES public.contacts (organization_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_contact_activities_contact_created
  ON public.contact_activities (contact_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_contact_activities_org_created
  ON public.contact_activities (organization_id, created_at DESC);

COMMENT ON TABLE public.contact_activities IS
  'Append-only activity log per contact (ADR-015 D6). Written by the '
  'system (message, deal_event) and by people (note). No UPDATE or '
  'DELETE policy exists for any application role: a corrected fact is '
  'a new activity, not an edited one.';

ALTER TABLE public.contact_activities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_activities FORCE ROW LEVEL SECURITY;

CREATE POLICY contact_activities_select
  ON public.contact_activities
  FOR SELECT
  TO authenticated
  USING (
    private.is_org_member(organization_id, auth.uid())
  );

-- Any member may append — logging what happened is the team's shared
-- work, unlike editing the contact record itself. The WITH CHECK pins
-- the two things a member must not be able to fake: the organization
-- (must be their own) and the actor (must be themselves, or NULL for
-- the system rows only service_role writes in practice).
CREATE POLICY contact_activities_insert
  ON public.contact_activities
  FOR INSERT
  TO authenticated
  WITH CHECK (
    private.is_org_member(organization_id, auth.uid())
    AND (actor_user_id IS NULL OR actor_user_id = auth.uid())
  );

REVOKE ALL ON public.contact_activities FROM anon, authenticated;
GRANT SELECT, INSERT ON public.contact_activities TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.contact_activities TO service_role;

-- ---------------------------------------------------------------------------
-- 3. deals: one pipeline, a fixed stage set
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.deals (
  id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL,

  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),

  -- Money as integer cents + an explicit currency, the house pattern
  -- (multi_currency / fx_conversion already assume it). Nullable: a
  -- lead whose value nobody has discussed yet is still a deal.
  amount_cents BIGINT CHECK (amount_cents IS NULL OR amount_cents >= 0),
  currency TEXT CHECK (currency IS NULL OR char_length(currency) = 3),

  -- The whole pipeline. A fixed set is a D6 thin-ness decision: custom
  -- stages are the first step toward a general CRM, and they are a
  -- product decision for a later slice, not a schema default here.
  stage TEXT NOT NULL DEFAULT 'lead'
    CHECK (stage IN ('lead', 'qualified', 'proposal', 'won', 'lost')),

  expected_close_on DATE,

  owner_user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,

  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT deals_contact_tenant_consistent
    FOREIGN KEY (organization_id, contact_id)
    REFERENCES public.contacts (organization_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_deals_org_stage
  ON public.deals (organization_id, stage, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_deals_contact
  ON public.deals (contact_id, created_at DESC);

COMMENT ON TABLE public.deals IS
  'A deal in the one fixed pipeline (ADR-015 D6 thin slice). Deals are '
  'closed by moving stage to won/lost, never deleted — there is no '
  'DELETE grant or policy for application roles.';

ALTER TABLE public.deals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.deals FORCE ROW LEVEL SECURITY;

CREATE POLICY deals_select
  ON public.deals
  FOR SELECT
  TO authenticated
  USING (
    private.is_org_member(organization_id, auth.uid())
  );

CREATE POLICY deals_write
  ON public.deals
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

CREATE TRIGGER trigger_deals_updated_at
  BEFORE UPDATE ON public.deals
  FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

REVOKE ALL ON public.deals FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.deals TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.deals TO service_role;
