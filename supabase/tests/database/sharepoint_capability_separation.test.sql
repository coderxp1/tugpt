-- sharepoint_capability_separation.test.sql — D-M2 decided (paul,
-- 2026-12-15), migration 20261129000039. OneDrive (files.*) and
-- SharePoint (sharepoint.*) are separate capability keys: a OneDrive-only
-- connection is never asked for a SharePoint scope, and the Sites scopes
-- live exclusively on the sharepoint.* mappings, explicit and
-- consent-gated. These assertions are the registry-level proof; the
-- runtime-level proof (tool acceptedScopes) is in
-- packages/connect-runtime/src/microsoft-sharepoint-tools.test.ts.
BEGIN;
SELECT plan(16);

-- ---------------------------------------------------------------- catalogue
SELECT is(
  (SELECT count(*)::int FROM public.integration_capabilities WHERE key IN (
    'sharepoint.list','sharepoint.read','sharepoint.upload')),
  3, 'all 3 SharePoint capabilities exist');

SELECT is(
  (SELECT count(*)::int FROM public.integration_capabilities
    WHERE permission_class = 'read' AND key IN ('sharepoint.list','sharepoint.read')),
  2, 'sharepoint.list and sharepoint.read are read-class');

SELECT is(
  (SELECT count(*)::int FROM public.integration_capabilities
    WHERE permission_class = 'write' AND key = 'sharepoint.upload'),
  1, 'sharepoint.upload is write-class (registered, no tool)');

-- ---------------------------------------------------------------- mappings
SELECT is(
  (SELECT count(*)::int FROM public.integration_provider_capabilities
    WHERE provider_key = 'microsoft' AND capability_key IN (
      'sharepoint.list','sharepoint.read','sharepoint.upload')),
  3, 'all 3 Microsoft SharePoint mappings exist');

SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'sharepoint.list'),
  ARRAY['Files.Read', 'Sites.Read.All'], 'sharepoint.list requires Files.Read + Sites.Read.All');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'sharepoint.read'),
  ARRAY['Files.Read', 'Sites.Read.All'], 'sharepoint.read requires Files.Read + Sites.Read.All');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'sharepoint.upload'),
  ARRAY['Files.ReadWrite', 'Sites.ReadWrite.All'], 'sharepoint.upload requires Files.ReadWrite + Sites.ReadWrite.All (the write pair, on the SharePoint row where it belongs)');

-- ------------------------------------------------------- OneDrive is clean
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'files.list'),
  ARRAY['Files.Read'], 'files.list (OneDrive) requires Files.Read only');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'files.read'),
  ARRAY['Files.Read'], 'files.read (OneDrive) requires Files.Read only');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'files.upload'),
  ARRAY['Files.ReadWrite'], 'files.upload (OneDrive) requires Files.ReadWrite only');

-- ------------------------------------------------------- disjointness proof
-- No Microsoft mapping outside sharepoint.* may carry a Sites scope:
-- the SharePoint scope set and the OneDrive scope set are disjoint.
SELECT is(
  (SELECT count(*)::int FROM public.integration_provider_capabilities
    WHERE provider_key = 'microsoft' AND capability_key NOT LIKE 'sharepoint.%'
      AND EXISTS (SELECT 1 FROM unnest(required_scopes) s WHERE s LIKE 'Sites.%')),
  0, 'no non-SharePoint Microsoft mapping requires any Sites scope');

SELECT is(
  (SELECT count(*)::int FROM public.integration_provider_capabilities
    WHERE provider_key = 'microsoft' AND capability_key LIKE 'sharepoint.%'
      AND NOT EXISTS (SELECT 1 FROM unnest(required_scopes) s WHERE s LIKE 'Sites.%')),
  0, 'every SharePoint mapping carries its Sites scope explicitly');

-- The connect-time union for the OneDrive capabilities alone contains
-- no Sites scope (the consent a OneDrive-only customer sees).
SELECT is(
  (SELECT count(*)::int FROM (
    SELECT DISTINCT unnest(required_scopes) AS s
      FROM public.integration_provider_capabilities
     WHERE provider_key = 'microsoft'
       AND capability_key IN ('files.list','files.read','files.upload')) u
    WHERE u.s LIKE 'Sites.%'),
  0, 'the OneDrive capability scope union contains no Sites scope');

-- ------------------------------------------------- invariants preserved
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'calendar.find_availability'),
  ARRAY['Calendars.ReadBasic'], 'the find_availability mapping is unchanged by the separation');

SELECT is((SELECT is_available FROM public.integration_providers WHERE key = 'microsoft'),
  false, 'microsoft stays unavailable: rollout flips it, never a seed migration');

SELECT is(
  (SELECT count(*)::int FROM public.integration_provider_capabilities pc
     JOIN public.integration_capabilities c ON c.key = pc.capability_key
    WHERE pc.provider_key = 'microsoft' AND c.permission_class = 'read'
      AND EXISTS (SELECT 1 FROM unnest(pc.required_scopes) s WHERE s LIKE '%ReadWrite%')),
  0, 'no read-class Microsoft capability requires a ReadWrite scope (separation included)');

SELECT * FROM finish();
ROLLBACK;
