-- D-M2 DECIDED (paul, 2026-12-15): OneDrive and SharePoint get SEPARATE
-- capability keys.
--
-- Until this migration, SharePoint access rode the files.* mappings:
-- files.list / files.read / files.upload all required Sites.Read.All
-- alongside the drive scopes, because Graph offers no narrower DELEGATED
-- scope for reading SharePoint site drives (Sites.Selected is
-- application-only). The cost of that coupling fell on the wrong user: a
-- customer connecting ONLY OneDrive was asked to consent to
-- SharePoint-wide access, and the chat picker (list_chat_capabilities,
-- ALL-of over required_scopes) showed the files capabilities as
-- requires_connection until the Sites scope was granted too — even
-- though every OneDrive call would have succeeded on Files.Read alone.
--
-- This migration separates the surfaces:
--   * files.* becomes OneDrive-only: Files.Read / Files.ReadWrite, no
--     Sites scope anywhere in its rows.
--   * sharepoint.* is new: list / read (read class) and upload (write
--     class, registered with NO tool, like every write capability).
--     Its mappings carry the Sites scopes explicitly, so SharePoint
--     consent is its own capability-specific, consent-gated step —
--     requested only when a customer connects SharePoint, never as a
--     side effect of connecting OneDrive.
--   * sharepoint.upload declares Sites.ReadWrite.All: the 20261129000011
--     audit noted a SharePoint upload under Sites.Read.All (read) would
--     fail at Graph, and declined to widen a WRITE scope inside the
--     shared files.upload row. With SharePoint as its own explicit
--     capability key (paul's D-M2 decision), the write pair is declared
--     on the SharePoint row where it belongs. The capability has no tool
--     and is never requested until the write slice is approved.
--
-- Runtime pairing (same wave, packages/connect-runtime): the files
-- tools registered for chat are pinned to the personal drive and accept
-- Files.Read only; the new sharepoint tools are pinned to site drives
-- and accept Sites.Read.All only. The scope sets a OneDrive-only
-- connection is ever asked for, and the sets that unlock SharePoint,
-- are therefore disjoint in the Sites scopes at every layer: connect
-- union, picker ALL-of, and runtime ANY-of.
--
-- Data only, same registry tables, same re-runnable pattern as
-- 20261129000001 / 20261129000011. is_available is untouched (stays
-- false): rollout flips providers, never a seed migration. Numbering:
-- 20261129000035-38 are taken on the integration line (Batch 12 media /
-- tool-result migrations and the desktop-auth code store), so this
-- correction takes the next free identifier.

-- ---------------------------------------------------------------------------
-- Capability catalogue: the SharePoint keys (provider-independent)
-- ---------------------------------------------------------------------------
INSERT INTO public.integration_capabilities (key, description, permission_class) VALUES
  ('sharepoint.list',   'List files and folders in a SharePoint site drive',            'read'),
  ('sharepoint.read',   'Read the content or metadata of a file in a SharePoint site drive', 'read'),
  ('sharepoint.upload', 'Upload a file to a SharePoint site drive',                     'write')
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Microsoft mappings: OneDrive rows lose the Sites scopes; SharePoint
-- rows carry them explicitly.
-- ---------------------------------------------------------------------------
INSERT INTO public.integration_provider_capabilities (provider_key, capability_key, required_scopes) VALUES
  -- OneDrive: the signed-in user's own drive, nothing wider.
  ('microsoft', 'files.list',              ARRAY['Files.Read']),
  ('microsoft', 'files.read',              ARRAY['Files.Read']),
  ('microsoft', 'files.upload',            ARRAY['Files.ReadWrite']),
  -- SharePoint: site drives. Files.Read addresses the drive items;
  -- Sites.Read.All is the Graph-forced delegated minimum for reading
  -- site drives, now scoped to the SharePoint capabilities alone.
  ('microsoft', 'sharepoint.list',         ARRAY['Files.Read', 'Sites.Read.All']),
  ('microsoft', 'sharepoint.read',         ARRAY['Files.Read', 'Sites.Read.All']),
  ('microsoft', 'sharepoint.upload',       ARRAY['Files.ReadWrite', 'Sites.ReadWrite.All'])
ON CONFLICT (provider_key, capability_key) DO UPDATE SET required_scopes = EXCLUDED.required_scopes;
