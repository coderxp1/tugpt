-- Workflow automation, first trigger: the data model and the enqueue
-- half of "new WhatsApp conversation -> run agent -> draft".
--
-- WHAT THIS MIGRATION IS: the foundation only — a rules table, a runs
-- ledger, a queue, and the trigger that connects a new conversation
-- to a queued run. WHAT IT IS NOT: the runner. No code anywhere
-- consumes the queue yet, and no agent turn can start from this
-- migration. The reasoning is recorded here because it decides the
-- shape of everything below.
--
-- THE DESIGN (the slice that follows this one):
--   1. A worker consumer reads 'automation_triggers' (pgmq), claims
--      the run row (status queued -> running) and loads the rule.
--   2. The consumer invokes the agent through the SAME agent-run path
--      the product already uses — the registry, the capability
--      intersection, the approval runtime — never a parallel engine.
--      The agent's capabilities are intersected as the rule's creator
--      (created_by), restricted to organization-owned connections:
--      the automation acts with a named human's authority, and only
--      where that authority is itself org-scoped.
--   3. Write and irreversible capabilities inside an automated run go
--      through the existing approval runtime exactly as in chat; the
--      automation cannot approve its own actions.
--   4. The run's output terminates at an ai_drafts row (status ->
--      drafted, draft_id set). NOTHING IS EVER SENT by the trigger:
--      outbound sending stays on the human takeover/send paths, which
--      this migration does not touch. A failed run records
--      status -> failed with a machine error_code, never prose.
--
-- WHY THE CONSUMER IS A SEPARATE SLICE: the agent-run path
-- (runAgentTurn) is coupled to the Next.js session/SSO/chat runtime —
-- it resolves the caller's client, the per-request tool registry and
-- the model configuration from that context. A pgmq worker consumer
-- cannot reuse it as-is; it needs a bridge that constructs the same
-- context headlessly, with the rule creator as the actor. Building
-- that bridge against a guessed runtime would duplicate the engine
-- the roadmap forbids. The roadmap (BUSINESS-PRODUCTS-ROADMAP §5)
-- also sequences this behind staging and the WhatsApp inbound proof,
-- and rates the thin build M. So this migration ships the parts that
-- are provable today — schema, tenancy, idempotency, the enqueue —
-- and leaves the bridge to its own slice, against the live runtime.
--
-- THE TRIGGER SHAPE IS FIXED, ON PURPOSE: trigger_kind accepts
-- exactly one value, 'whatsapp_conversation_created'. There is no
-- rule builder, no condition language, no second trigger kind in
-- this migration; widening the CHECK is how a future kind arrives,
-- deliberately, one at a time. Rules ship enabled = false: creating
-- a rule changes nothing until someone enables it, and disabling is
-- the off switch (rules are never deleted by the API surface — the
-- authenticated grant below carries no DELETE).
--
-- IDEMPOTENCY: one run per (rule, conversation), enforced by a
-- UNIQUE constraint; the trigger inserts ON CONFLICT DO NOTHING and
-- only enqueues when a row was actually inserted, so a replayed or
-- duplicated conversation insert can never double-fire an agent.
--
-- The queue payload is metadata only (run/rule/organization ids) —
-- no message content, no contact data — mirroring the draft
-- generation enqueue (20260805000017).

-- ---------------------------------------------------------------------------
-- The queue
-- ---------------------------------------------------------------------------

SELECT pgmq.create('automation_triggers');

-- Defensive: the draft queue migration grants this too; pgmq's schema
-- must be reachable by the role that will consume the queue.
GRANT USAGE ON SCHEMA pgmq TO service_role;

-- ---------------------------------------------------------------------------
-- automation_rules: one rule per (organization, trigger kind)
-- ---------------------------------------------------------------------------

CREATE TABLE public.automation_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  -- Fixed shape: exactly one trigger kind exists. Widening this CHECK
  -- is the deliberate act by which a future kind arrives.
  trigger_kind TEXT NOT NULL CHECK (trigger_kind = 'whatsapp_conversation_created'),
  agent_id UUID NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT false,
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT automation_rules_org_kind_unique UNIQUE (organization_id, trigger_kind),
  CONSTRAINT automation_rules_org_id_unique UNIQUE (organization_id, id),
  -- The agent must belong to the rule's organization — structurally,
  -- not by convention (the tenancy idiom of 20261129000012).
  CONSTRAINT automation_rules_agent_same_org_fk
    FOREIGN KEY (organization_id, agent_id)
    REFERENCES public.custom_agents(organization_id, id) ON DELETE CASCADE
);

COMMENT ON TABLE public.automation_rules IS
  'Workflow-automation rules. One fixed trigger shape (whatsapp_conversation_created) per organization; ships disabled; disabling is the off switch. 20261129000014.';

ALTER TABLE public.automation_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.automation_rules FORCE ROW LEVEL SECURITY;

CREATE POLICY automation_rules_select
  ON public.automation_rules
  FOR SELECT
  TO authenticated
  USING (
    private.is_org_member(organization_id, auth.uid())
  );

CREATE POLICY automation_rules_write
  ON public.automation_rules
  FOR ALL
  TO authenticated
  USING (
    private.has_org_role(organization_id, auth.uid(),
      ARRAY['owner', 'admin']::organization_role[])
  )
  WITH CHECK (
    private.has_org_role(organization_id, auth.uid(),
      ARRAY['owner', 'admin']::organization_role[])
  );

CREATE TRIGGER trigger_automation_rules_updated_at
  BEFORE UPDATE ON public.automation_rules
  FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

REVOKE ALL ON public.automation_rules FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.automation_rules TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.automation_rules TO service_role;

-- ---------------------------------------------------------------------------
-- automation_trigger_runs: the ledger the future consumer works from
-- ---------------------------------------------------------------------------

CREATE TABLE public.automation_trigger_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  rule_id UUID NOT NULL,
  conversation_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'drafted', 'failed', 'skipped')),
  -- The terminal artifact of a successful run: a draft, never a send.
  draft_id UUID REFERENCES public.ai_drafts(id) ON DELETE SET NULL,
  -- Machine codes only, the platform's error-code shape; prose belongs
  -- in logs, not in a column other code branches on.
  error_code TEXT CHECK (error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT automation_trigger_runs_rule_conversation_unique UNIQUE (rule_id, conversation_id),
  CONSTRAINT automation_trigger_runs_rule_same_org_fk
    FOREIGN KEY (organization_id, rule_id)
    REFERENCES public.automation_rules(organization_id, id) ON DELETE CASCADE,
  CONSTRAINT automation_trigger_runs_conversation_same_org_fk
    FOREIGN KEY (organization_id, conversation_id)
    REFERENCES public.conversations(organization_id, id) ON DELETE CASCADE
);

COMMENT ON TABLE public.automation_trigger_runs IS
  'One row per (rule, conversation) firing. System-written only: members may read their org''s runs; no authenticated role may insert or update. A drafted run points at its ai_drafts row. 20261129000014.';

ALTER TABLE public.automation_trigger_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.automation_trigger_runs FORCE ROW LEVEL SECURITY;

CREATE POLICY automation_trigger_runs_select
  ON public.automation_trigger_runs
  FOR SELECT
  TO authenticated
  USING (
    private.is_org_member(organization_id, auth.uid())
  );

CREATE TRIGGER trigger_automation_trigger_runs_updated_at
  BEFORE UPDATE ON public.automation_trigger_runs
  FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

REVOKE ALL ON public.automation_trigger_runs FROM anon, authenticated;
GRANT SELECT ON public.automation_trigger_runs TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.automation_trigger_runs TO service_role;

-- ---------------------------------------------------------------------------
-- The enqueue trigger: new conversation -> queued run + queue message
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.enqueue_automation_trigger()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_rule RECORD;
  v_run_id UUID;
  v_msg_id BIGINT;
BEGIN
  -- Conversations in this schema are WhatsApp conversations by
  -- construction (whatsapp_connection_id is a mandatory composite
  -- FK), so every insert is a firing of the one trigger kind.
  FOR v_rule IN
    SELECT r.id
      FROM public.automation_rules r
     WHERE r.organization_id = NEW.organization_id
       AND r.trigger_kind = 'whatsapp_conversation_created'
       AND r.enabled
  LOOP
    v_run_id := NULL;
    INSERT INTO public.automation_trigger_runs (organization_id, rule_id, conversation_id)
    VALUES (NEW.organization_id, v_rule.id, NEW.id)
    ON CONFLICT (rule_id, conversation_id) DO NOTHING
    RETURNING id INTO v_run_id;

    -- Enqueue only when this insert actually created the run: a
    -- conflict means the firing already happened and must not repeat.
    IF v_run_id IS NOT NULL THEN
      SELECT pgmq.send(
        'automation_triggers',
        jsonb_build_object(
          'run_id', v_run_id,
          'rule_id', v_rule.id,
          'organization_id', NEW.organization_id
        ),
        0
      ) INTO v_msg_id;
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.enqueue_automation_trigger() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trigger_conversations_automation_enqueue
  AFTER INSERT ON public.conversations
  FOR EACH ROW EXECUTE FUNCTION private.enqueue_automation_trigger();

COMMENT ON FUNCTION private.enqueue_automation_trigger() IS
  'On a new conversation, creates one queued automation_trigger_runs row per ENABLED rule of the org and enqueues a metadata-only pgmq message per created run. Idempotent via the (rule_id, conversation_id) uniqueness. 20261129000014.';
