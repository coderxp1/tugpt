-- The CRM's first-party provider: enablement groundwork (ADR-015 D6).
--
-- Migration 20261129000012 registered the crm.* capability keys and
-- deliberately stopped there: integration_providers.auth_kind had no
-- value that truthfully describes a first-party data provider, and
-- writing a false one into a security-relevant catalogue to force the
-- mapping would misdescribe the trust model. This migration performs
-- the enablement parts that are safe and reversible — and, by design,
-- enables NOTHING for any customer:
--
--   1. The three remaining CRM read capabilities are registered
--      (crm.get_company, crm.list_activities, crm.pipeline_summary),
--      joining crm.search_contacts and crm.list_deals from …000012.
--   2. auth_kind is widened with 'first_party': a provider whose data
--      never leaves the platform's own database, reached with no
--      OAuth flow, no API key and no stored credential of any kind.
--   3. Provider 'tugpt_crm' is seeded with is_available = FALSE, and
--      all five capabilities are mapped to it with
--      required_scopes = '{}' (a first-party provider holds no
--      scopes; there is nothing to grant).
--   4. set_crm_agent_access: the owner/admin RPC by which an
--      organization acquires (or retires) the synthetic org-level
--      connected_accounts row list_chat_capabilities needs to report
--      'connected'. Default: no organization has one.
--
-- WHY NOTHING IS ENABLED BY THIS MIGRATION: list_chat_capabilities
-- reports 'not_available' for every row of a provider whose
-- is_available is false — before policy, before connections. So a
-- stock organization sees all five crm.* rows as not_available after
-- this migration, an agent configured with them resolves them
-- not_available, and the picker cannot attach them. The pgTAP suite
-- crm_first_party_enablement.test.sql proves exactly that, including
-- after an owner acquires the synthetic connection.
--
-- WHAT REMAINS, IN ORDER, BEFORE ANY ORGANIZATION CAN USE THE TOOLS:
--   (a) The availability decision: UPDATE integration_providers SET
--       is_available = true WHERE key = 'tugpt_crm'. A platform-level,
--       owner-visible decision (paul's), deliberately NOT taken here.
--   (b) Per organization: an owner/admin calls
--       set_crm_agent_access(org, true) to create the synthetic
--       connection, and the org's integration policy must not exclude
--       the provider (allowed_provider_keys).
--   The chat wiring (per-request registry construction and the
--   first-party token answer in the toolset) ships in application
--   code alongside this migration; it is inert until (a) and (b)
--   both hold, because the capability state never reaches
--   'connected' before then.
--
-- REVERSIBILITY: every part is a data change or an additive RPC.
-- Setting is_available back to false, or an org retiring its
-- connection via set_crm_agent_access(org, false), restores the
-- shipped state exactly; the 'first_party' CHECK value is inert
-- while no provider row uses it.

-- ---------------------------------------------------------------------------
-- 1. The remaining CRM read capabilities
-- ---------------------------------------------------------------------------

INSERT INTO public.integration_capabilities (key, description, permission_class)
VALUES
  ('crm.get_company', 'Fetch one of the organization''s CRM companies by ID', 'read'),
  ('crm.list_activities', 'Read the CRM activity timeline of a contact, company or deal', 'read'),
  ('crm.pipeline_summary', 'Summarize the organization''s CRM pipeline by stage and currency', 'read')
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. auth_kind learns 'first_party'
-- ---------------------------------------------------------------------------

ALTER TABLE public.integration_providers
  DROP CONSTRAINT IF EXISTS integration_providers_auth_kind_check;

ALTER TABLE public.integration_providers
  ADD CONSTRAINT integration_providers_auth_kind_check
  CHECK (auth_kind IN ('oauth2','api_key','mcp','openapi','webhook','first_party'));

-- ---------------------------------------------------------------------------
-- 3. The provider row (NOT available) and the capability mappings
-- ---------------------------------------------------------------------------

INSERT INTO public.integration_providers
  (key, display_name, auth_kind, supports_user_connections, supports_org_connections, is_available)
VALUES
  ('tugpt_crm', 'TuGPT CRM', 'first_party', false, true, false)
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.integration_provider_capabilities (provider_key, capability_key, required_scopes)
VALUES
  ('tugpt_crm', 'crm.search_contacts', '{}'),
  ('tugpt_crm', 'crm.list_deals', '{}'),
  ('tugpt_crm', 'crm.get_company', '{}'),
  ('tugpt_crm', 'crm.list_activities', '{}'),
  ('tugpt_crm', 'crm.pipeline_summary', '{}')
ON CONFLICT (provider_key, capability_key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 4. set_crm_agent_access: the synthetic org connection, owner/admin gated
-- ---------------------------------------------------------------------------
--
-- The connection is synthetic in a precise sense: there is no vendor
-- account, no credential and nothing for the broker to hold — the
-- "account" is the organization's own CRM, so external_account_id is
-- the organization id itself. The row exists because the capability
-- machinery (list_chat_capabilities, the runtime's connection
-- directory, grants) speaks about connections; giving first-party
-- data a connection row lets every existing gate apply unchanged
-- instead of inventing a parallel path.
--
-- Disabling follows the platform's revocation shape — status
-- 'disconnected' + revoked_at/revoked_by, never a delete — so the
-- history of an org having had agent CRM access survives.

CREATE OR REPLACE FUNCTION public.set_crm_agent_access(
  p_organization_id UUID, p_enabled BOOLEAN)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  v_connection_id UUID;
BEGIN
  IF NOT private.has_org_role(p_organization_id, auth.uid(), ARRAY['owner','admin']::public.organization_role[]) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_enabled THEN
    SELECT id INTO v_connection_id
      FROM public.connected_accounts
     WHERE organization_id = p_organization_id
       AND provider_key = 'tugpt_crm'
       AND owner_type = 'organization'
       AND revoked_at IS NULL
     ORDER BY created_at
     LIMIT 1;
    IF v_connection_id IS NOT NULL THEN
      UPDATE public.connected_accounts
         SET status = 'connected', scopes = '{}'::text[], updated_at = now()
       WHERE id = v_connection_id;
    ELSE
      INSERT INTO public.connected_accounts
        (organization_id, provider_key, owner_type, owner_user_id,
         external_account_id, display_name, scopes, status, created_by)
      VALUES
        (p_organization_id, 'tugpt_crm', 'organization', NULL,
         p_organization_id::text, 'TuGPT CRM', '{}'::text[], 'connected', auth.uid());
    END IF;
  ELSE
    UPDATE public.connected_accounts
       SET status = 'disconnected', revoked_at = now(), revoked_by = auth.uid(),
           updated_at = now()
     WHERE organization_id = p_organization_id
       AND provider_key = 'tugpt_crm'
       AND owner_type = 'organization'
       AND revoked_at IS NULL;
  END IF;

  RETURN p_enabled;
END;
$$;
REVOKE ALL ON FUNCTION public.set_crm_agent_access(UUID,BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_crm_agent_access(UUID,BOOLEAN) TO authenticated;

COMMENT ON FUNCTION public.set_crm_agent_access(UUID,BOOLEAN) IS
  'Owner/admin toggle for an organization''s synthetic first-party CRM connection (provider tugpt_crm). Creates or revives the org-level connected_accounts row; disabling revokes it (status disconnected + revoked_at). Inert while the provider is_available is false. 20261129000013.';
