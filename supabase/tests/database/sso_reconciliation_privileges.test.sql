-- P2 source only; NOT RUN. Requires approved disposable baseline + RDB-1/2/3.
BEGIN;
SET LOCAL search_path=public,extensions,pg_catalog;
SELECT no_plan();
SELECT is(has_function_privilege('anon','sso.limit_request(text,integer)','EXECUTE'),false,'anon: sso.limit_request(text,integer) effective execute');
SELECT is(has_function_privilege('authenticated','sso.limit_request(text,integer)','EXECUTE'),false,'authenticated: sso.limit_request(text,integer) effective execute');
SELECT is(has_function_privilege('service_role','sso.limit_request(text,integer)','EXECUTE'),false,'service_role: sso.limit_request(text,integer) effective execute');
SELECT is(has_function_privilege('sso_control','sso.limit_request(text,integer)','EXECUTE'),true,'sso_control: sso.limit_request(text,integer) effective execute');
SELECT is((SELECT pg_get_userbyid(proowner)::text FROM pg_proc WHERE oid='sso.limit_request(text,integer)'::regprocedure),'postgres','reviewed definer owner: sso.limit_request(text,integer)');
SELECT is(has_function_privilege('anon','sso.issue_ticket(text,uuid,uuid,bigint,bigint)','EXECUTE'),false,'anon: sso.issue_ticket(text,uuid,uuid,bigint,bigint) effective execute');
SELECT is(has_function_privilege('authenticated','sso.issue_ticket(text,uuid,uuid,bigint,bigint)','EXECUTE'),false,'authenticated: sso.issue_ticket(text,uuid,uuid,bigint,bigint) effective execute');
SELECT is(has_function_privilege('service_role','sso.issue_ticket(text,uuid,uuid,bigint,bigint)','EXECUTE'),false,'service_role: sso.issue_ticket(text,uuid,uuid,bigint,bigint) effective execute');
SELECT is(has_function_privilege('sso_control','sso.issue_ticket(text,uuid,uuid,bigint,bigint)','EXECUTE'),false,'sso_control: sso.issue_ticket(text,uuid,uuid,bigint,bigint) effective execute');
SELECT is((SELECT pg_get_userbyid(proowner)::text FROM pg_proc WHERE oid='sso.issue_ticket(text,uuid,uuid,bigint,bigint)'::regprocedure),'postgres','reviewed definer owner: sso.issue_ticket(text,uuid,uuid,bigint,bigint)');
SELECT is(has_function_privilege('anon','sso.issue_verified_ticket(text,uuid,uuid,bigint,bigint,text)','EXECUTE'),false,'anon: sso.issue_verified_ticket(text,uuid,uuid,bigint,bigint,text) effective execute');
SELECT is(has_function_privilege('authenticated','sso.issue_verified_ticket(text,uuid,uuid,bigint,bigint,text)','EXECUTE'),false,'authenticated: sso.issue_verified_ticket(text,uuid,uuid,bigint,bigint,text) effective execute');
SELECT is(has_function_privilege('service_role','sso.issue_verified_ticket(text,uuid,uuid,bigint,bigint,text)','EXECUTE'),false,'service_role: sso.issue_verified_ticket(text,uuid,uuid,bigint,bigint,text) effective execute');
SELECT is(has_function_privilege('sso_control','sso.issue_verified_ticket(text,uuid,uuid,bigint,bigint,text)','EXECUTE'),true,'sso_control: sso.issue_verified_ticket(text,uuid,uuid,bigint,bigint,text) effective execute');
SELECT is((SELECT pg_get_userbyid(proowner)::text FROM pg_proc WHERE oid='sso.issue_verified_ticket(text,uuid,uuid,bigint,bigint,text)'::regprocedure),'postgres','reviewed definer owner: sso.issue_verified_ticket(text,uuid,uuid,bigint,bigint,text)');
SELECT is(has_function_privilege('anon','sso.consume_ticket(text,text)','EXECUTE'),false,'anon: sso.consume_ticket(text,text) effective execute');
SELECT is(has_function_privilege('authenticated','sso.consume_ticket(text,text)','EXECUTE'),false,'authenticated: sso.consume_ticket(text,text) effective execute');
SELECT is(has_function_privilege('service_role','sso.consume_ticket(text,text)','EXECUTE'),false,'service_role: sso.consume_ticket(text,text) effective execute');
SELECT is(has_function_privilege('sso_control','sso.consume_ticket(text,text)','EXECUTE'),true,'sso_control: sso.consume_ticket(text,text) effective execute');
SELECT is((SELECT pg_get_userbyid(proowner)::text FROM pg_proc WHERE oid='sso.consume_ticket(text,text)'::regprocedure),'postgres','reviewed definer owner: sso.consume_ticket(text,text)');
SELECT is(has_function_privilege('anon','sso.load_session(text)','EXECUTE'),false,'anon: sso.load_session(text) effective execute');
SELECT is(has_function_privilege('authenticated','sso.load_session(text)','EXECUTE'),false,'authenticated: sso.load_session(text) effective execute');
SELECT is(has_function_privilege('service_role','sso.load_session(text)','EXECUTE'),false,'service_role: sso.load_session(text) effective execute');
SELECT is(has_function_privilege('sso_control','sso.load_session(text)','EXECUTE'),true,'sso_control: sso.load_session(text) effective execute');
SELECT is((SELECT pg_get_userbyid(proowner)::text FROM pg_proc WHERE oid='sso.load_session(text)'::regprocedure),'postgres','reviewed definer owner: sso.load_session(text)');
SELECT is(has_function_privilege('anon','sso.logout_session(text,text)','EXECUTE'),false,'anon: sso.logout_session(text,text) effective execute');
SELECT is(has_function_privilege('authenticated','sso.logout_session(text,text)','EXECUTE'),false,'authenticated: sso.logout_session(text,text) effective execute');
SELECT is(has_function_privilege('service_role','sso.logout_session(text,text)','EXECUTE'),false,'service_role: sso.logout_session(text,text) effective execute');
SELECT is(has_function_privilege('sso_control','sso.logout_session(text,text)','EXECUTE'),true,'sso_control: sso.logout_session(text,text) effective execute');
SELECT is((SELECT pg_get_userbyid(proowner)::text FROM pg_proc WHERE oid='sso.logout_session(text,text)'::regprocedure),'postgres','reviewed definer owner: sso.logout_session(text,text)');
SELECT is(has_function_privilege('anon','sso.revoke_auth_session(uuid,uuid)','EXECUTE'),false,'anon: sso.revoke_auth_session(uuid,uuid) effective execute');
SELECT is(has_function_privilege('authenticated','sso.revoke_auth_session(uuid,uuid)','EXECUTE'),false,'authenticated: sso.revoke_auth_session(uuid,uuid) effective execute');
SELECT is(has_function_privilege('service_role','sso.revoke_auth_session(uuid,uuid)','EXECUTE'),false,'service_role: sso.revoke_auth_session(uuid,uuid) effective execute');
SELECT is(has_function_privilege('sso_control','sso.revoke_auth_session(uuid,uuid)','EXECUTE'),true,'sso_control: sso.revoke_auth_session(uuid,uuid) effective execute');
SELECT is((SELECT pg_get_userbyid(proowner)::text FROM pg_proc WHERE oid='sso.revoke_auth_session(uuid,uuid)'::regprocedure),'postgres','reviewed definer owner: sso.revoke_auth_session(uuid,uuid)');
SELECT is(has_function_privilege('anon','sso.pre_request()','EXECUTE'),false,'anon: sso.pre_request() effective execute');
SELECT is(has_function_privilege('authenticated','sso.pre_request()','EXECUTE'),true,'authenticated: sso.pre_request() effective execute');
SELECT is(has_function_privilege('service_role','sso.pre_request()','EXECUTE'),false,'service_role: sso.pre_request() effective execute');
SELECT is(has_function_privilege('sso_control','sso.pre_request()','EXECUTE'),true,'sso_control: sso.pre_request() effective execute');
SELECT is((SELECT pg_get_userbyid(proowner)::text FROM pg_proc WHERE oid='sso.pre_request()'::regprocedure),'postgres','reviewed definer owner: sso.pre_request()');
SELECT is(has_function_privilege('anon','sso.require_session()','EXECUTE'),false,'anon: sso.require_session() effective execute');
SELECT is(has_function_privilege('authenticated','sso.require_session()','EXECUTE'),false,'authenticated: sso.require_session() effective execute');
SELECT is(has_function_privilege('service_role','sso.require_session()','EXECUTE'),false,'service_role: sso.require_session() effective execute');
SELECT is(has_function_privilege('sso_control','sso.require_session()','EXECUTE'),false,'sso_control: sso.require_session() effective execute');
SELECT is((SELECT pg_get_userbyid(proowner)::text FROM pg_proc WHERE oid='sso.require_session()'::regprocedure),'postgres','reviewed definer owner: sso.require_session()');
SELECT is(has_function_privilege('anon','sso.require_actor(uuid,boolean)','EXECUTE'),false,'anon: sso.require_actor(uuid,boolean) effective execute');
SELECT is(has_function_privilege('authenticated','sso.require_actor(uuid,boolean)','EXECUTE'),false,'authenticated: sso.require_actor(uuid,boolean) effective execute');
SELECT is(has_function_privilege('service_role','sso.require_actor(uuid,boolean)','EXECUTE'),false,'service_role: sso.require_actor(uuid,boolean) effective execute');
SELECT is(has_function_privilege('sso_control','sso.require_actor(uuid,boolean)','EXECUTE'),false,'sso_control: sso.require_actor(uuid,boolean) effective execute');
SELECT is((SELECT pg_get_userbyid(proowner)::text FROM pg_proc WHERE oid='sso.require_actor(uuid,boolean)'::regprocedure),'postgres','reviewed definer owner: sso.require_actor(uuid,boolean)');
SELECT is(has_function_privilege('anon','sso.feature_enabled(uuid,text)','EXECUTE'),false,'anon: sso.feature_enabled(uuid,text) effective execute');
SELECT is(has_function_privilege('authenticated','sso.feature_enabled(uuid,text)','EXECUTE'),true,'authenticated: sso.feature_enabled(uuid,text) effective execute');
SELECT is(has_function_privilege('service_role','sso.feature_enabled(uuid,text)','EXECUTE'),false,'service_role: sso.feature_enabled(uuid,text) effective execute');
SELECT is(has_function_privilege('sso_control','sso.feature_enabled(uuid,text)','EXECUTE'),false,'sso_control: sso.feature_enabled(uuid,text) effective execute');
SELECT is((SELECT pg_get_userbyid(proowner)::text FROM pg_proc WHERE oid='sso.feature_enabled(uuid,text)'::regprocedure),'postgres','reviewed definer owner: sso.feature_enabled(uuid,text)');
SELECT is(has_function_privilege('anon','sso.cleanup_expired()','EXECUTE'),false,'anon: sso.cleanup_expired() effective execute');
SELECT is(has_function_privilege('authenticated','sso.cleanup_expired()','EXECUTE'),false,'authenticated: sso.cleanup_expired() effective execute');
SELECT is(has_function_privilege('service_role','sso.cleanup_expired()','EXECUTE'),false,'service_role: sso.cleanup_expired() effective execute');
SELECT is(has_function_privilege('sso_control','sso.cleanup_expired()','EXECUTE'),false,'sso_control: sso.cleanup_expired() effective execute');
SELECT is((SELECT pg_get_userbyid(proowner)::text FROM pg_proc WHERE oid='sso.cleanup_expired()'::regprocedure),'postgres','reviewed definer owner: sso.cleanup_expired()');
SELECT is(has_function_privilege('anon','sso.ensure_self_binding(uuid,text)','EXECUTE'),false,'anon: sso.ensure_self_binding(uuid,text) effective execute');
SELECT is(has_function_privilege('authenticated','sso.ensure_self_binding(uuid,text)','EXECUTE'),false,'authenticated: sso.ensure_self_binding(uuid,text) effective execute');
SELECT is(has_function_privilege('service_role','sso.ensure_self_binding(uuid,text)','EXECUTE'),false,'service_role: sso.ensure_self_binding(uuid,text) effective execute');
SELECT is(has_function_privilege('sso_control','sso.ensure_self_binding(uuid,text)','EXECUTE'),true,'sso_control: sso.ensure_self_binding(uuid,text) effective execute');
SELECT is((SELECT pg_get_userbyid(proowner)::text FROM pg_proc WHERE oid='sso.ensure_self_binding(uuid,text)'::regprocedure),'postgres','reviewed definer owner: sso.ensure_self_binding(uuid,text)');
SELECT ok((SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid='sso.identity_bindings'::regclass),'forced RLS: identity_bindings');
SELECT ok(NOT has_table_privilege('anon','sso.identity_bindings','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: anon identity_bindings');
SELECT ok(NOT has_table_privilege('authenticated','sso.identity_bindings','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: authenticated identity_bindings');
SELECT ok(NOT has_table_privilege('service_role','sso.identity_bindings','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: service_role identity_bindings');
SELECT ok(NOT has_table_privilege('sso_control','sso.identity_bindings','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: sso_control identity_bindings');
SELECT ok((SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid='sso.revoked_auth_sessions'::regclass),'forced RLS: revoked_auth_sessions');
SELECT ok(NOT has_table_privilege('anon','sso.revoked_auth_sessions','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: anon revoked_auth_sessions');
SELECT ok(NOT has_table_privilege('authenticated','sso.revoked_auth_sessions','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: authenticated revoked_auth_sessions');
SELECT ok(NOT has_table_privilege('service_role','sso.revoked_auth_sessions','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: service_role revoked_auth_sessions');
SELECT ok(NOT has_table_privilege('sso_control','sso.revoked_auth_sessions','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: sso_control revoked_auth_sessions');
SELECT ok((SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid='sso.tickets'::regclass),'forced RLS: tickets');
SELECT ok(NOT has_table_privilege('anon','sso.tickets','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: anon tickets');
SELECT ok(NOT has_table_privilege('authenticated','sso.tickets','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: authenticated tickets');
SELECT ok(NOT has_table_privilege('service_role','sso.tickets','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: service_role tickets');
SELECT ok(NOT has_table_privilege('sso_control','sso.tickets','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: sso_control tickets');
SELECT ok((SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid='sso.sessions'::regclass),'forced RLS: sessions');
SELECT ok(NOT has_table_privilege('anon','sso.sessions','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: anon sessions');
SELECT ok(NOT has_table_privilege('authenticated','sso.sessions','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: authenticated sessions');
SELECT ok(NOT has_table_privilege('service_role','sso.sessions','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: service_role sessions');
SELECT ok(NOT has_table_privilege('sso_control','sso.sessions','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: sso_control sessions');
SELECT ok((SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid='sso.rate_limits'::regclass),'forced RLS: rate_limits');
SELECT ok(NOT has_table_privilege('anon','sso.rate_limits','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: anon rate_limits');
SELECT ok(NOT has_table_privilege('authenticated','sso.rate_limits','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: authenticated rate_limits');
SELECT ok(NOT has_table_privilege('service_role','sso.rate_limits','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: service_role rate_limits');
SELECT ok(NOT has_table_privilege('sso_control','sso.rate_limits','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: sso_control rate_limits');
-- Census updated 12 -> 18 by migration 20261129000038 (desktop auth code
-- store), whose six functions are reviewed explicitly below: desktop_auth_begin,
-- desktop_auth_take_pending, desktop_auth_issue_code, desktop_auth_take_code,
-- desktop_auth_create_session, desktop_auth_cleanup_expired. Census updated
-- 18 -> 19 by migration 20261129000044 (desktop auth atomic redeem), whose
-- function desktop_auth_redeem_code is reviewed explicitly below. Census
-- updated 19 -> 20 by migration 20261129000056 (scoped identity
-- self-binding, G-2), whose function ensure_self_binding is reviewed
-- explicitly above. The census
-- is the review registry: any further SSO function must arrive with its own
-- review block and a census update in the same change.
SELECT is((SELECT count(*)::integer FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='sso'),20,'no unreviewed SSO overloads');
SELECT ok((SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid='sso.desktop_pending'::regclass),'forced RLS: desktop_pending');
SELECT ok(NOT has_table_privilege('anon','sso.desktop_pending','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: anon desktop_pending');
SELECT ok(NOT has_table_privilege('authenticated','sso.desktop_pending','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: authenticated desktop_pending');
SELECT ok(NOT has_table_privilege('service_role','sso.desktop_pending','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: service_role desktop_pending');
SELECT ok(NOT has_table_privilege('sso_control','sso.desktop_pending','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: sso_control desktop_pending');
SELECT ok((SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid='sso.desktop_codes'::regclass),'forced RLS: desktop_codes');
SELECT ok(NOT has_table_privilege('anon','sso.desktop_codes','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: anon desktop_codes');
SELECT ok(NOT has_table_privilege('authenticated','sso.desktop_codes','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: authenticated desktop_codes');
SELECT ok(NOT has_table_privilege('service_role','sso.desktop_codes','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: service_role desktop_codes');
SELECT ok(NOT has_table_privilege('sso_control','sso.desktop_codes','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'),'no direct table rights: sso_control desktop_codes');
SELECT ok(has_function_privilege('sso_control','sso.desktop_auth_begin(text,text,timestamptz)','EXECUTE'),'reviewed execute: sso_control desktop_auth_begin');
SELECT ok(NOT has_function_privilege('anon','sso.desktop_auth_begin(text,text,timestamptz)','EXECUTE'),'no execute: anon desktop_auth_begin');
SELECT ok(NOT has_function_privilege('authenticated','sso.desktop_auth_begin(text,text,timestamptz)','EXECUTE'),'no execute: authenticated desktop_auth_begin');
SELECT ok(NOT has_function_privilege('service_role','sso.desktop_auth_begin(text,text,timestamptz)','EXECUTE'),'no execute: service_role desktop_auth_begin');
SELECT ok(has_function_privilege('sso_control','sso.desktop_auth_take_pending(text)','EXECUTE'),'reviewed execute: sso_control desktop_auth_take_pending');
SELECT ok(NOT has_function_privilege('anon','sso.desktop_auth_take_pending(text)','EXECUTE'),'no execute: anon desktop_auth_take_pending');
SELECT ok(NOT has_function_privilege('authenticated','sso.desktop_auth_take_pending(text)','EXECUTE'),'no execute: authenticated desktop_auth_take_pending');
SELECT ok(NOT has_function_privilege('service_role','sso.desktop_auth_take_pending(text)','EXECUTE'),'no execute: service_role desktop_auth_take_pending');
SELECT ok(has_function_privilege('sso_control','sso.desktop_auth_issue_code(text,text,text,uuid,uuid,timestamptz,timestamptz)','EXECUTE'),'reviewed execute: sso_control desktop_auth_issue_code');
SELECT ok(NOT has_function_privilege('anon','sso.desktop_auth_issue_code(text,text,text,uuid,uuid,timestamptz,timestamptz)','EXECUTE'),'no execute: anon desktop_auth_issue_code');
SELECT ok(NOT has_function_privilege('authenticated','sso.desktop_auth_issue_code(text,text,text,uuid,uuid,timestamptz,timestamptz)','EXECUTE'),'no execute: authenticated desktop_auth_issue_code');
SELECT ok(NOT has_function_privilege('service_role','sso.desktop_auth_issue_code(text,text,text,uuid,uuid,timestamptz,timestamptz)','EXECUTE'),'no execute: service_role desktop_auth_issue_code');
SELECT ok(has_function_privilege('sso_control','sso.desktop_auth_take_code(text)','EXECUTE'),'reviewed execute: sso_control desktop_auth_take_code');
SELECT ok(NOT has_function_privilege('anon','sso.desktop_auth_take_code(text)','EXECUTE'),'no execute: anon desktop_auth_take_code');
SELECT ok(NOT has_function_privilege('authenticated','sso.desktop_auth_take_code(text)','EXECUTE'),'no execute: authenticated desktop_auth_take_code');
SELECT ok(NOT has_function_privilege('service_role','sso.desktop_auth_take_code(text)','EXECUTE'),'no execute: service_role desktop_auth_take_code');
SELECT ok(has_function_privilege('sso_control','sso.desktop_auth_create_session(uuid,uuid,text,timestamptz)','EXECUTE'),'reviewed execute: sso_control desktop_auth_create_session');
SELECT ok(NOT has_function_privilege('anon','sso.desktop_auth_create_session(uuid,uuid,text,timestamptz)','EXECUTE'),'no execute: anon desktop_auth_create_session');
SELECT ok(NOT has_function_privilege('authenticated','sso.desktop_auth_create_session(uuid,uuid,text,timestamptz)','EXECUTE'),'no execute: authenticated desktop_auth_create_session');
SELECT ok(NOT has_function_privilege('service_role','sso.desktop_auth_create_session(uuid,uuid,text,timestamptz)','EXECUTE'),'no execute: service_role desktop_auth_create_session');
SELECT ok(has_function_privilege('sso_control','sso.desktop_auth_cleanup_expired()','EXECUTE'),'reviewed execute: sso_control desktop_auth_cleanup_expired');
SELECT ok(NOT has_function_privilege('anon','sso.desktop_auth_cleanup_expired()','EXECUTE'),'no execute: anon desktop_auth_cleanup_expired');
SELECT ok(NOT has_function_privilege('authenticated','sso.desktop_auth_cleanup_expired()','EXECUTE'),'no execute: authenticated desktop_auth_cleanup_expired');
SELECT ok(NOT has_function_privilege('service_role','sso.desktop_auth_cleanup_expired()','EXECUTE'),'no execute: service_role desktop_auth_cleanup_expired');
SELECT ok(has_function_privilege('sso_control','sso.desktop_auth_redeem_code(text,text,text,text)','EXECUTE'),'reviewed execute: sso_control desktop_auth_redeem_code');
SELECT ok(NOT has_function_privilege('anon','sso.desktop_auth_redeem_code(text,text,text,text)','EXECUTE'),'no execute: anon desktop_auth_redeem_code');
SELECT ok(NOT has_function_privilege('authenticated','sso.desktop_auth_redeem_code(text,text,text,text)','EXECUTE'),'no execute: authenticated desktop_auth_redeem_code');
SELECT ok(NOT has_function_privilege('service_role','sso.desktop_auth_redeem_code(text,text,text,text)','EXECUTE'),'no execute: service_role desktop_auth_redeem_code');
SELECT ok(NOT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='sso' AND (NOT p.prosecdef OR NOT ('search_path=pg_catalog'=ANY(p.proconfig)))),'all SSO definers use pg_catalog');
SELECT ok(NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname IN ('anon','authenticated','sso_control') AND (rolsuper OR rolbypassrls)),'request roles cannot bypass RLS');
SELECT ok(NOT has_schema_privilege('authenticated','sso','CREATE'),'no authenticated schema CREATE');
SELECT ok(NOT has_schema_privilege('sso_control','sso','CREATE'),'no control schema CREATE');
SELECT ok(NOT has_schema_privilege('anon','sso','USAGE'),'no anonymous SSO schema usage');
SELECT ok(NOT has_function_privilege('authenticated','private.accept_invitation(text)','EXECUTE'),'private invitation implementation not directly executable');
SELECT ok(has_function_privilege('authenticated','public.accept_invitation(text)','EXECUTE'),'public authenticated invitation wrapper retained');
-- Effective inherited access is included by has_*_privilege; fail, do not repair globally.
SELECT ok(NOT pg_has_role('anon','postgres','MEMBER'),'no owner membership: anon');
SELECT ok(NOT pg_has_role('authenticated','postgres','MEMBER'),'no owner membership: authenticated');
SELECT ok(NOT pg_has_role('service_role','postgres','MEMBER'),'no owner membership: service_role');
SELECT ok(NOT pg_has_role('sso_control','postgres','MEMBER'),'no owner membership: sso_control');
SELECT ok(NOT pg_has_role('authenticator','postgres','MEMBER'),'no owner membership: authenticator');
SELECT ok(NOT has_schema_privilege('anon','sso','USAGE,CREATE'),'no effective SSO schema access: anon');
SELECT ok(NOT has_schema_privilege('service_role','sso','USAGE,CREATE'),'no effective SSO schema access: service_role');
SELECT ok(NOT has_schema_privilege('anon','public','CREATE'),'no public object shadowing: anon');
SELECT ok(NOT has_schema_privilege('anon','private','CREATE'),'no private object shadowing: anon');
SELECT ok(NOT has_schema_privilege('authenticated','public','CREATE'),'no public object shadowing: authenticated');
SELECT ok(NOT has_schema_privilege('authenticated','private','CREATE'),'no private object shadowing: authenticated');
SELECT ok(NOT has_schema_privilege('service_role','public','CREATE'),'no public object shadowing: service_role');
SELECT ok(NOT has_schema_privilege('service_role','private','CREATE'),'no private object shadowing: service_role');
SELECT ok(NOT has_schema_privilege('sso_control','public','CREATE'),'no public object shadowing: sso_control');
SELECT ok(NOT has_schema_privilege('sso_control','private','CREATE'),'no private object shadowing: sso_control');
SELECT ok(NOT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE n.nspname='sso' AND a.grantee=0 AND a.privilege_type='EXECUTE'),'PUBLIC has no SSO execute default/effective grant');
SELECT is((SELECT nspowner::regrole::text FROM pg_namespace WHERE nspname='sso'),'postgres','SSO schema has reviewed owner');
SELECT ok(NOT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='sso' AND c.relkind IN ('r','p') AND c.relowner<>'postgres'::regrole),'all SSO tables have reviewed owner');
-- BEGIN hosted-owner FORCE-RLS verification (Batch 07 correction).
-- The previous assertion required postgres.rolsuper, which the hosted
-- Supabase owner never holds; the property this suite actually depends on
-- is behavioral: a postgres-owned SECURITY DEFINER path over FORCE-RLS
-- tables whose owner bypass comes from BYPASSRLS alone. Attribute checks
-- are kept only where they state that contract; the rest is proven by
-- execution, including negative cases for a throwaway unprivileged role.
-- Assertion count: this block carries 9 tests (the single rolsuper
-- attribute assertion it replaces carried 1).
SELECT ok((SELECT rolbypassrls FROM pg_roles WHERE rolname='postgres'),'definer owner bypass is BYPASSRLS, not superuser (hosted owner property set)');
SELECT ok(NOT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='sso' AND p.prosecdef AND p.proowner<>'postgres'::regrole),'all SSO SECURITY DEFINER functions owned by bootstrap owner');
SELECT ok(NOT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='sso' AND c.relkind IN ('r','p') AND NOT (c.relrowsecurity AND c.relforcerowsecurity)),'all SSO tables have RLS enabled and forced');
CREATE ROLE pgtap_force_rls_probe NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION;
-- PG16 role memberships carry a SET option: the creator's automatic ADMIN
-- grant does not include it, so SET ROLE to the probe must be opted in
-- explicitly. (The platform roles used elsewhere in this suite hold
-- platform-granted memberships that already include SET.)
-- The WITH SET form is PostgreSQL 16 syntax; on PG 15 and earlier the
-- membership options do not exist and a plain GRANT inherently confers the
-- same SET ROLE capability, so the grant is issued in the form the running
-- server accepts. Both forms produce the identical probe semantics the
-- assertions below depend on, and neither adds nor removes an assertion.
DO $probe_grant$
BEGIN
  IF current_setting('server_version_num')::integer >= 160000 THEN
    EXECUTE 'GRANT pgtap_force_rls_probe TO postgres WITH SET TRUE';
  ELSE
    EXECUTE 'GRANT pgtap_force_rls_probe TO postgres';
  END IF;
END
$probe_grant$;
-- Mirror the platform roles (anon et al. hold USAGE on extensions there):
-- pgTAP must stay resolvable while the probe is impersonated, or every
-- assertion below errors instead of testing. This grants nothing in the
-- sso schema and no privilege on any SSO object.
GRANT USAGE ON SCHEMA extensions TO pgtap_force_rls_probe;
INSERT INTO sso.rate_limits(bucket,window_start,attempts) VALUES('pgtap-force-rls-sentinel',clock_timestamp(),1);
SELECT is((SELECT count(*)::integer FROM sso.rate_limits WHERE bucket='pgtap-force-rls-sentinel'),1,'owner positive: postgres reads its FORCE RLS sentinel row via BYPASSRLS');
SET LOCAL ROLE pgtap_force_rls_probe;
SELECT throws_ok($q$SELECT * FROM sso.rate_limits$q$,'42501',NULL,'probe without grant: SELECT on FORCE RLS table denied');
SELECT throws_ok($q$INSERT INTO sso.rate_limits VALUES('pgtap-probe-insert',clock_timestamp(),1)$q$,'42501',NULL,'probe without grant: INSERT on FORCE RLS table denied');
SELECT throws_ok($q$SELECT sso.consume_ticket('pgtap-probe','pgtap-probe')$q$,'42501',NULL,'probe without grant: definer path not executable beyond EXECUTE grants');
RESET ROLE;
GRANT USAGE ON SCHEMA sso TO pgtap_force_rls_probe;
GRANT SELECT,INSERT ON sso.rate_limits TO pgtap_force_rls_probe;
SET LOCAL ROLE pgtap_force_rls_probe;
SELECT is((SELECT count(*)::integer FROM sso.rate_limits),0,'probe with grant: FORCE RLS hides every row when no policy grants access');
SELECT throws_ok($q$INSERT INTO sso.rate_limits VALUES('pgtap-probe-insert',clock_timestamp(),1)$q$,'42501',NULL,'probe with grant: INSERT rejected by FORCE RLS (no policy)');
RESET ROLE;
REVOKE SELECT,INSERT ON sso.rate_limits FROM pgtap_force_rls_probe;
REVOKE USAGE ON SCHEMA sso FROM pgtap_force_rls_probe;
REVOKE USAGE ON SCHEMA extensions FROM pgtap_force_rls_probe;
DROP ROLE pgtap_force_rls_probe;
-- END hosted-owner FORCE-RLS verification

-- BEGIN P2-DB-01 effective ACL/owner/search-path/overload audit.
SELECT is(has_function_privilege('anon','public.sso_get_outbound_delivery_for_draft(uuid,uuid)','EXECUTE'),false,'DB01_acl_anon_public.sso_get_outbound_delivery_for_draft(uuid,uuid)');
SELECT is(has_function_privilege('authenticated','public.sso_get_outbound_delivery_for_draft(uuid,uuid)','EXECUTE'),true,'DB01_acl_authenticated_public.sso_get_outbound_delivery_for_draft(uuid,uuid)');
SELECT is(has_function_privilege('service_role','public.sso_get_outbound_delivery_for_draft(uuid,uuid)','EXECUTE'),false,'DB01_acl_service_role_public.sso_get_outbound_delivery_for_draft(uuid,uuid)');
SELECT is(has_function_privilege('sso_control','public.sso_get_outbound_delivery_for_draft(uuid,uuid)','EXECUTE'),false,'DB01_acl_sso_control_public.sso_get_outbound_delivery_for_draft(uuid,uuid)');
SELECT ok(NOT EXISTS(SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid='public.sso_get_outbound_delivery_for_draft(uuid,uuid)'::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE'),'DB01_no_PUBLIC_execute_public.sso_get_outbound_delivery_for_draft(uuid,uuid)');
SELECT is(has_function_privilege('anon','public.sso_list_outbound_deliveries_for_drafts(uuid,uuid[])','EXECUTE'),false,'DB01_acl_anon_public.sso_list_outbound_deliveries_for_drafts(uuid,uuid[])');
SELECT is(has_function_privilege('authenticated','public.sso_list_outbound_deliveries_for_drafts(uuid,uuid[])','EXECUTE'),true,'DB01_acl_authenticated_public.sso_list_outbound_deliveries_for_drafts(uuid,uuid[])');
SELECT is(has_function_privilege('service_role','public.sso_list_outbound_deliveries_for_drafts(uuid,uuid[])','EXECUTE'),false,'DB01_acl_service_role_public.sso_list_outbound_deliveries_for_drafts(uuid,uuid[])');
SELECT is(has_function_privilege('sso_control','public.sso_list_outbound_deliveries_for_drafts(uuid,uuid[])','EXECUTE'),false,'DB01_acl_sso_control_public.sso_list_outbound_deliveries_for_drafts(uuid,uuid[])');
SELECT ok(NOT EXISTS(SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid='public.sso_list_outbound_deliveries_for_drafts(uuid,uuid[])'::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE'),'DB01_no_PUBLIC_execute_public.sso_list_outbound_deliveries_for_drafts(uuid,uuid[])');
SELECT is(has_function_privilege('anon','public.get_outbound_delivery_for_draft(uuid)','EXECUTE'),false,'DB01_acl_anon_public.get_outbound_delivery_for_draft(uuid)');
SELECT is(has_function_privilege('authenticated','public.get_outbound_delivery_for_draft(uuid)','EXECUTE'),false,'DB01_acl_authenticated_public.get_outbound_delivery_for_draft(uuid)');
SELECT is(has_function_privilege('service_role','public.get_outbound_delivery_for_draft(uuid)','EXECUTE'),true,'DB01_acl_service_role_public.get_outbound_delivery_for_draft(uuid)');
SELECT is(has_function_privilege('sso_control','public.get_outbound_delivery_for_draft(uuid)','EXECUTE'),false,'DB01_acl_sso_control_public.get_outbound_delivery_for_draft(uuid)');
SELECT ok(NOT EXISTS(SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid='public.get_outbound_delivery_for_draft(uuid)'::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE'),'DB01_no_PUBLIC_execute_public.get_outbound_delivery_for_draft(uuid)');
SELECT is(has_function_privilege('anon','public.list_outbound_deliveries_for_drafts(uuid[])','EXECUTE'),false,'DB01_acl_anon_public.list_outbound_deliveries_for_drafts(uuid[])');
SELECT is(has_function_privilege('authenticated','public.list_outbound_deliveries_for_drafts(uuid[])','EXECUTE'),false,'DB01_acl_authenticated_public.list_outbound_deliveries_for_drafts(uuid[])');
SELECT is(has_function_privilege('service_role','public.list_outbound_deliveries_for_drafts(uuid[])','EXECUTE'),true,'DB01_acl_service_role_public.list_outbound_deliveries_for_drafts(uuid[])');
SELECT is(has_function_privilege('sso_control','public.list_outbound_deliveries_for_drafts(uuid[])','EXECUTE'),false,'DB01_acl_sso_control_public.list_outbound_deliveries_for_drafts(uuid[])');
SELECT ok(NOT EXISTS(SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid='public.list_outbound_deliveries_for_drafts(uuid[])'::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE'),'DB01_no_PUBLIC_execute_public.list_outbound_deliveries_for_drafts(uuid[])');
SELECT is((SELECT pg_get_userbyid(proowner)::text FROM pg_proc WHERE oid='public.sso_get_outbound_delivery_for_draft(uuid,uuid)'::regprocedure),'postgres','DB01_reviewed_owner_sso_get_outbound_delivery_for_draft');
SELECT ok((SELECT prosecdef AND proconfig=ARRAY['search_path=pg_catalog'] AND proretset FROM pg_proc WHERE oid='public.sso_get_outbound_delivery_for_draft(uuid,uuid)'::regprocedure),'DB01_fixed_definer_path_and_set_result_sso_get_outbound_delivery_for_draft');
SELECT is((SELECT count(*)::integer FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='sso_get_outbound_delivery_for_draft'),1,'DB01_no_unreviewed_overload_sso_get_outbound_delivery_for_draft');
SELECT is((SELECT pg_get_userbyid(proowner)::text FROM pg_proc WHERE oid='public.sso_list_outbound_deliveries_for_drafts(uuid,uuid[])'::regprocedure),'postgres','DB01_reviewed_owner_sso_list_outbound_deliveries_for_drafts');
SELECT ok((SELECT prosecdef AND proconfig=ARRAY['search_path=pg_catalog'] AND proretset FROM pg_proc WHERE oid='public.sso_list_outbound_deliveries_for_drafts(uuid,uuid[])'::regprocedure),'DB01_fixed_definer_path_and_set_result_sso_list_outbound_deliveries_for_drafts');
SELECT is((SELECT count(*)::integer FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='sso_list_outbound_deliveries_for_drafts'),1,'DB01_no_unreviewed_overload_sso_list_outbound_deliveries_for_drafts');
-- Existing table ACLs are not widened by the wrappers.
SELECT ok(NOT has_table_privilege('authenticated','public.outbound_message_deliveries','SELECT,INSERT,UPDATE,DELETE'),'DB01_no_ordinary_delivery_table_grant');
-- END P2-DB-01

SET LOCAL ROLE anon;
SELECT throws_ok($q$SELECT * FROM public.sso_get_outbound_delivery_for_draft(NULL::uuid,NULL::uuid)$q$,'42501',NULL,'DB01_direct_execute_denied_anon_sso_get_outbound_delivery_for_draft');
SELECT throws_ok($q$SELECT * FROM public.sso_list_outbound_deliveries_for_drafts(NULL::uuid,NULL::uuid[])$q$,'42501',NULL,'DB01_direct_execute_denied_anon_sso_list_outbound_deliveries_for_drafts');
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT throws_ok($q$SELECT * FROM public.sso_get_outbound_delivery_for_draft(NULL::uuid,NULL::uuid)$q$,'42501',NULL,'DB01_direct_execute_denied_service_role_sso_get_outbound_delivery_for_draft');
SELECT throws_ok($q$SELECT * FROM public.sso_list_outbound_deliveries_for_drafts(NULL::uuid,NULL::uuid[])$q$,'42501',NULL,'DB01_direct_execute_denied_service_role_sso_list_outbound_deliveries_for_drafts');
RESET ROLE;
-- sso_control cannot resolve pgTAP itself (no USAGE on extensions), so the denial is asserted on the ACL.
SELECT ok(NOT has_function_privilege('sso_control','public.sso_get_outbound_delivery_for_draft(uuid,uuid)','EXECUTE'),'DB01_direct_execute_denied_sso_control_sso_get_outbound_delivery_for_draft');
SELECT ok(NOT has_function_privilege('sso_control','public.sso_list_outbound_deliveries_for_drafts(uuid,uuid[])','EXECUTE'),'DB01_direct_execute_denied_sso_control_sso_list_outbound_deliveries_for_drafts');
SELECT ok(NOT EXISTS(SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid IN ('public.sso_get_outbound_delivery_for_draft(uuid,uuid)'::regprocedure,'public.sso_list_outbound_deliveries_for_drafts(uuid,uuid[])'::regprocedure) AND ((a.grantee<>p.proowner AND a.grantee<>'authenticated'::regrole) OR (a.grantee='authenticated'::regrole AND a.is_grantable))),'DB01_exact_grantees_no_grant_option');
SELECT * FROM finish();
ROLLBACK;
