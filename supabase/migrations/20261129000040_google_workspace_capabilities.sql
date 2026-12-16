-- Google Workspace capability catalogue (Wave 4, Agent 2): Gmail, Google
-- Drive, Google Docs and Google Sheets join calendar.find_availability
-- in the registry, so the v2 Google connect flow can become
-- capability-driven exactly like Microsoft's (the registry is the single
-- source of truth for consent scopes; no scope strings live in code).
--
-- Capability keys are provider-independent and REUSED where the
-- catalogue already has them (mail.*, files.*, spreadsheet.* were
-- seeded for Microsoft 365 in 20261129000001); document.read is the one
-- new key, for Google Docs. Scopes are least-privilege and read-first:
-- every read capability maps to the provider's read-only scope, and the
-- three write capabilities (mail.send, files.upload,
-- spreadsheet.update_range) are registered with NO tool, deliberately,
-- exactly as on the Microsoft side — they ship later behind the
-- per-call approval claim.
--
-- NOTHING here becomes available: the google provider row keeps
-- is_available = false (rollout flips it per proving slice, never a
-- seed migration), and the Google Calendar proving slice is untouched —
-- its calendar.find_availability mapping (calendar.freebusy) is not
-- modified by this migration.
--
-- Egress note (recorded, not solved here): token exchange stays on
-- oauth2.googleapis.com and Calendar on www.googleapis.com, both
-- already in the CP-2 allowlist. The data-plane hosts for the new
-- capabilities (gmail.googleapis.com, docs.googleapis.com,
-- sheets.googleapis.com; Drive rides www.googleapis.com) are NOT in
-- the CP-2 four-host allowlist — execution for those capabilities
-- stays impossible until the separately reviewed egress extension
-- (EGRESS-EXTENSION-PROPOSAL-GOOGLE.md) is approved and deployed.
-- Registry entries alone enable nothing.
--
-- Data only. Numbering: 20261129000035-38 are taken on the integration
-- line (Batch 12 and the desktop-auth code store); this takes the next
-- free identifier after 20261129000039 (D-M2 separation).

-- ---------------------------------------------------------------------------
-- Capability catalogue: the one new key (Docs). mail.*, files.* and
-- spreadsheet.* already exist (20261129000001).
-- ---------------------------------------------------------------------------
INSERT INTO public.integration_capabilities (key, description, permission_class) VALUES
  ('document.read', 'Read the content of a document in a connected document store', 'read')
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Google mappings: capability -> least-privilege Google OAuth scope.
-- Google scopes are full URLs (the form the v2 flow stores on
-- connected_accounts.scopes; cf. calendar.freebusy in 20261112000001).
-- ---------------------------------------------------------------------------
INSERT INTO public.integration_provider_capabilities (provider_key, capability_key, required_scopes) VALUES
  -- Gmail
  ('google', 'mail.list_messages',       ARRAY['https://www.googleapis.com/auth/gmail.readonly']),
  ('google', 'mail.read_message',        ARRAY['https://www.googleapis.com/auth/gmail.readonly']),
  ('google', 'mail.send',                ARRAY['https://www.googleapis.com/auth/gmail.send']),
  -- Google Drive (files.* keys are shared with Microsoft; the scope
  -- sets are per-provider rows and stay disjoint by construction)
  ('google', 'files.list',               ARRAY['https://www.googleapis.com/auth/drive.metadata.readonly']),
  ('google', 'files.read',               ARRAY['https://www.googleapis.com/auth/drive.readonly']),
  ('google', 'files.upload',             ARRAY['https://www.googleapis.com/auth/drive.file']),
  -- Google Docs
  ('google', 'document.read',            ARRAY['https://www.googleapis.com/auth/documents.readonly']),
  -- Google Sheets (spreadsheet.* keys shared with Microsoft)
  ('google', 'spreadsheet.list_sheets',  ARRAY['https://www.googleapis.com/auth/spreadsheets.readonly']),
  ('google', 'spreadsheet.read_range',   ARRAY['https://www.googleapis.com/auth/spreadsheets.readonly']),
  ('google', 'spreadsheet.update_range', ARRAY['https://www.googleapis.com/auth/spreadsheets'])
ON CONFLICT (provider_key, capability_key) DO UPDATE SET required_scopes = EXCLUDED.required_scopes;
