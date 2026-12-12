-- ---------------------------------------------------------------------------
-- 20261129000029: resolve_mcp_execution — restore the organization policy
-- lever that 20261125000004 dropped.
--
-- DEFECT (class A, authorization; found by mcp_org_policy_gate.test.sql
-- A3/D2): migration 20261125000002 created resolve_mcp_execution WITH the
-- org lever in its predicate — COALESCE((SELECT pol.allow_external_tools
-- FROM organization_integration_policies ...), false) — and its comment
-- states "Refuses (NULL) while the org allow_external_tools lever is off."
-- Migration 20261125000004 replaced the function to add the OAuth
-- credential branch and silently omitted the lever predicate. Since then
-- the trusted resolver has returned the endpoint and its tool list for
-- every organization with an active approved endpoint, including orgs
-- whose lever is off or absent — while list_chat_capabilities and
-- list_active_mcp_tools (which kept the check) report the same orgs as
-- disabled_by_policy. The display layer said no; the execution layer
-- said yes.
--
-- CORRECTION: the 20261125000004 body verbatim, with the 20261125000002
-- lever predicate restored at its original position. Every other
-- predicate (endpoint active, credential kind/ownership/status, snapshot
-- approved and unrevoked) is unchanged. SECURITY DEFINER, the SQL
-- language, STABLE marking and the pinned search_path are unchanged;
-- the grant posture is re-asserted to the measured state (EXECUTE to
-- sso_control and service_role only).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.resolve_mcp_execution(p_organization_id uuid, p_endpoint_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
  SELECT jsonb_build_object(
    'endpointId', e.id,
    'url', e.url,
    'authConnectionId', e.auth_connection_id,
    'authKind', CASE WHEN e.auth_connection_id IS NULL THEN NULL
                     WHEN ca.credential_kind = 'oauth_token_set' THEN 'oauth'
                     ELSE 'static_bearer' END,
    'tools', COALESCE(jsonb_agg(jsonb_build_object(
      'name', t.name, 'description', t.description,
      'inputSchema', t.input_schema, 'permissionClass', t.permission_class
    ) ORDER BY t.name), '[]'::jsonb)
  )
  FROM public.external_tool_endpoints e
  LEFT JOIN public.connected_accounts ca
    ON ca.id = e.auth_connection_id AND ca.organization_id = p_organization_id
  JOIN LATERAL (
    SELECT s.id, s.approved_at, s.revoked_at FROM public.external_tool_snapshots s
    WHERE s.endpoint_id = e.id AND s.organization_id = p_organization_id
    ORDER BY s.version DESC LIMIT 1
  ) latest ON true
  JOIN public.external_tools t ON t.snapshot_id = latest.id AND t.organization_id = p_organization_id
  WHERE e.id = p_endpoint_id AND e.organization_id = p_organization_id
    AND e.status = 'active'
    AND COALESCE((SELECT pol.allow_external_tools
                    FROM public.organization_integration_policies pol
                   WHERE pol.organization_id = p_organization_id), false)
    AND (
      e.auth_connection_id IS NULL
      OR (
        ca.provider_key = 'mcp_custom'
        AND ca.credential_kind IN ('mcp_static_bearer', 'oauth_token_set')
        AND ca.owner_type = 'organization'
        AND ca.status = 'connected'
        AND ca.revoked_at IS NULL
      )
    )
    AND latest.approved_at IS NOT NULL
    AND latest.revoked_at IS NULL
  GROUP BY e.id, e.url, e.auth_connection_id, ca.credential_kind;
$function$;

COMMENT ON FUNCTION public.resolve_mcp_execution(uuid, uuid) IS
  'Trusted (sso_control) resolution of an approved MCP endpoint. Anonymous, or credentialed by a connected org-owned mcp_custom static bearer or OAuth token set (authConnectionId + authKind returned, never secret material). Refuses (NULL) while the org allow_external_tools lever is off (predicate restored by 20261129000029 after 20261125000004 dropped it).';

REVOKE ALL ON FUNCTION public.resolve_mcp_execution(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_mcp_execution(UUID, UUID) TO sso_control, service_role;
