-- ---------------------------------------------------------------------------
-- 20261129000024: redeem_media_upload_grant — repair the 42702 ambiguity in
-- private.redeem_media_upload_grant.
--
-- DEFECT (class A; found by media_worker_role.test.sql, which aborts at the
-- redemption assertions — the function's happy path has never executed):
-- the function is declared RETURNS TABLE(object_path TEXT), so `object_path`
-- is a PL/pgSQL OUT variable in scope throughout the body. The single-use
-- UPDATE in 20261129000016 ends with a bare
--   RETURNING object_path INTO v_path
-- and a bare column name in a RETURNING list is ambiguous between the table
-- column and the OUT variable: PostgreSQL raises
--   42702 column reference "object_path" is ambiguous
-- the first time the statement executes. CREATE OR REPLACE does not plan the
-- body, so the defect survived every static check; the redemption path —
-- the server-side gateway turning a worker-held token into an object path —
-- has been dead code that errors on every call.
--
-- CORRECTION: the UPDATE target is aliased and every column reference in the
-- statement is qualified through the alias, so no bare `object_path` remains.
-- The function body is otherwise byte-identical to 20261129000016: same
-- token shape check, same hash, same atomic single-use semantics (the UPDATE
-- still matches only an unredeemed, unexpired grant and stamps it in the
-- statement that reads the path out). SECURITY DEFINER, the pinned
-- search_path, the argument/return shape and the grant posture are
-- unchanged; the REVOKE for the private function is re-asserted verbatim,
-- following the convention of 20261129000023. The public wrapper needs no
-- change: it holds no bare column reference and its grant posture stands.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.redeem_media_upload_grant(p_token TEXT)
RETURNS TABLE(object_path TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_hash TEXT;
  v_path TEXT;
BEGIN
  IF p_token IS NULL OR p_token !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');

  -- Single-use, enforced atomically: the UPDATE only matches an
  -- unredeemed, unexpired grant, and stamps it in the same statement
  -- that reads the path out. Column references are qualified through
  -- the alias `g`: a bare `object_path` here is ambiguous with this
  -- function's own OUT parameter of the same name (42702).
  UPDATE private.media_upload_grants AS g
  SET redeemed_at = pg_catalog.now()
  WHERE g.token_hash = v_hash
    AND g.redeemed_at IS NULL
    AND g.expires_at > pg_catalog.now()
  RETURNING g.object_path INTO v_path;

  IF v_path IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY SELECT v_path;
END;
$$;

REVOKE ALL ON FUNCTION private.redeem_media_upload_grant(TEXT) FROM PUBLIC, anon, authenticated, service_role, tugpt_media_worker;
