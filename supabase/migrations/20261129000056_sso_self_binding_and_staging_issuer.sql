-- ===========================================================================
-- Migration: 20261129000056_sso_self_binding_and_staging_issuer.sql
-- Coordinator-assigned identifier 20261129000056.
--
-- Numbering note: on this branch line the chain ends at
-- 20261129000055 (onboarding creation idempotency, G-6). 056 is the next
-- free identifier on this line and is unambiguous across both lines
-- (the Batch 17 line's allocations end at 054).
--
-- Gaps G-2 and G-2a (SIGNUP-DASHBOARD-JOURNEY.md), implemented under
-- ChatGPT reply #16 rulings 2 and 3 (2026-12-17). The approval covers
-- development and staging verification ONLY; the production
-- identity-binding policy is preserved unchanged (see "Production
-- preservation" below).
--
-- G-2: sso.identity_bindings could only be populated by manual operator
-- action ("Populate bindings only after explicit UUID provenance
-- approval. No email matching or account creation." --
-- 20261106000001). A brand-new self-serve signup therefore received a
-- dashboard session that mapped to nothing: every data call was refused
-- and organization creation dead-ended. This migration adds the single
-- automated writer the ruling approves: sso.ensure_self_binding, an
-- sso_control-only RPC the application calls once per verified handoff,
-- in the non-production derivative only.
--
-- G-2a: the identity_bindings canonical_issuer CHECK was pinned to the
-- production issuer, so a staging binding row had to carry a
-- semantically false issuer string. The CHECK now enumerates exactly
-- the two trusted issuers -- production and staging -- as complete
-- literal values. No wildcard, no pattern, no prefix: any other string,
-- including suffix attacks on a trusted host, still fails with 23514.
-- Per-environment exactness is enforced where the environment is
-- known: the application derives its one issuer from its own
-- configuration (canonicalConfig: TUGPT_NONPROD_PROJECT_REF +
-- TUGPT_CANONICAL_AUTH_URL) and token verification binds the presented
-- token to exactly that issuer before this RPC is reachable, each
-- project's Auth service issues only its own issuer, and the revised
-- operator package checklist pins the same values. The database
-- constraint, application validation, authentication configuration and
-- operator checklist therefore agree on the exact trusted issuer per
-- environment.
--
-- Security conditions of the ruling, and where each is enforced:
--   * Verified identity only: the application calls this RPC solely
--     with the subject returned by verifyCanonical (strict ES256/JWKS,
--     issuer + audience + required claims, zero clock tolerance, live
--     Auth user cross-check). The RPC takes no email, no caller-chosen
--     dashboard user id and no token; there is no browser-controlled
--     binding input anywhere in the path.
--   * Server-owned resolution + the staging invariant: the RPC writes
--     dashboard_user_id := p_subject unconditionally, so
--     canonical_sub = dashboard_user_id holds by construction (the
--     table CHECK enforces the same equality for every other writer).
--   * Atomic and idempotent: a transaction-scoped advisory lock keyed
--     by subject serializes concurrent first handoffs; the insert is
--     ON CONFLICT DO NOTHING with the canonical_sub primary key as the
--     hard backstop, so a lost race returns the winner's row instead of
--     erroring or duplicating. Repeat calls return the existing row.
--   * Replay resistance: binding creation is bound to the verified
--     handoff event. Tickets carry no binding authority (consume_ticket
--     is untouched), an expired or forged token fails verification
--     before this RPC is reachable, and a replayed handoff can only
--     re-return the one existing binding.
--   * No email-based linking: no email is read or matched anywhere in
--     this migration. No linking to a different identity: the equality
--     invariant makes a cross-identity row impossible. No organization
--     access: the RPC writes only to sso.identity_bindings; membership
--     continues to come exclusively from organization creation and the
--     invitation flow. No administrative privilege: the binding confers
--     exactly the "mapped" bit the manual binding confers, nothing
--     more, and the RPC is executable only by sso_control (the
--     server-side bridge role), never by anon/authenticated/
--     service_role or the browser.
--   * Existing binding wins: if a binding already exists for the
--     subject (e.g. an operator-provisioned manual binding), the RPC
--     returns it byte-for-byte unaltered -- issuer, provenance and
--     reviewed_at are never rewritten by a handoff.
--
-- Provenance: the new binding_source column records how each row came
-- to exist. It defaults to 'manual', so every pre-existing row and
-- every future operator insert keeps the exact current semantics; only
-- this RPC writes 'self'. The column makes the two populations
-- independently auditable (and lets a future production design review
-- count and inspect self-bound rows before deciding anything).
--
-- Production preservation: the manual population path is untouched --
-- same table, same primary key, same equality CHECK, same FK, same
-- forced RLS, same absence of API-role grants; operator inserts behave
-- exactly as before (issuer must now be one of the two exact trusted
-- values instead of only the production one, which is the G-2a
-- correction itself). Nothing in this migration enables self-binding
-- on its own: the only caller is the application, and the application
-- reaches the RPC only under its non-production environment signal
-- (TUGPT_AUTH_ENVIRONMENT=nonproduction with a non-production project
-- ref, the same signal canonicalConfig enforces). Under production
-- configuration the application never calls it and manual binding
-- remains the sole population path, byte-for-byte in force.
--
-- Append-only: no existing migration is changed.
-- ===========================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ---------------------------------------------------------------------------
-- 1. G-2a: issuer CHECK enumerates exactly the two trusted issuers.
-- ---------------------------------------------------------------------------
ALTER TABLE sso.identity_bindings
  DROP CONSTRAINT identity_bindings_canonical_issuer_check;

ALTER TABLE sso.identity_bindings
  ADD CONSTRAINT identity_bindings_canonical_issuer_trusted CHECK (
    canonical_issuer IN (
      'https://rbiumegrwtavmljxbknp.supabase.co/auth/v1',
      'https://andyyuwynkwivuwuhxab.supabase.co/auth/v1'
    )
  );

-- ---------------------------------------------------------------------------
-- 2. Provenance: existing and operator-inserted rows are 'manual'; only
--    sso.ensure_self_binding writes 'self'.
-- ---------------------------------------------------------------------------
ALTER TABLE sso.identity_bindings
  ADD COLUMN binding_source text NOT NULL DEFAULT 'manual'
  CHECK (binding_source IN ('manual', 'self'));

COMMENT ON COLUMN sso.identity_bindings.binding_source IS
  'How the binding came to exist: manual = operator population after UUID provenance approval (the production policy); self = sso.ensure_self_binding from a verified handoff in the non-production derivative (reply #16 ruling, G-2).';

-- ---------------------------------------------------------------------------
-- 3. The scoped self-binding RPC. sso_control only, like every other
--    writer-side SSO function; the table itself stays grant-free.
-- ---------------------------------------------------------------------------
CREATE FUNCTION sso.ensure_self_binding(p_subject uuid, p_issuer text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE b sso.identity_bindings;
BEGIN
 -- The issuer argument is the application's configured canonical issuer
 -- (derived server-side from its environment, never from the request).
 -- It must be one of the two exact trusted issuers -- the same
 -- enumeration the table CHECK enforces -- so a misconfigured or
 -- drifting caller fails here instead of writing a third value.
 IF p_subject IS NULL OR p_issuer IS NULL OR p_issuer NOT IN (
   'https://rbiumegrwtavmljxbknp.supabase.co/auth/v1',
   'https://andyyuwynkwivuwuhxab.supabase.co/auth/v1') THEN
  RAISE EXCEPTION 'Untrusted binding issuer' USING ERRCODE='22023';
 END IF;
 -- Serialize concurrent first handoffs for this one identity. The lock
 -- is held to transaction end; a waiter then sees the winner's
 -- committed row below. Distinct seed from the session family (410) and
 -- the onboarding family, so binding creation never contends with
 -- ticket or organization traffic.
 PERFORM pg_advisory_xact_lock(hashtextextended('sso-self-binding:'||p_subject::text,412));
 SELECT * INTO b FROM sso.identity_bindings WHERE canonical_sub=p_subject;
 IF FOUND THEN
  -- An existing binding -- manual or self -- is returned unaltered.
  RETURN jsonb_build_object('canonical_sub',b.canonical_sub,'dashboard_user_id',b.dashboard_user_id,
   'canonical_issuer',b.canonical_issuer,'binding_source',b.binding_source,'created',false);
 END IF;
 -- dashboard_user_id := p_subject unconditionally: the staging
 -- invariant canonical_sub = dashboard_user_id holds by construction,
 -- and the auth.users FK refuses a subject the dashboard project does
 -- not hold (23503) instead of fabricating an account.
 INSERT INTO sso.identity_bindings(canonical_sub,dashboard_user_id,canonical_issuer,binding_source)
 VALUES(p_subject,p_subject,p_issuer,'self')
 ON CONFLICT (canonical_sub) DO NOTHING
 RETURNING * INTO b;
 IF NOT FOUND THEN
  -- Lost a race the advisory lock did not serialize (the only other
  -- writer is an operator insert, which takes no lock). The primary
  -- key held; return the winner's row unaltered.
  SELECT * INTO b FROM sso.identity_bindings WHERE canonical_sub=p_subject;
  RETURN jsonb_build_object('canonical_sub',b.canonical_sub,'dashboard_user_id',b.dashboard_user_id,
   'canonical_issuer',b.canonical_issuer,'binding_source',b.binding_source,'created',false);
 END IF;
 RETURN jsonb_build_object('canonical_sub',b.canonical_sub,'dashboard_user_id',b.dashboard_user_id,
  'canonical_issuer',b.canonical_issuer,'binding_source',b.binding_source,'created',true);
END $$;

ALTER FUNCTION sso.ensure_self_binding(uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION sso.ensure_self_binding(uuid,text) FROM PUBLIC,anon,authenticated,service_role,sso_control;
GRANT EXECUTE ON FUNCTION sso.ensure_self_binding(uuid,text) TO sso_control;

COMMIT;
