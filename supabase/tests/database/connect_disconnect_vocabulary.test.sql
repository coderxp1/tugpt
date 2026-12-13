-- connect_disconnect_vocabulary.test.sql — the disconnect status-vocabulary
-- contract, pinned against the REAL schema.
--
-- Why this file exists (Batch 11 defect, found by Agent 2's wave-1 audit):
-- packages/connect-server's disconnectProvider ended with the equivalent of
--   UPDATE connected_accounts SET status = 'revoked'
-- but the status CHECK in 20261112000001 has no 'revoked' value: a revoked
-- connection is status 'disconnected' with revoked_at set (the pairing
-- connected_accounts_revoked_is_disconnected requires). Against a real
-- database the update errored AFTER the broker had already destroyed the
-- credential, so every Google/Microsoft disconnect surfaced as
-- disconnect_failed. The TypeScript unit tests missed it because their
-- fake database enforces no CHECK constraint. This file executes the
-- disconnect write shapes — the pre-fix form, the fixed form, and the
-- broker's own revocation write — against the actual constraints, so the
-- vocabulary the TypeScript depends on is itself under test.
--
-- Wave 2 additions pinned here as well: the last_error_code values the
-- broker now writes (DECRYPT_FAILED health marking, UPSTREAM_REVOKE_*
-- disconnect outcomes) must satisfy that column's CHECK pattern.
BEGIN;
SELECT plan(14);

-- ---------------------------------------------------------------- setup
INSERT INTO auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at,
  raw_app_meta_data, raw_user_meta_data, is_super_admin, confirmation_token, recovery_token, email_change_token_new, email_change) VALUES
 ('00000000-0000-0000-0000-000000000000','d1111111-1111-4111-8111-111111111111','authenticated','authenticated','d_owner@example.com','',now(),now(),now(),'{}','{}',false,'','','','');
INSERT INTO public.organizations (id, name, slug) VALUES
 ('da000000-0000-4000-8000-00000000000a','Disconnect A','disconnect-a');
INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
 ('da000000-0000-4000-8000-00000000000a','d1111111-1111-4111-8111-111111111111','owner');

INSERT INTO public.connected_accounts (id, organization_id, provider_key, owner_type, owner_user_id, external_account_id, status) VALUES
 ('dc0000a1-0000-4000-8000-000000000001','da000000-0000-4000-8000-00000000000a','google','organization',NULL,'g-sub-disc-1','connected'),
 ('dc0000a2-0000-4000-8000-000000000002','da000000-0000-4000-8000-00000000000a','microsoft','organization',NULL,'ms-sub-disc-2','connected'),
 ('dc0000a3-0000-4000-8000-000000000003','da000000-0000-4000-8000-00000000000a','google','organization',NULL,'g-sub-disc-3','connected');
INSERT INTO public.connected_account_credentials (connection_id, organization_id, kind, credential_version, key_id, iv, ciphertext, auth_tag) VALUES
 ('dc0000a1-0000-4000-8000-000000000001','da000000-0000-4000-8000-00000000000a','oauth_token_set',1,'org.v1', '\x0000000000000000000000d1', '\xdeadbeef', '\x000000000000000000000000000000d1'),
 ('dc0000a2-0000-4000-8000-000000000002','da000000-0000-4000-8000-00000000000a','oauth_token_set',1,'org.v1', '\x0000000000000000000000d2', '\xdeadbeef', '\x000000000000000000000000000000d2');

-- ------------------------------------------------- 1-2 the pre-fix defect
-- The exact statement the pre-fix disconnect issued (status 'revoked'):
-- the real schema rejects it. Had this assertion existed, the defect
-- could not have shipped behind fake-DB unit tests.
SELECT throws_ok($$UPDATE public.connected_accounts SET status = 'revoked'
  WHERE id = 'dc0000a1-0000-4000-8000-000000000001' AND organization_id = 'da000000-0000-4000-8000-00000000000a'$$,
  '23514', NULL, 'pre-fix disconnect form (status revoked) violates the status CHECK on a real database');
SELECT is((SELECT status FROM public.connected_accounts WHERE id = 'dc0000a1-0000-4000-8000-000000000001'), 'connected',
  'the rejected update left the connection untouched (statement atomicity)');

-- ------------------------------------------------- 3-5 the fixed form
SELECT lives_ok($$UPDATE public.connected_accounts SET status = 'disconnected', revoked_at = now()
  WHERE id = 'dc0000a1-0000-4000-8000-000000000001' AND organization_id = 'da000000-0000-4000-8000-00000000000a'$$,
  'fixed disconnect form (disconnected + revoked_at) is accepted by the real schema');
SELECT is((SELECT status FROM public.connected_accounts WHERE id = 'dc0000a1-0000-4000-8000-000000000001'), 'disconnected',
  'the connection reads back disconnected');
SELECT ok((SELECT revoked_at IS NOT NULL FROM public.connected_accounts WHERE id = 'dc0000a1-0000-4000-8000-000000000001'),
  'revoked_at is set on the disconnected row');

-- ------------------------------------------------- 6 the pairing rule
SELECT throws_ok($$UPDATE public.connected_accounts SET revoked_at = now()
  WHERE id = 'dc0000a3-0000-4000-8000-000000000003' AND organization_id = 'da000000-0000-4000-8000-00000000000a'$$,
  '23514', NULL, 'revoked_at without status disconnected violates connected_accounts_revoked_is_disconnected');

-- --------------------------------------- 7-9 the broker's revocation write
-- PostgresCredentialStore's revocation: ciphertext row deleted, then the
-- account update below (verbatim shape, wave-2 outcome code included).
DELETE FROM public.connected_account_credentials
  WHERE connection_id = 'dc0000a2-0000-4000-8000-000000000002' AND organization_id = 'da000000-0000-4000-8000-00000000000a';
SELECT lives_ok($$UPDATE public.connected_accounts SET status = 'disconnected', last_error_code = 'UPSTREAM_REVOKE_FAILED', revoked_at = now(), updated_at = now()
  WHERE organization_id = 'da000000-0000-4000-8000-00000000000a' AND id = 'dc0000a2-0000-4000-8000-000000000002' AND revoked_at IS NULL$$,
  'broker revocation write with an upstream-failure code satisfies every CHECK');
SELECT is((SELECT last_error_code FROM public.connected_accounts WHERE id = 'dc0000a2-0000-4000-8000-000000000002'), 'UPSTREAM_REVOKE_FAILED',
  'the upstream-failure outcome is durable on the disconnected row');
SELECT is((SELECT count(*)::int FROM public.connected_account_credentials WHERE connection_id = 'dc0000a2-0000-4000-8000-000000000002'), 0,
  'revocation destroyed the ciphertext row');

-- --------------------------------------- 10-14 the wave-2 code vocabulary
SELECT lives_ok($$UPDATE public.connected_accounts SET status = 'requires_authorization', last_error_code = 'DECRYPT_FAILED'
  WHERE id = 'dc0000a3-0000-4000-8000-000000000003' AND organization_id = 'da000000-0000-4000-8000-00000000000a'$$,
  'the credential-health mark (requires_authorization + DECRYPT_FAILED) satisfies the CHECKs');
SELECT lives_ok($$UPDATE public.connected_accounts SET last_error_code = 'UPSTREAM_REVOKE_SKIPPED'
  WHERE id = 'dc0000a3-0000-4000-8000-000000000003' AND organization_id = 'da000000-0000-4000-8000-00000000000a'$$,
  'UPSTREAM_REVOKE_SKIPPED satisfies the last_error_code pattern');
SELECT throws_ok($$UPDATE public.connected_accounts SET last_error_code = 'decrypt_failed'
  WHERE id = 'dc0000a3-0000-4000-8000-000000000003' AND organization_id = 'da000000-0000-4000-8000-00000000000a'$$,
  '23514', NULL, 'a lowercase error code violates the last_error_code pattern');
SELECT throws_ok($$UPDATE public.connected_accounts SET last_error_code = 'UPSTREAM REVOKE FAILED'
  WHERE id = 'dc0000a3-0000-4000-8000-000000000003' AND organization_id = 'da000000-0000-4000-8000-00000000000a'$$,
  '23514', NULL, 'an error code with spaces violates the last_error_code pattern');
SELECT is((SELECT status FROM public.connected_accounts WHERE id = 'dc0000a3-0000-4000-8000-000000000003'), 'requires_authorization',
  'the health-marked connection reads back requires_authorization (picker/runtime/broker agree on the row)');

SELECT * FROM finish();
ROLLBACK;
