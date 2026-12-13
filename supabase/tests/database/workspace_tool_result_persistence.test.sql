-- workspace_tool_result_persistence.test.sql — 20261129000035 (Agent 4,
-- Wave 1): structured tool results persist in chat_messages.tool_result,
-- written only through the recreated server-authored-message RPCs
-- (p_tool_result appended, old signatures dropped — never overloaded) and
-- read back only through the caller's org-scoped RLS reads. The CHECKs
-- mirror the app bounds in lib/chat/tool-result.ts (v:1 shape, kind
-- json|text, text data is a string, 32_768 + 1_024 serialized cap).
BEGIN;
SELECT plan(44);

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at,
  raw_app_meta_data, raw_user_meta_data, is_super_admin, confirmation_token, recovery_token, email_change_token_new, email_change) VALUES
 ('00000000-0000-0000-0000-000000000000','e8111111-1111-4111-8111-111111111111','authenticated','authenticated','ws_tr_owner_a@example.com','',now(),now(),now(),'{}','{}',false,'','','',''),
 ('00000000-0000-0000-0000-000000000000','e8222222-2222-4222-8222-222222222222','authenticated','authenticated','ws_tr_member_a@example.com','',now(),now(),now(),'{}','{}',false,'','','',''),
 ('00000000-0000-0000-0000-000000000000','e8333333-3333-4333-8333-333333333333','authenticated','authenticated','ws_tr_owner_b@example.com','',now(),now(),now(),'{}','{}',false,'','','','');
INSERT INTO public.organizations (id, name, slug) VALUES
 ('e8a00000-0000-4000-8000-00000000000a','ToolResult A','ws-tr-a'), ('e8b00000-0000-4000-8000-00000000000b','ToolResult B','ws-tr-b');
INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
 ('e8a00000-0000-4000-8000-00000000000a','e8111111-1111-4111-8111-111111111111','owner'),
 ('e8a00000-0000-4000-8000-00000000000a','e8222222-2222-4222-8222-222222222222','agent'),
 ('e8b00000-0000-4000-8000-00000000000b','e8333333-3333-4333-8333-333333333333','owner');
INSERT INTO public.chat_threads (id, organization_id, owner_user_id, title, model_key, archived_at) VALUES
 ('e8700000-0000-4000-8000-0000000000a1','e8a00000-0000-4000-8000-00000000000a','e8222222-2222-4222-8222-222222222222','Open','it-model',NULL),
 ('e8700000-0000-4000-8000-0000000000b1','e8b00000-0000-4000-8000-00000000000b','e8333333-3333-4333-8333-333333333333','B','it-model',NULL);

-- Runs the recreated RPCs AS sso_control (pgTAP is not resolvable by that role).
CREATE FUNCTION pg_temp.ctl(p_org uuid, p_user uuid, p_thread uuid, p_role text, p_content text DEFAULT 'server text',
  p_cap text DEFAULT NULL, p_tr jsonb DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql AS $f$
DECLARE v_prev text := current_user; v jsonb;
BEGIN
  PERFORM set_config('role', 'sso_control', true);
  v := public.append_chat_message_server(p_org, p_user, p_thread, p_role, p_content, 'complete', 'it-model', '[]'::jsonb, p_cap, '[]'::jsonb, false, p_tr);
  PERFORM set_config('role', v_prev, true);
  RETURN v;
END $f$;
CREATE FUNCTION pg_temp.ctl_turn(p_org uuid, p_user uuid, p_thread uuid, p_turn uuid, p_role text, p_content text DEFAULT 'server text',
  p_cap text DEFAULT NULL, p_tr jsonb DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql AS $f$
DECLARE v_prev text := current_user; v jsonb;
BEGIN
  PERFORM set_config('role', 'sso_control', true);
  v := public.append_chat_turn_message_server(p_org, p_user, p_thread, p_turn, p_role, p_content, 'complete', 'it-model', '[]'::jsonb, p_cap, '[]'::jsonb, false, p_tr);
  PERFORM set_config('role', v_prev, true);
  RETURN v;
END $f$;

-- Column and grants (as postgres).
SELECT col_type_is('public', 'chat_messages', 'tool_result', 'jsonb', 'tool_result is jsonb'); -- 1
SELECT col_is_null('public', 'chat_messages', 'tool_result', 'tool_result is nullable (existing rows keep NULL)'); -- 2
SELECT ok(has_column_privilege('authenticated', 'public.chat_messages', 'tool_result', 'SELECT'),
  'authenticated reads tool_result (the RLS read path)'); -- 3
SELECT ok(NOT has_column_privilege('authenticated', 'public.chat_messages', 'tool_result', 'INSERT')
  AND NOT has_column_privilege('authenticated', 'public.chat_messages', 'tool_result', 'UPDATE'),
  'authenticated cannot write tool_result directly (RPC-only writes)'); -- 4

-- The validator mirrors the app bounds and never returns NULL.
SELECT is(private.valid_tool_result(NULL), true, 'validator: SQL NULL is valid (no stored result)'); -- 5
SELECT is(private.valid_tool_result('{"v":1,"ok":true,"kind":"json","data":{"events":[]}}'::jsonb), true,
  'validator: a json result passes'); -- 6
SELECT is(private.valid_tool_result('{"v":1,"ok":false,"code":"DENIED","kind":"text","data":"denied","truncated":true}'::jsonb), true,
  'validator: a text result with code and truncated passes'); -- 7
SELECT ok(NOT private.valid_tool_result('{"v":2,"ok":true,"kind":"json","data":{}}'::jsonb),
  'validator: a newer version is rejected'); -- 8
SELECT ok(NOT private.valid_tool_result('{"v":1,"ok":"yes","kind":"json","data":{}}'::jsonb),
  'validator: ok must be boolean'); -- 9
SELECT ok(NOT private.valid_tool_result('{"v":1,"ok":true,"kind":"xml","data":{}}'::jsonb),
  'validator: kind is json or text only'); -- 10
SELECT ok(NOT private.valid_tool_result('{"v":1,"ok":true,"kind":"json"}'::jsonb),
  'validator: data is required'); -- 11
SELECT ok(NOT private.valid_tool_result('{"v":1,"ok":false,"code":7,"kind":"text","data":"x"}'::jsonb),
  'validator: code must be a string'); -- 12
SELECT ok(NOT private.valid_tool_result('{"v":1,"ok":true,"kind":"text","data":"x","truncated":"yes"}'::jsonb),
  'validator: truncated must be boolean'); -- 13
SELECT ok(NOT private.valid_tool_result('{"v":1,"ok":true,"kind":"text","data":42}'::jsonb),
  'validator: text data must be a string'); -- 14
SELECT ok(NOT private.valid_tool_result('{"v":1,"ok":true,"kind":"json","data":{},"extra":1}'::jsonb),
  'validator: no keys beyond the stored shape'); -- 15
SELECT ok(NOT private.valid_tool_result('[{"v":1}]'::jsonb), 'validator: top level must be an object'); -- 16
SELECT ok(NOT private.valid_tool_result(jsonb_build_object('v',1,'ok',true,'kind','text','data',repeat('x',34000))),
  'validator: the serialized cap (32_768 + 1_024) is enforced'); -- 17
SELECT is(private.valid_tool_result('{}'::jsonb), false, 'validator: an empty object is false, never NULL'); -- 18

-- Table CHECKs apply to direct writes too.
SELECT lives_ok($$INSERT INTO public.chat_messages (thread_id, organization_id, role, content, capability_key, tool_result)
  VALUES ('e8700000-0000-4000-8000-0000000000a1','e8a00000-0000-4000-8000-00000000000a','tool','Google Calendar responded','calendar.find_availability',
          '{"v":1,"ok":true,"kind":"json","data":{"events":[]}}')$$,
  'a tool message may carry a valid tool_result'); -- 19
SELECT throws_ok($$INSERT INTO public.chat_messages (thread_id, organization_id, role, content, tool_result)
  VALUES ('e8700000-0000-4000-8000-0000000000a1','e8a00000-0000-4000-8000-00000000000a','assistant','forged',
          '{"v":1,"ok":true,"kind":"json","data":{}}')$$,
  '23514', NULL, 'an assistant message may not carry a tool_result'); -- 20
SELECT throws_ok($$INSERT INTO public.chat_messages (thread_id, organization_id, role, content, tool_result)
  VALUES ('e8700000-0000-4000-8000-0000000000a1','e8a00000-0000-4000-8000-00000000000a','user','forged',
          '{"v":1,"ok":true,"kind":"json","data":{}}')$$,
  '23514', NULL, 'a user message may not carry a tool_result'); -- 21
SELECT throws_ok($$INSERT INTO public.chat_messages (thread_id, organization_id, role, content, tool_result)
  VALUES ('e8700000-0000-4000-8000-0000000000a1','e8a00000-0000-4000-8000-00000000000a','tool','x',
          '{"v":99,"ok":true,"kind":"json","data":{}}')$$,
  '23514', NULL, 'a malformed tool_result is rejected by the CHECK'); -- 22
SELECT throws_ok($$INSERT INTO public.chat_messages (thread_id, organization_id, role, content, tool_result)
  SELECT 'e8700000-0000-4000-8000-0000000000a1','e8a00000-0000-4000-8000-00000000000a','tool','x',
          jsonb_build_object('v',1,'ok',true,'kind','text','data',repeat('x',34000))$$,
  '23514', NULL, 'an oversized tool_result is rejected by the CHECK'); -- 23

-- Recreated RPCs: shape, ownership posture, grants; old signatures are gone.
SELECT ok((SELECT prosecdef AND provolatile = 'v' AND proconfig @> ARRAY['search_path=pg_catalog'] FROM pg_proc
  WHERE oid = 'public.append_chat_message_server(uuid,uuid,uuid,text,text,text,text,jsonb,text,jsonb,boolean,jsonb)'::regprocedure),
  'append RPC (recreated): SECURITY DEFINER, VOLATILE, pinned search_path'); -- 24
SELECT ok((SELECT prosecdef AND provolatile = 'v' AND proconfig @> ARRAY['search_path=pg_catalog'] FROM pg_proc
  WHERE oid = 'public.append_chat_turn_message_server(uuid,uuid,uuid,uuid,text,text,text,text,jsonb,text,jsonb,boolean,jsonb)'::regprocedure),
  'turn RPC (recreated): SECURITY DEFINER, VOLATILE, pinned search_path'); -- 25
SELECT ok(to_regprocedure('public.append_chat_message_server(uuid,uuid,uuid,text,text,text,text,jsonb,text,jsonb,boolean)') IS NULL,
  'the pre-035 append signature is dropped (recreated, not overloaded)'); -- 26
SELECT ok(to_regprocedure('public.append_chat_turn_message_server(uuid,uuid,uuid,uuid,text,text,text,text,jsonb,text,jsonb,boolean)') IS NULL,
  'the pre-035 turn signature is dropped (recreated, not overloaded)'); -- 27
SELECT ok(has_function_privilege('sso_control','public.append_chat_message_server(uuid,uuid,uuid,text,text,text,text,jsonb,text,jsonb,boolean,jsonb)','EXECUTE')
  AND has_function_privilege('service_role','public.append_chat_message_server(uuid,uuid,uuid,text,text,text,text,jsonb,text,jsonb,boolean,jsonb)','EXECUTE')
  AND NOT has_function_privilege('authenticated','public.append_chat_message_server(uuid,uuid,uuid,text,text,text,text,jsonb,text,jsonb,boolean,jsonb)','EXECUTE')
  AND NOT has_function_privilege('anon','public.append_chat_message_server(uuid,uuid,uuid,text,text,text,text,jsonb,text,jsonb,boolean,jsonb)','EXECUTE')
  AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                  WHERE p.oid = 'public.append_chat_message_server(uuid,uuid,uuid,text,text,text,text,jsonb,text,jsonb,boolean,jsonb)'::regprocedure AND x.grantee = 0),
  'append RPC: sso_control and service_role only; authenticated, anon, PUBLIC no'); -- 28
SELECT ok(has_function_privilege('sso_control','public.append_chat_turn_message_server(uuid,uuid,uuid,uuid,text,text,text,text,jsonb,text,jsonb,boolean,jsonb)','EXECUTE')
  AND has_function_privilege('service_role','public.append_chat_turn_message_server(uuid,uuid,uuid,uuid,text,text,text,text,jsonb,text,jsonb,boolean,jsonb)','EXECUTE')
  AND NOT has_function_privilege('authenticated','public.append_chat_turn_message_server(uuid,uuid,uuid,uuid,text,text,text,text,jsonb,text,jsonb,boolean,jsonb)','EXECUTE')
  AND NOT has_function_privilege('anon','public.append_chat_turn_message_server(uuid,uuid,uuid,uuid,text,text,text,text,jsonb,text,jsonb,boolean,jsonb)','EXECUTE')
  AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                  WHERE p.oid = 'public.append_chat_turn_message_server(uuid,uuid,uuid,uuid,text,text,text,text,jsonb,text,jsonb,boolean,jsonb)'::regprocedure AND x.grantee = 0),
  'turn RPC: sso_control and service_role only; authenticated, anon, PUBLIC no'); -- 29

-- The structured value round-trips through the real RPCs.
CREATE TEMP TABLE tr (v jsonb) ON COMMIT DROP;
GRANT SELECT ON tr TO authenticated;
INSERT INTO tr SELECT pg_temp.ctl('e8a00000-0000-4000-8000-00000000000a','e8222222-2222-4222-8222-222222222222',
  'e8700000-0000-4000-8000-0000000000a1','tool','Google Calendar responded','calendar.find_availability',
  '{"v":1,"ok":true,"kind":"json","data":{"events":[{"title":"Standup","start":"2026-12-12T09:00:00Z"}]}}'::jsonb);
SELECT is((SELECT v->'tool_result' FROM tr),
  '{"v":1,"ok":true,"kind":"json","data":{"events":[{"title":"Standup","start":"2026-12-12T09:00:00Z"}]}}'::jsonb,
  'append RPC returns the structured tool result'); -- 30
SELECT is((SELECT tool_result FROM public.chat_messages WHERE id = (SELECT (v->>'id')::uuid FROM tr)),
  '{"v":1,"ok":true,"kind":"json","data":{"events":[{"title":"Standup","start":"2026-12-12T09:00:00Z"}]}}'::jsonb,
  'append RPC stores the structured tool result verbatim'); -- 31
SELECT ok((SELECT (v->>'tool_result') IS NULL FROM (SELECT pg_temp.ctl('e8a00000-0000-4000-8000-00000000000a','e8222222-2222-4222-8222-222222222222',
  'e8700000-0000-4000-8000-0000000000a1','tool','Google Calendar responded','calendar.find_availability') v) s),
  'the pre-035 call shape (no p_tool_result) still works and stores NULL'); -- 32
SELECT throws_ok($$SELECT pg_temp.ctl('e8a00000-0000-4000-8000-00000000000a','e8222222-2222-4222-8222-222222222222',
  'e8700000-0000-4000-8000-0000000000a1','assistant','x',NULL,'{"v":1,"ok":true,"kind":"json","data":{}}')$$,
  '22023', 'INVALID_REQUEST', 'a tool_result on an assistant message is INVALID_REQUEST'); -- 33
SELECT throws_ok($$SELECT pg_temp.ctl('e8a00000-0000-4000-8000-00000000000a','e8222222-2222-4222-8222-222222222222',
  'e8700000-0000-4000-8000-0000000000a1','tool','x',NULL,'{"v":99,"ok":true,"kind":"json","data":{}}')$$,
  '23514', NULL, 'a malformed p_tool_result is rejected by the table CHECK'); -- 34
SELECT throws_ok($$SELECT pg_temp.ctl('e8a00000-0000-4000-8000-00000000000a','e8222222-2222-4222-8222-222222222222',
  'e8700000-0000-4000-8000-0000000000a1','tool','x',NULL,
   jsonb_build_object('v',1,'ok',true,'kind','text','data',repeat('x',34000)))$$,
  '23514', NULL, 'an oversized p_tool_result is rejected by the table CHECK'); -- 35

SELECT lives_ok($$INSERT INTO public.chat_messages (organization_id, thread_id, role, content, turn_id) VALUES
  ('e8a00000-0000-4000-8000-00000000000a','e8700000-0000-4000-8000-0000000000a1','user','when am I free?','e8d00000-0000-4000-8000-000000000001')$$,
  'the turn is opened by its user message'); -- 36
CREATE TEMP TABLE tt (v jsonb) ON COMMIT DROP;
GRANT SELECT ON tt TO authenticated;
INSERT INTO tt SELECT pg_temp.ctl_turn('e8a00000-0000-4000-8000-00000000000a','e8222222-2222-4222-8222-222222222222',
  'e8700000-0000-4000-8000-0000000000a1','e8d00000-0000-4000-8000-000000000001','tool','Google Calendar responded','calendar.find_availability',
  '{"v":1,"ok":false,"code":"DENIED","kind":"text","data":"denied"}'::jsonb);
SELECT is((SELECT (v->'tool_result') || jsonb_build_object('turn', v->'turn_id') FROM tt),
  '{"v":1,"ok":false,"code":"DENIED","kind":"text","data":"denied","turn":"e8d00000-0000-4000-8000-000000000001"}'::jsonb,
  'turn RPC returns the structured tool result with its turn id'); -- 37
SELECT is((SELECT tool_result FROM public.chat_messages WHERE id = (SELECT (v->>'id')::uuid FROM tt)),
  '{"v":1,"ok":false,"code":"DENIED","kind":"text","data":"denied"}'::jsonb,
  'turn RPC stores the structured tool result verbatim'); -- 38
SELECT throws_ok($$SELECT pg_temp.ctl_turn('e8a00000-0000-4000-8000-00000000000a','e8222222-2222-4222-8222-222222222222',
  'e8700000-0000-4000-8000-0000000000a1','e8d00000-0000-4000-8000-000000000001','assistant','x',NULL,
  '{"v":1,"ok":true,"kind":"json","data":{}}')$$,
  '22023', 'INVALID_REQUEST', 'turn RPC: a tool_result on an assistant message is INVALID_REQUEST'); -- 39

-- Read path and caller posture.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims','{"sub":"e8222222-2222-4222-8222-222222222222","role":"authenticated"}',true);
SELECT is((SELECT tool_result FROM public.chat_messages WHERE id = (SELECT (v->>'id')::uuid FROM tr)),
  '{"v":1,"ok":true,"kind":"json","data":{"events":[{"title":"Standup","start":"2026-12-12T09:00:00Z"}]}}'::jsonb,
  'the thread owner reads the stored tool_result through RLS'); -- 40
SELECT throws_ok($$SELECT public.append_chat_message_server('e8a00000-0000-4000-8000-00000000000a','e8222222-2222-4222-8222-222222222222',
  'e8700000-0000-4000-8000-0000000000a1','tool','forged')$$, '42501', NULL, 'authenticated cannot call the recreated append RPC'); -- 41
SELECT throws_ok($$INSERT INTO public.chat_messages (thread_id, organization_id, role, content, tool_result)
  VALUES ('e8700000-0000-4000-8000-0000000000a1','e8a00000-0000-4000-8000-00000000000a','user','x',
          '{"v":1,"ok":true,"kind":"json","data":{}}')$$,
  '42501', NULL, 'authenticated cannot insert a tool_result directly'); -- 42
SELECT set_config('request.jwt.claims','{"sub":"e8333333-3333-4333-8333-333333333333","role":"authenticated"}',true);
SELECT is((SELECT count(*) FROM public.chat_messages WHERE thread_id = 'e8700000-0000-4000-8000-0000000000a1'), 0::bigint,
  'another tenant reads none of the thread (tool_result included)'); -- 43
RESET ROLE;
SET LOCAL ROLE anon;
SELECT throws_ok($$SELECT public.append_chat_turn_message_server('e8a00000-0000-4000-8000-00000000000a','e8222222-2222-4222-8222-222222222222',
  'e8700000-0000-4000-8000-0000000000a1','e8d00000-0000-4000-8000-000000000001','tool','x')$$,
  '42501', NULL, 'anon cannot call the recreated turn RPC'); -- 44
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
