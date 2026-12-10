-- Backend runtime hardening (R3): new audit outcome DEADLINE_EXCEEDED.
--
-- Since the deadline coupling landed (BACKEND-RUNTIME-REVIEW R1), a tool
-- call that is still running when its turn deadline passes — or whose
-- caller aborts — is refused by @tugpt/connect-runtime, its late result
-- discarded, so execution cannot outlive the turn lease. The refusal was
-- audited as TOOL_ERROR because the database-fixed outcome vocabulary had
-- no code for it, which conflated "the tool ran and reported an error"
-- with "the call was stopped before it finished" in every audit query.
-- DEADLINE_EXCEEDED separates the two.
--
-- Forward-only. The MCP side names every outcome in two places, and both
-- are widened by exactly one value, as in 20261120000009 (TOOL_ERROR):
--   1. mcp_tool_calls_outcome_check: re-created NOT VALID, as in
--      20261115000018 (F1), so historical rows are never re-validated;
--      new writes are enforced.
--   2. public.record_mcp_tool_call: same body as 20261120000009 except the
--      outcome list. CREATE OR REPLACE keeps the existing ACL (EXECUTE:
--      postgres, service_role, sso_control only); pgTAP checks it.
--
-- The Connect side needs no change, and this migration deliberately makes
-- none: record_connect_tool_call stores the coarse outcome
-- ('succeeded'/'denied'/'failed'/'requires_connection'/
-- 'duplicate_suppressed') plus the precise code in error_code, which is
-- constrained only by the pattern '^[A-Z][A-Z0-9_]{1,63}$' — a pattern
-- DEADLINE_EXCEEDED already satisfies. The chat layer's auditOutcome maps
-- DEADLINE_EXCEEDED to outcome 'failed' with error_code
-- 'DEADLINE_EXCEEDED'; the pgTAP suite for this migration proves the RPC
-- accepts and persists exactly that pair.

ALTER TABLE public.mcp_tool_calls
  DROP CONSTRAINT IF EXISTS mcp_tool_calls_outcome_check;
ALTER TABLE public.mcp_tool_calls
  ADD CONSTRAINT mcp_tool_calls_outcome_check CHECK (
    outcome IS NOT NULL
    AND outcome IN ('ok','UNKNOWN_TOOL','POLICY_DISABLED','CONNECTION_NOT_FOUND','PROVIDER_MISMATCH','CONNECTION_NOT_ACTIVE','REAUTHORIZATION_REQUIRED','SCOPE_MISSING','NOT_GRANTED','APPROVAL_REQUIRED','INVALID_ARGUMENTS','PROVIDER_UNAVAILABLE','TOOL_ERROR','DEADLINE_EXCEEDED','OUTPUT_TOO_LARGE','CALL_BUDGET_EXCEEDED','INTERNAL')
  ) NOT VALID;

CREATE OR REPLACE FUNCTION public.record_mcp_tool_call(p_organization_id uuid, p_endpoint_id uuid, p_actor_user_id uuid, p_capability text, p_outcome text, p_error_code text, p_duration_ms integer, p_arguments_sha256 text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
BEGIN
  IF p_actor_user_id IS NULL OR NOT private.is_org_member(p_organization_id, p_actor_user_id) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_outcome IS NULL OR p_outcome NOT IN ('ok','UNKNOWN_TOOL','POLICY_DISABLED','CONNECTION_NOT_FOUND','PROVIDER_MISMATCH','CONNECTION_NOT_ACTIVE','REAUTHORIZATION_REQUIRED','SCOPE_MISSING','NOT_GRANTED','APPROVAL_REQUIRED','INVALID_ARGUMENTS','PROVIDER_UNAVAILABLE','TOOL_ERROR','DEADLINE_EXCEEDED','OUTPUT_TOO_LARGE','CALL_BUDGET_EXCEEDED','INTERNAL') THEN
    RAISE EXCEPTION 'INVALID_OUTCOME' USING ERRCODE = '22023';
  END IF;
  IF p_capability IS NULL OR p_capability !~ '^external\.[A-Za-z0-9_.-]{1,64}$' THEN
    RAISE EXCEPTION 'INVALID_CAPABILITY' USING ERRCODE = '22023';
  END IF;
  IF p_arguments_sha256 IS NULL OR p_arguments_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS_HASH' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.external_tool_endpoints e
    WHERE e.id = p_endpoint_id AND e.organization_id = p_organization_id AND e.status = 'active'
  ) THEN
    RAISE EXCEPTION 'INVALID_ENDPOINT' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM public.external_tool_snapshots s
    JOIN public.external_tools t ON t.snapshot_id = s.id
    WHERE s.endpoint_id = p_endpoint_id
      AND s.organization_id = p_organization_id
      AND s.approved_at IS NOT NULL
      AND s.revoked_at IS NULL
      AND s.version = (SELECT max(s2.version) FROM public.external_tool_snapshots s2
                       WHERE s2.endpoint_id = s.endpoint_id AND s2.organization_id = s.organization_id)
      AND t.name = substring(p_capability FROM 10)
  ) THEN
    RAISE EXCEPTION 'INVALID_CAPABILITY' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.mcp_tool_calls
    (organization_id, actor_user_id, endpoint_id, capability, outcome, error_code, duration_ms, arguments_sha256)
  VALUES
    (p_organization_id, p_actor_user_id, p_endpoint_id, p_capability, p_outcome, p_error_code, p_duration_ms, p_arguments_sha256);
END;
$function$;
