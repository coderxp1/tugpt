-- ===========================================================================
-- WhatsApp (OpenWA) durable outbound outbox + per-account runtime settings.
--
-- Migration: 20261129000050_whatsapp_outbound_deliveries_and_runtime_settings.sql
-- Coordinator-assigned identifier 20261129000050 (spec: OPENWA-AI-RUNTIME.md,
-- "Outbound delivery lifecycle" and seam 3). Append-only; no earlier
-- migration is modified. Additive only: two new tables, one audit table,
-- one trigger pair, and a set of new RPCs. No existing object is altered.
--
-- ---------------------------------------------------------------------------
-- WHY
-- ---------------------------------------------------------------------------
--
-- The OpenWA AI runtime's outbound delivery lifecycle (commit c992361)
-- shipped with an in-memory outbox store behind the
-- OpenWaOutboundDeliveryStore port. ChatGPT's review ruling: an in-memory
-- outbox is insufficient — genuine PostgreSQL persistence is mandatory.
-- A process-local store resets on restart and is not shared across
-- processes, so the crash-recovery semantics the lifecycle exists for
-- (a record recovered in 'claimed' provably never began submission; a
-- record recovered in 'submitted' may have reached the provider and must
-- never be resent) cannot hold in any real deployment.
--
-- This migration is the durable store the port was specified against:
--
--   * public.whatsapp_outbound_deliveries — one row per delivery
--     ATTEMPT of one logical automated reply, mirroring
--     OpenWaOutboundDeliveryRecord column for column. States:
--     prepared, claimed, submitted, confirmed,
--     failed_before_submission, submission_uncertain. The submission
--     state is written BEFORE any external execution (the deliverer
--     calls beginSubmission immediately before the provider call, and
--     the RPC is the only path into 'submitted').
--   * public.whatsapp_outbound_delivery_transitions — an append-only,
--     immutable audit history: a trigger records every state change
--     (including the initial 'prepared'), and UPDATE/DELETE/TRUNCATE
--     on the history itself are refused by trigger. Claim tokens are
--     recorded only as SHA-256 digests, never as bearer values.
--   * public.whatsapp_account_runtime_settings — the per-account
--     runtime settings table SupabaseOpenWaSettingsStore already reads
--     (it degrades to null = automation OFF until this table exists).
--     Every arming flag defaults to the safe value.
--
-- FENCING. Every transition is ONE RPC performing ONE conditional
-- UPDATE whose WHERE clause carries the expected state AND the claim
-- token, so claim fencing lives in the database, not only in process:
-- after a claim is released and re-acquired under a new token, a stale
-- worker holding the old token matches zero rows on every subsequent
-- transition and cannot submit, confirm, fail or settle the delivery.
-- The recovery transitions (release stale claim, settle stale
-- submission) are likewise single conditional UPDATEs gated on state
-- plus the recorded claim/submission timestamp.
--
-- PREPARE SERIALIZATION. prepare takes a transaction-scoped advisory
-- lock on the reply key, so two concurrent prepares for the same
-- logical reply cannot both create attempt 1 (or both create the
-- successor attempt); UNIQUE (reply_key, attempt_no) is the backstop.
--
-- PROVIDER IDENTIFIER RECONCILIATION. A partial unique index makes a
-- provider message id reconcilable onto at most one delivery within an
-- organization: a second confirm/resolve presenting the same provider
-- id for a different delivery fails loudly instead of double-linking.
--
-- TENANCY. Every row carries organization_id and the connection is
-- bound by a composite FK to whatsapp_connections(id, organization_id),
-- so a delivery or settings row can never point at another
-- organization's connection. Conversations are bound the same way.
-- Both tables have FORCED row level security with org-scoped policies
-- in the whatsapp_connections shape; the transition RPCs are
-- SECURITY DEFINER, service_role-only, and the tables themselves are
-- closed to the API roles (the worker reaches them through the RPCs
-- and service_role reads).
--
-- OUTBOUND STAYS HARD-DISABLED. This migration creates storage and
-- state machinery only. No sink is wired, the whatsapp_integration
-- kill switch is untouched, and nothing here sends anything.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Per-account runtime settings
-- ---------------------------------------------------------------------------

CREATE TABLE public.whatsapp_account_runtime_settings (
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  whatsapp_connection_id UUID NOT NULL,
  automation_enabled BOOLEAN NOT NULL DEFAULT false,
  group_replies_enabled BOOLEAN NOT NULL DEFAULT false,
  assigned_agent_id UUID NULL,
  assigned_model_key TEXT NULL,
  language_preference TEXT NULL,
  max_automated_replies_per_hour INTEGER NOT NULL DEFAULT 20
    CHECK (max_automated_replies_per_hour > 0),
  max_automated_chain INTEGER NOT NULL DEFAULT 3
    CHECK (max_automated_chain > 0),
  min_automated_reply_interval_seconds INTEGER NOT NULL DEFAULT 30
    CHECK (min_automated_reply_interval_seconds >= 0),
  max_automated_replies_per_day INTEGER NOT NULL DEFAULT 100
    CHECK (max_automated_replies_per_day > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT whatsapp_account_runtime_settings_pk
    PRIMARY KEY (whatsapp_connection_id),
  CONSTRAINT whatsapp_account_runtime_settings_connection_org_fk
    FOREIGN KEY (whatsapp_connection_id, organization_id)
    REFERENCES public.whatsapp_connections(id, organization_id)
    ON DELETE CASCADE,
  -- Single-column FK (a composite FK could not SET NULL without also
  -- nulling organization_id). Tenant consistency of the assigned agent
  -- is enforced where it is consumed: the account config resolver
  -- resolves the agent INSIDE the organization, so an id belonging to
  -- another organization resolves to nothing.
  CONSTRAINT whatsapp_account_runtime_settings_agent_fk
    FOREIGN KEY (assigned_agent_id)
    REFERENCES public.custom_agents(id)
    ON DELETE SET NULL
);

CREATE INDEX whatsapp_account_runtime_settings_org_idx
  ON public.whatsapp_account_runtime_settings (organization_id);

COMMENT ON TABLE public.whatsapp_account_runtime_settings IS
  'Per-account OpenWA runtime settings (OPENWA-AI-RUNTIME.md seam 3). '
  'automation_enabled and group_replies_enabled default false: a missing '
  'row, like a false flag, means automation OFF. Read by '
  'SupabaseOpenWaSettingsStore, which degrades to null (= safe defaults) '
  'on any read failure.';

ALTER TABLE public.whatsapp_account_runtime_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_account_runtime_settings FORCE ROW LEVEL SECURITY;

CREATE POLICY whatsapp_account_runtime_settings_select
  ON public.whatsapp_account_runtime_settings
  FOR SELECT
  TO authenticated
  USING (
    private.is_org_member(organization_id, auth.uid())
  );

CREATE POLICY whatsapp_account_runtime_settings_insert_update
  ON public.whatsapp_account_runtime_settings
  FOR ALL
  TO authenticated
  USING (
    private.has_org_role(organization_id, auth.uid(), ARRAY['owner', 'admin']::organization_role[])
  )
  WITH CHECK (
    private.has_org_role(organization_id, auth.uid(), ARRAY['owner', 'admin']::organization_role[])
  );

-- ---------------------------------------------------------------------------
-- 2. Durable outbound deliveries (the outbox)
-- ---------------------------------------------------------------------------

CREATE TABLE public.whatsapp_outbound_deliveries (
  delivery_id TEXT PRIMARY KEY
    CHECK (pg_catalog.char_length(delivery_id) BETWEEN 1 AND 200),
  reply_key TEXT NOT NULL
    CHECK (pg_catalog.char_length(reply_key) BETWEEN 1 AND 200),
  attempt_no INTEGER NOT NULL CHECK (attempt_no > 0),
  previous_delivery_id TEXT NULL
    REFERENCES public.whatsapp_outbound_deliveries(delivery_id) ON DELETE SET NULL,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  whatsapp_connection_id UUID NOT NULL,
  conversation_id UUID NOT NULL,
  recipient TEXT NOT NULL
    CHECK (pg_catalog.char_length(recipient) BETWEEN 1 AND 200),
  body TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'prepared'
    CHECK (state IN (
      'prepared', 'claimed', 'submitted', 'confirmed',
      'failed_before_submission', 'submission_uncertain'
    )),
  provider_message_id TEXT NULL,
  claim_token TEXT NULL,
  prepared_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  claimed_at TIMESTAMPTZ NULL,
  submitted_at TIMESTAMPTZ NULL,
  resolved_at TIMESTAMPTZ NULL,
  error_category TEXT NULL,
  resolution TEXT NULL
    CHECK (resolution IS NULL OR resolution IN (
      'confirmed_with_provider_evidence', 'not_submitted'
    )),
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT whatsapp_outbound_deliveries_reply_attempt_unique
    UNIQUE (reply_key, attempt_no),
  CONSTRAINT whatsapp_outbound_deliveries_connection_org_fk
    FOREIGN KEY (whatsapp_connection_id, organization_id)
    REFERENCES public.whatsapp_connections(id, organization_id)
    ON DELETE CASCADE,
  CONSTRAINT whatsapp_outbound_deliveries_conversation_org_fk
    FOREIGN KEY (conversation_id, organization_id)
    REFERENCES public.conversations(id, organization_id)
    ON DELETE CASCADE,
  -- A claimed/submitted/terminal record must carry the timestamps that
  -- prove where it stopped; recovery decidability depends on them.
  CONSTRAINT whatsapp_outbound_deliveries_claim_time_pairing CHECK (
    state = 'prepared' OR claimed_at IS NOT NULL
  ),
  CONSTRAINT whatsapp_outbound_deliveries_submit_time_pairing CHECK (
    state NOT IN (
      'submitted', 'confirmed', 'failed_before_submission',
      'submission_uncertain'
    ) OR submitted_at IS NOT NULL
  ),
  CONSTRAINT whatsapp_outbound_deliveries_resolution_pairing CHECK (
    resolution IS NULL OR state IN ('confirmed', 'failed_before_submission')
  )
);

-- Provider message identifier reconciliation: within an organization a
-- provider message id links to at most one delivery. A confirm or a
-- provider-evidence resolution presenting an id already reconciled
-- onto another delivery fails on this index instead of double-linking.
CREATE UNIQUE INDEX whatsapp_outbound_deliveries_provider_message_unique
  ON public.whatsapp_outbound_deliveries (organization_id, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

CREATE INDEX whatsapp_outbound_deliveries_org_state_idx
  ON public.whatsapp_outbound_deliveries (organization_id, state);
CREATE INDEX whatsapp_outbound_deliveries_reply_key_idx
  ON public.whatsapp_outbound_deliveries (reply_key, attempt_no);

COMMENT ON TABLE public.whatsapp_outbound_deliveries IS
  'Durable outbox for OpenWA automated replies (OPENWA-AI-RUNTIME.md, '
  'outbound delivery lifecycle). One row per delivery ATTEMPT of one '
  'logical reply (reply_key). The submitted state is the durable '
  'submission-initiated marker written BEFORE the provider call; a '
  'record recovered in submitted may have reached the provider and '
  'must never be resent — it settles to submission_uncertain and is '
  'resolved only explicitly. All transitions run through the '
  'openwa_outbox_* RPCs as single conditional UPDATEs fenced on '
  '(state, claim_token).';

ALTER TABLE public.whatsapp_outbound_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_outbound_deliveries FORCE ROW LEVEL SECURITY;

CREATE POLICY whatsapp_outbound_deliveries_select
  ON public.whatsapp_outbound_deliveries
  FOR SELECT
  TO authenticated
  USING (
    private.is_org_member(organization_id, auth.uid())
  );

-- No INSERT/UPDATE/DELETE policy for API roles on purpose: writes run
-- only through the SECURITY DEFINER transition RPCs below.

-- ---------------------------------------------------------------------------
-- 3. Immutable transition audit history
-- ---------------------------------------------------------------------------

CREATE TABLE public.whatsapp_outbound_delivery_transitions (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  delivery_id TEXT NOT NULL
    REFERENCES public.whatsapp_outbound_deliveries(delivery_id) ON DELETE CASCADE,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  from_state TEXT NULL,
  to_state TEXT NOT NULL,
  claim_token_sha256 TEXT NULL,
  provider_message_id TEXT NULL,
  error_category TEXT NULL,
  resolution TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX whatsapp_outbound_delivery_transitions_delivery_idx
  ON public.whatsapp_outbound_delivery_transitions (delivery_id, id);

COMMENT ON TABLE public.whatsapp_outbound_delivery_transitions IS
  'Append-only audit history of whatsapp_outbound_deliveries state '
  'transitions, written by trigger. UPDATE, DELETE and TRUNCATE are '
  'refused by trigger: the history is immutable. Claim tokens appear '
  'only as SHA-256 digests.';

ALTER TABLE public.whatsapp_outbound_delivery_transitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_outbound_delivery_transitions FORCE ROW LEVEL SECURITY;

CREATE POLICY whatsapp_outbound_delivery_transitions_select
  ON public.whatsapp_outbound_delivery_transitions
  FOR SELECT
  TO authenticated
  USING (
    private.is_org_member(organization_id, auth.uid())
  );

CREATE OR REPLACE FUNCTION private.record_openwa_outbound_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
BEGIN
  IF TG_OP = 'INSERT' OR OLD.state IS DISTINCT FROM NEW.state THEN
    INSERT INTO public.whatsapp_outbound_delivery_transitions (
      delivery_id, organization_id, from_state, to_state,
      claim_token_sha256, provider_message_id, error_category, resolution
    ) VALUES (
      NEW.delivery_id,
      NEW.organization_id,
      CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.state END,
      NEW.state,
      CASE WHEN NEW.claim_token IS NULL THEN NULL
           ELSE pg_catalog.encode(pg_catalog.sha256(NEW.claim_token::bytea), 'hex')
      END,
      NEW.provider_message_id,
      NEW.error_category,
      NEW.resolution
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER whatsapp_outbound_deliveries_audit
  AFTER INSERT OR UPDATE ON public.whatsapp_outbound_deliveries
  FOR EACH ROW EXECUTE FUNCTION private.record_openwa_outbound_transition();

CREATE OR REPLACE FUNCTION private.refuse_openwa_transition_history_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'whatsapp_outbound_delivery_transitions is append-only'
    USING ERRCODE = 'raise_exception';
END;
$$;

CREATE TRIGGER whatsapp_outbound_delivery_transitions_no_update
  BEFORE UPDATE ON public.whatsapp_outbound_delivery_transitions
  FOR EACH ROW EXECUTE FUNCTION private.refuse_openwa_transition_history_mutation();
CREATE TRIGGER whatsapp_outbound_delivery_transitions_no_delete
  BEFORE DELETE ON public.whatsapp_outbound_delivery_transitions
  FOR EACH ROW EXECUTE FUNCTION private.refuse_openwa_transition_history_mutation();
CREATE TRIGGER whatsapp_outbound_delivery_transitions_no_truncate
  BEFORE TRUNCATE ON public.whatsapp_outbound_delivery_transitions
  FOR EACH STATEMENT EXECUTE FUNCTION private.refuse_openwa_transition_history_mutation();

-- ---------------------------------------------------------------------------
-- 4. Transition RPCs — each is ONE conditional UPDATE (or, for prepare,
--    one advisory-locked read + conditional insert), fenced on
--    (state, claim_token) in the database.
-- ---------------------------------------------------------------------------

-- prepare: idempotent. Returns the latest attempt for the reply key,
-- creating attempt 1 (or the successor of a failed_before_submission
-- attempt) when needed. p_delivery_id is the caller's deterministic id
-- for the NEW attempt (sha256 over reply key + attempt number); it is
-- ignored when an existing attempt is returned.
CREATE OR REPLACE FUNCTION public.openwa_outbox_prepare(
  p_organization_id UUID,
  p_connection_id UUID,
  p_conversation_id UUID,
  p_recipient TEXT,
  p_body TEXT,
  p_reply_key TEXT,
  p_delivery_id TEXT,
  p_now TIMESTAMPTZ
)
RETURNS TABLE (
  delivery_id TEXT,
  reply_key TEXT,
  attempt_no INTEGER,
  previous_delivery_id TEXT,
  organization_id UUID,
  whatsapp_connection_id UUID,
  conversation_id UUID,
  recipient TEXT,
  body TEXT,
  state TEXT,
  provider_message_id TEXT,
  claim_token TEXT,
  prepared_at TIMESTAMPTZ,
  claimed_at TIMESTAMPTZ,
  submitted_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  error_category TEXT,
  resolution TEXT,
  updated_at TIMESTAMPTZ,
  created BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_latest public.whatsapp_outbound_deliveries%ROWTYPE;
  v_created BOOLEAN := false;
BEGIN
  -- Serialize prepares per logical reply: two concurrent prepares must
  -- not both observe "no attempt yet" (or both succeed a failed one).
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_reply_key, 0)
  );

  SELECT d.* INTO v_latest
    FROM public.whatsapp_outbound_deliveries d
   WHERE d.reply_key = p_reply_key
   ORDER BY d.attempt_no DESC
   LIMIT 1;

  IF NOT FOUND OR v_latest.state = 'failed_before_submission' THEN
    INSERT INTO public.whatsapp_outbound_deliveries (
      delivery_id, reply_key, attempt_no, previous_delivery_id,
      organization_id, whatsapp_connection_id, conversation_id,
      recipient, body, state, prepared_at, updated_at
    ) VALUES (
      p_delivery_id,
      p_reply_key,
      CASE WHEN v_latest.delivery_id IS NULL THEN 1 ELSE v_latest.attempt_no + 1 END,
      v_latest.delivery_id,
      p_organization_id,
      p_connection_id,
      p_conversation_id,
      p_recipient,
      p_body,
      'prepared',
      p_now,
      p_now
    )
    RETURNING * INTO v_latest;
    v_created := true;
  END IF;

  RETURN QUERY SELECT
    v_latest.delivery_id, v_latest.reply_key, v_latest.attempt_no,
    v_latest.previous_delivery_id, v_latest.organization_id,
    v_latest.whatsapp_connection_id, v_latest.conversation_id,
    v_latest.recipient, v_latest.body, v_latest.state,
    v_latest.provider_message_id, v_latest.claim_token,
    v_latest.prepared_at, v_latest.claimed_at, v_latest.submitted_at,
    v_latest.resolved_at, v_latest.error_category, v_latest.resolution,
    v_latest.updated_at, v_created;
END;
$$;

-- claim: prepared -> claimed. Exactly one claimant wins.
CREATE OR REPLACE FUNCTION public.openwa_outbox_claim(
  p_delivery_id TEXT,
  p_claim_token TEXT,
  p_now TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_rows INTEGER;
BEGIN
  UPDATE public.whatsapp_outbound_deliveries
     SET state = 'claimed',
         claim_token = p_claim_token,
         claimed_at = p_now,
         updated_at = p_now
   WHERE delivery_id = p_delivery_id
     AND state = 'prepared';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows = 1;
END;
$$;

-- begin_submission: claimed -> submitted. The durable
-- submission-initiated write, immediately before external execution.
CREATE OR REPLACE FUNCTION public.openwa_outbox_begin_submission(
  p_delivery_id TEXT,
  p_claim_token TEXT,
  p_now TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_rows INTEGER;
BEGIN
  UPDATE public.whatsapp_outbound_deliveries
     SET state = 'submitted',
         submitted_at = p_now,
         updated_at = p_now
   WHERE delivery_id = p_delivery_id
     AND state = 'claimed'
     AND claim_token = p_claim_token;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows = 1;
END;
$$;

-- confirm: submitted -> confirmed, reconciling the provider message id.
CREATE OR REPLACE FUNCTION public.openwa_outbox_confirm(
  p_delivery_id TEXT,
  p_claim_token TEXT,
  p_provider_message_id TEXT,
  p_now TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_rows INTEGER;
BEGIN
  UPDATE public.whatsapp_outbound_deliveries
     SET state = 'confirmed',
         provider_message_id = p_provider_message_id,
         claim_token = NULL,
         resolved_at = p_now,
         updated_at = p_now
   WHERE delivery_id = p_delivery_id
     AND state = 'submitted'
     AND claim_token = p_claim_token;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows = 1;
END;
$$;

-- fail_before_submission: submitted -> failed_before_submission. Only
-- for failures conclusively before submission.
CREATE OR REPLACE FUNCTION public.openwa_outbox_fail_before_submission(
  p_delivery_id TEXT,
  p_claim_token TEXT,
  p_error_category TEXT,
  p_now TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_rows INTEGER;
BEGIN
  UPDATE public.whatsapp_outbound_deliveries
     SET state = 'failed_before_submission',
         error_category = p_error_category,
         claim_token = NULL,
         resolved_at = p_now,
         updated_at = p_now
   WHERE delivery_id = p_delivery_id
     AND state = 'submitted'
     AND claim_token = p_claim_token;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows = 1;
END;
$$;

-- mark_uncertain: submitted -> submission_uncertain (ambiguous outcome).
CREATE OR REPLACE FUNCTION public.openwa_outbox_mark_uncertain(
  p_delivery_id TEXT,
  p_claim_token TEXT,
  p_error_category TEXT,
  p_now TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_rows INTEGER;
BEGIN
  UPDATE public.whatsapp_outbound_deliveries
     SET state = 'submission_uncertain',
         error_category = p_error_category,
         claim_token = NULL,
         updated_at = p_now
   WHERE delivery_id = p_delivery_id
     AND state = 'submitted'
     AND claim_token = p_claim_token;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows = 1;
END;
$$;

-- release_claim: claimed -> prepared (submission never initiated).
CREATE OR REPLACE FUNCTION public.openwa_outbox_release_claim(
  p_delivery_id TEXT,
  p_claim_token TEXT,
  p_now TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_rows INTEGER;
BEGIN
  UPDATE public.whatsapp_outbound_deliveries
     SET state = 'prepared',
         claim_token = NULL,
         claimed_at = NULL,
         updated_at = p_now
   WHERE delivery_id = p_delivery_id
     AND state = 'claimed'
     AND claim_token = p_claim_token;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows = 1;
END;
$$;

-- release_stale_claim: recovery, no token — claimed -> prepared when
-- the claim is at least as old as the given bound. Safe only because
-- a 'claimed' record provably never began submission.
CREATE OR REPLACE FUNCTION public.openwa_outbox_release_stale_claim(
  p_delivery_id TEXT,
  p_claimed_at_or_before TIMESTAMPTZ,
  p_now TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_rows INTEGER;
BEGIN
  UPDATE public.whatsapp_outbound_deliveries
     SET state = 'prepared',
         claim_token = NULL,
         claimed_at = NULL,
         updated_at = p_now
   WHERE delivery_id = p_delivery_id
     AND state = 'claimed'
     AND claimed_at <= p_claimed_at_or_before;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows = 1;
END;
$$;

-- settle_stale_submission: recovery, no token — submitted ->
-- submission_uncertain when the submission is at least as old as the
-- given bound and no outcome was recorded.
CREATE OR REPLACE FUNCTION public.openwa_outbox_settle_stale_submission(
  p_delivery_id TEXT,
  p_submitted_at_or_before TIMESTAMPTZ,
  p_error_category TEXT,
  p_now TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_rows INTEGER;
BEGIN
  UPDATE public.whatsapp_outbound_deliveries
     SET state = 'submission_uncertain',
         error_category = p_error_category,
         claim_token = NULL,
         updated_at = p_now
   WHERE delivery_id = p_delivery_id
     AND state = 'submitted'
     AND submitted_at <= p_submitted_at_or_before;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows = 1;
END;
$$;

-- resolve_uncertain: the explicit resolution of a submission_uncertain
-- attempt — an operator/reconciliation act, never automatic.
-- 'confirmed' requires provider evidence and reconciles the provider
-- message id onto the SAME attempt; 'not_submitted' lands the attempt
-- in failed_before_submission (resolution recorded), which permits a
-- fresh attempt via prepare.
CREATE OR REPLACE FUNCTION public.openwa_outbox_resolve_uncertain(
  p_delivery_id TEXT,
  p_outcome TEXT,
  p_provider_message_id TEXT,
  p_now TIMESTAMPTZ
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  v_rows INTEGER;
BEGIN
  IF p_outcome = 'confirmed' THEN
    UPDATE public.whatsapp_outbound_deliveries
       SET state = 'confirmed',
           provider_message_id = p_provider_message_id,
           resolution = 'confirmed_with_provider_evidence',
           resolved_at = p_now,
           updated_at = p_now
     WHERE delivery_id = p_delivery_id
       AND state = 'submission_uncertain';
  ELSIF p_outcome = 'not_submitted' THEN
    UPDATE public.whatsapp_outbound_deliveries
       SET state = 'failed_before_submission',
           resolution = 'not_submitted',
           resolved_at = p_now,
           updated_at = p_now
     WHERE delivery_id = p_delivery_id
       AND state = 'submission_uncertain';
  ELSE
    RAISE EXCEPTION 'openwa_outbox_resolve_uncertain: unknown outcome %', p_outcome
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows = 1;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Grants: tables closed to API roles; RPCs service_role-only.
-- ---------------------------------------------------------------------------

REVOKE ALL ON public.whatsapp_outbound_deliveries FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.whatsapp_outbound_delivery_transitions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.whatsapp_account_runtime_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.whatsapp_outbound_deliveries TO service_role;
GRANT SELECT ON public.whatsapp_outbound_delivery_transitions TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.whatsapp_account_runtime_settings TO service_role;

REVOKE ALL ON FUNCTION private.record_openwa_outbound_transition() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.refuse_openwa_transition_history_mutation() FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.openwa_outbox_prepare(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.openwa_outbox_prepare(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ) TO service_role;
REVOKE ALL ON FUNCTION public.openwa_outbox_claim(TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.openwa_outbox_claim(TEXT, TEXT, TIMESTAMPTZ) TO service_role;
REVOKE ALL ON FUNCTION public.openwa_outbox_begin_submission(TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.openwa_outbox_begin_submission(TEXT, TEXT, TIMESTAMPTZ) TO service_role;
REVOKE ALL ON FUNCTION public.openwa_outbox_confirm(TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.openwa_outbox_confirm(TEXT, TEXT, TEXT, TIMESTAMPTZ) TO service_role;
REVOKE ALL ON FUNCTION public.openwa_outbox_fail_before_submission(TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.openwa_outbox_fail_before_submission(TEXT, TEXT, TEXT, TIMESTAMPTZ) TO service_role;
REVOKE ALL ON FUNCTION public.openwa_outbox_mark_uncertain(TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.openwa_outbox_mark_uncertain(TEXT, TEXT, TEXT, TIMESTAMPTZ) TO service_role;
REVOKE ALL ON FUNCTION public.openwa_outbox_release_claim(TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.openwa_outbox_release_claim(TEXT, TEXT, TIMESTAMPTZ) TO service_role;
REVOKE ALL ON FUNCTION public.openwa_outbox_release_stale_claim(TEXT, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.openwa_outbox_release_stale_claim(TEXT, TIMESTAMPTZ, TIMESTAMPTZ) TO service_role;
REVOKE ALL ON FUNCTION public.openwa_outbox_settle_stale_submission(TEXT, TIMESTAMPTZ, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.openwa_outbox_settle_stale_submission(TEXT, TIMESTAMPTZ, TEXT, TIMESTAMPTZ) TO service_role;
REVOKE ALL ON FUNCTION public.openwa_outbox_resolve_uncertain(TEXT, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.openwa_outbox_resolve_uncertain(TEXT, TEXT, TEXT, TIMESTAMPTZ) TO service_role;
