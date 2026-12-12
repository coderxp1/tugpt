-- 20261129000020: D-NONCE-1 — the PG nonce store can execute again.
--
-- DEFECT (found by the hosted concurrency probes, HOSTED-CONCURRENCY-
-- PROBES.md): migration 20261129000004 granted connect_broker exactly
-- INSERT + DELETE on public.broker_request_nonces, with INSERT/DELETE
-- RLS policies only — no SELECT privilege and no SELECT policy. But the
-- consume protocol in packages/credential-broker/src/nonce-store.ts
-- (PostgresNonceStore) cannot run on INSERT + DELETE alone:
--
--   1. INSERT_SQL ends in RETURNING nonce. PostgreSQL requires SELECT
--      privilege on every column named in RETURNING.
--   2. INSERT_SQL is INSERT ... ON CONFLICT (caller, nonce) DO NOTHING.
--      Under RLS, the speculative-execution path must determine whether
--      a conflicting row already exists; that visibility is governed by
--      SELECT policies, and the statement raises 42501 when the role
--      holds no SELECT privilege/policy at all (measured: plain INSERT
--      succeeds, INSERT ... RETURNING and INSERT ... ON CONFLICT both
--      fail as a connect_broker login).
--   3. DELETE_EXPIRED_ONE_SQL and CLEANUP_SQL filter on caller, nonce
--      and expires_at. A DELETE may only reference columns in its WHERE
--      clause that the role holds SELECT privilege on.
--
-- Net effect at the pin: consume() threw on every call and the broker
-- answered 503 NONCE_STORE_UNAVAILABLE for every signed request — the
-- PG-backed replay protection was dead (failing closed, but dead).
--
-- CORRECTION — least privilege, derived from the three statements
-- above and nothing else:
--
--   * SELECT on exactly the columns the statements read: caller and
--     nonce (RETURNING, ON CONFLICT target, DELETE predicates) and
--     expires_at (DELETE predicates). Those are all three columns the
--     table has; no other table is touched, and no other verb is
--     granted — UPDATE in particular stays denied.
--   * One SELECT policy, attached TO connect_broker only, USING (true).
--     Row scoping narrower than this is not expressible for this
--     protocol: the broker serves every caller through the single
--     connect_broker role, the caller identity travels in statement
--     parameters (never in a session GUC the policies could read), and
--     every read the store performs is either the RETURNING of its own
--     insert, the conflict check on its own (caller, nonce) key, or
--     the expired-row sweep its cleanup is already DELETE-privileged
--     to perform. The policy therefore grants the broker role
--     visibility of nonce rows — single-use random values with a 120 s
--     lifetime, no credential material — and grants nothing to anyone
--     else: anon / authenticated / service_role / PUBLIC keep the
--     REVOKE ALL of 20261129000004 and receive no policy, so their
--     SELECT still fails 42501.
--
-- The sandbox shape of this correction (probe record, correction A1)
-- was verified live: with it, the H6 storage-layer race (8 broker-login
-- sessions, exactly one consume) and the B1/B1b cross-pool races pass.

GRANT SELECT (caller, nonce, expires_at)
  ON public.broker_request_nonces TO connect_broker;

CREATE POLICY connect_broker_nonce_select ON public.broker_request_nonces
  FOR SELECT TO connect_broker USING (true);
