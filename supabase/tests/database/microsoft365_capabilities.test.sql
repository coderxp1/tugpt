-- microsoft365_capabilities.test.sql — M365 expansion seed (20261129000001).
-- Asserts the capability catalogue and Microsoft scope mappings land exactly
-- as drafted, the pre-existing find_availability mapping is untouched, the
-- provider stays unavailable (rollout flips it, never a seed), and every
-- stored scope is in the short form the v2 OAuth flow writes (no Graph URIs,
-- no offline_access — that is a connect-time constant, not a permission).
BEGIN;
SELECT plan(25);

-- ---------------------------------------------------------------- catalogue
SELECT is(
  (SELECT count(*)::int FROM public.integration_capabilities WHERE key IN (
    'calendar.list_events','calendar.create_event',
    'mail.list_messages','mail.read_message','mail.send',
    'files.list','files.read','files.upload',
    'spreadsheet.list_sheets','spreadsheet.read_range','spreadsheet.update_range',
    'messaging.list_teams','messaging.list_channels','messaging.read_history','messaging.post_message')),
  15, 'all 15 M365 capabilities exist');

SELECT is(
  (SELECT count(*)::int FROM public.integration_capabilities
    WHERE permission_class = 'read' AND key IN (
      'calendar.list_events','mail.list_messages','mail.read_message',
      'files.list','files.read',
      'spreadsheet.list_sheets','spreadsheet.read_range',
      'messaging.list_teams','messaging.list_channels','messaging.read_history')),
  10, '10 of the new capabilities are read-class');

SELECT is(
  (SELECT count(*)::int FROM public.integration_capabilities
    WHERE permission_class = 'write' AND key IN (
      'calendar.create_event','mail.send','files.upload',
      'spreadsheet.update_range','messaging.post_message')),
  5, '5 of the new capabilities are write-class');

-- ---------------------------------------------------------------- mappings
SELECT is(
  (SELECT count(*)::int FROM public.integration_provider_capabilities
    WHERE provider_key = 'microsoft' AND capability_key IN (
      'calendar.list_events','calendar.create_event',
      'mail.list_messages','mail.read_message','mail.send',
      'files.list','files.read','files.upload',
      'spreadsheet.list_sheets','spreadsheet.read_range','spreadsheet.update_range',
      'messaging.list_teams','messaging.list_channels','messaging.read_history','messaging.post_message')),
  15, 'all 15 Microsoft mappings exist');

SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'calendar.list_events'),
  ARRAY['Calendars.Read'], 'calendar.list_events requires Calendars.Read');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'calendar.create_event'),
  ARRAY['Calendars.ReadWrite'], 'calendar.create_event requires Calendars.ReadWrite');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'mail.list_messages'),
  ARRAY['Mail.Read'], 'mail.list_messages requires Mail.Read');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'mail.read_message'),
  ARRAY['Mail.Read'], 'mail.read_message requires Mail.Read');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'mail.send'),
  ARRAY['Mail.Send'], 'mail.send requires Mail.Send');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'files.list'),
  ARRAY['Files.Read'], 'files.list requires Files.Read only (D-M2 decided 2026-12-15: OneDrive separated from SharePoint by 20261129000039)');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'files.read'),
  ARRAY['Files.Read'], 'files.read requires Files.Read only (D-M2 separation, 20261129000039)');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'files.upload'),
  ARRAY['Files.ReadWrite'], 'files.upload requires Files.ReadWrite only (D-M2 separation, 20261129000039)');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'spreadsheet.list_sheets'),
  ARRAY['Files.Read'], 'spreadsheet.list_sheets rides Files.Read');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'spreadsheet.read_range'),
  ARRAY['Files.Read'], 'spreadsheet.read_range rides Files.Read');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'spreadsheet.update_range'),
  ARRAY['Files.ReadWrite'], 'spreadsheet.update_range rides Files.ReadWrite');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'messaging.list_teams'),
  ARRAY['Team.ReadBasic.All'], 'messaging.list_teams requires Team.ReadBasic.All');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'messaging.list_channels'),
  ARRAY['Channel.ReadBasic.All'], 'messaging.list_channels requires Channel.ReadBasic.All only (least-privilege correction 20261129000011: its endpoint never needs Team.ReadBasic.All)');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'messaging.read_history'),
  ARRAY['ChannelMessage.Read.All'], 'messaging.read_history requires ChannelMessage.Read.All');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'messaging.post_message'),
  ARRAY['ChannelMessage.Send'], 'messaging.post_message requires ChannelMessage.Send');

-- ------------------------------------------------------- invariants preserved
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'microsoft' AND capability_key = 'calendar.find_availability'),
  ARRAY['Calendars.ReadBasic'], 'the find_availability mapping from 20261115000003 is unchanged');

SELECT is((SELECT is_available FROM public.integration_providers WHERE key = 'microsoft'),
  false, 'microsoft stays unavailable: rollout flips it, never a seed migration');

SELECT is(
  (SELECT count(*)::int FROM public.integration_provider_capabilities
    WHERE provider_key = 'microsoft'
      AND (required_scopes::text LIKE '%https://%' OR 'offline_access' = ANY(required_scopes))),
  0, 'no Microsoft mapping stores a scope URI or offline_access');

-- ------------------------------------------------- least-privilege audit
-- (round 3; the full per-tool audit lives in migration 20261129000011)
SELECT is(
  (SELECT count(*)::int FROM public.integration_provider_capabilities pc
     JOIN public.integration_capabilities c ON c.key = pc.capability_key
    WHERE pc.provider_key = 'microsoft' AND c.permission_class = 'read'
      AND EXISTS (SELECT 1 FROM unnest(pc.required_scopes) s WHERE s LIKE '%ReadWrite%')),
  0, 'no read-class Microsoft capability requires a ReadWrite scope');

SELECT is(
  (SELECT count(*)::int FROM public.integration_provider_capabilities
    WHERE provider_key = 'microsoft' AND 'Sites.Read.All' = ANY(required_scopes)),
  2, 'Sites.Read.All (Graph-forced for SharePoint) appears only in the sharepoint.list/read mappings after the D-M2 separation (20261129000039); the full separation proof lives in sharepoint_capability_separation.test.sql');

SELECT is(
  (SELECT count(*)::int FROM public.integration_provider_capabilities
    WHERE provider_key = 'microsoft' AND 'ChannelMessage.Read.All' = ANY(required_scopes)),
  1, 'ChannelMessage.Read.All (Graph-forced, broad) is confined to messaging.read_history');

SELECT * FROM finish();
ROLLBACK;
