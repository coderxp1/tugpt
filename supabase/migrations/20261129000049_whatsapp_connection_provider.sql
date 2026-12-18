-- ===========================================================================
-- whatsapp_connections gains an explicit provider discriminator.
--
-- Migration: 20261129000049_whatsapp_connection_provider.sql
-- Coordinator-assigned identifier 20261129000049 (OpenWA provider contract,
-- Agent 2; decisions D1-D4 in OPENWA-AGENT4-RUNTIME.md). Append-only; no
-- earlier migration is modified.
--
-- ---------------------------------------------------------------------------
-- WHY
-- ---------------------------------------------------------------------------
--
-- Until now TuGPT had exactly one WhatsApp provider, and the fact was
-- implicit everywhere it mattered:
--
--   * whatsapp_connections carried no provider column at all. A row WAS a
--     Meta connection by construction: provider_phone_number_id is Meta's
--     phone_number_id (20260804000002), resolved by the ingest RPC purely
--     on that identifier.
--   * The provider vocabulary existed one layer down: webhook_events.provider
--     (20260804000003) is TEXT NOT NULL DEFAULT 'meta', and the webhook
--     route passes the literal 'meta' to ingest_whatsapp_message_event.
--
-- OpenWA (the self-hosted gateway; adapter skeleton in
-- apps/web/src/lib/whatsapp-openwa.ts) is the second provider. Its
-- normalizer already emits events in the shared shape with provider
-- 'openwa', and its providerConnectionIdentifier is the gateway session
-- id -- which lands in provider_phone_number_id when an OpenWA connection
-- row is written, because that column is the identifier the ingest RPC
-- and the inbound gate resolve connections by. Without a discriminator
-- on the connection row itself, nothing in the database can say which
-- provider a connection belongs to: routing, status and lifecycle code
-- would have to guess from the identifier's shape, and a Meta identifier
-- and a gateway session id are both opaque strings.
--
-- ---------------------------------------------------------------------------
-- THE DEFAULT IS A TRUTHFUL BACKFILL, NOT A PLACEHOLDER
-- ---------------------------------------------------------------------------
--
-- Every row that can exist at the moment this migration runs is a Meta
-- connection, so DEFAULT 'meta' states a fact about those rows rather
-- than papering over unknown data:
--
--   * The only connection-creation shape in the codebase writes Meta
--     phone_number_ids (the column's own length/unique constraints and
--     the Meta onboarding flow that fills it).
--   * The OpenWA adapter creates NO whatsapp_connections rows: it is a
--     client + webhook-ingestion skeleton behind the outbound kill
--     switch, with no provisioning write path into this table.
--   * webhook_events.provider has defaulted to 'meta' since
--     20260804000003 for the same reason: there was no second provider
--     whose events those rows could have carried.
--
-- The vocabulary is deliberately the webhook_events vocabulary --
-- 'meta' | 'openwa' -- so a connection row and the events it carries
-- name their provider identically. The CHECK constraint makes the
-- vocabulary closed: a third provider is a migration, not a typo away.
--
-- ---------------------------------------------------------------------------
-- WHAT THIS MIGRATION DELIBERATELY DOES NOT DO
-- ---------------------------------------------------------------------------
--
--   * No behaviour change. No function, policy or trigger is created,
--     replaced or dropped; the ingest RPC, the inbound gate and the Meta
--     webhook route are untouched and keep passing provider 'meta' as
--     literals, which remains correct for every row they can resolve.
--   * No data rewrite beyond the column default filling existing rows,
--     and no change to provider_phone_number_id semantics: for 'meta'
--     rows it is Meta's phone_number_id; for future 'openwa' rows it is
--     the gateway session id. The column name is historical; renaming it
--     would churn every consumer for no behavioural gain.
--   * No provider/connection consistency enforcement in the ingest RPC.
--     The RPC resolves by the globally-unique provider_phone_number_id,
--     so an event cannot land on another provider's connection unless
--     identifiers collide across providers; making the RPC refuse a
--     provider mismatch is a separate, separately-reviewed hardening.
-- ===========================================================================

ALTER TABLE public.whatsapp_connections
  ADD COLUMN provider TEXT NOT NULL DEFAULT 'meta';

ALTER TABLE public.whatsapp_connections
  ADD CONSTRAINT whatsapp_connections_provider_vocabulary
  CHECK (provider IN ('meta', 'openwa'));

-- Provider-scoped connection resolution: the discriminator and the
-- provider identifier are read together by routing/status code, and a
-- future provider-aware resolver filters on exactly this pair. (The
-- existing unique index on provider_phone_number_id alone still stands;
-- identifiers remain globally unique across providers.)
CREATE INDEX idx_whatsapp_connections_provider_identifier
  ON public.whatsapp_connections (provider, provider_phone_number_id);

COMMENT ON COLUMN public.whatsapp_connections.provider IS
  'WhatsApp provider discriminator: ''meta'' (Meta Cloud API; '
  'provider_phone_number_id is Meta''s phone_number_id) or ''openwa'' '
  '(self-hosted OpenWA gateway; provider_phone_number_id is the gateway '
  'session id). Same vocabulary as webhook_events.provider. Existing '
  'rows are ''meta'' by the column default, which is a truthful backfill: '
  'no OpenWA connection rows could exist before this migration.';
