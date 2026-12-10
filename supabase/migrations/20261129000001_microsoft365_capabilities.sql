-- Microsoft 365 Connect: capability catalogue for the M365 expansion milestone
-- (Outlook mail + calendar write, OneDrive/SharePoint files, Excel, Teams).
--
-- Data only. No schema changes: the registry (20261112000001) already models
-- provider-independent capabilities and per-provider required scopes.
-- is_available stays false — providers are flipped on per rollout step, never
-- by a seed migration. Scope strings use the short form the v2 OAuth flow
-- stores on connected_accounts.scopes (see 20261115000003 for why).
--
-- D-M2 (SharePoint scope strategy, paul decision pending): files.* required
-- scopes include Sites.Read.All — the M365-MILESTONE-PREP recommended option,
-- because the connect-time scope union requests both together and one M365
-- connection is expected to serve OneDrive + SharePoint. Reversible by a
-- follow-up migration that rewrites these three rows (the ON CONFLICT DO
-- UPDATE pattern below exists exactly so a correction is a new migration).

-- ---------------------------------------------------------------------------
-- Provider row (idempotent; already seeded by 20261115000003)
-- ---------------------------------------------------------------------------
INSERT INTO public.integration_providers (key, display_name, auth_kind, supports_user_connections, supports_org_connections)
VALUES ('microsoft', 'Microsoft 365', 'oauth2', true, true)
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Capability catalogue (provider-independent keys)
-- ---------------------------------------------------------------------------
INSERT INTO public.integration_capabilities (key, description, permission_class) VALUES
  ('calendar.list_events',       'List events from a connected calendar in a time window', 'read'),
  ('calendar.create_event',      'Create an event on a connected calendar',                'write'),
  ('mail.list_messages',         'List or search messages in a connected mailbox',         'read'),
  ('mail.read_message',          'Read the full content of one message in a connected mailbox', 'read'),
  ('mail.send',                  'Send mail from a connected mailbox',                     'write'),
  ('files.list',                 'List files and folders in a connected drive',            'read'),
  ('files.read',                 'Read the content or metadata of a file in a connected drive', 'read'),
  ('files.upload',               'Upload a file to a connected drive',                     'write'),
  ('spreadsheet.list_sheets',    'List the worksheets of a connected workbook',            'read'),
  ('spreadsheet.read_range',     'Read cell values from a range of a connected workbook','read'),
  ('spreadsheet.update_range',   'Write cell values to a range of a connected workbook',   'write'),
  ('messaging.list_teams',       'List the teams visible to a connected account',          'read'),
  ('messaging.list_channels',    'List channels in a team of a connected account',         'read'),
  ('messaging.read_history',     'Read recent messages from a channel of a connected account', 'read'),
  ('messaging.post_message',     'Post a message to a channel of a connected account',     'write')
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Microsoft mappings: capability -> minimum delegated Graph scopes (short form)
-- ---------------------------------------------------------------------------
INSERT INTO public.integration_provider_capabilities (provider_key, capability_key, required_scopes) VALUES
  -- Calendar: find_availability already mapped by 20261115000003 (Calendars.ReadBasic).
  ('microsoft', 'calendar.list_events',    ARRAY['Calendars.Read']),
  ('microsoft', 'calendar.create_event',   ARRAY['Calendars.ReadWrite']),
  -- Outlook mail
  ('microsoft', 'mail.list_messages',      ARRAY['Mail.Read']),
  ('microsoft', 'mail.read_message',       ARRAY['Mail.Read']),
  ('microsoft', 'mail.send',               ARRAY['Mail.Send']),
  -- OneDrive + SharePoint files. Files.Read covers the signed-in user's drive;
  -- Sites.Read.All is included so the same connection can address SharePoint
  -- site drives (see the D-M2 note in the header).
  ('microsoft', 'files.list',              ARRAY['Files.Read', 'Sites.Read.All']),
  ('microsoft', 'files.read',              ARRAY['Files.Read', 'Sites.Read.All']),
  ('microsoft', 'files.upload',            ARRAY['Files.ReadWrite', 'Sites.Read.All']),
  -- Excel rides the drive scopes; there are no Excel-specific delegated scopes.
  ('microsoft', 'spreadsheet.list_sheets', ARRAY['Files.Read']),
  ('microsoft', 'spreadsheet.read_range',  ARRAY['Files.Read']),
  ('microsoft', 'spreadsheet.update_range',ARRAY['Files.ReadWrite']),
  -- Teams
  ('microsoft', 'messaging.list_teams',    ARRAY['Team.ReadBasic.All']),
  ('microsoft', 'messaging.list_channels', ARRAY['Team.ReadBasic.All', 'Channel.ReadBasic.All']),
  ('microsoft', 'messaging.read_history',  ARRAY['ChannelMessage.Read.All']),
  ('microsoft', 'messaging.post_message',  ARRAY['ChannelMessage.Send'])
ON CONFLICT (provider_key, capability_key) DO UPDATE SET required_scopes = EXCLUDED.required_scopes;
