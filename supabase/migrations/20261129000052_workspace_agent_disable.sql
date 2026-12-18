-- Workspace custom agents: disable / enable (Agents 3+4, custom-agent
-- journey verification, 2026-12-16).
--
-- Gap found by the journey verification: the product surface had NO way to
-- disable an agent. The schema carried no state for it, so a saved agent
-- could only be deleted; ChatGPT's acceptance battery requires that a
-- disabled agent cannot be selected or executed (and can be re-enabled,
-- which deletion cannot offer).
--
-- Design, following the existing patterns of this feature:
-- * `disabled_at` (NULL = enabled) mirrors chat_threads.archived_at.
-- * Readability is unchanged: can_read_agent still governs who may SEE and
--   manage the agent, so its owner can always find it again and re-enable
--   it. A new private.can_run_agent adds the disabled check for the two
--   places that start work: the restrictive chat_threads insert policy
--   (selection) and custom_agent_run_instructions (execution), so the
--   database refuses a disabled agent even if an application path is
--   missed. The application layer refuses it identically (404) in
--   loadAgentForThread / loadAgentForRun.
-- * Disabling runs through save_custom_agent like every other save: a new
--   boolean `disabled` key in p_values (owner-only, like all saves). New
--   agents always start enabled; the key is honoured on update only.
-- * The touch trigger learns the new column, so disabling or re-enabling
--   bumps version and updated_at and is written to the workspace audit log
--   by the existing version-change audit branch, like any other edit.
-- * Column grants follow 20261120200001: authenticated lost table-level
--   SELECT there, so the new column is granted explicitly.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.custom_agents ADD COLUMN disabled_at TIMESTAMPTZ;

GRANT SELECT (disabled_at) ON public.custom_agents TO authenticated;
GRANT UPDATE (disabled_at) ON public.custom_agents TO authenticated;

-- Readable AND not disabled: the gate for starting or running work.
CREATE OR REPLACE FUNCTION private.can_run_agent(p_agent UUID, p_user UUID)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT private.can_read_agent(p_agent, p_user)
    AND EXISTS (SELECT 1 FROM public.custom_agents a
      WHERE a.id = p_agent AND a.disabled_at IS NULL)
$$;
REVOKE ALL ON FUNCTION private.can_run_agent(UUID,UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.can_run_agent(UUID,UUID) TO authenticated;

-- Version/updated_at maintenance learns the new column (body otherwise
-- identical to 20261120100004).
CREATE OR REPLACE FUNCTION private.custom_agents_touch()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.organization_id <> OLD.organization_id OR NEW.owner_user_id <> OLD.owner_user_id THEN
    RAISE EXCEPTION 'IMMUTABLE_COLUMN' USING ERRCODE = '42501';
  END IF;
  IF (NEW.name, NEW.description, NEW.instructions, NEW.model_key, NEW.visibility, NEW.tools, NEW.conversation_starters, NEW.disabled_at)
     IS DISTINCT FROM
     (OLD.name, OLD.description, OLD.instructions, OLD.model_key, OLD.visibility, OLD.tools, OLD.conversation_starters, OLD.disabled_at) THEN
    NEW.version := OLD.version + 1;
    NEW.updated_at := now();
  ELSE
    NEW.version := OLD.version;
    NEW.updated_at := OLD.updated_at;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.custom_agents_touch() FROM PUBLIC, anon, authenticated, service_role;

-- Selection at the database: a thread can no longer be INSERTed bound to a
-- disabled agent (policy body identical to 20261120100004 except the gate).
DROP POLICY threads_agent_readable ON public.chat_threads;
CREATE POLICY threads_agent_readable ON public.chat_threads AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (agent_id IS NULL OR private.can_run_agent(agent_id, auth.uid()));

-- Execution at the database: a disabled agent yields no instructions, which
-- the application already treats as "not found" (body otherwise identical
-- to 20261120200001).
CREATE OR REPLACE FUNCTION public.custom_agent_run_instructions(p_organization_id UUID, p_user_id UUID, p_agent_id UUID)
RETURNS TEXT
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$
  SELECT a.instructions FROM public.custom_agents a
  WHERE a.id = p_agent_id AND a.organization_id = p_organization_id AND a.disabled_at IS NULL
    AND p_user_id IS NOT NULL AND private.can_read_agent(a.id, p_user_id)
$$;
REVOKE ALL ON FUNCTION public.custom_agent_run_instructions(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.custom_agent_run_instructions(UUID, UUID, UUID) TO sso_control, service_role;

-- Save path: the `disabled` key (body otherwise identical to
-- 20261120200001, including the F-1 write-only handling of instructions).
CREATE OR REPLACE FUNCTION public.save_custom_agent(p_organization_id uuid, p_agent_id uuid, p_values jsonb, p_collection_ids uuid[] DEFAULT NULL::uuid[])
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_id UUID;
  v_ids UUID[];
  v_n INTEGER;
BEGIN
  IF v_uid IS NULL OR p_organization_id IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_values IS NULL OR jsonb_typeof(p_values) <> 'object'
     OR EXISTS (SELECT 1 FROM jsonb_object_keys(p_values) k
                WHERE k NOT IN ('name','description','instructions','model_key','visibility','tools','conversation_starters','disabled'))
     OR (p_values ? 'conversation_starters' AND jsonb_typeof(p_values->'conversation_starters') <> 'array')
     OR (p_values ? 'tools' AND jsonb_typeof(p_values->'tools') <> 'array')
     OR (p_values ? 'disabled' AND jsonb_typeof(p_values->'disabled') <> 'boolean') THEN
    RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = '22023';
  END IF;

  IF p_collection_ids IS NOT NULL THEN
    IF array_position(p_collection_ids, NULL) IS NOT NULL THEN
      RAISE EXCEPTION 'INVALID_REQUEST' USING ERRCODE = '22023';
    END IF;
    v_ids := ARRAY(SELECT DISTINCT x FROM unnest(p_collection_ids) x);
    IF cardinality(v_ids) > 10 THEN
      RAISE EXCEPTION 'TOO_MANY_COLLECTIONS' USING ERRCODE = '22023';
    END IF;
    -- RLS on knowledge_collections: only collections the caller can read count.
    SELECT count(*) INTO v_n FROM public.knowledge_collections c
      WHERE c.id = ANY (v_ids) AND c.organization_id = p_organization_id;
    IF v_n <> cardinality(v_ids) THEN
      RAISE EXCEPTION 'INVALID_COLLECTION' USING ERRCODE = '22023';
    END IF;
  END IF;

  IF p_agent_id IS NULL THEN
    -- New agents always start enabled; a `disabled` key on create is ignored.
    INSERT INTO public.custom_agents (organization_id, owner_user_id, name, description, instructions, model_key,
                                      visibility, tools, conversation_starters)
    VALUES (p_organization_id, v_uid, p_values->>'name', p_values->>'description', COALESCE(p_values->>'instructions', ''),
            p_values->>'model_key', COALESCE(p_values->>'visibility', 'private'), COALESCE(p_values->'tools', '[]'::jsonb),
            ARRAY(SELECT jsonb_array_elements_text(COALESCE(p_values->'conversation_starters', '[]'::jsonb))))
    RETURNING id INTO v_id;
  ELSE
    -- Owner only; the row lock serialises concurrent saves of the same agent.
    SELECT a.id INTO v_id FROM public.custom_agents a
      WHERE a.id = p_agent_id AND a.organization_id = p_organization_id AND a.owner_user_id = v_uid
      FOR UPDATE;
    IF v_id IS NULL THEN
      RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
    -- F-1: the caller has no SELECT on instructions, so this function only
    -- ever writes that column and never reads it. Exactly one UPDATE runs
    -- either way, so custom_agents_touch bumps version once.
    IF p_values ? 'instructions' THEN
      UPDATE public.custom_agents a SET
        name = CASE WHEN p_values ? 'name' THEN p_values->>'name' ELSE a.name END,
        description = CASE WHEN p_values ? 'description' THEN p_values->>'description' ELSE a.description END,
        model_key = CASE WHEN p_values ? 'model_key' THEN p_values->>'model_key' ELSE a.model_key END,
        visibility = CASE WHEN p_values ? 'visibility' THEN p_values->>'visibility' ELSE a.visibility END,
        tools = CASE WHEN p_values ? 'tools' THEN p_values->'tools' ELSE a.tools END,
        conversation_starters = CASE WHEN p_values ? 'conversation_starters'
          THEN ARRAY(SELECT jsonb_array_elements_text(p_values->'conversation_starters')) ELSE a.conversation_starters END,
        disabled_at = CASE WHEN p_values ? 'disabled'
          THEN CASE WHEN (p_values->>'disabled')::boolean THEN now() ELSE NULL END ELSE a.disabled_at END,
        instructions = p_values->>'instructions'
      WHERE a.id = v_id;
    ELSE
      UPDATE public.custom_agents a SET
        name = CASE WHEN p_values ? 'name' THEN p_values->>'name' ELSE a.name END,
        description = CASE WHEN p_values ? 'description' THEN p_values->>'description' ELSE a.description END,
        model_key = CASE WHEN p_values ? 'model_key' THEN p_values->>'model_key' ELSE a.model_key END,
        visibility = CASE WHEN p_values ? 'visibility' THEN p_values->>'visibility' ELSE a.visibility END,
        tools = CASE WHEN p_values ? 'tools' THEN p_values->'tools' ELSE a.tools END,
        conversation_starters = CASE WHEN p_values ? 'conversation_starters'
          THEN ARRAY(SELECT jsonb_array_elements_text(p_values->'conversation_starters')) ELSE a.conversation_starters END,
        disabled_at = CASE WHEN p_values ? 'disabled'
          THEN CASE WHEN (p_values->>'disabled')::boolean THEN now() ELSE NULL END ELSE a.disabled_at END
      WHERE a.id = v_id;
    END IF;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n = 0 THEN -- defensive: FOR UPDATE above already applies the UPDATE policy
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF v_ids IS NOT NULL THEN
    -- Remove the caller-visible links that are no longer wanted; links to
    -- collections the caller cannot read are invisible here and stay.
    DELETE FROM public.custom_agent_collections l
      WHERE l.agent_id = v_id AND l.organization_id = p_organization_id
        AND NOT (l.collection_id = ANY (v_ids))
        AND EXISTS (SELECT 1 FROM public.knowledge_collections c WHERE c.id = l.collection_id);
    INSERT INTO public.custom_agent_collections (agent_id, collection_id, organization_id, linked_by)
      SELECT v_id, x, p_organization_id, v_uid FROM unnest(v_ids) x
      WHERE NOT EXISTS (SELECT 1 FROM public.custom_agent_collections l WHERE l.agent_id = v_id AND l.collection_id = x);
  END IF;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.save_custom_agent(UUID, UUID, JSONB, UUID[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_custom_agent(UUID, UUID, JSONB, UUID[]) TO authenticated;

COMMIT;
