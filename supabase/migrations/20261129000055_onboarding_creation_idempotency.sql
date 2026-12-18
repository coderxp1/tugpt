-- ===========================================================================
-- Migration: 20261129000055_onboarding_creation_idempotency.sql
-- Coordinator-assigned identifier 20261129000055.
--
-- Numbering note: on this branch line the chain ends at 20261129000048.
-- 20261129000049-20261129000054 are already allocated on the Batch 17 line
-- (049 whatsapp provider discriminator, 050 outbound outbox, 051 the
-- EXCLUDED unified-accounting migration that must never land, 052 custom
-- agent disable, 053 draft cutover bridge, 054 claim/store composition),
-- so the next identifier that is unambiguous across both lines is 055.
--
-- Gap G-6 (SIGNUP-DASHBOARD-JOURNEY.md): organization creation was not
-- idempotent. private.create_organization_with_owner performed a bare
-- INSERT, so a create whose response was lost (network failure, browser
-- retry, double submit) and then retried with an edited slug created a
-- SECOND organization for the same owner. Only the identical-slug retry
-- was bounded, by the organizations.slug unique constraint surfacing as
-- SLUG_TAKEN.
--
-- This migration makes creation idempotent per onboarding ATTEMPT, using
-- the pattern the codebase already established for media jobs
-- (20260927000001: client-generated key, lookup before insert, unique
-- constraint as arbiter, winner returned on a lost race):
--
--   * The client (the onboarding form) generates one UUID key per form
--     instance -- one logical attempt -- and sends it with every submit
--     of that attempt. Retries of the same attempt (lost response,
--     double submit, edited slug after a lost response) reuse the key
--     and return the organization the attempt created. A new attempt
--     (a fresh form mount, e.g. Settings "create another organization")
--     generates a fresh key and creates a new organization, so the
--     supported multi-organization flow is unchanged.
--   * Keys are scoped per owner: the same key value presented by a
--     different owner is an independent attempt.
--   * Race safety: same-attempt submissions are serialized on a
--     transaction-scoped advisory lock keyed by (owner, key), the
--     lookup then sees the winner's committed key row, and the
--     (owner_id, idempotency_key) primary key is the hard backstop; a
--     unique_violation out of the insert block re-checks the key table
--     and returns the winner before concluding the violation was the
--     slug constraint.
--   * One deliberate divergence from the media pattern: media raises a
--     conflict when a key is reused with a different payload, because a
--     render's prompt defines the work. Here the organization IS the
--     result of the attempt; a retry that edited the slug after losing
--     the first response must get its organization back, not an error
--     that strands the customer on the form while their organization
--     already exists (and invites a third attempt under yet another
--     slug). Same key therefore returns the recorded organization
--     regardless of the retried name/slug.
--   * Calls without a key keep the exact pre-existing behavior (bare
--     insert, slug unique violation surfaces unchanged), so every other
--     caller of the RPC -- tests, fixtures, operator tooling -- is
--     unaffected. The key parameter is appended with a NULL default and
--     the previous three-argument signatures are dropped in this same
--     migration, leaving exactly one canonical signature per function;
--     existing three-argument calls resolve to it with a NULL key.
--
-- Authorization and validation are unchanged: the public wrapper keeps
-- the 20261106000003 body verbatim (caller-bound owner, bridge session
-- resolution, name/slug validation) and only forwards the new parameter;
-- the private function keeps its original owner check and its original
-- insert sequence. Effective EXECUTE grants are preserved exactly
-- (private: authenticated, service_role; public: authenticated,
-- service_role -- the service_role grant on the public wrapper predates
-- 20261106000003, whose revokes did not name it).
--
-- Append-only: no existing migration is changed. The key table lives in
-- the private schema (never exposed through PostgREST), follows the
-- private.membership_write_locks precedent (RLS enabled and forced, all
-- grants revoked from the API roles), and is reachable only through the
-- SECURITY DEFINER creation function.
-- ===========================================================================

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ---------------------------------------------------------------------------
-- 1. Attempt key store: one row per successful keyed creation.
-- ---------------------------------------------------------------------------
CREATE TABLE private.organization_creation_keys (
  owner_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  idempotency_key UUID NOT NULL,
  organization_id UUID NOT NULL UNIQUE REFERENCES public.organizations(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_id, idempotency_key)
);

ALTER TABLE private.organization_creation_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.organization_creation_keys FORCE ROW LEVEL SECURITY;
REVOKE ALL ON private.organization_creation_keys FROM PUBLIC, anon, authenticated;

COMMENT ON TABLE private.organization_creation_keys IS
  'Onboarding idempotency (G-6): maps one (owner, attempt key) to the single organization that attempt created. Written only by private.create_organization_with_owner; never exposed through the API.';

-- ---------------------------------------------------------------------------
-- 2. Private creation function: same body as the initial schema, plus the
--    key lookup / advisory lock / winner-return described in the header.
-- ---------------------------------------------------------------------------
DROP FUNCTION private.create_organization_with_owner(TEXT, TEXT, UUID);

CREATE FUNCTION private.create_organization_with_owner(
  p_name TEXT,
  p_slug TEXT,
  p_owner_id UUID,
  p_idempotency_key UUID DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_org_id UUID;
  v_normalized_slug TEXT;
BEGIN
  IF (auth.uid() IS NOT NULL AND auth.uid() <> p_owner_id) OR (auth.role() = 'authenticated' AND auth.uid() IS DISTINCT FROM p_owner_id) THEN
    RAISE EXCEPTION 'Unauthorized: p_owner_id must match authenticated user';
  END IF;

  v_normalized_slug := LOWER(TRIM(p_slug));

  IF v_normalized_slug = '' OR p_name IS NULL OR TRIM(p_name) = '' THEN
    RAISE EXCEPTION 'Invalid organization parameters';
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    -- Serialize every submission of this attempt. The lock is held to
    -- transaction end, so a concurrent duplicate waits for the winner to
    -- commit (or roll back) and then sees the recorded key row below.
    PERFORM pg_advisory_xact_lock(hashtextextended(p_owner_id::text || ':' || p_idempotency_key::text, 0));

    SELECT organization_id INTO v_org_id
    FROM private.organization_creation_keys
    WHERE owner_id = p_owner_id AND idempotency_key = p_idempotency_key;

    IF FOUND THEN
      -- This attempt already created its organization. Return it; never
      -- a second organization, whatever name/slug the retry carried.
      RETURN v_org_id;
    END IF;
  END IF;

  BEGIN
    -- Create Organization
    INSERT INTO public.organizations (name, slug)
    VALUES (TRIM(p_name), v_normalized_slug)
    RETURNING id INTO v_org_id;

    -- Assign Creator as Owner
    INSERT INTO public.organization_members (organization_id, user_id, role)
    VALUES (v_org_id, p_owner_id, 'owner');

    -- Log Creation Audit
    INSERT INTO public.audit_logs (organization_id, user_id, action, resource, details)
    VALUES (v_org_id, p_owner_id, 'organization.create', 'organization', jsonb_build_object('name', p_name, 'slug', v_normalized_slug));

    -- Record the attempt key last, inside the same transaction, so a key
    -- row can never point at an organization that was rolled back.
    IF p_idempotency_key IS NOT NULL THEN
      INSERT INTO private.organization_creation_keys (owner_id, idempotency_key, organization_id)
      VALUES (p_owner_id, p_idempotency_key, v_org_id);
    END IF;
  EXCEPTION
    WHEN unique_violation THEN
      -- Two constraints can raise this: organizations.slug, or the key
      -- table's primary key in a lost-update race the advisory lock did
      -- not serialize (no in-function path bypasses the lock; this is
      -- the media-pattern backstop). If this attempt's key row now
      -- exists, the winner was this attempt: return its organization.
      -- Otherwise the violation is the slug and surfaces unchanged.
      IF p_idempotency_key IS NOT NULL THEN
        SELECT organization_id INTO v_org_id
        FROM private.organization_creation_keys
        WHERE owner_id = p_owner_id AND idempotency_key = p_idempotency_key;

        IF FOUND THEN
          RETURN v_org_id;
        END IF;
      END IF;
      RAISE;
  END;

  RETURN v_org_id;
END;
$$;

REVOKE ALL ON FUNCTION private.create_organization_with_owner(TEXT, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.create_organization_with_owner(TEXT, TEXT, UUID, UUID) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. Public wrapper: the 20261106000003 body verbatim, forwarding the key.
-- ---------------------------------------------------------------------------
DROP FUNCTION public.create_organization_with_owner(TEXT, TEXT, UUID);

CREATE FUNCTION public.create_organization_with_owner(p_name text,p_slug text,p_owner_id uuid,p_idempotency_key uuid DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE actor uuid:=auth.uid();
BEGIN
 IF actor IS NULL OR actor IS DISTINCT FROM p_owner_id THEN RAISE EXCEPTION 'Owner must be caller' USING ERRCODE='42501'; END IF;
 IF auth.jwt()->>'iss'='urn:tugpt:dashboard:bridge' THEN actor:=sso.require_session(); END IF;
 IF p_name IS NULL OR length(btrim(p_name)) NOT BETWEEN 1 AND 120 OR p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$' THEN RAISE EXCEPTION 'Invalid organization' USING ERRCODE='22023'; END IF;
 RETURN private.create_organization_with_owner(p_name,p_slug,actor,p_idempotency_key);
END $$;

REVOKE ALL ON FUNCTION public.create_organization_with_owner(text,text,uuid,uuid) FROM PUBLIC,anon,sso_control;
GRANT EXECUTE ON FUNCTION public.create_organization_with_owner(text,text,uuid,uuid) TO authenticated, service_role;

COMMIT;
