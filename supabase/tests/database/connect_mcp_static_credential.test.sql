-- Migration 20261120000013: static bearer credentials for customer MCP endpoints.
-- Provider `mcp_custom` (auth_kind 'mcp', not offered in catalogs) and a CHECK that
-- binds mcp_static_bearer to it in both directions. Since 20261125000004 the
-- CHECK also admits oauth_token_set for organization-owned mcp_custom rows
-- (the MCP OAuth/DCR flow); other kinds remain refused.
BEGIN;
SELECT plan(10);

SELECT is((SELECT auth_kind FROM public.integration_providers WHERE key = 'mcp_custom'), 'mcp', 'provider mcp_custom exists with auth_kind mcp');
SELECT is((SELECT is_available FROM public.integration_providers WHERE key = 'mcp_custom'), false, 'mcp_custom is not offered in provider catalogs');
SELECT is((SELECT supports_user_connections FROM public.integration_providers WHERE key = 'mcp_custom'), false, 'mcp_custom: organization connections only');
SELECT ok(EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.connected_accounts'::regclass AND conname = 'connected_accounts_mcp_custom_kind'), 'provider/kind CHECK exists');

INSERT INTO public.organizations (id, name, slug) VALUES ('c0000000-0000-4000-8000-0000000000d1', 'static-tap', 'static-tap');
SELECT lives_ok($$INSERT INTO public.connected_accounts (id, organization_id, provider_key, owner_type, credential_kind)
  VALUES ('c0000000-0000-4000-8000-0000000000e1', 'c0000000-0000-4000-8000-0000000000d1', 'mcp_custom', 'organization', 'mcp_static_bearer')$$, 'mcp_custom + mcp_static_bearer is accepted');
SELECT lives_ok($$INSERT INTO public.connected_accounts (id, organization_id, provider_key, owner_type, credential_kind)
  VALUES ('c0000000-0000-4000-8000-0000000000e2', 'c0000000-0000-4000-8000-0000000000d1', 'mcp_custom', 'organization', 'oauth_token_set')$$, 'mcp_custom + oauth_token_set accepted for an organization-owned connection (20261125000004: the MCP OAuth/DCR flow)');
SELECT throws_ok($$INSERT INTO public.connected_accounts (id, organization_id, provider_key, owner_type, credential_kind)
  VALUES ('c0000000-0000-4000-8000-0000000000e6', 'c0000000-0000-4000-8000-0000000000d1', 'mcp_custom', 'organization', 'api_key')$$, '23514', NULL, 'mcp_custom refuses credential kinds outside mcp_static_bearer / oauth_token_set');
SELECT throws_ok($$INSERT INTO public.connected_accounts (id, organization_id, provider_key, owner_type, credential_kind)
  VALUES ('c0000000-0000-4000-8000-0000000000e3', 'c0000000-0000-4000-8000-0000000000d1', 'google', 'organization', 'mcp_static_bearer')$$, '23514', NULL, 'mcp_static_bearer requires mcp_custom');
-- The owner must be a member, otherwise connected_account_owner_is_member (P4C01) fires before the CHECK.
-- The fixture owns its user: an ambient `(SELECT id FROM profiles ...)` is NULL on a fresh
-- database and made this file depend on rows left behind by other suites.
INSERT INTO auth.users (id, email) VALUES ('c0000000-0000-4000-8000-0000000000f1', 'static-tap-owner@test.invalid');
INSERT INTO public.profiles (id, email) VALUES ('c0000000-0000-4000-8000-0000000000f1', 'static-tap-owner@test.invalid')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.organization_members (organization_id, user_id, role)
  VALUES ('c0000000-0000-4000-8000-0000000000d1', 'c0000000-0000-4000-8000-0000000000f1', 'viewer');
SELECT throws_ok($$INSERT INTO public.connected_accounts (id, organization_id, provider_key, owner_type, owner_user_id, credential_kind)
  VALUES ('c0000000-0000-4000-8000-0000000000e4', 'c0000000-0000-4000-8000-0000000000d1', 'mcp_custom', 'user', 'c0000000-0000-4000-8000-0000000000f1', 'mcp_static_bearer')$$, '23514', NULL, 'mcp_custom connections are organization-owned');
SELECT lives_ok($$INSERT INTO public.connected_accounts (id, organization_id, provider_key, owner_type)
  VALUES ('c0000000-0000-4000-8000-0000000000e5', 'c0000000-0000-4000-8000-0000000000d1', 'google', 'organization')$$, 'existing OAuth rows are unaffected');

SELECT * FROM finish();
ROLLBACK;
