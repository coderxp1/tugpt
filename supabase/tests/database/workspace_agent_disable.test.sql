-- workspace_agent_disable.test.sql — 20261129000052: agent disable/enable.
-- A disabled agent stays readable to its managers (so it can be re-enabled)
-- but cannot be selected (chat_threads insert policy, can_run_agent) or
-- executed (custom_agent_run_instructions returns NULL), at the database
-- level as well as in the application. Disabling runs through
-- save_custom_agent's `disabled` key, owner only, and is a versioned,
-- audited change like any other edit.
BEGIN;
SELECT plan(20);

INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at,
  raw_app_meta_data, raw_user_meta_data, is_super_admin, confirmation_token, recovery_token, email_change_token_new, email_change) VALUES
 ('00000000-0000-0000-0000-000000000000','ec111111-1111-4111-8111-111111111111','authenticated','authenticated','ws_ad_owner_a@example.com','',now(),now(),now(),'{}','{}',false,'','','',''),
 ('00000000-0000-0000-0000-000000000000','ec222222-2222-4222-8222-222222222222','authenticated','authenticated','ws_ad_member_a@example.com','',now(),now(),now(),'{}','{}',false,'','','',''),
 ('00000000-0000-0000-0000-000000000000','ec333333-3333-4333-8333-333333333333','authenticated','authenticated','ws_ad_owner_b@example.com','',now(),now(),now(),'{}','{}',false,'','','','');
INSERT INTO public.organizations (id, name, slug) VALUES
 ('eca00000-0000-4000-8000-00000000000a','Disable A','ws-ad-a'), ('ecb00000-0000-4000-8000-00000000000b','Disable B','ws-ad-b');
INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
 ('eca00000-0000-4000-8000-00000000000a','ec111111-1111-4111-8111-111111111111','owner'),
 ('eca00000-0000-4000-8000-00000000000a','ec222222-2222-4222-8222-222222222222','agent'),
 ('ecb00000-0000-4000-8000-00000000000b','ec333333-3333-4333-8333-333333333333','owner');

-- Runs custom_agent_run_instructions AS sso_control (pgTAP is not resolvable by that role).
CREATE FUNCTION pg_temp.run_as_ctl(p_org uuid, p_user uuid, p_agent uuid) RETURNS text LANGUAGE plpgsql AS $f$
DECLARE v_prev text := current_user; v text;
BEGIN
  PERFORM set_config('role', 'sso_control', true);
  v := public.custom_agent_run_instructions(p_org, p_user, p_agent);
  PERFORM set_config('role', v_prev, true);
  RETURN v;
END $f$;

-- Grants and the new gate function (as postgres).
SELECT ok(has_column_privilege('authenticated','public.custom_agents','disabled_at','SELECT')
  AND has_column_privilege('authenticated','public.custom_agents','disabled_at','UPDATE'),
  'authenticated can read and write disabled_at'); -- 1
SELECT ok((SELECT prosecdef AND proconfig @> ARRAY['search_path=pg_catalog'] FROM pg_proc
    WHERE oid = 'private.can_run_agent(uuid,uuid)'::regprocedure)
  AND has_function_privilege('authenticated','private.can_run_agent(uuid,uuid)','EXECUTE')
  AND NOT has_function_privilege('anon','private.can_run_agent(uuid,uuid)','EXECUTE'),
  'can_run_agent: SECURITY DEFINER, pinned search_path, authenticated only'); -- 2

-- The owner creates an organization agent (member can read and run it).
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims','{"sub":"ec111111-1111-4111-8111-111111111111","role":"authenticated"}',true);
SELECT lives_ok($$SELECT set_config('t.a', public.save_custom_agent('eca00000-0000-4000-8000-00000000000a', NULL,
  '{"name":"Policy desk","instructions":"Quote the policy.","visibility":"organization"}')::text, true)$$, 'owner creates an organization agent'); -- 3
SELECT is((SELECT disabled_at IS NULL FROM public.custom_agents WHERE id = current_setting('t.a')::uuid), true, 'a new agent starts enabled'); -- 4
SELECT ok(private.can_run_agent(current_setting('t.a')::uuid, 'ec222222-2222-4222-8222-222222222222'), 'a member can run the enabled agent'); -- 5
SELECT is(pg_temp.run_as_ctl('eca00000-0000-4000-8000-00000000000a','ec222222-2222-4222-8222-222222222222', current_setting('t.a')::uuid),
  'Quote the policy.', 'run instructions are served while enabled'); -- 6

-- A create carrying disabled:true still starts enabled (update-only field).
SELECT lives_ok($$SELECT set_config('t.b', public.save_custom_agent('eca00000-0000-4000-8000-00000000000a', NULL,
  '{"name":"Second","instructions":"x","disabled":true}')::text, true)$$, 'create accepts and ignores the disabled key'); -- 7
SELECT is((SELECT disabled_at IS NULL FROM public.custom_agents WHERE id = current_setting('t.b')::uuid), true, 'the created agent is enabled anyway'); -- 8

-- The member cannot disable someone else's agent (save is owner only).
SELECT set_config('request.jwt.claims','{"sub":"ec222222-2222-4222-8222-222222222222","role":"authenticated"}',true);
SELECT throws_ok(format($$SELECT public.save_custom_agent('eca00000-0000-4000-8000-00000000000a', %L, '{"disabled":true}')$$, current_setting('t.a')),
  'P0002', 'NOT_FOUND', 'a non-owner cannot disable the agent'); -- 9

-- The owner disables it.
SELECT set_config('request.jwt.claims','{"sub":"ec111111-1111-4111-8111-111111111111","role":"authenticated"}',true);
SELECT set_config('t.v', (SELECT version::text FROM public.custom_agents WHERE id = current_setting('t.a')::uuid), true);
SELECT lives_ok(format($$SELECT public.save_custom_agent('eca00000-0000-4000-8000-00000000000a', %L, '{"disabled":true}')$$, current_setting('t.a')),
  'the owner disables the agent'); -- 10
SELECT is((SELECT row(disabled_at IS NOT NULL, version - current_setting('t.v')::int)::text FROM public.custom_agents WHERE id = current_setting('t.a')::uuid),
  row(true, 1)::text, 'disabled_at is set and the version bumped exactly once'); -- 11
RESET ROLE;
SELECT is((SELECT count(*)::int FROM public.audit_logs WHERE action = 'workspace.agent.updated'
    AND details->>'agent_id' = current_setting('t.a')), 1, 'the disable is written to the audit log'); -- 12
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims','{"sub":"ec111111-1111-4111-8111-111111111111","role":"authenticated"}',true);
SELECT ok(private.can_read_agent(current_setting('t.a')::uuid, 'ec222222-2222-4222-8222-222222222222'),
  'a disabled agent stays readable to its managers'); -- 13
SELECT ok(NOT private.can_run_agent(current_setting('t.a')::uuid, 'ec111111-1111-4111-8111-111111111111')
  AND NOT private.can_run_agent(current_setting('t.a')::uuid, 'ec222222-2222-4222-8222-222222222222'),
  'nobody can run a disabled agent, not even its owner'); -- 14
SELECT is(pg_temp.run_as_ctl('eca00000-0000-4000-8000-00000000000a','ec222222-2222-4222-8222-222222222222', current_setting('t.a')::uuid),
  NULL, 'run instructions are withheld while disabled'); -- 15

-- Selection at the database: no new thread may be bound to the disabled agent.
SELECT set_config('request.jwt.claims','{"sub":"ec222222-2222-4222-8222-222222222222","role":"authenticated"}',true);
SELECT throws_ok(format($$INSERT INTO public.chat_threads (organization_id, owner_user_id, title, model_key, agent_id)
  VALUES ('eca00000-0000-4000-8000-00000000000a','ec222222-2222-4222-8222-222222222222','X','tugpt-scout', %L)$$, current_setting('t.a')),
  '42501', NULL, 'a thread cannot be started from a disabled agent'); -- 16

-- A plain edit while disabled does not silently re-enable it.
SELECT set_config('request.jwt.claims','{"sub":"ec111111-1111-4111-8111-111111111111","role":"authenticated"}',true);
SELECT lives_ok(format($$SELECT public.save_custom_agent('eca00000-0000-4000-8000-00000000000a', %L, '{"name":"Policy desk v2"}')$$, current_setting('t.a')),
  'the owner edits the disabled agent'); -- 17
SELECT is((SELECT disabled_at IS NOT NULL FROM public.custom_agents WHERE id = current_setting('t.a')::uuid), true, 'the edit kept it disabled'); -- 18

-- Re-enable: selection and execution work again.
SELECT lives_ok(format($$SELECT public.save_custom_agent('eca00000-0000-4000-8000-00000000000a', %L, '{"disabled":false}')$$, current_setting('t.a')),
  'the owner re-enables the agent'); -- 19
SELECT set_config('request.jwt.claims','{"sub":"ec222222-2222-4222-8222-222222222222","role":"authenticated"}',true);
SELECT lives_ok(format($$INSERT INTO public.chat_threads (organization_id, owner_user_id, title, model_key, agent_id)
  VALUES ('eca00000-0000-4000-8000-00000000000a','ec222222-2222-4222-8222-222222222222','X','tugpt-scout', %L)$$, current_setting('t.a')),
  'a thread can be started again after re-enabling'); -- 20

SELECT * FROM finish();
ROLLBACK;
