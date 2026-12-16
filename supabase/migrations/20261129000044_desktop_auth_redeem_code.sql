-- ===========================================================================
-- 20261129000044_desktop_auth_redeem_code.sql
--
-- Desktop sign-in: atomic redemption RPC (Agent 4 hardening review §6,
-- coordinator-assigned identifier 20261129000044).
--
-- SLOT: 044 slots after 043 by identifier. It touches ONLY desktop auth
-- objects created by 20261129000038 (sso.desktop_codes and one new RPC in
-- schema sso), so it is implemented and verified against the 038 chain
-- (RC6 f06ea6fd + 038). Migrations 039-043 do not touch these objects;
-- nothing in this file depends on them. Migration 038 is unchanged.
--
-- THE DEFECT THIS FIXES (burn-before-verify): against 038's RPCs the
-- handler must desktop_auth_take_code (DELETE ... RETURNING) BEFORE it
-- can check expiry, state binding, or the PKCE verifier, because the
-- take is the only read. An attacker who intercepts a code (the
-- tugpt:// hand-off is the exposed surface, by design) and submits it
-- with a wrong verifier therefore destroys the legitimate user's code.
-- The attacker gains no session — PKCE still holds — but the login
-- attempt is dead (denial of service on that attempt). The app-layer
-- workaround (take, validate, re-insert on failure) is not atomic and
-- was rejected in the hardening review: check-then-act race, a
-- permanent-loss crash window between take and re-insert, and wrong
-- issue_code semantics (tombstone re-check + silent ON CONFLICT
-- no-op).
--
-- THE FIX: one RPC, sso.desktop_auth_redeem_code, mirroring the proven
-- sso.consume_ticket pattern — lock the row FOR UPDATE, validate, and
-- consume in a single transaction — extended with a per-row
-- failed-attempt counter:
--
--   * failed_attempts (new column, NOT NULL DEFAULT 0, CHECK >= 0) is
--     incremented inside the same locked transaction on a binding
--     mismatch (state or verifier). The row is burned (deleted) only
--     when the counter reaches 5. Below the threshold the code STAYS
--     ALIVE: a wrong-verifier attempt no longer kills the legitimate
--     redemption. Five is the balance point from the review: the
--     legitimate shell makes exactly one attempt, the verifier space
--     is 256-bit (guessing is not the risk), and the counter bounds
--     the burn-an-attempt DoS to five tries per code inside the
--     5-minute TTL. The app-layer per-code-digest throttle
--     (limit_request, added with the POST transport correction) is
--     the outer layer.
--   * Successful redemption consumes exactly once and creates the
--     session in the SAME transaction, exactly as
--     desktop_auth_create_session does (family advisory lock, seed
--     410; revocation-tombstone refusal; session expiry capped at the
--     authorizing session deadline). Session creation can no longer
--     be separated from consumption by a crash or a second caller:
--     under READ COMMITTED a concurrent redeemer blocks on the row
--     lock, then observes the winner's committed delete and returns
--     not_found.
--
-- OUTCOMES (jsonb, discriminated by 'outcome'):
--   not_found       — no row for the code digest (unknown, already
--                     redeemed, burned at the threshold, or malformed
--                     input; malformed input deliberately collapses
--                     here so the RPC is no format oracle).
--   expired         — the code's own TTL has passed. CHOSEN BEHAVIOUR:
--                     expiry still burns — the row is deleted in the
--                     same transaction and NO failed_attempts increment
--                     happens (expiry is checked before binding). An
--                     expired code is worthless to everyone, so there
--                     is nothing to protect; a later presentation of
--                     the same digest returns not_found, never a
--                     second 'expired'. This preserves 038's handler
--                     contract (expired distinguishable from invalid
--                     exactly once, at first presentation).
--   mismatch        — state or PKCE challenge mismatch; carries
--                     mismatch_kind ('state' checked first, else
--                     'verifier') and the post-increment
--                     failed_attempts. The threshold burn is reported
--                     as this same outcome (no separate lockout
--                     signal — no oracle).
--   session_expired — binding valid but the authorizing session
--                     deadline has passed; row deleted.
--   session_invalid — binding valid but the (subject, auth_session)
--                     family is under a revocation tombstone; row
--                     deleted, no session created.
--   redeemed        — row deleted, session inserted; carries the
--                     session's expires_at (the deadline cap).
--
-- SECRECY: the handler passes the code DIGEST, the state DIGEST, the
-- stored-form PKCE challenge (base64url(SHA-256(verifier)) — the
-- challenge is not a secret and is already stored at issuance), and
-- the new session's digest. The verifier itself never reaches the
-- database or its logs.
--
-- RETAINED, NOT DROPPED: desktop_auth_take_code and
-- desktop_auth_create_session from 038 stay in place. The hardening
-- review left drop-vs-retain to the migration author with the
-- coordinator; retention is chosen because the app-side handler flip
-- (takeCode + createSession -> redeemCode) lands separately from this
-- migration, and dropping the pair here would break the currently
-- deployed handler contract in the window between the two landings.
-- A later cleanup migration may drop them once no caller remains.
--
-- Regression: supabase/tests/database/sso_desktop_auth.test.sql
-- (redeem section) and the genuine two-session race in
-- supabase/race-tests/desktop_auth_redeem_race.test.sql.
-- ===========================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ---------------------------------------------------------------------------
-- 1. Failed-attempt counter on the code store
-- ---------------------------------------------------------------------------

ALTER TABLE sso.desktop_codes
  ADD COLUMN failed_attempts integer NOT NULL DEFAULT 0
  CHECK (failed_attempts >= 0);

-- ---------------------------------------------------------------------------
-- 2. The atomic redemption RPC
-- ---------------------------------------------------------------------------

CREATE FUNCTION sso.desktop_auth_redeem_code(p_code_hash text, p_state_hash text, p_challenge text, p_session_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE r sso.desktop_codes; v sso.sessions; n integer; BEGIN
  -- Malformed input collapses to not_found: fail closed, no oracle.
  IF p_code_hash IS NULL OR p_code_hash !~ '^[0-9a-f]{64}$'
     OR p_state_hash IS NULL OR p_state_hash !~ '^[0-9a-f]{64}$'
     OR p_challenge IS NULL OR length(p_challenge) NOT BETWEEN 43 AND 128
     OR p_session_hash IS NULL OR p_session_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  -- The row lock serializes concurrent redeemers; a second caller
  -- blocks, then observes the post-commit state.
  SELECT * INTO r FROM sso.desktop_codes WHERE hash = p_code_hash FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;

  -- Expiry still burns (see header): delete, no counter increment.
  IF r.expires_at <= clock_timestamp() THEN
    DELETE FROM sso.desktop_codes WHERE hash = p_code_hash;
    RETURN jsonb_build_object('outcome', 'expired');
  END IF;

  -- Binding mismatch: count the failure inside the same locked
  -- transaction; burn only at the threshold of 5. The code otherwise
  -- stays alive for the legitimate holder.
  IF r.state_hash <> p_state_hash OR r.challenge <> p_challenge THEN
    UPDATE sso.desktop_codes
       SET failed_attempts = failed_attempts + 1
     WHERE hash = p_code_hash
     RETURNING failed_attempts INTO n;
    IF n >= 5 THEN DELETE FROM sso.desktop_codes WHERE hash = p_code_hash; END IF;
    RETURN jsonb_build_object('outcome', 'mismatch',
      'mismatch_kind', CASE WHEN r.state_hash <> p_state_hash THEN 'state' ELSE 'verifier' END,
      'failed_attempts', n);
  END IF;

  -- The authorizing session deadline has passed: nothing to redeem.
  IF r.session_deadline <= clock_timestamp() THEN
    DELETE FROM sso.desktop_codes WHERE hash = p_code_hash;
    RETURN jsonb_build_object('outcome', 'session_expired');
  END IF;

  -- Revocation tombstone, under the same family advisory lock
  -- consume_ticket and desktop_auth_create_session use (seed 410).
  PERFORM pg_advisory_xact_lock(hashtextextended(r.subject::text || r.auth_session::text, 410));
  IF EXISTS (SELECT 1 FROM sso.revoked_auth_sessions
             WHERE subject = r.subject AND auth_session = r.auth_session) THEN
    DELETE FROM sso.desktop_codes WHERE hash = p_code_hash;
    RETURN jsonb_build_object('outcome', 'session_invalid');
  END IF;

  -- Consume exactly once and create the session in this transaction,
  -- deadline-capped exactly as desktop_auth_create_session does.
  DELETE FROM sso.desktop_codes WHERE hash = p_code_hash;
  INSERT INTO sso.sessions(hash, subject, auth_session, issued_at, expires_at)
  VALUES (p_session_hash, r.subject, r.auth_session, clock_timestamp(), r.session_deadline)
  RETURNING * INTO v;
  RETURN jsonb_build_object('outcome', 'redeemed', 'expires_at', v.expires_at);
END $$;

-- ---------------------------------------------------------------------------
-- 3. Explicit per-signature ACL — sso_control only, mirroring 038.
-- ---------------------------------------------------------------------------

ALTER FUNCTION sso.desktop_auth_redeem_code(text,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION sso.desktop_auth_redeem_code(text,text,text,text) FROM PUBLIC,anon,authenticated,service_role,sso_control;
GRANT EXECUTE ON FUNCTION sso.desktop_auth_redeem_code(text,text,text,text) TO sso_control;

COMMIT;
