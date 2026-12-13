-- ===========================================================================
-- 20261129000036_media_scoped_screening_grants.sql
--
-- M1 — scoped-worker screening grants (AGENT6-MEDIA-REPORT.md §4, M1+M2).
--
-- The common screening gate (Agent 6, 2c4ad79) wired the Falconsai
-- screening stage into both media delivery paths, but in SCOPED mode —
-- the GPU host's `tugpt_media_worker` identity from 20261129000016 —
-- the ComfyUI lane still cannot screen:
--
--   * migration 20261129000019 grants public.record_media_screening to
--     service_role only, and
--   * public.is_feature_enabled (20260805000013) is likewise
--     service_role only.
--
-- The failure mode is safe but silent: the worker's flag reader
-- resolves an RPC error to false, so screening stays off in scoped
-- mode even if an operator enables both flag rows for an organization.
-- Flag enablement in scoped mode would be a no-op.
--
-- THIS MIGRATION grants EXECUTE on exactly those two public functions
-- to tugpt_media_worker, following the 20261129000016 / 20261129000034
-- convention (REVOKE from the scoped role, then GRANT, so the pair is
-- idempotent and self-documenting):
--
--   * public.record_media_screening(UUID, BIGINT, TEXT, TEXT, NUMERIC,
--     TEXT, TEXT) — the one screening recording authority. The private
--     implementation keeps its service_role-only posture: the scoped
--     client calls the public wrapper, exactly like every other worker
--     lifecycle RPC.
--   * public.is_feature_enabled(UUID, TEXT) — read-only flag
--     resolution. The function ANDs the global row with the per-org
--     row and returns a boolean; granting it exposes no flag state
--     beyond the answer the worker already acts on, and no write path.
--
-- Nothing else changes: no grant is widened for anon, authenticated or
-- PUBLIC (both functions stay revoked from them), service_role keeps
-- its grants untouched, the scoped role still holds ZERO table grants,
-- and screening remains disabled by default — this migration grants
-- the capability to record a decision, it does not enable any flag.
--
-- Companion change in the same commit set: media-scoped-client.ts adds
-- record_media_screening (scalar) and is_feature_enabled to its
-- RPC_ARGS / SCALAR_RPCS allowlist — until both halves land, scoped
-- screening stays silently off.
--
-- Regression: supabase/tests/database/media_screening_scoped_grants.test.sql
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. record_media_screening — scoped worker may record screening outcomes
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION public.record_media_screening(UUID, BIGINT, TEXT, TEXT, NUMERIC, TEXT, TEXT)
  FROM tugpt_media_worker;
GRANT EXECUTE ON FUNCTION public.record_media_screening(UUID, BIGINT, TEXT, TEXT, NUMERIC, TEXT, TEXT)
  TO tugpt_media_worker;

-- ---------------------------------------------------------------------------
-- 2. is_feature_enabled — scoped worker may resolve feature flags
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION public.is_feature_enabled(UUID, TEXT)
  FROM tugpt_media_worker;
GRANT EXECUTE ON FUNCTION public.is_feature_enabled(UUID, TEXT)
  TO tugpt_media_worker;
