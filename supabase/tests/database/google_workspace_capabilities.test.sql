-- google_workspace_capabilities.test.sql — Google Workspace catalogue
-- (migration 20261129000040): Gmail, Drive, Docs and Sheets mappings for
-- the capability-driven v2 Google connect flow. Asserts the mappings
-- land exactly as drafted, scopes are least-privilege read-first, the
-- Calendar proving slice mapping is untouched, and the provider stays
-- unavailable (rollout flips it, never a seed).
BEGIN;
SELECT plan(17);

-- ---------------------------------------------------------------- catalogue
SELECT is(
  (SELECT count(*)::int FROM public.integration_capabilities WHERE key = 'document.read'),
  1, 'the document.read capability exists (the one new key)');

SELECT is(
  (SELECT permission_class FROM public.integration_capabilities WHERE key = 'document.read'),
  'read', 'document.read is read-class');

SELECT is(
  (SELECT count(*)::int FROM public.integration_provider_capabilities
    WHERE provider_key = 'google' AND capability_key IN (
      'mail.list_messages','mail.read_message','mail.send',
      'files.list','files.read','files.upload',
      'document.read',
      'spreadsheet.list_sheets','spreadsheet.read_range','spreadsheet.update_range')),
  10, 'all 10 Google Workspace mappings exist');

-- ---------------------------------------------------------------- mappings
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'google' AND capability_key = 'mail.list_messages'),
  ARRAY['https://www.googleapis.com/auth/gmail.readonly'], 'Gmail list requires gmail.readonly');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'google' AND capability_key = 'mail.read_message'),
  ARRAY['https://www.googleapis.com/auth/gmail.readonly'], 'Gmail read requires gmail.readonly');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'google' AND capability_key = 'mail.send'),
  ARRAY['https://www.googleapis.com/auth/gmail.send'], 'Gmail send requires gmail.send (write, no tool)');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'google' AND capability_key = 'files.list'),
  ARRAY['https://www.googleapis.com/auth/drive.metadata.readonly'], 'Drive list requires drive.metadata.readonly');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'google' AND capability_key = 'files.read'),
  ARRAY['https://www.googleapis.com/auth/drive.readonly'], 'Drive read requires drive.readonly');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'google' AND capability_key = 'files.upload'),
  ARRAY['https://www.googleapis.com/auth/drive.file'], 'Drive upload requires drive.file (write, no tool)');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'google' AND capability_key = 'document.read'),
  ARRAY['https://www.googleapis.com/auth/documents.readonly'], 'Docs read requires documents.readonly');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'google' AND capability_key = 'spreadsheet.list_sheets'),
  ARRAY['https://www.googleapis.com/auth/spreadsheets.readonly'], 'Sheets list_sheets requires spreadsheets.readonly');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'google' AND capability_key = 'spreadsheet.read_range'),
  ARRAY['https://www.googleapis.com/auth/spreadsheets.readonly'], 'Sheets read_range requires spreadsheets.readonly');
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'google' AND capability_key = 'spreadsheet.update_range'),
  ARRAY['https://www.googleapis.com/auth/spreadsheets'], 'Sheets update_range requires the spreadsheets write scope (write, no tool)');

-- ------------------------------------------------------- least privilege
-- Every read-class Google mapping resolves to read-only scopes only
-- (the freebusy URL is the Calendar slice's read-only scope).
SELECT is(
  (SELECT count(*)::int FROM public.integration_provider_capabilities pc
     JOIN public.integration_capabilities c ON c.key = pc.capability_key
    WHERE pc.provider_key = 'google' AND c.permission_class = 'read'
      AND EXISTS (SELECT 1 FROM unnest(pc.required_scopes) s
                   WHERE s NOT LIKE '%readonly' AND s <> 'https://www.googleapis.com/auth/calendar.freebusy')),
  0, 'no read-class Google capability requires a non-readonly scope');

-- Per-provider rows stay disjoint: no Google mapping stores a Microsoft
-- short-form scope and vice versa (the shared capability keys never mix
-- scope vocabularies).
SELECT is(
  (SELECT count(*)::int FROM public.integration_provider_capabilities
    WHERE provider_key = 'google'
      AND EXISTS (SELECT 1 FROM unnest(required_scopes) s WHERE s NOT LIKE 'https://%')),
  0, 'every Google mapping stores full Google scope URLs only');

-- ------------------------------------------------- invariants preserved
SELECT is((SELECT required_scopes FROM public.integration_provider_capabilities
  WHERE provider_key = 'google' AND capability_key = 'calendar.find_availability'),
  ARRAY['https://www.googleapis.com/auth/calendar.freebusy'], 'the Calendar proving-slice mapping is unchanged');

SELECT is((SELECT is_available FROM public.integration_providers WHERE key = 'google'),
  false, 'google stays unavailable: rollout flips it, never a seed migration');

SELECT * FROM finish();
ROLLBACK;
