-- Desktop sign-in authorization-code store (migration 20261129000038),
-- plus the atomic redemption RPC (migration 20261129000044).
-- Covers: pending-pair issuance and single-use consume, code issuance
-- and atomic take (the burn), PKCE challenge binding at the DB layer,
-- expiry visibility to the handler (expired rows are returned by the
-- take so the handler can answer code_expired, and the take still
-- burns them), session creation through the existing sso.sessions
-- machinery, revocation-tombstone refusal, cross-identity isolation,
-- the expiry sweep, the sso_control-only ACL posture, and — for the
-- 044 redeem RPC — failed-attempt counting without burning (the
-- burn-before-verify fix), the 5-failure threshold burn, the distinct
-- outcomes, and atomic session creation on redemption. The genuine
-- two-session redemption race lives in
-- supabase/race-tests/desktop_auth_redeem_race.test.sql.
BEGIN;
SET LOCAL search_path = public, extensions, pg_catalog;
SELECT plan(72);

-- Fixtures: subject A 11111111-... / auth session 33333333-...;
-- subject B 22222222-... / auth sessions 44444444-... and 55555555-....

-- --- Pending pair -----------------------------------------------------------
SELECT ok(sso.desktop_auth_begin(repeat('a',64), repeat('A',43), clock_timestamp() + interval '10 minutes'),
  'pending pair parked');
SELECT ok(NOT sso.desktop_auth_begin(repeat('a',64), repeat('B',43), clock_timestamp() + interval '10 minutes'),
  're-begin of a parked state refused (no supersede)');
SELECT is((SELECT challenge FROM sso.desktop_pending WHERE state_hash = repeat('a',64)), repeat('A',43),
  'parked challenge is the original one');
SELECT is(sso.desktop_auth_take_pending(repeat('a',64)) ->> 'challenge', repeat('A',43),
  'take_pending returns the parked challenge');
SELECT is(sso.desktop_auth_take_pending(repeat('a',64)), NULL::jsonb,
  'take_pending is single-use');
SELECT ok(NOT sso.desktop_auth_begin('not-a-hash', repeat('A',43), clock_timestamp() + interval '10 minutes'),
  'begin with a malformed state hash refused');
SELECT ok(sso.desktop_auth_begin(repeat('d',64), repeat('A',43), clock_timestamp() - interval '1 minute'),
  'expired pending pair can be parked (expiry is handler-enforced)');
SELECT ok((sso.desktop_auth_take_pending(repeat('d',64)) ->> 'expires_at')::timestamptz < clock_timestamp(),
  'take_pending returns the expired record so the handler can answer expired');
SELECT is(sso.desktop_auth_take_pending(repeat('d',64)), NULL::jsonb,
  'take of an expired pending pair still burns it');

-- --- Code issuance and take ---------------------------------------------------
SELECT ok(sso.desktop_auth_issue_code(repeat('b',64), repeat('a',64), repeat('A',43),
    '11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333',
    clock_timestamp() + interval '15 minutes', clock_timestamp() + interval '5 minutes'),
  'code issued');
SELECT ok(NOT sso.desktop_auth_issue_code(repeat('b',64), repeat('a',64), repeat('A',43),
    '11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333',
    clock_timestamp() + interval '15 minutes', clock_timestamp() + interval '5 minutes'),
  'duplicate code hash refused');
CREATE TEMP TABLE _taken ON COMMIT DROP AS
  SELECT sso.desktop_auth_take_code(repeat('b',64)) AS rec;
SELECT is((SELECT rec ->> 'state_hash' FROM _taken), repeat('a',64),
  'take_code returns the bound state hash');
SELECT is((SELECT rec ->> 'challenge' FROM _taken), repeat('A',43),
  'take_code returns the bound PKCE challenge atomically with the code');
SELECT is((SELECT rec ->> 'subject' FROM _taken), '11111111-1111-1111-1111-111111111111',
  'take_code returns the authorizing subject');
SELECT is((SELECT rec ->> 'auth_session' FROM _taken), '33333333-3333-3333-3333-333333333333',
  'take_code returns the authorizing auth session');
SELECT ok((SELECT rec ->> 'session_deadline' FROM _taken) IS NOT NULL,
  'take_code returns the session deadline');
SELECT ok((SELECT rec ->> 'expires_at' FROM _taken) IS NOT NULL,
  'take_code returns the code expiry');
SELECT is(sso.desktop_auth_take_code(repeat('b',64)), NULL::jsonb,
  'take_code is single-use (replay returns null)');
SELECT ok(sso.desktop_auth_issue_code(repeat('e',64), repeat('a',64), repeat('A',43),
    '11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333',
    clock_timestamp() + interval '15 minutes', clock_timestamp() - interval '1 minute'),
  'expired code can be issued in a fixture (expiry is handler-enforced)');
CREATE TEMP TABLE _taken_expired ON COMMIT DROP AS
  SELECT sso.desktop_auth_take_code(repeat('e',64)) AS rec;
SELECT ok((SELECT (rec ->> 'expires_at')::timestamptz FROM _taken_expired) < clock_timestamp(),
  'take_code returns the expired record so the handler can answer code_expired');
SELECT is(sso.desktop_auth_take_code(repeat('e',64)), NULL::jsonb,
  'take of an expired code still burns it');
SELECT ok(NOT sso.desktop_auth_issue_code('bad-hash', repeat('a',64), repeat('A',43),
    '11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333',
    clock_timestamp() + interval '15 minutes', clock_timestamp() + interval '5 minutes'),
  'issue with a malformed code hash refused');

-- --- Session creation ---------------------------------------------------------
CREATE TEMP TABLE _sess ON COMMIT DROP AS
  SELECT sso.desktop_auth_create_session(
    '11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333',
    repeat('c',64), clock_timestamp() + interval '15 minutes') AS rec;
SELECT ok((SELECT rec FROM _sess) IS NOT NULL,
  'create_session returns the session expiry for a live family');
SELECT is(sso.load_session(repeat('c',64)) ->> 'subject', '11111111-1111-1111-1111-111111111111',
  'the exchanged session loads through the existing session machinery');

-- --- Cross-identity isolation and revocation -----------------------------------
SELECT ok(sso.desktop_auth_create_session(
    '22222222-2222-2222-2222-222222222222', '55555555-5555-5555-5555-555555555555',
    repeat('8',64), clock_timestamp() + interval '15 minutes') IS NOT NULL,
  'a second identity family can hold its own session');
SELECT sso.revoke_auth_session('11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333');
SELECT is(sso.load_session(repeat('8',64)) ->> 'subject', '22222222-2222-2222-2222-222222222222',
  'revoking identity A leaves identity B session live');
SELECT is(sso.load_session(repeat('c',64)), NULL::jsonb,
  'revoking identity A kills identity A exchanged session');
SELECT sso.revoke_auth_session('22222222-2222-2222-2222-222222222222', '44444444-4444-4444-4444-444444444444');
SELECT ok(NOT sso.desktop_auth_issue_code(repeat('f',64), repeat('a',64), repeat('A',43),
    '22222222-2222-2222-2222-222222222222', '44444444-4444-4444-4444-444444444444',
    clock_timestamp() + interval '15 minutes', clock_timestamp() + interval '5 minutes'),
  'code issuance refused for a revoked session family');
SELECT is(sso.desktop_auth_create_session(
    '22222222-2222-2222-2222-222222222222', '44444444-4444-4444-4444-444444444444',
    repeat('9',64), clock_timestamp() + interval '15 minutes'), NULL::jsonb,
  'session creation refused for a revoked session family');
SELECT is(sso.desktop_auth_create_session(
    '22222222-2222-2222-2222-222222222222', '55555555-5555-5555-5555-555555555555',
    repeat('7',64), clock_timestamp() - interval '1 minute'), NULL::jsonb,
  'session creation refused past the authorizing deadline');

-- --- Expiry sweep ---------------------------------------------------------------
INSERT INTO sso.desktop_pending(state_hash, challenge, expires_at)
  VALUES (repeat('1',64), repeat('A',43), clock_timestamp() - interval '2 days');
INSERT INTO sso.desktop_codes(hash, state_hash, challenge, subject, auth_session, session_deadline, expires_at)
  VALUES (repeat('2',64), repeat('a',64), repeat('A',43),
    '11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333',
    clock_timestamp() - interval '2 days', clock_timestamp() - interval '2 days');
SELECT sso.desktop_auth_cleanup_expired();
SELECT is((SELECT count(*) FROM sso.desktop_pending WHERE state_hash = repeat('1',64)), 0::bigint,
  'sweep deletes long-expired pending rows');
SELECT is((SELECT count(*) FROM sso.desktop_codes WHERE hash = repeat('2',64)), 0::bigint,
  'sweep deletes long-expired code rows');

-- --- Atomic redemption (migration 044) -------------------------------------------
-- Fixtures: subject C 66666666-... / auth session 77777777-...;
-- subject D 88888888-... / auth session 99999999-....
CREATE TEMP TABLE _rf ON COMMIT DROP AS
  SELECT clock_timestamp() + interval '15 minutes' AS deadline;

-- Wrong verifier: mismatch, counted, code SURVIVES (the 044 fix).
SELECT ok(sso.desktop_auth_issue_code(repeat('3',64), repeat('5',64), repeat('R',43),
    '66666666-6666-6666-6666-666666666666', '77777777-7777-7777-7777-777777777777',
    (SELECT deadline FROM _rf), clock_timestamp() + interval '5 minutes'),
  'redeem: code issued for subject C');
SELECT is((SELECT failed_attempts FROM sso.desktop_codes WHERE hash = repeat('3',64)), 0,
  'redeem: failed_attempts starts at 0');
CREATE TEMP TABLE _m1 ON COMMIT DROP AS
  SELECT sso.desktop_auth_redeem_code(repeat('3',64), repeat('5',64), repeat('X',43), repeat('4',64)) AS rec;
SELECT is((SELECT rec ->> 'outcome' FROM _m1), 'mismatch',
  'redeem: wrong verifier returns mismatch');
SELECT is((SELECT rec ->> 'mismatch_kind' FROM _m1), 'verifier',
  'redeem: wrong verifier is a verifier mismatch');
SELECT is(((SELECT rec ->> 'failed_attempts' FROM _m1))::integer, 1,
  'redeem: the failure is counted in the result');
SELECT is((SELECT failed_attempts FROM sso.desktop_codes WHERE hash = repeat('3',64)), 1,
  'redeem: wrong verifier leaves the code alive with failed_attempts = 1');

-- Wrong state: distinguished kind, counted, code still survives.
CREATE TEMP TABLE _m2 ON COMMIT DROP AS
  SELECT sso.desktop_auth_redeem_code(repeat('3',64), repeat('6',64), repeat('R',43), repeat('4',64)) AS rec;
SELECT is((SELECT rec ->> 'outcome' FROM _m2), 'mismatch',
  'redeem: wrong state returns mismatch');
SELECT is((SELECT rec ->> 'mismatch_kind' FROM _m2), 'state',
  'redeem: wrong state is a state mismatch');
SELECT is((SELECT failed_attempts FROM sso.desktop_codes WHERE hash = repeat('3',64)), 2,
  'redeem: the state failure is counted too');

-- The legitimate holder redeems after both failures: exactly one
-- session, created atomically, capped at the authorizing deadline.
CREATE TEMP TABLE _m3 ON COMMIT DROP AS
  SELECT sso.desktop_auth_redeem_code(repeat('3',64), repeat('5',64), repeat('R',43), repeat('4',64)) AS rec;
SELECT is((SELECT rec ->> 'outcome' FROM _m3), 'redeemed',
  'redeem: the legitimate redemption succeeds after failed attempts');
SELECT is(sso.load_session(repeat('4',64)) ->> 'subject', '66666666-6666-6666-6666-666666666666',
  'redeem: the created session loads through the existing session machinery');
SELECT is((SELECT expires_at FROM sso.sessions WHERE hash = repeat('4',64)), (SELECT deadline FROM _rf),
  'redeem: the created session is capped at the authorizing session deadline');
SELECT is((SELECT count(*) FROM sso.desktop_codes WHERE hash = repeat('3',64)), 0::bigint,
  'redeem: successful redemption consumes the code');
SELECT is(sso.desktop_auth_redeem_code(repeat('3',64), repeat('5',64), repeat('R',43), repeat('4',64)) ->> 'outcome',
  'not_found', 'redeem: replay after success is rejected as not_found');

-- Threshold: four mismatches leave the code alive, the fifth burns it.
SELECT ok(sso.desktop_auth_issue_code(repeat('0',64), repeat('5',64), repeat('R',43),
    '66666666-6666-6666-6666-666666666666', '77777777-7777-7777-7777-777777777777',
    (SELECT deadline FROM _rf), clock_timestamp() + interval '5 minutes'),
  'redeem: threshold fixture code issued');
SELECT is((SELECT count(*) FROM (SELECT (sso.desktop_auth_redeem_code(repeat('0',64), repeat('5',64), repeat('X',43), repeat('4',64)) ->> 'outcome') AS o FROM generate_series(1,4)) s WHERE o = 'mismatch'),
  4::bigint, 'redeem: four mismatches all return mismatch');
SELECT is((SELECT failed_attempts FROM sso.desktop_codes WHERE hash = repeat('0',64)), 4,
  'redeem: four mismatches leave the code alive at failed_attempts = 4');
CREATE TEMP TABLE _m5 ON COMMIT DROP AS
  SELECT sso.desktop_auth_redeem_code(repeat('0',64), repeat('5',64), repeat('X',43), repeat('4',64)) AS rec;
SELECT is((SELECT rec ->> 'outcome' FROM _m5), 'mismatch',
  'redeem: the fifth mismatch still reports mismatch (no lockout oracle)');
SELECT is(((SELECT rec ->> 'failed_attempts' FROM _m5))::integer, 5,
  'redeem: the fifth mismatch reports failed_attempts = 5');
SELECT is((SELECT count(*) FROM sso.desktop_codes WHERE hash = repeat('0',64)), 0::bigint,
  'redeem: the fifth mismatch burns the code');
SELECT is(sso.desktop_auth_redeem_code(repeat('0',64), repeat('5',64), repeat('R',43), repeat('4',64)) ->> 'outcome',
  'not_found', 'redeem: even the correct verifier cannot redeem a burned code');

-- Expired code: outcome expired, row deleted (expiry still burns, and
-- no failed-attempt increment is involved); a second presentation is
-- plain not_found.
SELECT ok(sso.desktop_auth_issue_code(repeat('9',64), repeat('5',64), repeat('R',43),
    '66666666-6666-6666-6666-666666666666', '77777777-7777-7777-7777-777777777777',
    (SELECT deadline FROM _rf), clock_timestamp() - interval '1 minute'),
  'redeem: expired fixture code issued');
SELECT is(sso.desktop_auth_redeem_code(repeat('9',64), repeat('5',64), repeat('R',43), repeat('4',64)) ->> 'outcome',
  'expired', 'redeem: an expired code returns expired');
SELECT is((SELECT count(*) FROM sso.desktop_codes WHERE hash = repeat('9',64)), 0::bigint,
  'redeem: an expired code is deleted at redemption');
SELECT is(sso.desktop_auth_redeem_code(repeat('9',64), repeat('5',64), repeat('R',43), repeat('4',64)) ->> 'outcome',
  'not_found', 'redeem: a second presentation of an expired code is not_found');

-- Authorizing session deadline passed (code itself unexpired).
SELECT ok(sso.desktop_auth_issue_code(repeat('8',64), repeat('5',64), repeat('R',43),
    '66666666-6666-6666-6666-666666666666', '77777777-7777-7777-7777-777777777777',
    clock_timestamp() - interval '1 minute', clock_timestamp() + interval '5 minutes'),
  'redeem: session-expired fixture code issued');
SELECT is(sso.desktop_auth_redeem_code(repeat('8',64), repeat('5',64), repeat('R',43), repeat('1',64)) ->> 'outcome',
  'session_expired', 'redeem: a passed authorizing deadline returns session_expired');
SELECT is((SELECT count(*) FROM sso.desktop_codes WHERE hash = repeat('8',64)), 0::bigint,
  'redeem: a session-expired code is deleted');
SELECT is((SELECT count(*) FROM sso.sessions WHERE hash = repeat('1',64)), 0::bigint,
  'redeem: session_expired creates no session');

-- Revoked family: session_invalid, code deleted, no session.
SELECT ok(sso.desktop_auth_issue_code(repeat('7',64), repeat('5',64), repeat('R',43),
    '88888888-8888-8888-8888-888888888888', '99999999-9999-9999-9999-999999999999',
    clock_timestamp() + interval '15 minutes', clock_timestamp() + interval '5 minutes'),
  'redeem: revoked-family fixture code issued before revocation');
SELECT sso.revoke_auth_session('88888888-8888-8888-8888-888888888888', '99999999-9999-9999-9999-999999999999');
SELECT is(sso.desktop_auth_redeem_code(repeat('7',64), repeat('5',64), repeat('R',43), repeat('2',64)) ->> 'outcome',
  'session_invalid', 'redeem: a revoked family returns session_invalid');
SELECT is((SELECT count(*) FROM sso.desktop_codes WHERE hash = repeat('7',64)), 0::bigint,
  'redeem: a session_invalid code is deleted');
SELECT is((SELECT count(*) FROM sso.sessions WHERE hash = repeat('2',64)), 0::bigint,
  'redeem: session_invalid creates no session');

-- Malformed input collapses to not_found (no format oracle).
SELECT is(sso.desktop_auth_redeem_code('not-a-hash', repeat('5',64), repeat('R',43), repeat('4',64)) ->> 'outcome',
  'not_found', 'redeem: malformed input returns not_found');

-- --- ACL posture ------------------------------------------------------------------
SELECT ok(has_function_privilege('sso_control', 'sso.desktop_auth_take_code(text)', 'EXECUTE'),
  'sso_control may execute the desktop RPCs');
SELECT ok(NOT has_function_privilege('authenticated', 'sso.desktop_auth_take_code(text)', 'EXECUTE'),
  'authenticated may not execute the desktop RPCs');
SELECT ok(has_function_privilege('sso_control', 'sso.desktop_auth_redeem_code(text,text,text,text)', 'EXECUTE'),
  'sso_control may execute the redeem RPC');
SELECT ok(NOT has_function_privilege('authenticated', 'sso.desktop_auth_redeem_code(text,text,text,text)', 'EXECUTE'),
  'authenticated may not execute the redeem RPC');
SELECT ok(NOT has_table_privilege('authenticated', 'sso.desktop_codes', 'SELECT'),
  'authenticated has no direct read on the code store');
SELECT ok((SELECT relforcerowsecurity FROM pg_class WHERE oid = 'sso.desktop_codes'::regclass),
  'RLS is forced on the code store');

SELECT * FROM finish();
ROLLBACK;
