-- ---------------------------------------------------------------------------
-- 20261129000030: request_mcp_approval — repair the 42702 ambiguity in the
-- idempotent re-file path.
--
-- DEFECT (class A; found by mcp_approval_requests.test.sql, whose first
-- request_mcp_approval call dies): the function is declared
-- RETURNS TABLE (id UUID, status TEXT, created_at TIMESTAMPTZ), so
-- `status` is a PL/pgSQL OUT variable in scope throughout the body. The
-- INSERT's partial-index inference predicate
--   ON CONFLICT (...) WHERE status = 'pending'
-- references the bare column name, which is ambiguous between the table
-- column and the OUT variable: PostgreSQL raises
--   42702 column reference "status" is ambiguous
-- the first time the statement executes. CREATE OR REPLACE does not plan
-- the body, so the defect survived every static check; filing an MCP
-- approval request — the ADR-021 R6 gate for blocked write calls — has
-- errored on every call.
--
-- CORRECTION: the body is verbatim from 20261125000005 with one added
-- first line, the PL/pgSQL directive #variable_conflict use_column,
-- which resolves name collisions in SQL expressions to the column. An
-- audit of the body shows exactly one expression-level bare name (the
-- inference predicate): every other reference is either a p_* parameter,
-- a qualified r./table reference, or an INTO target (INTO targets are
-- always variables and are unaffected by the directive). SECURITY
-- DEFINER, the pinned search_path, the validations, the idempotency
-- semantics and the grant posture are unchanged; the REVOKE/GRANT pair
-- is re-asserted verbatim from 20261125000005.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.request_mcp_approval(
  p_organization_id UUID, p_connection_id UUID, p_capability TEXT,
  p_arguments_sha256 TEXT, p_thread_id UUID)
RETURNS TABLE (id UUID, status TEXT, created_at TIMESTAMPTZ)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
#variable_conflict use_column
DECLARE
  v_id UUID; v_status TEXT; v_created TIMESTAMPTZ;
BEGIN
  IF NOT private.is_org_member(p_organization_id, auth.uid()) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_thread_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_THREAD' USING ERRCODE = '22023';
  END IF;
  IF p_arguments_sha256 IS NULL OR p_arguments_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS_HASH' USING ERRCODE = '22023';
  END IF;
  IF p_capability IS NULL OR p_capability !~ '^external\.[A-Za-z0-9_.-]{1,64}$' THEN
    RAISE EXCEPTION 'INVALID_CAPABILITY' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.external_tool_endpoints e
    WHERE e.id = p_connection_id AND e.organization_id = p_organization_id AND e.status = 'active'
  ) THEN
    RAISE EXCEPTION 'INVALID_ENDPOINT' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM public.external_tool_snapshots s
    JOIN public.external_tools t ON t.snapshot_id = s.id
    WHERE s.endpoint_id = p_connection_id
      AND s.organization_id = p_organization_id
      AND s.approved_at IS NOT NULL
      AND s.revoked_at IS NULL
      AND t.name = substring(p_capability FROM 10)
      AND t.permission_class <> 'read'
  ) THEN
    RAISE EXCEPTION 'INVALID_CAPABILITY' USING ERRCODE = '22023';
  END IF;

  SELECT r.id, r.status, r.created_at INTO v_id, v_status, v_created
  FROM public.mcp_approval_requests r
  WHERE r.organization_id = p_organization_id AND r.connection_id = p_connection_id
    AND r.capability = p_capability AND r.arguments_sha256 = p_arguments_sha256
    AND r.thread_id = p_thread_id AND r.requested_by = auth.uid() AND r.status = 'pending';
  IF v_id IS NOT NULL THEN
    RETURN QUERY SELECT v_id, v_status, v_created;
    RETURN;
  END IF;

  INSERT INTO public.mcp_approval_requests
    (organization_id, connection_id, capability, arguments_sha256, thread_id, requested_by)
  VALUES (p_organization_id, p_connection_id, p_capability, p_arguments_sha256, p_thread_id, auth.uid())
  ON CONFLICT (organization_id, connection_id, capability, arguments_sha256, thread_id, requested_by)
    WHERE status = 'pending' DO NOTHING
  RETURNING mcp_approval_requests.id, mcp_approval_requests.status, mcp_approval_requests.created_at
  INTO v_id, v_status, v_created;
  IF v_id IS NULL THEN
    SELECT r.id, r.status, r.created_at INTO v_id, v_status, v_created
    FROM public.mcp_approval_requests r
    WHERE r.organization_id = p_organization_id AND r.connection_id = p_connection_id
      AND r.capability = p_capability AND r.arguments_sha256 = p_arguments_sha256
      AND r.thread_id = p_thread_id AND r.requested_by = auth.uid() AND r.status = 'pending';
  END IF;
  RETURN QUERY SELECT v_id, v_status, v_created;
END;
$$;

REVOKE ALL ON FUNCTION public.request_mcp_approval(UUID,UUID,TEXT,TEXT,UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_mcp_approval(UUID,UUID,TEXT,TEXT,UUID) TO authenticated;
