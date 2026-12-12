-- ---------------------------------------------------------------------------
-- 20261129000028: unavailable chat usage — repair the contradiction between
-- record_chat_usage (20261125000003) and private.record_provider_usage.
--
-- DEFECT (class A; found by usage_unavailable_quantities.test.sql and
-- usage_accounting.test.sql, whose recording helpers raise P3G03 on the
-- 'unavailable' path): the U6 fix in 20261125000003 made record_chat_usage
-- pass an EMPTY quantities object to private.record_provider_usage for
-- usage_basis='unavailable' events, so that no token components exist for
-- them. But record_provider_usage has rejected an empty quantities object
-- with EMPTY_USAGE_QUANTITIES (P3G03) since 20260903000002, and the current
-- definition (20260903000006) still does. The two halves of the design were
-- never consistent: EVERY attempt to record an unavailable-usage chat turn
-- raises P3G03 and records nothing — the exact event class U6 exists to
-- record (provider returned no usage) cannot be written at all.
--
-- CORRECTION: the empty-quantities guard stays the default for every
-- caller. record_provider_usage gains a trailing parameter
-- p_allow_empty_quantities (DEFAULT false); the guard raises unless the
-- caller explicitly asserts the empty object is deliberate. The only
-- caller granted that assertion is record_chat_usage, and only on its
-- usage_basis='unavailable' branch — the branch that has already refused
-- any non-NULL token counts two checks earlier. Direct callers (the
-- suites among them) keep the P3G03 refusal verbatim: provider_usage_
-- and_cost.test.sql's empty-quantities assertion is unaffected.
--
-- MECHANICS: the old 11-argument signature is dropped and recreated with
-- the added defaulted parameter, so every existing 11-argument call site
-- binds unchanged. Both function bodies are otherwise verbatim from
-- 20260903000006 / 20261125000003; SECURITY DEFINER, search_path pins and
-- grant postures are re-asserted exactly (record_provider_usage: REVOKE
-- from PUBLIC/anon/authenticated, GRANT to service_role; record_chat_
-- usage: REVOKE from PUBLIC/anon/authenticated, GRANT to sso_control and
-- service_role). With empty quantities the component loop runs zero
-- times and record_chat_usage's existing post-insert nulling leaves the
-- event with NULL cost and no components, as U6 specifies. (The cost
-- UPDATE is additionally conditioned on v_count > 0: with zero recorded
-- components there is no total to store, and writing cost_micros = 0
-- with a NULL currency would violate the provider_usage_events
-- cost/currency pairing CHECK that fx_conversion C5/C6 defend.)
-- ---------------------------------------------------------------------------

DROP FUNCTION private.record_provider_usage(
  UUID, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, UUID, UUID, JSONB, TIMESTAMPTZ
);

CREATE OR REPLACE FUNCTION private.record_provider_usage(
  p_organization_id UUID,
  p_modality TEXT,
  p_provider TEXT,
  p_model TEXT,
  p_quantities JSONB,
  p_provider_reference TEXT DEFAULT NULL,
  p_request_id TEXT DEFAULT NULL,
  p_draft_generation_job_id UUID DEFAULT NULL,
  p_message_id UUID DEFAULT NULL,
  p_metadata JSONB DEFAULT '{}'::jsonb,
  p_occurred_at TIMESTAMPTZ DEFAULT pg_catalog.now(),
  p_allow_empty_quantities BOOLEAN DEFAULT false
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_event_id UUID;
  v_dim TEXT;
  v_qty BIGINT;
  v_price NUMERIC;
  v_row_currency CHAR(3);
  v_currency CHAR(3);
  v_cost BIGINT;
  v_total BIGINT := 0;
  v_any_unpriced BOOLEAN := false;
  v_count INTEGER := 0;
  v_acct CHAR(3);
  v_fx_rate NUMERIC;
  v_fx_date DATE;
  v_acct_cost BIGINT;
  v_age INTEGER;
BEGIN
  IF p_quantities IS NULL OR jsonb_typeof(p_quantities) <> 'object'
     OR (p_quantities = '{}'::jsonb AND NOT p_allow_empty_quantities) THEN
    RAISE EXCEPTION 'EMPTY_USAGE_QUANTITIES'
      USING ERRCODE = 'P3G03';
  END IF;

  INSERT INTO public.provider_usage_events (
    organization_id, occurred_at, modality, provider, model,
    provider_reference, request_id, draft_generation_job_id, message_id,
    metadata, cost_micros
  )
  VALUES (
    p_organization_id, p_occurred_at, p_modality, p_provider, p_model,
    p_provider_reference, p_request_id, p_draft_generation_job_id, p_message_id,
    COALESCE(p_metadata, '{}'::jsonb), NULL
  )
  RETURNING id INTO v_event_id;

  FOR v_dim, v_qty IN
    SELECT key, value::text::bigint FROM jsonb_each(p_quantities)
  LOOP
    SELECT r.unit_price, r.currency INTO v_price, v_row_currency
    FROM private.resolve_provider_price_row(p_provider, p_model, v_dim, p_occurred_at) r;

    IF v_price IS NULL THEN
      v_any_unpriced := true;
      v_cost := NULL;
    ELSE
      IF v_currency IS NULL THEN
        v_currency := v_row_currency;
      ELSIF v_currency IS DISTINCT FROM v_row_currency THEN
        RAISE EXCEPTION
          'MIXED_CURRENCY_USAGE_EVENT: % has prices in both % and %',
          p_provider, v_currency, v_row_currency
          USING ERRCODE = 'P3G04';
      END IF;

      -- round(), not trunc(): truncation biases every single row downward, and
      -- a systematic undercount across millions of calls is a real number.
      v_cost := round(v_qty::numeric * v_price * 1000000)::bigint;
      v_total := v_total + v_cost;
    END IF;

    INSERT INTO public.provider_usage_components (
      event_id, dimension, quantity, unit_price, cost_micros
    )
    VALUES (v_event_id, v_dim, v_qty, v_price, v_cost);

    v_count := v_count + 1;
  END LOOP;

  IF NOT v_any_unpriced AND v_count > 0 THEN
    v_acct := private.accounting_currency();

    SELECT r.rate, r.rate_date INTO v_fx_rate, v_fx_date
    FROM private.resolve_fx_rate(v_currency, v_acct, p_occurred_at) r;

    IF v_fx_rate IS NULL THEN
      -- No rate for this pair at this instant. The cost is still recorded in
      -- its native currency; only the accounting expression is unknown, and
      -- the meter refuses to skip it rather than under-reporting.
      v_acct_cost := NULL;
    ELSE
      v_acct_cost := round(v_total::numeric * v_fx_rate)::bigint;

      -- Warn, do not block (2026-09-03 decision). An old official rate beats
      -- refusing enforcement, and because the rate and its date are stored on
      -- the row, staleness can move a cap decision but never a recorded total.
      v_age := (p_occurred_at AT TIME ZONE 'UTC')::date - v_fx_date;
      IF v_currency <> v_acct AND v_age > private.fx_rate_max_age_days() THEN
        RAISE WARNING
          'STALE_FX_RATE: %->% rate is from % (% days old); conversion applied anyway',
          v_currency, v_acct, v_fx_date, v_age;
      END IF;
    END IF;

    UPDATE public.provider_usage_events
    SET cost_micros = v_total,
        currency = v_currency,
        accounting_cost_micros = v_acct_cost,
        accounting_currency = CASE WHEN v_acct_cost IS NULL THEN NULL ELSE v_acct END,
        -- NULL for the identity case: no conversion happened.
        fx_rate      = CASE WHEN v_acct_cost IS NULL OR v_currency = v_acct THEN NULL ELSE v_fx_rate END,
        fx_rate_date = CASE WHEN v_acct_cost IS NULL OR v_currency = v_acct THEN NULL ELSE v_fx_date END
    WHERE id = v_event_id;
  END IF;

  RETURN v_event_id;
END;
$$;

REVOKE ALL ON FUNCTION private.record_provider_usage(
  UUID, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, UUID, UUID, JSONB, TIMESTAMPTZ, BOOLEAN
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.record_provider_usage(
  UUID, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, UUID, UUID, JSONB, TIMESTAMPTZ, BOOLEAN
) TO service_role;

CREATE OR REPLACE FUNCTION public.record_chat_usage(
  p_organization_id UUID,
  p_user_id UUID,
  p_thread_id UUID,
  p_turn_id UUID,
  p_call_index INTEGER,
  p_feature TEXT,
  p_provider TEXT,
  p_model TEXT,
  p_input_tokens BIGINT,
  p_output_tokens BIGINT,
  p_usage_basis TEXT,
  p_outcome TEXT,
  p_request_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_key TEXT;
  v_id UUID;
BEGIN
  IF p_organization_id IS NULL OR p_user_id IS NULL OR p_thread_id IS NULL OR p_turn_id IS NULL
     OR p_call_index IS NULL OR p_call_index < 0 OR p_call_index > 63 THEN
    RAISE EXCEPTION 'Invalid usage reference' USING ERRCODE = 'P3U01';
  END IF;
  IF p_feature IS NULL OR p_feature NOT IN ('chat', 'agents')
     OR p_outcome IS NULL OR p_outcome NOT IN ('succeeded', 'failed', 'cancelled')
     OR p_usage_basis IS NULL OR p_usage_basis NOT IN ('reported', 'estimated', 'unavailable') THEN
    RAISE EXCEPTION 'Invalid usage classification' USING ERRCODE = 'P3U01';
  END IF;
  IF p_provider IS NULL OR p_provider !~ '^[a-z0-9][a-z0-9._-]{0,63}$'
     OR (p_model IS NOT NULL AND (char_length(p_model) NOT BETWEEN 1 AND 200))
     OR (p_request_id IS NOT NULL AND char_length(p_request_id) > 200) THEN
    RAISE EXCEPTION 'Invalid usage attribution' USING ERRCODE = 'P3U01';
  END IF;
  IF p_usage_basis = 'unavailable' THEN
    IF p_input_tokens IS NOT NULL OR p_output_tokens IS NOT NULL THEN
      RAISE EXCEPTION 'Unavailable usage carries no quantities' USING ERRCODE = 'P3U01';
    END IF;
  ELSIF p_input_tokens IS NULL OR p_output_tokens IS NULL
     OR p_input_tokens NOT BETWEEN 0 AND 10000000 OR p_output_tokens NOT BETWEEN 0 AND 10000000 THEN
    RAISE EXCEPTION 'Invalid token quantities' USING ERRCODE = 'P3U01';
  END IF;

  -- Tenant binding: the thread belongs to this organization and to this user, who is a member.
  IF NOT EXISTS (SELECT 1 FROM public.organization_members m
                 WHERE m.organization_id = p_organization_id AND m.user_id = p_user_id)
     OR NOT EXISTS (SELECT 1 FROM public.chat_threads t
                    WHERE t.id = p_thread_id AND t.organization_id = p_organization_id
                      AND t.owner_user_id = p_user_id) THEN
    RAISE EXCEPTION 'Usage target not found' USING ERRCODE = 'P3U02';
  END IF;

  v_key := 'chat:' || p_turn_id::text || ':' || p_call_index::text;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_organization_id::text || '|' || v_key, 0));
  SELECT e.id INTO v_id FROM public.provider_usage_events e
   WHERE e.organization_id = p_organization_id AND e.idempotency_key = v_key;
  IF FOUND THEN
    RETURN pg_catalog.jsonb_build_object('event_id', v_id, 'duplicate', true);
  END IF;

  v_id := private.record_provider_usage(
    p_organization_id, 'text', p_provider, p_model,
    CASE WHEN p_usage_basis = 'unavailable' THEN '{}'::pg_catalog.jsonb
         ELSE pg_catalog.jsonb_build_object('input_tokens', COALESCE(p_input_tokens, 0),
                                  'output_tokens', COALESCE(p_output_tokens, 0)) END,
    NULL, p_request_id, NULL, NULL,
    pg_catalog.jsonb_build_object('source', 'chat'),
    pg_catalog.now(),
    p_usage_basis = 'unavailable');

  IF p_usage_basis = 'unavailable' THEN
    -- Unknown usage must not look like a known zero cost.
    UPDATE public.provider_usage_components SET unit_price = NULL, cost_micros = NULL WHERE event_id = v_id;
    UPDATE public.provider_usage_events
       SET cost_micros = NULL, currency = NULL, accounting_cost_micros = NULL, accounting_currency = NULL,
           fx_rate = NULL, fx_rate_date = NULL
     WHERE id = v_id;
  END IF;

  UPDATE public.provider_usage_events
     SET user_id = p_user_id, feature = p_feature, outcome = p_outcome, usage_basis = p_usage_basis,
         idempotency_key = v_key, chat_thread_id = p_thread_id, chat_turn_id = p_turn_id
   WHERE id = v_id;

  RETURN pg_catalog.jsonb_build_object('event_id', v_id, 'duplicate', false);
END;
$$;

REVOKE ALL ON FUNCTION public.record_chat_usage(UUID, UUID, UUID, UUID, INTEGER, TEXT, TEXT, TEXT, BIGINT, BIGINT, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_chat_usage(UUID, UUID, UUID, UUID, INTEGER, TEXT, TEXT, TEXT, BIGINT, BIGINT, TEXT, TEXT, TEXT)
  TO sso_control, service_role;
