-- Onboarding creation idempotency (G-6, migration 20261129000055).
--
-- POST /api/v1/organizations delegates to public.create_organization_with_owner.
-- With a per-attempt idempotency key, retries of one onboarding attempt
-- (double submit, lost response, edited slug) return the organization the
-- attempt created instead of creating a second one; a fresh key is a new
-- attempt and may create a further organization (Settings "create another
-- organization"); keyless calls keep the pre-existing behavior exactly.
-- Concurrency is proven separately by
-- scripts/database-tests/run_onboarding_concurrency_tests.sh (pgTAP is
-- single-session by construction).
BEGIN;
SET LOCAL search_path=public,extensions,pg_catalog;
SELECT no_plan();

-- Fixtures: two synthetic users, no organizations yet.
INSERT INTO auth.users(id,email,email_confirmed_at,role,aud,raw_user_meta_data,raw_app_meta_data)
VALUES ('11111111-1111-1111-1111-111111111111','idem-owner@example.invalid',now(),'authenticated','authenticated','{}','{}'),
('22222222-2222-2222-2222-222222222222','idem-other@example.invalid',now(),'authenticated','authenticated','{}','{}') ON CONFLICT(id) DO NOTHING;
INSERT INTO public.profiles(id,email) VALUES ('11111111-1111-1111-1111-111111111111','idem-owner@example.invalid'),('22222222-2222-2222-2222-222222222222','idem-other@example.invalid') ON CONFLICT(id) DO NOTHING;

CREATE TEMP TABLE _idem (k text PRIMARY KEY, v uuid) ON COMMIT DROP;

-- Caller context: legacy (non-bridge) authenticated claims for the owner.
SELECT set_config('request.jwt.claims',jsonb_build_object('sub','11111111-1111-1111-1111-111111111111','role','authenticated')::text,true);

-- Signature discipline: exactly one canonical signature per function, the
-- old three-argument forms replaced (existing 3-arg calls take the NULL
-- default for the key and keep legacy behavior; proven below).
SELECT is((SELECT count(*)::int FROM pg_proc WHERE proname='create_organization_with_owner' AND pronamespace='public'::regnamespace),1,'exactly one public.create_organization_with_owner signature');
SELECT is((SELECT count(*)::int FROM pg_proc WHERE proname='create_organization_with_owner' AND pronamespace='private'::regnamespace),1,'exactly one private.create_organization_with_owner signature');
SELECT ok(NOT has_table_privilege('authenticated','private.organization_creation_keys','SELECT'),'key table is not readable by the authenticated role');
SELECT ok(NOT has_table_privilege('anon','private.organization_creation_keys','SELECT'),'key table is not readable by the anon role');

-- First keyed creation.
INSERT INTO _idem SELECT 'first', public.create_organization_with_owner('Idem First','idem-first','11111111-1111-1111-1111-111111111111','a0000000-0000-4000-8000-000000000001');
SELECT ok((SELECT v FROM _idem WHERE k='first') IS NOT NULL,'keyed creation returns an organization id');
SELECT is((SELECT organization_id FROM private.organization_creation_keys WHERE owner_id='11111111-1111-1111-1111-111111111111' AND idempotency_key='a0000000-0000-4000-8000-000000000001'),(SELECT v FROM _idem WHERE k='first'),'key row records the created organization');
SELECT is((SELECT role::text FROM public.organization_members WHERE organization_id=(SELECT v FROM _idem WHERE k='first') AND user_id='11111111-1111-1111-1111-111111111111'),'owner','creator is the owner of the created organization');

-- Double submit: same key, same slug.
SELECT is(public.create_organization_with_owner('Idem First','idem-first','11111111-1111-1111-1111-111111111111','a0000000-0000-4000-8000-000000000001'),(SELECT v FROM _idem WHERE k='first'),'double submit (same key, same slug) returns the same organization');

-- Retry after a lost response, with an edited name and slug.
SELECT is(public.create_organization_with_owner('Idem First Renamed','idem-first-renamed','11111111-1111-1111-1111-111111111111','a0000000-0000-4000-8000-000000000001'),(SELECT v FROM _idem WHERE k='first'),'retry with a different slug returns the original organization');
SELECT ok(NOT EXISTS(SELECT 1 FROM public.organizations WHERE slug='idem-first-renamed'),'no organization was created for the retried slug');
SELECT is((SELECT name FROM public.organizations WHERE id=(SELECT v FROM _idem WHERE k='first')),'Idem First','the stored organization keeps the original name');
SELECT is((SELECT count(*)::int FROM public.organization_members WHERE user_id='11111111-1111-1111-1111-111111111111' AND role='owner'),1,'the owner still owns exactly one organization after the retries');
SELECT is((SELECT count(*)::int FROM private.organization_creation_keys WHERE owner_id='11111111-1111-1111-1111-111111111111'),1,'exactly one key row exists for the attempt');
SELECT is((SELECT count(*)::int FROM public.audit_logs WHERE organization_id=(SELECT v FROM _idem WHERE k='first') AND action='organization.create'),1,'exactly one organization.create audit row exists for the replayed organization');

-- A failed validation does not burn the key: invalid slug first, then the
-- same key succeeds with a valid slug.
SELECT throws_ok($q$SELECT public.create_organization_with_owner('Idem Second','INVALID SLUG','11111111-1111-1111-1111-111111111111','a0000000-0000-4000-8000-000000000002')$q$,'22023',NULL,'invalid slug with a key is rejected by validation');
INSERT INTO _idem SELECT 'second', public.create_organization_with_owner('Idem Second','idem-second','11111111-1111-1111-1111-111111111111','a0000000-0000-4000-8000-000000000002');
SELECT ok((SELECT v FROM _idem WHERE k='second') IS DISTINCT FROM (SELECT v FROM _idem WHERE k='first'),'a fresh key creates a second, distinct organization (create-another stays possible)');
SELECT is((SELECT count(*)::int FROM public.organization_members WHERE user_id='11111111-1111-1111-1111-111111111111' AND role='owner'),2,'the owner now owns two organizations');

-- A genuine slug conflict still surfaces with a fresh key: the
-- unique_violation handler must not swallow it as a replay.
SELECT throws_ok($q$SELECT public.create_organization_with_owner('Idem First Clone','idem-first','11111111-1111-1111-1111-111111111111','a0000000-0000-4000-8000-000000000003')$q$,'23505',NULL,'fresh key with a taken slug still raises the slug unique violation');
SELECT ok(NOT EXISTS(SELECT 1 FROM private.organization_creation_keys WHERE idempotency_key='a0000000-0000-4000-8000-000000000003'),'a failed creation records no key row');

-- Keyless calls keep legacy behavior: creation works, and a duplicate
-- slug is a plain unique violation.
INSERT INTO _idem SELECT 'legacy', public.create_organization_with_owner('Idem Legacy','idem-legacy','11111111-1111-1111-1111-111111111111');
SELECT ok((SELECT v FROM _idem WHERE k='legacy') IS NOT NULL,'keyless creation still works');
SELECT throws_ok($q$SELECT public.create_organization_with_owner('Idem Legacy Clone','idem-legacy','11111111-1111-1111-1111-111111111111')$q$,'23505',NULL,'keyless duplicate slug still raises the slug unique violation');

-- Keys are scoped per owner: the other user presenting the first user's
-- key value runs an independent attempt and gets their own organization.
SELECT set_config('request.jwt.claims',jsonb_build_object('sub','22222222-2222-2222-2222-222222222222','role','authenticated')::text,true);
INSERT INTO _idem SELECT 'other', public.create_organization_with_owner('Idem Other','idem-other','22222222-2222-2222-2222-222222222222','a0000000-0000-4000-8000-000000000001');
SELECT ok((SELECT v FROM _idem WHERE k='other') IS DISTINCT FROM (SELECT v FROM _idem WHERE k='first'),'the same key value under another owner creates that owner''s own organization');
SELECT is(public.create_organization_with_owner('Idem Other','idem-other','22222222-2222-2222-2222-222222222222','a0000000-0000-4000-8000-000000000001'),(SELECT v FROM _idem WHERE k='other'),'the other owner''s retry returns their own organization');

-- Authorization is unchanged on the keyed path.
SELECT throws_ok($q$SELECT public.create_organization_with_owner('Forged','idem-forged','11111111-1111-1111-1111-111111111111','a0000000-0000-4000-8000-000000000009')$q$,'42501',NULL,'keyed creation for another owner is still refused');
SELECT ok(NOT EXISTS(SELECT 1 FROM public.organizations WHERE slug='idem-forged'),'the forged attempt created nothing');

SELECT * FROM finish();
ROLLBACK;
