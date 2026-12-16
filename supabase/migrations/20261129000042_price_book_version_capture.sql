-- ---------------------------------------------------------------------------
-- 20261129000042: price-book version capture — the ledger learns WHICH price
-- produced it (ACCOUNTING-ARCHITECTURE-V2 §4 item 7, §8).
--
-- THE GAP. The ledger has always frozen the rate VALUE: every component
-- copies unit_price and its computed cost_micros at write time, and the
-- deferred total trigger defends the sum, so a price change today cannot
-- re-price a stored record. But no record identified WHICH price row — which
-- book revision — produced it: private.resolve_provider_price_row returned
-- only price and currency, never the row's id, and public.provider_prices
-- permitted in-place unit_price edits, so the provenance of a stored rate
-- could be rewritten even though its amount could not. An auditor asking
-- "under which rate, from which source, effective when, was this call
-- priced?" had no answer in the data.
--
-- WHAT THIS MIGRATION DOES.
--   (a) resolve_provider_price_row also returns the price row id,
--       effective_from and source. The resolution RULE is verbatim (exact
--       model beats provider-wide; the exclusion constraint still guarantees
--       at most one covering row per key), and the scalar
--       resolve_provider_price wrapper is recreated unchanged, so every
--       existing caller keeps working.
--   (b) provider_usage_components.provider_price_id stamps the resolved row
--       at record time, written by private.record_provider_usage — the only
--       writer of components. NULL exactly when the component is unpriced:
--       an unpriced component has no price row, and stamping anything else
--       (a zero, a sentinel, the "nearest" row) would be an invented
--       provenance, the identity analogue of valuing an unpriced call at 0.
--   (c) provider_usage_events.price_book_version identifies the book
--       revision in force for the event. DERIVATION, the design decision
--       §4 item 7(c) leaves to this migration: the version is a pure
--       function of the event's stamped component price ids —
--       'pb1:' || md5 of the sorted distinct ids — computed by
--       private.price_book_version_for_event and by nothing else. It is
--       therefore derivable from the stamped component price ids alone, by
--       construction: recompute it from the components and you get the
--       stored value, or the stored value is wrong and visibly so. NULL
--       exactly when the event has no priced component (fully unpriced, or
--       no components at all). Two events priced by the same set of price
--       rows carry the same version; that is what "the same book revision"
--       means for an event.
--   (d) Reconciliation stamps the same version beside the actuals:
--       provider_usage_events.actual_price_book_version, filled by a BEFORE
--       trigger on ANY write that sets actual_cost_* without naming a
--       version (direct operator UPDATE today, any future reconciliation
--       RPC alike), taken from the event's own price_book_version (falling
--       back to re-derivation from its components). An explicitly supplied
--       version is respected — a correction that genuinely re-prices
--       against another revision says so in the data. A CHECK keeps a
--       version from floating free of the actuals it belongs to.
--   (e) In-place unit_price edits on provider_prices are refused by
--       trigger (P3G06). A rate change closes the current window
--       (effective_to — still editable, the P-section of
--       provider_usage_and_cost.test.sql does exactly this) and inserts a
--       new row with a new id, so a stamped id can never come to name a
--       different rate.
--
-- NO BACKFILL, DELIBERATELY. Components recorded before this migration keep
-- provider_price_id NULL and their events keep price_book_version NULL.
-- Resolving their prices retrospectively would assert that the row the
-- resolver returns today is the row that priced them then — true only if
-- nobody edited the book in place in the meantime, which is precisely what
-- could not be verified before this migration. That is the same refusal
-- 20260903000005 recorded for historical costs: an unidentified historical
-- row is visibly unidentified; a backfilled one is invisibly assumed.
--
-- Nothing here seeds a price, changes a price, or changes any computed
-- cost: the amounts on existing and future records are byte-identical to
-- what the pre-042 code writes. Enforcement and pricing behaviour are
-- untouched.
-- ---------------------------------------------------------------------------

-- 1. Columns -----------------------------------------------------------------

ALTER TABLE public.provider_usage_components
  ADD COLUMN provider_price_id UUID REFERENCES public.provider_prices(id);

COMMENT ON COLUMN public.provider_usage_components.provider_price_id IS
  'The provider_prices row that priced this component, stamped by '
  'record_provider_usage at record time. NULL exactly when the component is '
  'unpriced. The foreign key refuses deletion of a referenced price row, so '
  'a stamped identity cannot be orphaned silently.';

CREATE INDEX idx_provider_usage_components_price
  ON public.provider_usage_components (provider_price_id)
  WHERE provider_price_id IS NOT NULL;

ALTER TABLE public.provider_usage_events
  ADD COLUMN price_book_version TEXT,
  ADD COLUMN actual_price_book_version TEXT,
  ADD CONSTRAINT provider_usage_events_actual_version_needs_actual
    CHECK (actual_price_book_version IS NULL OR actual_cost_micros IS NOT NULL);

COMMENT ON COLUMN public.provider_usage_events.price_book_version IS
  'Identifier of the price-book revision that priced this event, derived '
  'from the stamped provider_price_id set of its components by '
  'private.price_book_version_for_event. NULL exactly when no component of '
  'the event is priced.';
COMMENT ON COLUMN public.provider_usage_events.actual_price_book_version IS
  'The price-book version the recorded actuals were reconciled against, '
  'stamped alongside actual_cost_* at reconciliation time. NULL until the '
  'event is reconciled.';

-- 2. The derivation: one function, one rule -----------------------------------

CREATE OR REPLACE FUNCTION private.price_book_version_for_event(
  p_event_id UUID
)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
  SELECT CASE
           WHEN count(c.provider_price_id) = 0 THEN NULL
           ELSE 'pb1:' || pg_catalog.md5(
                  pg_catalog.string_agg(
                    DISTINCT c.provider_price_id::text, ','
                    ORDER BY c.provider_price_id::text))
         END
  FROM public.provider_usage_components c
  WHERE c.event_id = p_event_id;
$$;

COMMENT ON FUNCTION private.price_book_version_for_event(UUID) IS
  'Derives an event''s price-book version from its stamped component price '
  'ids alone: ''pb1:'' plus the md5 of the sorted distinct ids, NULL when '
  'no component is priced. The single derivation path — record time and '
  'reconciliation both use it, so the two can never disagree.';

REVOKE ALL ON FUNCTION private.price_book_version_for_event(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.price_book_version_for_event(UUID)
  TO service_role;

-- 3. The resolver returns the row's identity ----------------------------------
--
-- CREATE OR REPLACE cannot widen a RETURNS TABLE, so the old signature is
-- dropped. CASCADE reaches exactly one dependent: the scalar wrapper
-- private.resolve_provider_price, an SQL function over this one. It is
-- recreated verbatim below. Every other caller names this function inside a
-- plpgsql body, which binds at execution time against the same argument
-- list, and record_provider_usage is redefined in §4 anyway.

DROP FUNCTION private.resolve_provider_price_row(TEXT, TEXT, TEXT, TIMESTAMPTZ) CASCADE;

CREATE FUNCTION private.resolve_provider_price_row(
  p_provider TEXT,
  p_model TEXT,
  p_dimension TEXT,
  p_at TIMESTAMPTZ DEFAULT pg_catalog.now()
)
RETURNS TABLE (
  price_id UUID,
  unit_price NUMERIC,
  currency CHAR(3),
  effective_from TIMESTAMPTZ,
  source TEXT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
  SELECT p.id, p.unit_price, p.currency, p.effective_from, p.source
  FROM public.provider_prices p
  WHERE p.provider = p_provider
    AND p.dimension = p_dimension
    AND (p.model = p_model OR p.model IS NULL)
    AND p.effective_from <= p_at
    AND (p.effective_to IS NULL OR p.effective_to > p_at)
  ORDER BY (p.model IS NOT NULL) DESC
  LIMIT 1;
$$;

COMMENT ON FUNCTION private.resolve_provider_price_row(TEXT, TEXT, TEXT, TIMESTAMPTZ) IS
  'Resolves the price row in force for (provider, model, dimension) at an '
  'instant: exact model beats provider-wide. Since 20261129000042 it also '
  'returns the row''s id, effective_from and source, so a caller can stamp '
  'WHICH price it used, not only what the price was.';

-- Recreated verbatim from 20260903000005 (dropped by the CASCADE above):
-- signature and behaviour unchanged, every existing caller keeps working.
CREATE OR REPLACE FUNCTION private.resolve_provider_price(
  p_provider TEXT,
  p_model TEXT,
  p_dimension TEXT,
  p_at TIMESTAMPTZ DEFAULT pg_catalog.now()
)
RETURNS NUMERIC
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
  SELECT r.unit_price
  FROM private.resolve_provider_price_row(p_provider, p_model, p_dimension, p_at) r;
$$;

REVOKE ALL ON FUNCTION private.resolve_provider_price_row(TEXT, TEXT, TEXT, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.resolve_provider_price_row(TEXT, TEXT, TEXT, TIMESTAMPTZ)
  TO service_role;

REVOKE ALL ON FUNCTION private.resolve_provider_price(TEXT, TEXT, TEXT, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.resolve_provider_price(TEXT, TEXT, TEXT, TIMESTAMPTZ)
  TO service_role;

-- 4. Recording stamps the identity --------------------------------------------
--
-- Verbatim from 20261129000028 (the current definition), with exactly three
-- changes: the resolver call also takes price_id; the component INSERT
-- carries it; and after the totals are settled the event is stamped with
-- the version derived from its own components. Amounts, currencies, FX and
-- every refusal are byte-identical in behaviour.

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
  v_price_id UUID;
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
    SELECT r.price_id, r.unit_price, r.currency
      INTO v_price_id, v_price, v_row_currency
    FROM private.resolve_provider_price_row(p_provider, p_model, v_dim, p_occurred_at) r;

    IF v_price IS NULL THEN
      -- No row resolved: no price, and no identity either. The resolver
      -- returns no row at all in this case, so v_price_id is already NULL;
      -- the assignment states the rule rather than relying on that.
      v_price_id := NULL;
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
      event_id, dimension, quantity, unit_price, cost_micros, provider_price_id
    )
    VALUES (v_event_id, v_dim, v_qty, v_price, v_cost, v_price_id);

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

  -- The version stamp is unconditional, not part of the priced-total block
  -- above: a partially priced event still has priced components whose ids
  -- identify the book revision they came from, and a fully unpriced (or
  -- empty) event derives NULL — visibly unidentified, never a fabricated
  -- version and never a zero.
  UPDATE public.provider_usage_events
  SET price_book_version = private.price_book_version_for_event(v_event_id)
  WHERE id = v_event_id;

  RETURN v_event_id;
END;
$$;

COMMENT ON FUNCTION private.record_provider_usage IS
  'Records one provider call and its billed components, pricing them from '
  'provider_prices at the time of the call. A missing price yields a recorded '
  'but unpriced row rather than an error or a zero. Since 20261129000042 '
  'each component also stamps the provider_prices row that priced it '
  '(provider_price_id, NULL exactly when unpriced) and the event is stamped '
  'with the price-book version derived from those ids.';

REVOKE ALL ON FUNCTION private.record_provider_usage(
  UUID, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, UUID, UUID, JSONB, TIMESTAMPTZ, BOOLEAN
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.record_provider_usage(
  UUID, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, UUID, UUID, JSONB, TIMESTAMPTZ, BOOLEAN
) TO service_role;

-- 5. A stamped id must keep naming the same rate -------------------------------

CREATE OR REPLACE FUNCTION private.guard_provider_price_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
BEGIN
  IF NEW.unit_price IS DISTINCT FROM OLD.unit_price THEN
    RAISE EXCEPTION
      'PROVIDER_PRICE_IMMUTABLE: price row % cannot be repriced in place; '
      'close its window (set effective_to) and insert a new row',
      OLD.id
      USING ERRCODE = 'P3G06';
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION private.guard_provider_price_immutable() IS
  'BEFORE UPDATE guard on provider_prices: unit_price is immutable in '
  'place, so a provider_price_id stamped on a usage component can never '
  'come to name a different rate. Closing a window (effective_to) and '
  'correcting provenance (source) remain editable; a rate change is a '
  'new row with a new id.';

CREATE TRIGGER provider_prices_no_inplace_price_edit
  BEFORE UPDATE ON public.provider_prices
  FOR EACH ROW EXECUTE FUNCTION private.guard_provider_price_immutable();

REVOKE ALL ON FUNCTION private.guard_provider_price_immutable()
  FROM PUBLIC, anon, authenticated;

-- 6. Reconciliation stamps the version beside the actuals ----------------------

CREATE OR REPLACE FUNCTION private.stamp_actual_price_book_version()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
BEGIN
  -- Fires on any write path — the operator UPDATE used today or a future
  -- reconciliation RPC — whenever actuals are present and no version was
  -- named. The version is the event's own: the book revision its estimate
  -- was priced under, re-derived from its components if the stored stamp
  -- is somehow absent. An explicitly supplied version is left alone.
  IF NEW.actual_cost_micros IS NOT NULL AND NEW.actual_price_book_version IS NULL THEN
    NEW.actual_price_book_version := COALESCE(
      NEW.price_book_version,
      private.price_book_version_for_event(NEW.id));
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION private.stamp_actual_price_book_version() IS
  'BEFORE INSERT/UPDATE on provider_usage_events: when actual costs are '
  'written without an actual_price_book_version, stamps the event''s own '
  'price_book_version, so an actual can never be read as belonging to a '
  'different book revision than the one it was reconciled under. Stays '
  'NULL for events with no priced components — their actuals carry no '
  'book identity because their estimates never had one.';

CREATE TRIGGER provider_usage_events_stamp_actual_version
  BEFORE INSERT OR UPDATE ON public.provider_usage_events
  FOR EACH ROW EXECUTE FUNCTION private.stamp_actual_price_book_version();

REVOKE ALL ON FUNCTION private.stamp_actual_price_book_version()
  FROM PUBLIC, anon, authenticated;
