-- pgTAP for the B-7 approval functions (dev DB only — NOT production).
-- Covers role gating, TTL validation, cross-tenant rejection, single-use
-- (replay), revocation, and per-argument scoping.
--
-- Remediated 2026-12-11 (Batch 09, F-30): this file still called the original
-- 20261115000005 signatures and was missed by every local runner (all scoped
-- to supabase/tests/database/; the Supabase CLI collects supabase/tests/
-- recursively, so CI ran it and it failed). Current signatures, mirrored from
-- the database/ suite's call sites (mcp_approval_audit.test.sql):
--   record_tool_approval(org, connection, capability, sha256, ttl, thread_id)
--     — 20261115000019/20: thread-bound; the requester is the thread owner,
--       derived server-side, never client-supplied. Returns (id, expires_at).
--   revoke_tool_approval(org, approval_id)
--     — 20261115000008: revokes exactly one approval by its unique id.
--   claim_tool_approval_audited(org, connection, capability, sha256,
--       thread_id, source) RETURNS (claimed, reason)
--     — since 20261120000010 the unaudited claim_tool_approval is not
--       user-callable (EXECUTE revoked from authenticated); users claim
--       through the audited claim, as the database/ suite does.
-- Assertion 10 restructuring (property preserved, strengthened): the original
-- sequence revoked a 'c' approval that had never been recorded, so its claim
-- was refused for absence. The remediated sequence records 'c', revokes it
-- (by id), and the claim is then refused specifically for revocation
-- (reason CLAIM_AFTER_REVOKE).
BEGIN;
SELECT plan(12);

-- Fixtures (as postgres) ----------------------------------------------------
INSERT INTO auth.users (id, email) VALUES
  ('7a000000-0000-4000-8000-000000000001', 'ta-owner@example.test'),
  ('7a000000-0000-4000-8000-000000000002', 'ta-member@example.test'),
  ('7a000000-0000-4000-8000-000000000003', 'ta-foreign@example.test');
INSERT INTO public.organizations (id, name, slug) VALUES
  ('7b000000-0000-4000-8000-000000000001', 'Approvals Org A', 'approvals-org-a-test'),
  ('7b000000-0000-4000-8000-000000000002', 'Approvals Org B', 'approvals-org-b-test');
INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
  ('7b000000-0000-4000-8000-000000000001', '7a000000-0000-4000-8000-000000000001', 'owner'),
  ('7b000000-0000-4000-8000-000000000001', '7a000000-0000-4000-8000-000000000002', 'agent'),
  ('7b000000-0000-4000-8000-000000000002', '7a000000-0000-4000-8000-000000000003', 'owner');
INSERT INTO public.external_tool_endpoints (id, organization_id, kind, url, display_name, status) VALUES
  ('7c000000-0000-4000-8000-000000000001', '7b000000-0000-4000-8000-000000000001', 'mcp', 'https://mcp.example.test/rpc', 'Approvals MCP', 'active');
INSERT INTO public.external_tool_snapshots (id, organization_id, endpoint_id, version, content_sha256) VALUES
  ('7d000000-0000-4000-8000-000000000001', '7b000000-0000-4000-8000-000000000001', '7c000000-0000-4000-8000-000000000001', 1, repeat('0', 64));
INSERT INTO public.external_tools (organization_id, snapshot_id, name, description, input_schema, permission_class) VALUES
  ('7b000000-0000-4000-8000-000000000001', '7d000000-0000-4000-8000-000000000001', 'write', 'w', '{}'::jsonb, 'write');
-- Approve only after the tools exist (approved snapshots are immutable).
UPDATE public.external_tool_snapshots SET approved_by = '7a000000-0000-4000-8000-000000000001', approved_at = now()
  WHERE id = '7d000000-0000-4000-8000-000000000001';
-- The member's chat thread: the member is the requester of every approval.
INSERT INTO public.chat_threads (id, organization_id, owner_user_id, model_key) VALUES
  ('7f000000-0000-4000-8000-000000000001', '7b000000-0000-4000-8000-000000000001', '7a000000-0000-4000-8000-000000000002', 'demo');

-- Setup: the owner records the approval for argument hash 'a' that the
-- scoping / cross-tenant / single-use assertions below operate on.
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000001","role":"authenticated"}';
SELECT public.record_tool_approval('7b000000-0000-4000-8000-000000000001', '7c000000-0000-4000-8000-000000000001',
  'external.write', repeat('a', 64), 600, '7f000000-0000-4000-8000-000000000001');
RESET ROLE;

-- role_gated(): record/revoke raise for a non-owner/admin.
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000002","role":"authenticated"}';
SELECT throws_ok(
  $$SELECT public.record_tool_approval('7b000000-0000-4000-8000-000000000001', '7c000000-0000-4000-8000-000000000001', 'external.write', repeat('a', 64), 60, '7f000000-0000-4000-8000-000000000001')$$,
  '42501', 'FORBIDDEN', 'non-owner record is refused');
SELECT throws_ok(
  $$SELECT public.revoke_tool_approval('7b000000-0000-4000-8000-000000000001',
    (SELECT id FROM public.tool_approvals WHERE arguments_sha256 = repeat('a', 64)))$$,
  '42501', 'FORBIDDEN', 'non-owner revoke is refused');
RESET ROLE;

-- ttl_validation(): zero/negative and >3600 are refused.
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000001","role":"authenticated"}';
SELECT throws_ok(
  $$SELECT public.record_tool_approval('7b000000-0000-4000-8000-000000000001', '7c000000-0000-4000-8000-000000000001', 'external.write', repeat('a', 64), 0, '7f000000-0000-4000-8000-000000000001')$$,
  '22023', 'INVALID_TTL', 'zero TTL is refused');
SELECT throws_ok(
  $$SELECT public.record_tool_approval('7b000000-0000-4000-8000-000000000001', '7c000000-0000-4000-8000-000000000001', 'external.write', repeat('a', 64), 9999, '7f000000-0000-4000-8000-000000000001')$$,
  '22023', 'INVALID_TTL', 'oversized TTL is refused');
RESET ROLE;

-- Claims run as the requester (the thread-owning member) through the audited
-- claim, the only user-callable claim path since 20261120000010.
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000002","role":"authenticated"}';

-- arguments_scoping(): a different argument hash is not claimed.
SELECT is(
  (SELECT row(claimed, reason)::text FROM public.claim_tool_approval_audited('7b000000-0000-4000-8000-000000000001', '7c000000-0000-4000-8000-000000000001', 'external.write', repeat('b', 64), '7f000000-0000-4000-8000-000000000001', 'approved_call')),
  '(f,ARGUMENTS_MISMATCH)', 'different arguments are not claimed');

-- cross_tenant(): membership check rejects a foreign org.
SET LOCAL request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000003","role":"authenticated"}';
SELECT is(
  (SELECT row(claimed, reason)::text FROM public.claim_tool_approval_audited('7b000000-0000-4000-8000-000000000001', '7c000000-0000-4000-8000-000000000001', 'external.write', repeat('a', 64), '7f000000-0000-4000-8000-000000000001', 'approved_call')),
  '(f,FORBIDDEN)', 'cross-tenant claim is refused');
SET LOCAL request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000002","role":"authenticated"}';

-- single_use(): one approval, claimed once.
SELECT is(
  (SELECT row(claimed, reason)::text FROM public.claim_tool_approval_audited('7b000000-0000-4000-8000-000000000001', '7c000000-0000-4000-8000-000000000001', 'external.write', repeat('a', 64), '7f000000-0000-4000-8000-000000000001', 'approved_call')),
  '(t,OK)', 'an unused approval is claimed once');
SELECT is(
  (SELECT row(claimed, reason)::text FROM public.claim_tool_approval_audited('7b000000-0000-4000-8000-000000000001', '7c000000-0000-4000-8000-000000000001', 'external.write', repeat('a', 64), '7f000000-0000-4000-8000-000000000001', 'approved_call')),
  '(f,ALREADY_USED)', 'a consumed approval cannot be claimed again');
RESET ROLE;

-- revocation(): a revoked approval cannot be claimed.
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000001","role":"authenticated"}';
SELECT is(
  public.revoke_tool_approval('7b000000-0000-4000-8000-000000000001', '7e000000-0000-4000-8000-000000000099'),
  false, 'revoking a non-existent approval returns false');
-- Record an approval for hash 'c' and revoke it (by id), so the claim below
-- is refused for revocation itself, not for absence.
SELECT public.record_tool_approval('7b000000-0000-4000-8000-000000000001', '7c000000-0000-4000-8000-000000000001',
  'external.write', repeat('c', 64), 600, '7f000000-0000-4000-8000-000000000001');
SELECT public.revoke_tool_approval('7b000000-0000-4000-8000-000000000001',
  (SELECT id FROM public.tool_approvals WHERE arguments_sha256 = repeat('c', 64)));
SET LOCAL request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000002","role":"authenticated"}';
SELECT is(
  (SELECT row(claimed, reason)::text FROM public.claim_tool_approval_audited('7b000000-0000-4000-8000-000000000001', '7c000000-0000-4000-8000-000000000001', 'external.write', repeat('c', 64), '7f000000-0000-4000-8000-000000000001', 'approved_call')),
  '(f,CLAIM_AFTER_REVOKE)', 'a revoked approval cannot be claimed');
RESET ROLE;

-- multiple_approvals(): distinct explicit authorizations are independently claimable.
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claims = '{"sub":"7a000000-0000-4000-8000-000000000001","role":"authenticated"}';
SELECT lives_ok(
  $$SELECT public.record_tool_approval('7b000000-0000-4000-8000-000000000001', '7c000000-0000-4000-8000-000000000001', 'external.write', repeat('d', 64), 60, '7f000000-0000-4000-8000-000000000001')$$,
  'first explicit approval');
SELECT lives_ok(
  $$SELECT public.record_tool_approval('7b000000-0000-4000-8000-000000000001', '7c000000-0000-4000-8000-000000000001', 'external.write', repeat('d', 64), 60, '7f000000-0000-4000-8000-000000000001')$$,
  'second explicit approval');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
