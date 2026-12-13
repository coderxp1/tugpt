-- 20261129000035_workspace_tool_result_persistence.sql — Agent 4 (Wave 1):
-- persist structured tool results alongside the summary line.
--
-- Until now a tool call's actual output lived only inside the turn that ran
-- it: the stored tool message carried a one-line summary in `content`
-- ("<provider> responded" / "<provider> failed: CODE") and the structured
-- output was lost on reload. The app half of this feature already shipped on
-- feat/workspace-runtime (commit 0b68a6a, lib/chat/tool-result.ts +
-- lib/chat/store.ts): StoredMessage.toolResult (tool messages only), built
-- from the execution output, persisted via the server-authored-message RPCs
-- as p_tool_result and read back through the caller's org-scoped RLS reads.
-- This migration is the database half spec'd in AGENT4-RUNTIME-REPORT.md §3.
--
-- Shape (mirrors the app contract in lib/chat/tool-result.ts exactly):
--   { v: 1, ok: boolean, kind: 'json' | 'text', data: <any JSON value>,
--     code?: string, truncated?: boolean }
-- `data` is present in every stored value (a JSON null is a real result);
-- for kind 'text' it is a string. The serialized value is bounded: the app
-- builder caps its own JSON at MAX_TOOL_RESULT_CHARS = 32_768 characters
-- (measured post-escaping) and the app reader accepts up to that plus a
-- 1_024-character allowance (parseToolResult), so the database bound is
-- 33_792 characters of the jsonb text form — the same bound, enforced here
-- so no other writer can store what the app would refuse to read back.
--
-- Expand/contract compatibility (the app's already-implemented fallbacks):
-- - Expand step only: the column is nullable, existing rows keep NULL, and
--   both RPCs are RECREATED (old signatures dropped, not overloaded — two
--   candidates differing only by a defaulted parameter would make
--   PostgREST's named-argument resolution ambiguous) with p_tool_result
--   appended LAST and DEFAULT NULL, so every pre-migration call shape
--   (positional or named, with or without the new parameter) resolves to
--   exactly one function and behaves exactly as before.
-- - On a pre-migration database the app already degrades to today's
--   behaviour: writes retry without p_tool_result on PGRST202 and reads
--   fall back through the column cascade (tool_result -> turn_id -> base)
--   on 42703. Nothing in this migration changes that contract; it only
--   makes the rich path available.
-- - authenticated gets SELECT on the new column only (the read path is the
--   caller's own RLS-bound client, exactly like turn_id in
--   20261121100001). There is deliberately NO INSERT/UPDATE grant:
--   tool_result is written only by the two SECURITY DEFINER RPCs below,
--   executable only by sso_control and service_role, so a forged tool
--   result cannot be stored through PostgREST (the Q-9c / F-3 posture).
-- - The CHECKs are added in the same ALTER TABLE, which re-validates every
--   existing row; all existing rows carry NULL and pass.
BEGIN;

-- The shape validator. Same discipline as private.valid_message_citations
-- (20261120100010, strict form 20261120100011): never returns NULL (a NULL
-- would pass a CHECK), every branch is explicit, SQL NULL input is a
-- defined answer — here TRUE, because the column is nullable and "no
-- stored result" is the pre-migration state of every row; the tool-only
-- rule is a separate CHECK below.
CREATE FUNCTION private.valid_tool_result(p jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $$
  SELECT COALESCE(
    CASE
      WHEN p IS NULL THEN true
      WHEN jsonb_typeof(p) IS DISTINCT FROM 'object' THEN false
      WHEN char_length(p::text) > 33792 THEN false
      WHEN NOT (p ?& ARRAY['v','ok','kind','data']::text[]) THEN false
      WHEN EXISTS (SELECT 1 FROM jsonb_object_keys(p) AS k
                   WHERE k NOT IN ('v','ok','code','kind','data','truncated')) THEN false
      WHEN jsonb_typeof(p->'v') IS DISTINCT FROM 'number' THEN false
      WHEN (p->>'v') IS DISTINCT FROM '1' THEN false
      WHEN jsonb_typeof(p->'ok') IS DISTINCT FROM 'boolean' THEN false
      WHEN jsonb_typeof(p->'kind') IS DISTINCT FROM 'string' THEN false
      WHEN (p->>'kind') NOT IN ('json','text') THEN false
      WHEN (p ? 'code') AND jsonb_typeof(p->'code') IS DISTINCT FROM 'string' THEN false
      WHEN (p ? 'truncated') AND jsonb_typeof(p->'truncated') IS DISTINCT FROM 'boolean' THEN false
      WHEN (p->>'kind') = 'text' AND jsonb_typeof(p->'data') IS DISTINCT FROM 'string' THEN false
      ELSE true
    END,
    false)
$$;
REVOKE ALL ON FUNCTION private.valid_tool_result(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.valid_tool_result(jsonb) TO authenticated, service_role;

ALTER TABLE public.chat_messages
  ADD COLUMN tool_result JSONB NULL,
  ADD CONSTRAINT chat_messages_tool_result_valid
    CHECK (private.valid_tool_result(tool_result)),
  ADD CONSTRAINT chat_messages_tool_result_tool_only
    CHECK (role = 'tool' OR tool_result IS NULL);

COMMENT ON COLUMN public.chat_messages.tool_result IS
  'Structured output of the tool call this message records (lib/chat/tool-result.ts shape, v:1); NULL for non-tool messages and for results stored before 20261129000035.';

-- Read path only: the caller's RLS-bound client reads the column back.
-- No INSERT/UPDATE grant — writes happen exclusively through the RPCs below.
GRANT SELECT (tool_result) ON public.chat_messages TO authenticated;

-- append_chat_message_server, recreated with p_tool_result (see header:
-- dropped and recreated, never overloaded). Body is 20261120200003 verbatim
-- plus the tool_result column/return field and one explicit guard: a
-- structured result on a non-tool message is INVALID_REQUEST, not a silent
-- drop and not a bare CHECK failure.
DROP FUNCTION public.append_chat_message_server(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, JSONB, BOOLEAN);
CREATE FUNCTION public.append_chat_message_server(
  p_organization_id UUID, p_user_id UUID, p_thread_id UUID, p_role TEXT, p_content TEXT,
  p_status TEXT DEFAULT 'complete', p_model_key TEXT DEFAULT NULL, p_mentions JSONB DEFAULT '[]'::jsonb,
  p_capability_key TEXT DEFAULT NULL, p_citations JSONB DEFAULT '[]'::jsonb,
  p_knowledge_unavailable BOOLEAN DEFAULT false, p_tool_result JSONB DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  v_row public.chat_messages;
BEGIN
  IF p_organization_id IS NULL OR p_user_id IS NULL OR p_thread_id IS NULL
     OR p_role IS NULL OR p_role NOT IN ('assistant', 'tool') THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = '22023';
  END IF;
  IF p_tool_result IS NOT NULL AND p_role <> 'tool' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.chat_threads t
                 WHERE t.id = p_thread_id AND t.organization_id = p_organization_id
                   AND t.owner_user_id = p_user_id AND t.archived_at IS NULL)
     OR NOT private.is_org_member(p_organization_id, p_user_id) THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO public.chat_messages (organization_id, thread_id, role, content, model_key, mentions, status,
                                    capability_key, citations, knowledge_unavailable, tool_result)
  VALUES (p_organization_id, p_thread_id, p_role, p_content, p_model_key, COALESCE(p_mentions, '[]'::jsonb),
          COALESCE(p_status, 'complete'), p_capability_key, COALESCE(p_citations, '[]'::jsonb),
          COALESCE(p_knowledge_unavailable, false), p_tool_result)
  RETURNING * INTO v_row;
  RETURN jsonb_build_object(
    'id', v_row.id, 'role', v_row.role, 'content', v_row.content, 'created_at', v_row.created_at,
    'status', v_row.status, 'mentions', v_row.mentions, 'capability_key', v_row.capability_key,
    'citations', v_row.citations, 'knowledge_unavailable', v_row.knowledge_unavailable,
    'tool_result', v_row.tool_result);
END $$;
REVOKE ALL ON FUNCTION public.append_chat_message_server(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, JSONB, BOOLEAN, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.append_chat_message_server(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, JSONB, BOOLEAN, JSONB)
  TO sso_control, service_role;

-- append_chat_turn_message_server, recreated the same way. Body is
-- 20261121100001 verbatim plus tool_result (column, return field, guard).
DROP FUNCTION public.append_chat_turn_message_server(UUID, UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, JSONB, BOOLEAN);
CREATE FUNCTION public.append_chat_turn_message_server(
  p_organization_id UUID, p_user_id UUID, p_thread_id UUID, p_turn_id UUID, p_role TEXT, p_content TEXT,
  p_status TEXT DEFAULT 'complete', p_model_key TEXT DEFAULT NULL, p_mentions JSONB DEFAULT '[]'::jsonb,
  p_capability_key TEXT DEFAULT NULL, p_citations JSONB DEFAULT '[]'::jsonb,
  p_knowledge_unavailable BOOLEAN DEFAULT false, p_tool_result JSONB DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE
  v_row public.chat_messages;
BEGIN
  IF p_organization_id IS NULL OR p_user_id IS NULL OR p_thread_id IS NULL OR p_turn_id IS NULL
     OR p_role IS NULL OR p_role NOT IN ('assistant', 'tool') THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = '22023';
  END IF;
  IF p_tool_result IS NOT NULL AND p_role <> 'tool' THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.chat_threads t
                 WHERE t.id = p_thread_id AND t.organization_id = p_organization_id
                   AND t.owner_user_id = p_user_id AND t.archived_at IS NULL)
     OR NOT private.is_org_member(p_organization_id, p_user_id) THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  -- The turn must have been opened by its user message in this very thread.
  IF NOT EXISTS (SELECT 1 FROM public.chat_messages m
                 WHERE m.thread_id = p_thread_id AND m.organization_id = p_organization_id
                   AND m.turn_id = p_turn_id AND m.role = 'user') THEN
    RAISE EXCEPTION 'TURN_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO public.chat_messages (organization_id, thread_id, role, content, model_key, mentions, status,
                                    capability_key, citations, knowledge_unavailable, turn_id, tool_result)
  VALUES (p_organization_id, p_thread_id, p_role, p_content, p_model_key, COALESCE(p_mentions, '[]'::jsonb),
          COALESCE(p_status, 'complete'), p_capability_key, COALESCE(p_citations, '[]'::jsonb),
          COALESCE(p_knowledge_unavailable, false), p_turn_id, p_tool_result)
  RETURNING * INTO v_row;
  RETURN jsonb_build_object(
    'id', v_row.id, 'role', v_row.role, 'content', v_row.content, 'created_at', v_row.created_at,
    'status', v_row.status, 'mentions', v_row.mentions, 'capability_key', v_row.capability_key,
    'citations', v_row.citations, 'knowledge_unavailable', v_row.knowledge_unavailable,
    'turn_id', v_row.turn_id, 'tool_result', v_row.tool_result);
END $$;
REVOKE ALL ON FUNCTION public.append_chat_turn_message_server(UUID, UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, JSONB, BOOLEAN, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.append_chat_turn_message_server(UUID, UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, JSONB, BOOLEAN, JSONB)
  TO sso_control, service_role;

COMMIT;
