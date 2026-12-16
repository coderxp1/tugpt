-- desktop_auth_redeem_race.test.sql — genuine two-session redemption race
-- for sso.desktop_auth_redeem_code (migration 20261129000044).
--
-- Two sessions redeem the SAME code concurrently. Session A redeems and
-- holds its transaction open (the code row is locked FOR UPDATE and
-- deleted inside A's transaction; the session row is inserted but
-- uncommitted). Session B's redemption blocks on the row lock. A
-- commits; B proceeds, observes the winner's committed delete, and
-- returns not_found. Exactly one session exists afterwards.
--
-- What this pins: redemption is exactly-once under genuine concurrency,
-- not just under sequential replay. If the lock/validate/consume were
-- not atomic, both sessions could validate the same row and both insert
-- a session.
--
-- WHY THIS FILE LIVES OUTSIDE supabase/tests/: same reason as
-- media_quota_race.test.sql — the race needs two genuine database
-- sessions via a dblink self-connection, which a non-superuser cannot
-- open. Run it explicitly as the cluster superuser, e.g.:
--
--   psql -h 127.0.0.1 -p <port> -U <superuser> -d <db> \
--     -f supabase/race-tests/desktop_auth_redeem_race.test.sql
--
-- If run as a non-superuser, or the self-connection fails, it FAILS
-- CLOSED (RAISE EXCEPTION) — there is no skip path in this file.

CREATE EXTENSION IF NOT EXISTS dblink;

BEGIN;

-- Fail closed: this file only runs as a superuser.
DO $guard$
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'desktop redeem race: must run as a superuser; current_user=%', current_user;
  END IF;
END $guard$;

SELECT plan(5);

CREATE TEMP TABLE _drace_out(
  a_outcome TEXT, b_outcome TEXT, session_ct INT, winner_hash TEXT, code_ct INT
);

DO $drace$
DECLARE
  v_conn   TEXT := format('host=127.0.0.1 port=%s dbname=%s', inet_server_port(), current_database());
  v_subj   UUID := 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  v_auth   UUID := 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  v_code   TEXT := repeat('e', 64);
  v_state  TEXT := repeat('5', 64);
  v_chal   TEXT := repeat('R', 43);
  v_sess_a TEXT := repeat('6', 64);
  v_sess_b TEXT := repeat('7', 64);
  v_a_out  TEXT;
  v_b_rec  JSONB;
  v_b_out  TEXT;
  v_sess_ct INT;
  v_winner TEXT;
  v_code_ct INT;
BEGIN
  -- Fail closed: as superuser the self-connection must work.
  BEGIN
    PERFORM dblink_connect('drace_selftest', v_conn);
    PERFORM dblink_disconnect('drace_selftest');
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'desktop redeem race: dblink self-connection failed as superuser %: %',
      current_user, SQLERRM;
  END;

  -- 1. Committed fixture: one issued code, via its own session (this
  --    session's inserts would be uncommitted and invisible).
  PERFORM dblink_connect('drace_setup', v_conn);
  PERFORM dblink_exec('drace_setup', 'BEGIN');
  PERFORM 1 FROM dblink('drace_setup', format(
    $$SELECT sso.desktop_auth_issue_code('%s','%s','%s','%s','%s',
        clock_timestamp() + interval '15 minutes', clock_timestamp() + interval '5 minutes') AS ok$$,
    v_code, v_state, v_chal, v_subj, v_auth)) AS t(ok BOOLEAN);
  PERFORM dblink_exec('drace_setup', 'COMMIT');
  PERFORM dblink_disconnect('drace_setup');

  -- 2. Session A redeems and HOLDS its transaction open.
  PERFORM dblink_connect('drace_a', v_conn);
  PERFORM dblink_exec('drace_a', 'BEGIN');
  SELECT rec ->> 'outcome' INTO v_a_out
  FROM dblink('drace_a', format(
    $$SELECT sso.desktop_auth_redeem_code('%s','%s','%s','%s') AS rec$$,
    v_code, v_state, v_chal, v_sess_a)) AS t(rec JSONB);

  -- 3. Session B redeems the same code ASYNC — blocks on A's row lock.
  PERFORM dblink_connect('drace_b', v_conn);
  PERFORM dblink_exec('drace_b', 'BEGIN');
  PERFORM dblink_send_query('drace_b', format(
    $$SELECT sso.desktop_auth_redeem_code('%s','%s','%s','%s') AS rec$$,
    v_code, v_state, v_chal, v_sess_b));
  PERFORM pg_sleep(0.5);

  -- 4. A commits; B is released and must observe the consumed code.
  PERFORM dblink_exec('drace_a', 'COMMIT');
  SELECT rec INTO v_b_rec FROM dblink_get_result('drace_b') AS t(rec JSONB);
  v_b_out := v_b_rec ->> 'outcome';
  PERFORM dblink_exec('drace_b', 'COMMIT');
  PERFORM dblink_disconnect('drace_b');
  PERFORM dblink_disconnect('drace_a');

  -- 5. Record the outcome.
  SELECT count(*)::int INTO v_sess_ct FROM sso.sessions WHERE hash IN (v_sess_a, v_sess_b);
  SELECT hash INTO v_winner FROM sso.sessions WHERE hash IN (v_sess_a, v_sess_b) LIMIT 1;
  SELECT count(*)::int INTO v_code_ct FROM sso.desktop_codes WHERE hash = v_code;
  INSERT INTO _drace_out VALUES (v_a_out, v_b_out, v_sess_ct, v_winner, v_code_ct);

  -- 6. Cleanup so no other run sees this file's state.
  DELETE FROM sso.sessions WHERE hash IN (v_sess_a, v_sess_b);
END $drace$;

SELECT is((SELECT a_outcome FROM _drace_out), 'redeemed',
  'R1: the first redeemer wins');
SELECT is((SELECT b_outcome FROM _drace_out), 'not_found',
  'R2: the concurrent second redeemer gets not_found, not a session');
SELECT is((SELECT session_ct FROM _drace_out), 1,
  'R3: exactly one session exists after the race');
SELECT is((SELECT winner_hash FROM _drace_out), repeat('6',64),
  'R4: the surviving session is the winner''s');
SELECT is((SELECT code_ct FROM _drace_out), 0,
  'R5: the code is consumed exactly once');

SELECT * FROM finish();
ROLLBACK;
