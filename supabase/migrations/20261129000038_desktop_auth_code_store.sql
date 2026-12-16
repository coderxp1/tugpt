-- ===========================================================================
-- 20261129000038_desktop_auth_code_store.sql
--
-- Desktop sign-in authorization-code store (Agent 4, Wave 3 Task B2 /
-- Wave 4 completion). The web-side desktop auth endpoints
-- (apps/web/src/lib/auth/desktop.ts + desktop.server.ts, commit 50ce295)
-- are already written against the five RPCs below, reached only through
-- the existing control() bridge (PostgREST, Content-Profile: sso,
-- sso_control bridge token). Until this migration is applied the RPCs do
-- not exist, control() throws, and the handlers answer 503 — fail closed,
-- no fallback store. This migration is the store half of that contract.
--
-- WHY A DEDICATED STORE: sso.tickets has no state/challenge columns and
-- its RPCs are bound to canonical-token verification, so the desktop
-- flow (OAuth-style authorization code + PKCE) cannot reuse it. The two
-- tables here mirror the sso.tickets posture exactly:
--   * schema sso, RLS enabled AND forced, ALL privileges revoked from
--     PUBLIC / anon / authenticated / service_role / sso_control;
--   * the store holds only SHA-256 digests (state, code) plus the PKCE
--     challenge — never a raw code, state, verifier, or any token or
--     password;
--   * all access is through SECURITY DEFINER functions with
--     SET search_path = pg_catalog, granted to sso_control only,
--     mirroring sso.consume_ticket's semantics.
--
-- THE FIVE BINDING RPCS (names and parameter names are the production
-- contract in desktop.server.ts; do not rename):
--   desktop_auth_begin(p_state_hash, p_challenge, p_expires_at)
--     -> boolean. Parks a (state digest, challenge) pair for the
--     sign-in round trip. INSERT ... ON CONFLICT DO NOTHING: false
--     when the state is already parked (no supersede; the shell mints
--     a fresh state per attempt).
--   desktop_auth_take_pending(p_state_hash) -> jsonb | null
--     Atomic consume of the parked pair at resume: DELETE ... RETURNING.
--   desktop_auth_issue_code(p_code_hash, p_state_hash, p_challenge,
--     p_subject, p_auth_session, p_session_deadline, p_expires_at)
--     -> boolean. Records an issued code, bound to the state digest,
--     the PKCE challenge, and the authorizing identity + session
--     deadline. Refuses (false) when the authorizing session family is
--     under a revocation tombstone — the issue_ticket parity check.
--   desktop_auth_take_code(p_code_hash) -> jsonb | null
--     Atomic consume of a code at exchange: DELETE ... RETURNING. The
--     take IS the burn: it runs before any exchange check, so replay,
--     wrong-verifier and state-mismatch attempts all leave the code
--     dead, mirroring the shell's consume-on-callback discipline.
--   desktop_auth_create_session(p_subject, p_auth_session,
--     p_session_hash, p_session_deadline) -> jsonb {expires_at} | null
--     The session half of consume_ticket: refuses (null) when the
--     (subject, auth_session) family is revoked or the deadline has
--     passed; otherwise inserts into sso.sessions under the same
--     advisory lock consume_ticket uses, so an exchanged session can
--     never outlive the authorizing session's deadline and sign-out /
--     revocation keep working through the existing session machinery
--     (load_session, logout_session, revoke_auth_session). There is no
--     second identity system.
--   Plus desktop_auth_cleanup_expired() -> void, a sweep deleting
--   expired rows from both tables (1-day grace, mirroring
--   cleanup_expired); expiry does not depend on it (see below).
--
-- EXPIRY SEMANTICS — READ BEFORE "FIXING": the take functions delete
-- and return the row WITHOUT filtering on expires_at, deliberately.
-- The handler contract (desktop.ts) distinguishes code_expired /
-- pending-expired from not-found by inspecting the returned record's
-- expiresAt, exactly as the tested in-memory store behaves (its take
-- also deletes unconditionally). Filtering expired rows out inside
-- the RPC would collapse expired codes into code_invalid and break
-- that contract. Expiry is therefore enforced by the handlers against
-- their clock (5-minute code TTL, 10-minute pending TTL, both set at
-- issuance), and a take of an expired row still burns it. The spec
-- note in WAVE3-DESKTOP-AUTH-AGENT4.md suggested RPC-side expiry
-- filtering; the landed handler + test contract governs, and this
-- deviation is recorded in AGENT4-WAVE4-DESKTOP-AUTH-REPORT.md.
--
-- PROOF OF POSSESSION AT THIS LAYER: the challenge bound to the code
-- at issuance is returned atomically with the code record at take;
-- the handler compares base64url(SHA-256(verifier)) against it in
-- constant time. An intercepted code alone is not exchangeable: the
-- verifier never appears in any redirect, cookie, or stored row.
--
-- Regression: supabase/tests/database/sso_desktop_auth.test.sql
-- ===========================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ---------------------------------------------------------------------------
-- 1. Tables — the parked pending pair and the issued codes
-- ---------------------------------------------------------------------------

CREATE TABLE sso.desktop_pending (
  state_hash  text PRIMARY KEY CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  challenge   text NOT NULL,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE sso.desktop_codes (
  hash             text PRIMARY KEY CHECK (hash ~ '^[0-9a-f]{64}$'),
  state_hash       text NOT NULL CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  challenge        text NOT NULL,
  subject          uuid NOT NULL,
  auth_session     uuid NOT NULL,
  session_deadline timestamptz NOT NULL,
  expires_at       timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX ON sso.desktop_pending (expires_at);
CREATE INDEX ON sso.desktop_codes (expires_at);
CREATE INDEX ON sso.desktop_codes (subject, auth_session);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['desktop_pending','desktop_codes'] LOOP
    EXECUTE format('ALTER TABLE sso.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE sso.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON sso.%I FROM PUBLIC,anon,authenticated,service_role,sso_control', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2. The five binding RPCs (+ the expiry sweep)
-- ---------------------------------------------------------------------------

CREATE FUNCTION sso.desktop_auth_begin(p_state_hash text, p_challenge text, p_expires_at timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE n integer; BEGIN
  IF p_state_hash IS NULL OR p_state_hash !~ '^[0-9a-f]{64}$'
     OR p_challenge IS NULL OR length(p_challenge) NOT BETWEEN 43 AND 128
     OR p_expires_at IS NULL THEN RETURN false; END IF;
  INSERT INTO sso.desktop_pending(state_hash, challenge, expires_at)
  VALUES (p_state_hash, p_challenge, p_expires_at)
  ON CONFLICT (state_hash) DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

CREATE FUNCTION sso.desktop_auth_take_pending(p_state_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE r sso.desktop_pending; BEGIN
  DELETE FROM sso.desktop_pending WHERE state_hash = p_state_hash RETURNING * INTO r;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('challenge', r.challenge, 'expires_at', r.expires_at);
END $$;

CREATE FUNCTION sso.desktop_auth_issue_code(p_code_hash text, p_state_hash text, p_challenge text, p_subject uuid, p_auth_session uuid, p_session_deadline timestamptz, p_expires_at timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE n integer; BEGIN
  IF p_code_hash IS NULL OR p_code_hash !~ '^[0-9a-f]{64}$'
     OR p_state_hash IS NULL OR p_state_hash !~ '^[0-9a-f]{64}$'
     OR p_challenge IS NULL OR length(p_challenge) NOT BETWEEN 43 AND 128
     OR p_subject IS NULL OR p_auth_session IS NULL
     OR p_session_deadline IS NULL OR p_expires_at IS NULL THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM sso.revoked_auth_sessions
             WHERE subject = p_subject AND auth_session = p_auth_session) THEN RETURN false; END IF;
  INSERT INTO sso.desktop_codes(hash, state_hash, challenge, subject, auth_session, session_deadline, expires_at)
  VALUES (p_code_hash, p_state_hash, p_challenge, p_subject, p_auth_session, p_session_deadline, p_expires_at)
  ON CONFLICT (hash) DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n = 1;
END $$;

CREATE FUNCTION sso.desktop_auth_take_code(p_code_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE r sso.desktop_codes; BEGIN
  DELETE FROM sso.desktop_codes WHERE hash = p_code_hash RETURNING * INTO r;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('state_hash', r.state_hash, 'challenge', r.challenge,
    'subject', r.subject, 'auth_session', r.auth_session,
    'session_deadline', r.session_deadline, 'expires_at', r.expires_at);
END $$;

CREATE FUNCTION sso.desktop_auth_create_session(p_subject uuid, p_auth_session uuid, p_session_hash text, p_session_deadline timestamptz) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE v sso.sessions; BEGIN
  IF p_subject IS NULL OR p_auth_session IS NULL
     OR p_session_hash IS NULL OR p_session_hash !~ '^[0-9a-f]{64}$'
     OR p_session_deadline IS NULL OR p_session_deadline <= clock_timestamp() THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_subject::text || p_auth_session::text, 410));
  IF EXISTS (SELECT 1 FROM sso.revoked_auth_sessions
             WHERE subject = p_subject AND auth_session = p_auth_session) THEN RETURN NULL; END IF;
  INSERT INTO sso.sessions(hash, subject, auth_session, issued_at, expires_at)
  VALUES (p_session_hash, p_subject, p_auth_session, clock_timestamp(), p_session_deadline)
  RETURNING * INTO v;
  RETURN jsonb_build_object('subject', v.subject, 'auth_session', v.auth_session, 'expires_at', v.expires_at);
END $$;

CREATE FUNCTION sso.desktop_auth_cleanup_expired() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$ BEGIN
  DELETE FROM sso.desktop_pending WHERE expires_at < clock_timestamp() - interval '1 day';
  DELETE FROM sso.desktop_codes WHERE expires_at < clock_timestamp() - interval '1 day';
END $$;

-- ---------------------------------------------------------------------------
-- 3. Explicit per-signature ACLs — sso_control only, mirroring the
--    ticket functions in 20261106000001.
-- ---------------------------------------------------------------------------

ALTER FUNCTION sso.desktop_auth_begin(text,text,timestamptz) OWNER TO postgres;
REVOKE ALL ON FUNCTION sso.desktop_auth_begin(text,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role,sso_control;
ALTER FUNCTION sso.desktop_auth_take_pending(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION sso.desktop_auth_take_pending(text) FROM PUBLIC,anon,authenticated,service_role,sso_control;
ALTER FUNCTION sso.desktop_auth_issue_code(text,text,text,uuid,uuid,timestamptz,timestamptz) OWNER TO postgres;
REVOKE ALL ON FUNCTION sso.desktop_auth_issue_code(text,text,text,uuid,uuid,timestamptz,timestamptz) FROM PUBLIC,anon,authenticated,service_role,sso_control;
ALTER FUNCTION sso.desktop_auth_take_code(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION sso.desktop_auth_take_code(text) FROM PUBLIC,anon,authenticated,service_role,sso_control;
ALTER FUNCTION sso.desktop_auth_create_session(uuid,uuid,text,timestamptz) OWNER TO postgres;
REVOKE ALL ON FUNCTION sso.desktop_auth_create_session(uuid,uuid,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role,sso_control;
ALTER FUNCTION sso.desktop_auth_cleanup_expired() OWNER TO postgres;
REVOKE ALL ON FUNCTION sso.desktop_auth_cleanup_expired() FROM PUBLIC,anon,authenticated,service_role,sso_control;

GRANT EXECUTE ON FUNCTION sso.desktop_auth_begin(text,text,timestamptz) TO sso_control;
GRANT EXECUTE ON FUNCTION sso.desktop_auth_take_pending(text) TO sso_control;
GRANT EXECUTE ON FUNCTION sso.desktop_auth_issue_code(text,text,text,uuid,uuid,timestamptz,timestamptz) TO sso_control;
GRANT EXECUTE ON FUNCTION sso.desktop_auth_take_code(text) TO sso_control;
GRANT EXECUTE ON FUNCTION sso.desktop_auth_create_session(uuid,uuid,text,timestamptz) TO sso_control;
GRANT EXECUTE ON FUNCTION sso.desktop_auth_cleanup_expired() TO sso_control;

COMMIT;
