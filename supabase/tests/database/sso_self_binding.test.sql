-- Scoped identity self-binding (G-2) and the staging issuer correction
-- (G-2a), migration 20261129000056, under ChatGPT reply #16 rulings 2-3.
--
-- What this suite proves at the database layer:
--   * sso.ensure_self_binding creates exactly one binding for a verified
--     subject, with canonical_sub = dashboard_user_id by construction,
--     the exact configured issuer, and binding_source 'self'.
--   * Replay returns the same binding and creates nothing.
--   * A pre-existing MANUAL binding is returned byte-for-byte unaltered.
--   * Untrusted issuers (third party, suffix attack, missing path,
--     wildcard literal) are refused and write nothing.
--   * A subject the dashboard project does not hold is refused by the
--     auth.users FK; no account is fabricated.
--   * The issuer CHECK now enumerates exactly the two trusted issuers:
--     the production issuer still inserts (production manual path
--     preserved), the staging issuer inserts, everything else is 23514.
--   * A self-bound identity has NO organization access: the binding
--     maps its session (that is its entire effect) but require_actor
--     still denies every organization until a real membership exists.
--   * Session reads never create bindings (the pre-existing invariant,
--     re-asserted for an unbound identity).
--   * ACLs: only sso_control may execute the RPC; the table keeps no
--     direct API-role grants.
-- Concurrency (simultaneous first handoffs) is proven separately by
-- scripts/database-tests/run_self_binding_concurrency_tests.sh, because
-- pgTAP is single-session by construction.
BEGIN;
SET LOCAL search_path=public,extensions,pg_catalog;
SELECT no_plan();

-- Fixtures -----------------------------------------------------------------
-- A: self-bind candidate. B: operator-provisioned manual binding.
-- D: fresh subject for issuer refusals. E: CHECK probing. F: session
-- without any binding. G: production-issuer manual binding.
INSERT INTO auth.users(id,email,email_confirmed_at,role,aud,raw_user_meta_data,raw_app_meta_data)
VALUES ('11111111-1111-1111-1111-111111111111','sb-self@example.invalid',now(),'authenticated','authenticated','{}','{}'),
('22222222-2222-2222-2222-222222222222','sb-manual@example.invalid',now(),'authenticated','authenticated','{}','{}'),
('44444444-4444-4444-4444-444444444444','sb-refused@example.invalid',now(),'authenticated','authenticated','{}','{}'),
('55555555-5555-5555-5555-555555555555','sb-check@example.invalid',now(),'authenticated','authenticated','{}','{}'),
('77777777-7777-7777-7777-777777777777','sb-unbound@example.invalid',now(),'authenticated','authenticated','{}','{}'),
('88888888-8888-8888-8888-888888888888','sb-prod@example.invalid',now(),'authenticated','authenticated','{}','{}')
ON CONFLICT(id) DO NOTHING;
INSERT INTO public.profiles(id,email) VALUES
('11111111-1111-1111-1111-111111111111','sb-self@example.invalid'),
('22222222-2222-2222-2222-222222222222','sb-manual@example.invalid'),
('44444444-4444-4444-4444-444444444444','sb-refused@example.invalid'),
('55555555-5555-5555-5555-555555555555','sb-check@example.invalid'),
('77777777-7777-7777-7777-777777777777','sb-unbound@example.invalid'),
('88888888-8888-8888-8888-888888888888','sb-prod@example.invalid')
ON CONFLICT(id) DO NOTHING;
DELETE FROM sso.identity_bindings WHERE canonical_sub IN
('11111111-1111-1111-1111-111111111111','22222222-2222-2222-2222-222222222222',
 '44444444-4444-4444-4444-444444444444','55555555-5555-5555-5555-555555555555',
 '77777777-7777-7777-7777-777777777777','88888888-8888-8888-8888-888888888888');
-- B's manual binding, with a fixed past reviewed_at so any alteration is
-- visible. Inserted the way an operator inserts it: no binding_source
-- named, so the 'manual' default must apply.
INSERT INTO sso.identity_bindings(canonical_sub,dashboard_user_id,canonical_issuer,reviewed_at)
VALUES ('22222222-2222-2222-2222-222222222222','22222222-2222-2222-2222-222222222222',
 'https://andyyuwynkwivuwuhxab.supabase.co/auth/v1','2026-01-01T00:00:00Z');
-- G's manual binding carries the production issuer, exactly as the
-- production operator path writes it today.
INSERT INTO sso.identity_bindings(canonical_sub,dashboard_user_id,canonical_issuer)
VALUES ('88888888-8888-8888-8888-888888888888','88888888-8888-8888-8888-888888888888',
 'https://rbiumegrwtavmljxbknp.supabase.co/auth/v1');

-- Existence and ACLs -------------------------------------------------------
SELECT has_function('sso','ensure_self_binding',ARRAY['uuid','text'],'ensure_self_binding exists');
SELECT ok(has_function_privilege('sso_control','sso.ensure_self_binding(uuid,text)','EXECUTE'),'sso_control may execute ensure_self_binding');
SELECT ok(NOT has_function_privilege('authenticated','sso.ensure_self_binding(uuid,text)','EXECUTE'),'authenticated may not execute ensure_self_binding');
SELECT ok(NOT has_function_privilege('anon','sso.ensure_self_binding(uuid,text)','EXECUTE'),'anon may not execute ensure_self_binding');
SELECT ok(NOT has_function_privilege('service_role','sso.ensure_self_binding(uuid,text)','EXECUTE'),'service_role may not execute ensure_self_binding');
SELECT ok(NOT has_table_privilege('sso_control','sso.identity_bindings','INSERT'),'sso_control has no direct table insert on identity_bindings');

-- Provenance defaults ------------------------------------------------------
SELECT is((SELECT binding_source FROM sso.identity_bindings WHERE canonical_sub='22222222-2222-2222-2222-222222222222'),'manual','operator insert defaults to binding_source manual');
SELECT is((SELECT binding_source FROM sso.identity_bindings WHERE canonical_sub='88888888-8888-8888-8888-888888888888'),'manual','production-issuer insert defaults to binding_source manual');

-- First self-binding -------------------------------------------------------
SELECT is(sso.ensure_self_binding('11111111-1111-1111-1111-111111111111','https://andyyuwynkwivuwuhxab.supabase.co/auth/v1')->>'created','true','first handoff creates the binding');
SELECT is((SELECT dashboard_user_id FROM sso.identity_bindings WHERE canonical_sub='11111111-1111-1111-1111-111111111111'),'11111111-1111-1111-1111-111111111111'::uuid,'self-binding invariant: dashboard_user_id = canonical_sub');
SELECT is((SELECT canonical_issuer FROM sso.identity_bindings WHERE canonical_sub='11111111-1111-1111-1111-111111111111'),'https://andyyuwynkwivuwuhxab.supabase.co/auth/v1','self-binding records the exact staging issuer');
SELECT is((SELECT binding_source FROM sso.identity_bindings WHERE canonical_sub='11111111-1111-1111-1111-111111111111'),'self','self-binding records binding_source self');
SELECT is((SELECT count(*)::integer FROM sso.identity_bindings WHERE canonical_sub='11111111-1111-1111-1111-111111111111'),1,'exactly one binding row for the identity');

-- Replay is idempotent -----------------------------------------------------
CREATE TEMP TABLE sb_before AS SELECT * FROM sso.identity_bindings WHERE canonical_sub='11111111-1111-1111-1111-111111111111';
SELECT is(sso.ensure_self_binding('11111111-1111-1111-1111-111111111111','https://andyyuwynkwivuwuhxab.supabase.co/auth/v1')->>'created','false','replayed handoff creates nothing');
SELECT is((SELECT count(*)::integer FROM sso.identity_bindings WHERE canonical_sub='11111111-1111-1111-1111-111111111111'),1,'replay leaves exactly one binding row');
SELECT is((SELECT reviewed_at FROM sso.identity_bindings WHERE canonical_sub='11111111-1111-1111-1111-111111111111'),(SELECT reviewed_at FROM sb_before),'replay does not touch reviewed_at');

-- A manual binding is returned unaltered -----------------------------------
SELECT is(sso.ensure_self_binding('22222222-2222-2222-2222-222222222222','https://andyyuwynkwivuwuhxab.supabase.co/auth/v1')->>'created','false','handoff for a manually bound identity creates nothing');
SELECT is(sso.ensure_self_binding('22222222-2222-2222-2222-222222222222','https://andyyuwynkwivuwuhxab.supabase.co/auth/v1')->>'binding_source','manual','returned binding is the manual one');
SELECT is((SELECT reviewed_at FROM sso.identity_bindings WHERE canonical_sub='22222222-2222-2222-2222-222222222222'),'2026-01-01T00:00:00Z'::timestamptz,'manual binding reviewed_at unaltered');
SELECT is((SELECT binding_source FROM sso.identity_bindings WHERE canonical_sub='22222222-2222-2222-2222-222222222222'),'manual','manual binding source unaltered');

-- Issuer refusals write nothing --------------------------------------------
SELECT throws_ok($q$SELECT sso.ensure_self_binding('44444444-4444-4444-4444-444444444444','https://evil.example/auth/v1')$q$,'22023',NULL,'third-party issuer refused');
SELECT throws_ok($q$SELECT sso.ensure_self_binding('44444444-4444-4444-4444-444444444444','https://andyyuwynkwivuwuhxab.supabase.co/auth/v1.evil.example')$q$,'22023',NULL,'suffix-attack issuer refused');
SELECT throws_ok($q$SELECT sso.ensure_self_binding('44444444-4444-4444-4444-444444444444','https://andyyuwynkwivuwuhxab.supabase.co')$q$,'22023',NULL,'issuer missing the auth path refused');
SELECT throws_ok($q$SELECT sso.ensure_self_binding('44444444-4444-4444-4444-444444444444','%')$q$,'22023',NULL,'wildcard issuer refused');
SELECT throws_ok($q$SELECT sso.ensure_self_binding('44444444-4444-4444-4444-444444444444',NULL)$q$,'22023',NULL,'null issuer refused');
SELECT throws_ok($q$SELECT sso.ensure_self_binding(NULL,'https://andyyuwynkwivuwuhxab.supabase.co/auth/v1')$q$,'22023',NULL,'null subject refused');
SELECT is((SELECT count(*)::integer FROM sso.identity_bindings WHERE canonical_sub='44444444-4444-4444-4444-444444444444'),0,'refusals wrote no binding');

-- Unknown subject: the FK refuses; no account is fabricated ----------------
SELECT throws_ok($q$SELECT sso.ensure_self_binding('66666666-6666-6666-6666-666666666666','https://andyyuwynkwivuwuhxab.supabase.co/auth/v1')$q$,'23503',NULL,'subject without an auth.users row refused by FK');
SELECT is((SELECT count(*)::integer FROM auth.users WHERE id='66666666-6666-6666-6666-666666666666'),0,'no auth account was fabricated');
SELECT is((SELECT count(*)::integer FROM sso.identity_bindings WHERE canonical_sub='66666666-6666-6666-6666-666666666666'),0,'no binding for the unknown subject');

-- The issuer CHECK enumerates exactly two issuers ---------------------------
SELECT lives_ok($q$INSERT INTO sso.identity_bindings(canonical_sub,dashboard_user_id,canonical_issuer) VALUES ('55555555-5555-5555-5555-555555555555','55555555-5555-5555-5555-555555555555','https://andyyuwynkwivuwuhxab.supabase.co/auth/v1')$q$,'staging issuer accepted by the CHECK');
DELETE FROM sso.identity_bindings WHERE canonical_sub='55555555-5555-5555-5555-555555555555';
SELECT throws_ok($q$INSERT INTO sso.identity_bindings(canonical_sub,dashboard_user_id,canonical_issuer) VALUES ('55555555-5555-5555-5555-555555555555','55555555-5555-5555-5555-555555555555','https://wrong.example/auth/v1')$q$,'23514',NULL,'third issuer denied by the CHECK');
SELECT throws_ok($q$INSERT INTO sso.identity_bindings(canonical_sub,dashboard_user_id,canonical_issuer) VALUES ('55555555-5555-5555-5555-555555555555','55555555-5555-5555-5555-555555555555','https://rbiumegrwtavmljxbknp.supabase.co/auth/v1.evil.example')$q$,'23514',NULL,'production-host suffix attack denied by the CHECK');
SELECT throws_ok($q$INSERT INTO sso.identity_bindings(canonical_sub,dashboard_user_id,canonical_issuer) VALUES ('55555555-5555-5555-5555-555555555555','22222222-2222-2222-2222-222222222222','https://andyyuwynkwivuwuhxab.supabase.co/auth/v1')$q$,'23514',NULL,'cross-identity binding still prohibited under the staging issuer');

-- A self-bound identity has no organization access --------------------------
INSERT INTO public.organizations(id,name,slug,locale) VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','SB Synthetic A','sb-synthetic-a','en') ON CONFLICT(id) DO NOTHING;
INSERT INTO sso.sessions(hash,subject,auth_session,issued_at,expires_at)
VALUES (repeat('b',64),'11111111-1111-1111-1111-111111111111','33333333-3333-3333-3333-333333333333',clock_timestamp(),clock_timestamp()+interval '10 minutes');
SELECT is(sso.load_session(repeat('b',64))->>'mapped','true','self-bound session reports mapped');
SELECT is((SELECT count(*)::integer FROM public.organization_members WHERE user_id='11111111-1111-1111-1111-111111111111'),0,'self-binding created no organization membership');
SELECT set_config('request.jwt.claims',jsonb_build_object('iss','urn:tugpt:dashboard:bridge','aud','tugpt-dashboard-db','role','authenticated','sub','11111111-1111-1111-1111-111111111111','session_id','33333333-3333-3333-3333-333333333333','dash_session',repeat('b',64),'iat',floor(extract(epoch from clock_timestamp())),'exp',floor(extract(epoch from clock_timestamp()))+30)::text,true);
SELECT lives_ok($q$SELECT sso.pre_request()$q$,'bridge assertion passes for the self-bound session (mapped is the entire effect)');
SELECT throws_ok($q$SELECT sso.require_actor('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',false)$q$,'42501',NULL,'self-bound identity is denied every organization without membership');

-- Session reads never create bindings ---------------------------------------
INSERT INTO sso.sessions(hash,subject,auth_session,issued_at,expires_at)
VALUES (repeat('c',64),'77777777-7777-7777-7777-777777777777','33333333-3333-3333-3333-333333333333',clock_timestamp(),clock_timestamp()+interval '10 minutes');
SELECT is(sso.load_session(repeat('c',64))->>'mapped','false','unbound session reports unmapped');
SELECT is((SELECT count(*)::integer FROM sso.identity_bindings WHERE canonical_sub='77777777-7777-7777-7777-777777777777'),0,'session read created no binding');

SELECT * FROM finish();
ROLLBACK;
