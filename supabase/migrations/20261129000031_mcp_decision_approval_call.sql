-- ---------------------------------------------------------------------------
-- 20261129000031: decide_mcp_approval_request — repair the stale
-- record_tool_approval call left behind by 20261115000020.
--
-- DEFECT (class A; found by mcp_approval_requests.test.sql D4, the first
-- approval decision the suite reaches): this function, written in
-- 20261125000005, calls public.record_tool_approval with SEVEN arguments,
-- including an explicit v_req.requested_by — the signature of
-- 20261115000019. Migration 20261115000020 (requester_from_thread)
-- deliberately removed the requester parameter: the approval's requester
-- is derived from the thread, never trusted from a caller, and
-- 20261115000021 kept the resulting six-argument signature. Nobody
-- updated this caller, so every APPROVED decision since has raised
--   42883 function public.record_tool_approval(uuid, uuid, text, text,
--   integer, uuid, uuid) does not exist
-- — an owner can deny an MCP approval request but can never approve one,
-- and no tool_approvals row can be minted through this path.
--
-- CORRECTION: the body is verbatim from 20261125000005 with the single
-- stale argument removed; the call now binds the current signature and
-- the requester is derived from the request's thread exactly as
-- 20261115000020 designed (for a request filed through
-- request_mcp_approval the thread owner IS v_req.requested_by — the
-- suite's D4 assertion verifies the minted approval names the filer).
-- SECURITY DEFINER, the pinned search_path, the owner/admin gate, the
-- typed errors and the grant posture are unchanged; the REVOKE/GRANT
-- pair is re-asserted verbatim from 20261125000005.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.decide_mcp_approval_request(
  p_organization_id UUID, p_request_id UUID, p_decision TEXT, p_ttl_seconds INTEGER)
RETURNS TABLE (id UUID, status TEXT, approval_id UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  v_req public.mcp_approval_requests%ROWTYPE;
  v_approval_id UUID;
BEGIN
  IF NOT private.has_org_role(p_organization_id, auth.uid(), ARRAY['owner','admin']::public.organization_role[]) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_decision IS NULL OR p_decision NOT IN ('approved', 'denied') THEN
    RAISE EXCEPTION 'INVALID_DECISION' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_req FROM public.mcp_approval_requests r
  WHERE r.id = p_request_id AND r.organization_id = p_organization_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'REQUEST_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'ALREADY_DECIDED' USING ERRCODE = 'PT409';
  END IF;

  IF p_decision = 'approved' THEN
    SELECT a.id INTO v_approval_id FROM public.record_tool_approval(
      p_organization_id, v_req.connection_id, v_req.capability, v_req.arguments_sha256,
      p_ttl_seconds, v_req.thread_id) a;
  END IF;

  UPDATE public.mcp_approval_requests r
  SET status = p_decision, decided_by = auth.uid(), decided_at = now(), approval_id = v_approval_id
  WHERE r.id = p_request_id
  RETURNING r.id, r.status, r.approval_id INTO id, status, approval_id;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.decide_mcp_approval_request(UUID,UUID,TEXT,INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.decide_mcp_approval_request(UUID,UUID,TEXT,INTEGER) TO authenticated;
