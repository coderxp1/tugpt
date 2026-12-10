-- Backend runtime hardening (R3): DEADLINE_EXCEEDED joins the audit outcome
-- vocabulary (migration 20261129000010). A tool call refused because its turn
-- deadline passed — or its caller aborted — is no longer conflated with
-- TOOL_ERROR ("the tool ran and reported an error"). MCP side: both the
-- mcp_tool_calls CHECK constraint and the record_mcp_tool_call allow-list
-- must accept it, every existing outcome must stay accepted, unknown
-- outcomes must stay rejected, and the RPC's privileges must not widen.
-- Connect side: record_connect_tool_call takes the coarse outcome plus the
-- precise error_code; the pair ('failed', 'DEADLINE_EXCEEDED') the chat
-- layer's auditOutcome produces must persist, and the error_code pattern
-- must still reject malformed codes. Real Postgres.
BEGIN;
SELECT plan(12);

-- ---- MCP side (fixtures mirror mcp_tool_error_outcome.test.sql) ----
INSERT INTO auth.users (id, email) VALUES ('d3000000-0000-4000-8000-0000000000a1', 'd3-owner@example.test');
INSERT INTO public.profiles (id, email) VALUES ('d3000000-0000-4000-8000-0000000000a1', 'd3-owner@example.test') ON CONFLICT (id) DO NOTHING;
INSERT INTO public.organizations (id, name, slug) VALUES ('d3000000-0000-4000-8000-00000000000a', 'D3 Org', 'd3-org');
INSERT INTO public.organization_members (organization_id, user_id, role)
  VALUES ('d3000000-0000-4000-8000-00000000000a', 'd3000000-0000-4000-8000-0000000000a1', 'owner') ON CONFLICT DO NOTHING;
INSERT INTO public.external_tool_endpoints (id, organization_id, kind, url, display_name, status)
  VALUES ('d3000000-0000-4000-8000-0000000e000a', 'd3000000-0000-4000-8000-00000000000a', 'mcp', 'https://d3.example.test/mcp', 'D3', 'active');
INSERT INTO public.external_tool_snapshots (id, organization_id, endpoint_id, version, content_sha256)
  VALUES ('d3000000-0000-4000-8000-00000000500a', 'd3000000-0000-4000-8000-00000000000a', 'd3000000-0000-4000-8000-0000000e000a', 1, repeat('6',64));
INSERT INTO public.external_tools (organization_id, snapshot_id, name, description, input_schema, permission_class)
  VALUES ('d3000000-0000-4000-8000-00000000000a', 'd3000000-0000-4000-8000-00000000500a', 'get-sum', 'sum', '{"type":"object"}', 'write');
UPDATE public.external_tool_snapshots SET approved_by = 'd3000000-0000-4000-8000-0000000000a1', approved_at = now()
 WHERE id = 'd3000000-0000-4000-8000-00000000500a';

CREATE FUNCTION pg_temp.rec(o text) RETURNS void LANGUAGE sql AS $f$
  SELECT public.record_mcp_tool_call('d3000000-0000-4000-8000-00000000000a', 'd3000000-0000-4000-8000-0000000e000a',
    'd3000000-0000-4000-8000-0000000000a1', 'external.get-sum', o, o, 5, repeat('a',64)) $f$;
GRANT EXECUTE ON FUNCTION pg_temp.rec(text) TO service_role;

SET LOCAL ROLE service_role;
SELECT lives_ok($$SELECT pg_temp.rec('DEADLINE_EXCEEDED')$$, 'D1: RPC accepts DEADLINE_EXCEEDED');
RESET ROLE;
SELECT is((SELECT count(*)::int FROM public.mcp_tool_calls WHERE endpoint_id = 'd3000000-0000-4000-8000-0000000e000a' AND outcome = 'DEADLINE_EXCEEDED'), 1,
  'D2: DEADLINE_EXCEEDED row persisted');
SET LOCAL ROLE service_role;
SELECT throws_ok($$SELECT pg_temp.rec('BOGUS')$$, '22023', 'INVALID_OUTCOME', 'D3: RPC still rejects unknown outcomes');
SELECT lives_ok($$SELECT pg_temp.rec(o) FROM unnest(ARRAY['ok','UNKNOWN_TOOL','POLICY_DISABLED','CONNECTION_NOT_FOUND','PROVIDER_MISMATCH',
  'CONNECTION_NOT_ACTIVE','REAUTHORIZATION_REQUIRED','SCOPE_MISSING','NOT_GRANTED','APPROVAL_REQUIRED','INVALID_ARGUMENTS','PROVIDER_UNAVAILABLE',
  'TOOL_ERROR','OUTPUT_TOO_LARGE','CALL_BUDGET_EXCEEDED','INTERNAL']) AS o$$, 'D4: every pre-existing outcome still accepted');
RESET ROLE;
SELECT lives_ok($$INSERT INTO public.mcp_tool_calls (organization_id, actor_user_id, endpoint_id, capability, outcome, duration_ms, arguments_sha256)
  VALUES ('d3000000-0000-4000-8000-00000000000a', 'd3000000-0000-4000-8000-0000000000a1', 'd3000000-0000-4000-8000-0000000e000a',
          'external.get-sum', 'DEADLINE_EXCEEDED', 1, repeat('b',64))$$, 'D5: CHECK constraint accepts DEADLINE_EXCEEDED');
SELECT throws_ok($$INSERT INTO public.mcp_tool_calls (organization_id, actor_user_id, endpoint_id, capability, outcome, duration_ms, arguments_sha256)
  VALUES ('d3000000-0000-4000-8000-00000000000a', 'd3000000-0000-4000-8000-0000000000a1', 'd3000000-0000-4000-8000-0000000e000a',
          'external.get-sum', 'BOGUS', 1, repeat('b',64))$$, '23514', NULL, 'D6: CHECK constraint still rejects unknown outcomes');
SELECT ok(NOT has_function_privilege('anon', 'public.record_mcp_tool_call(uuid,uuid,uuid,text,text,text,integer,text)', 'EXECUTE'), 'D7: anon cannot execute');
SELECT ok(NOT has_function_privilege('authenticated', 'public.record_mcp_tool_call(uuid,uuid,uuid,text,text,text,integer,text)', 'EXECUTE'), 'D8: authenticated cannot execute');
SELECT ok((SELECT prosecdef AND proconfig @> ARRAY['search_path=pg_catalog'] FROM pg_proc
  WHERE oid = 'public.record_mcp_tool_call(uuid,uuid,uuid,text,text,text,integer,text)'::regprocedure), 'D9: SECURITY DEFINER, search_path pinned');

-- ---- Connect side: the ('failed', 'DEADLINE_EXCEEDED') pair persists ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims','{"sub":"d3000000-0000-4000-8000-0000000000a1","role":"authenticated"}',true);
SELECT ok(public.record_connect_tool_call('d3000000-0000-4000-8000-00000000000a', NULL, 'calendar.find_availability', 'google', NULL,
  'failed', 'DEADLINE_EXCEEDED', 7, repeat('c',64)) IS NOT NULL, 'C1: member records a deadline refusal');
SELECT is((SELECT error_code FROM public.connect_tool_calls WHERE organization_id = 'd3000000-0000-4000-8000-00000000000a'),
  'DEADLINE_EXCEEDED', 'C2: error_code persisted verbatim, bound to the caller''s org');
SELECT throws_ok($$SELECT public.record_connect_tool_call('d3000000-0000-4000-8000-00000000000a', NULL, 'calendar.find_availability', 'google', NULL,
  'failed', 'deadline_exceeded', 1, repeat('d',64))$$, '23514', NULL, 'C3: malformed (lowercase) error_code still rejected by the column pattern');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
