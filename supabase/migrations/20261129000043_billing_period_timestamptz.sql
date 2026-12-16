-- ===========================================================================
-- 20261129000043_billing_period_timestamptz.sql
--
-- Billing periods: the database half (ACCOUNTING-ARCHITECTURE-V2 §4
-- item 8, §9; app half in apps/web/src/lib/billing/billing-periods.ts,
-- commit 2459d4f). Coordinator-assigned identifier 20261129000043. It
-- slots after 20261129000042 by identifier order; it references no
-- object from 042 (the price-book version capture), so the chain is
-- correct with or without 042 present, and existing migrations are
-- untouched.
--
-- THE DEFECT (verified in source, AGENT1-BILLING-PERIODS.md)
--
--   * `organization_subscriptions` declared its period as DATEs, with
--     no cycle, no anchor instant, and nothing advancing the pair.
--   * The `ai_drafts` branch of `private.current_entitlement_usage`
--     never read them: it summed the `draft_usage_tracking` row
--     containing CURRENT_DATE (session timezone), and those rows are
--     minted by the draft quota lifecycle as calendar months.
--   * Net effect: a subscription starting on the 15th had its
--     allowance reset on the 1st. ChatGPT's ruling: a potential
--     BLOCKER to commercial activation, not a documentation item.
--
-- WHAT THIS MIGRATION DOES
--
--   1. The subscription gains its contract: TWO cycles, kept
--      separate on purpose — `payment_cycle` (how often the
--      customer is billed) and `allowance_cycle` (how often
--      consumption allowances reset), each 'monthly' | 'annual',
--      plus `billing_anchor_at` (the instant the subscription
--      began), and its current ALLOWANCE period carried as
--      TIMESTAMPTZ bounds alongside the legacy DATE pair. An
--      annually billed customer may still have monthly AI and
--      media allowances: annual payment does NOT imply annual
--      consumption resets. Everything in this migration that
--      computes, advances, captures or reads a consumption period
--      (rollover, the meter, the reservation snapshot) uses the
--      ALLOWANCE cycle; the payment cycle is contract data that
--      no consumption logic reads. The app layer's
--      SubscriptionPeriodContext.cycle is the allowance cycle.
--   2. The boundary arithmetic lives in the database, mirroring
--      billing-periods.ts EXACTLY: boundaries are always computed
--      FROM THE ANCHOR (never from the previous boundary, so
--      clamping cannot drift), the anchor day is clamped to the
--      target month (Jan 31 -> Feb 28 -> Mar 31; a Feb 29 annual
--      anchor -> Feb 28 in common years, Feb 29 again in leap
--      years), and the anchor's UTC time of day is preserved. All
--      arithmetic is over UTC components; the session timezone is
--      never consulted.
--   3. Rollover: `private.advance_subscription_period` recomputes
--      the allowance period containing a given instant from the
--      anchor and stores it (TIMESTAMPTZ bounds, plus the DATE pair
--      synced to the UTC dates the period touches, so legacy
--      readers stay consistent). It is called on the reservation
--      path, so correctness never depends on a cron; the read path
--      additionally computes the window from the anchor directly,
--      so a stale stored row can never move a meter reading.
--      Advancement is IDEMPOTENT (advancing to the period already
--      stored changes nothing and returns false) and safe under
--      concurrency: the function takes the subscription row FOR
--      UPDATE, and its reservation-path caller already holds the
--      per-organization advisory lock, so concurrent renewal and
--      consumption serialize on the same row rather than racing
--      two different period snapshots.
--   4. The meter is re-pointed: the `ai_drafts` branch reads the
--      tracking row minted FOR the subscription period (the bridge
--      rule from the app layer, made durable: the row whose DATE
--      bounds equal the subscription period's UTC date span), and
--      the `ai_cost_micros` branch takes its window from the same
--      effective period instead of casting the DATE pair through
--      the session timezone. CURRENT_DATE leaves the entitlement
--      read path; where "today" is still needed (subscription-less
--      organizations, the operational draft quota), it is the UTC
--      date of clock_timestamp(), never the session's CURRENT_DATE.
--   5. The draft quota lifecycle mints periods for the subscription
--      period instead of calendar months when the organization has
--      a period-bearing subscription, and falls back to the UTC
--      calendar month when it does not (pilot organizations without
--      subscriptions keep the behaviour they had).
--   6. Migration 041's reservation period capture carries onto the
--      new bounds: reservations snapshot period_start_at /
--      period_end_at alongside the DATE snapshot, and the held-unit
--      period filter (Agent 8 finding F3) compares the timestamptz
--      bounds. Reserve / consume / reconcile semantics are
--      unchanged; the F2 TTL rule and the ambiguous-outcome rule
--      are untouched. For a subscription with no anchor (legacy
--      DATE pair only), the timestamptz snapshot is derived from
--      the DATE pair at UTC midnight, exactly as the backfill below
--      derives it, so the F3 filter keeps working for those rows.
--
-- HISTORICAL RECORDS: NO SILENT ATTRIBUTION
--
-- Rows written before this migration are not retro-fitted with
-- attributions they never had. Existing reservations keep
-- period_start_at NULL, which is the explicit legacy/unknown
-- classification: migration 041's conservative rule already treats
-- a NULL captured period as counting in every period, and the
-- timestamptz filter keeps that rule, so legacy holds are never
-- silently assigned to a period they were not captured in. The one
-- backfill below touches only the subscription's own CURRENT
-- window, whose DATE pair was itself the recorded period — a
-- restatement of a recorded fact, not an attribution of usage.
-- The same rule governs price-book versions (migration 042's
-- column): usage that cannot be reliably attributed to a
-- price-book version is legacy/unknown, never back-attributed.
--
-- THE DATE-BUCKET LIMIT, STATED PLAINLY
--
-- `draft_usage_tracking` buckets counts by DATE-bounded quota rows;
-- it cannot split a row at a mid-day boundary. The meter therefore
-- counts the row minted for the subscription period's full UTC
-- date span (a mid-day anchor's row covers every date the period
-- touches). That is the same alignment rule the app layer's
-- `assessBaseMeterAlignment` checks, now enforced by construction:
-- the lifecycle mints exactly that row. Counts recorded under a
-- pre-043 calendar row belong to that calendar window and are not
-- re-bucketed into a subscription period retroactively.
--
-- ENFORCEMENT STAYS OFF: nothing here flips any mode, seeds any
-- plan or price, or changes what resolve_entitlement grants.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. The subscription gains its contract
-- ---------------------------------------------------------------------------

ALTER TABLE public.organization_subscriptions
  ADD COLUMN IF NOT EXISTS payment_cycle TEXT
    CHECK (payment_cycle IN ('monthly', 'annual')),
  ADD COLUMN IF NOT EXISTS allowance_cycle TEXT
    CHECK (allowance_cycle IN ('monthly', 'annual')),
  ADD COLUMN IF NOT EXISTS billing_anchor_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS current_period_start_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS current_period_end_at TIMESTAMPTZ;

ALTER TABLE public.organization_subscriptions
  ADD CONSTRAINT organization_subscriptions_anchor_pairing
    CHECK ((billing_anchor_at IS NULL)
           = (payment_cycle IS NULL AND allowance_cycle IS NULL)),
  ADD CONSTRAINT organization_subscriptions_period_at_pairing
    CHECK ((current_period_start_at IS NULL)
           = (current_period_end_at IS NULL)),
  ADD CONSTRAINT organization_subscriptions_period_at_order
    CHECK (current_period_end_at IS NULL
           OR current_period_end_at > current_period_start_at),
  ADD CONSTRAINT organization_subscriptions_period_at_needs_allowance
    CHECK (current_period_start_at IS NULL
           OR (billing_anchor_at IS NOT NULL
               AND allowance_cycle IS NOT NULL));

COMMENT ON COLUMN public.organization_subscriptions.payment_cycle IS
  'How often the customer is BILLED, ''monthly'' or ''annual''. Contract '
  'data only: no consumption, rollover or metering logic reads it.';
COMMENT ON COLUMN public.organization_subscriptions.allowance_cycle IS
  'How often consumption allowances RESET, ''monthly'' or ''annual''. '
  'Independent of payment_cycle: an annually billed customer may hold '
  'monthly allowances. This is the cycle every period computation in '
  'migration 20261129000043 uses, and the app layer''s '
  'SubscriptionPeriodContext.cycle.';
COMMENT ON COLUMN public.organization_subscriptions.billing_anchor_at IS
  'The instant the subscription began; period 0 starts here and every '
  'boundary is computed from it (migration 20261129000043).';
COMMENT ON COLUMN public.organization_subscriptions.current_period_start_at IS
  'Start (inclusive) of the current ALLOWANCE period as a UTC instant. '
  'Advanced by private.advance_subscription_period under the allowance '
  'cycle; the DATE pair remains as its UTC date span for legacy readers.';

-- Backfill: a subscription that already carries a DATE period gets the
-- faithful reading of it — monthly payment AND monthly allowance
-- cycles (the calendar pair was both the billing and the allowance
-- window under the old system), anchored at the period start's UTC
-- midnight, with the timestamptz bounds equal to the DATE pair read
-- as UTC midnights. Nothing is re-bucketed and no window moves;
-- rollover from the anchor reproduces the same monthly rhythm the
-- calendar pair implied.
UPDATE public.organization_subscriptions
   SET payment_cycle = 'monthly',
       allowance_cycle = 'monthly',
       billing_anchor_at =
         (current_period_start::timestamp AT TIME ZONE 'UTC'),
       current_period_start_at =
         (current_period_start::timestamp AT TIME ZONE 'UTC'),
       current_period_end_at =
         (current_period_end::timestamp AT TIME ZONE 'UTC')
 WHERE current_period_start IS NOT NULL
   AND billing_anchor_at IS NULL;

-- ---------------------------------------------------------------------------
-- 2. Reservations snapshot the timestamptz bounds too
-- ---------------------------------------------------------------------------

ALTER TABLE public.entitlement_reservations
  ADD COLUMN IF NOT EXISTS period_start_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS period_end_at TIMESTAMPTZ;

ALTER TABLE public.entitlement_reservations
  ADD CONSTRAINT entitlement_reservations_period_at_pairing
    CHECK ((period_start_at IS NULL) = (period_end_at IS NULL)),
  ADD CONSTRAINT entitlement_reservations_period_at_order
    CHECK (period_end_at IS NULL OR period_end_at > period_start_at);

COMMENT ON COLUMN public.entitlement_reservations.period_start_at IS
  'The billing period this reservation accounts to, as UTC instants '
  '(migration 20261129000043). Captured at reserve time alongside the '
  'DATE snapshot from migration 20261129000041, with the same semantics.';

-- ---------------------------------------------------------------------------
-- 3. Boundary arithmetic — the database mirror of billing-periods.ts
-- ---------------------------------------------------------------------------

CREATE TYPE private.billing_period AS (
  period_index INTEGER,
  period_start TIMESTAMPTZ,
  period_end   TIMESTAMPTZ
);

-- The instant at which period `p_index` begins: advance the anchor's
-- year/month by the cycle, clamp the anchor day to the target month's
-- length, keep the anchor's UTC time of day. Computed from the anchor
-- every time, never from the previous boundary.
CREATE OR REPLACE FUNCTION private.billing_period_boundary(
  p_anchor TIMESTAMPTZ,
  p_cycle TEXT,
  p_index INTEGER
)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog
AS $$
DECLARE
  v_months_per INTEGER;
  v_anchor_ts TIMESTAMP;
  v_total INTEGER;
  v_year INTEGER;
  v_month INTEGER;
  v_days_in INTEGER;
  v_day INTEGER;
BEGIN
  IF p_anchor IS NULL OR p_cycle IS NULL OR p_index IS NULL OR p_index < 0 THEN
    RAISE EXCEPTION 'INVALID_BILLING_PERIOD_REQUEST'
      USING ERRCODE = 'P3F07';
  END IF;
  v_months_per := CASE p_cycle WHEN 'monthly' THEN 1 WHEN 'annual' THEN 12 END;
  IF v_months_per IS NULL THEN
    RAISE EXCEPTION 'INVALID_BILLING_CYCLE: %', p_cycle
      USING ERRCODE = 'P3F07';
  END IF;

  v_anchor_ts := p_anchor AT TIME ZONE 'UTC';
  v_total := (EXTRACT(YEAR FROM v_anchor_ts)::int * 12
              + EXTRACT(MONTH FROM v_anchor_ts)::int - 1)
             + v_months_per * p_index;
  v_year := v_total / 12;
  v_month := v_total - v_year * 12 + 1;
  v_days_in := EXTRACT(DAY FROM
    (make_date(v_year, v_month, 1) + INTERVAL '1 month - 1 day'))::int;
  v_day := least(EXTRACT(DAY FROM v_anchor_ts)::int, v_days_in);

  RETURN make_timestamptz(
    v_year, v_month, v_day,
    EXTRACT(HOUR FROM v_anchor_ts)::int,
    EXTRACT(MINUTE FROM v_anchor_ts)::int,
    EXTRACT(SECOND FROM v_anchor_ts)::double precision,
    'UTC');
END;
$$;

-- The period containing `p_at`. An instant exactly on a boundary
-- belongs to the period that STARTS there (half-open intervals).
-- Instants before the anchor raise, mirroring the app layer: a
-- subscription has no period before it starts, and silently returning
-- period 0 would attribute pre-subscription usage to it.
CREATE OR REPLACE FUNCTION private.billing_period_containing(
  p_anchor TIMESTAMPTZ,
  p_cycle TEXT,
  p_at TIMESTAMPTZ
)
RETURNS private.billing_period
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog
AS $$
DECLARE
  v_months_per INTEGER;
  v_anchor_ts TIMESTAMP;
  v_at_ts TIMESTAMP;
  v_distance INTEGER;
  v_index INTEGER;
  v_result private.billing_period;
BEGIN
  IF p_at IS NULL
     OR p_at < private.billing_period_boundary(p_anchor, p_cycle, 0) THEN
    RAISE EXCEPTION 'INSTANT_PRECEDES_BILLING_ANCHOR: % precedes %',
      p_at, p_anchor
      USING ERRCODE = 'P3F07';
  END IF;

  v_months_per := CASE p_cycle WHEN 'monthly' THEN 1 WHEN 'annual' THEN 12 END;
  v_anchor_ts := p_anchor AT TIME ZONE 'UTC';
  v_at_ts := p_at AT TIME ZONE 'UTC';
  v_distance := (EXTRACT(YEAR FROM v_at_ts)::int
                 - EXTRACT(YEAR FROM v_anchor_ts)::int) * 12
              + (EXTRACT(MONTH FROM v_at_ts)::int
                 - EXTRACT(MONTH FROM v_anchor_ts)::int);
  -- Estimate from the whole-month distance, then correct by at most a
  -- step or two (the estimate can only be off where the anchor day /
  -- time of day shifts the boundary within the target month).
  v_index := greatest(v_distance / v_months_per, 0);
  WHILE private.billing_period_boundary(p_anchor, p_cycle, v_index + 1) <= p_at LOOP
    v_index := v_index + 1;
  END LOOP;
  WHILE private.billing_period_boundary(p_anchor, p_cycle, v_index) > p_at LOOP
    v_index := v_index - 1;
  END LOOP;

  v_result.period_index := v_index;
  v_result.period_start :=
    private.billing_period_boundary(p_anchor, p_cycle, v_index);
  v_result.period_end :=
    private.billing_period_boundary(p_anchor, p_cycle, v_index + 1);
  RETURN v_result;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. The effective window, and rollover
-- ---------------------------------------------------------------------------

-- The window entitlement reads must use for an organization at an
-- instant: computed from the anchor when the subscription has one
-- (so a stale stored row can never move a reading), else the stored
-- timestamptz bounds, else the legacy DATE pair read as UTC
-- midnights. Always exactly one row; both columns NULL when the
-- organization has no period-bearing subscription.
CREATE OR REPLACE FUNCTION private.subscription_period_window(
  p_organization_id UUID,
  p_at TIMESTAMPTZ
)
RETURNS TABLE (period_start TIMESTAMPTZ, period_end TIMESTAMPTZ)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_sub public.organization_subscriptions%ROWTYPE;
  v_p private.billing_period;
BEGIN
  SELECT * INTO v_sub
  FROM public.organization_subscriptions s
  WHERE s.organization_id = p_organization_id
    AND s.status IN ('active', 'past_due');

  IF NOT FOUND THEN
    RETURN QUERY SELECT NULL::timestamptz, NULL::timestamptz;
    RETURN;
  END IF;

  IF v_sub.billing_anchor_at IS NOT NULL AND v_sub.allowance_cycle IS NOT NULL
     AND p_at >= v_sub.billing_anchor_at THEN
    v_p := private.billing_period_containing(
      v_sub.billing_anchor_at, v_sub.allowance_cycle, p_at);
    RETURN QUERY SELECT v_p.period_start, v_p.period_end;
    RETURN;
  END IF;

  IF v_sub.current_period_start_at IS NOT NULL THEN
    RETURN QUERY
      SELECT v_sub.current_period_start_at, v_sub.current_period_end_at;
    RETURN;
  END IF;

  IF v_sub.current_period_start IS NOT NULL THEN
    RETURN QUERY
      SELECT (v_sub.current_period_start::timestamp AT TIME ZONE 'UTC'),
             (v_sub.current_period_end::timestamp AT TIME ZONE 'UTC');
    RETURN;
  END IF;

  RETURN QUERY SELECT NULL::timestamptz, NULL::timestamptz;
END;
$$;

-- Advance the stored period to the one containing `p_at`, computed
-- from the anchor. Returns true when the stored row moved. The DATE
-- pair is synced to the UTC dates the new period touches, which is
-- the span the draft quota lifecycle mints and the meter matches on.
-- Called by the reservation path (and callable by an operator); no
-- cron is required for correctness.
CREATE OR REPLACE FUNCTION private.advance_subscription_period(
  p_subscription_id UUID,
  p_at TIMESTAMPTZ DEFAULT pg_catalog.clock_timestamp()
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_sub public.organization_subscriptions%ROWTYPE;
  v_p private.billing_period;
BEGIN
  SELECT * INTO v_sub
  FROM public.organization_subscriptions
  WHERE id = p_subscription_id
  FOR UPDATE;

  IF NOT FOUND OR v_sub.billing_anchor_at IS NULL
     OR v_sub.allowance_cycle IS NULL THEN
    RETURN false;
  END IF;

  v_p := private.billing_period_containing(
    v_sub.billing_anchor_at, v_sub.allowance_cycle, p_at);

  IF v_sub.current_period_start_at IS NOT DISTINCT FROM v_p.period_start
     AND v_sub.current_period_end_at IS NOT DISTINCT FROM v_p.period_end THEN
    RETURN false;
  END IF;

  UPDATE public.organization_subscriptions
     SET current_period_start_at = v_p.period_start,
         current_period_end_at = v_p.period_end,
         current_period_start =
           (v_p.period_start AT TIME ZONE 'UTC')::date,
         current_period_end =
           ((v_p.period_end - INTERVAL '1 microsecond')
              AT TIME ZONE 'UTC')::date + 1
   WHERE id = p_subscription_id;
  RETURN true;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Held units, filtered on the timestamptz period (F3 carried over)
-- ---------------------------------------------------------------------------

-- The timestamptz twin of migration 041's private.held_entitlement_units:
-- same conservative NULL rules (an unfiltered call counts everything;
-- a hold with no captured period always counts), comparing the
-- captured period_start_at instead of the DATE snapshot.
CREATE OR REPLACE FUNCTION private.held_entitlement_units_at(
  p_organization_id UUID,
  p_metric TEXT,
  p_period_start_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS INTEGER
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_held INTEGER;
BEGIN
  SELECT COALESCE(pg_catalog.sum(units), 0)::int INTO v_held
    FROM public.entitlement_reservations
   WHERE organization_id = p_organization_id
     AND metric = p_metric
     AND (state = 'reconciliation_pending'
          OR (state = 'reserved' AND expires_at > pg_catalog.now()))
     AND (p_period_start_at IS NULL
          OR period_start_at IS NULL
          OR period_start_at = p_period_start_at);
  RETURN COALESCE(v_held, 0);
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. The meter reads the subscription period
-- ---------------------------------------------------------------------------

-- Full replacement of the 20260903000006 definition. The 'seats' and
-- 'whatsapp_numbers' branches are unchanged. 'ai_drafts' and
-- 'ai_cost_micros' now take their window from
-- private.subscription_period_window; CURRENT_DATE (and the
-- session-timezone cast of the DATE pair) leave the read path.
CREATE OR REPLACE FUNCTION private.current_entitlement_usage(
  p_organization_id UUID,
  p_metric TEXT
)
RETURNS INTEGER
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_used INTEGER;
  v_win_start TIMESTAMPTZ;
  v_win_end TIMESTAMPTZ;
  v_start_date DATE;
  v_end_date DATE;
  v_today DATE;
BEGIN
  CASE p_metric
    WHEN 'seats' THEN
      SELECT count(*)::int INTO v_used
      FROM public.organization_members
      WHERE organization_id = p_organization_id;

    WHEN 'whatsapp_numbers' THEN
      SELECT count(*)::int INTO v_used
      FROM public.whatsapp_connections
      WHERE organization_id = p_organization_id
        AND status = 'active';

    WHEN 'ai_drafts' THEN
      -- The meter reads the SUBSCRIPTION's current period. The counts
      -- live in DATE-bucketed tracking rows, so the row that counts
      -- is the one minted for the period: its bounds equal the
      -- period's UTC date span (every date the period touches). A
      -- calendar row from before the subscription is a different
      -- window's counter and is not read as this period's usage.
      SELECT w.period_start, w.period_end INTO v_win_start, v_win_end
      FROM private.subscription_period_window(
        p_organization_id, pg_catalog.clock_timestamp()) w;

      IF v_win_start IS NOT NULL THEN
        v_start_date := (v_win_start AT TIME ZONE 'UTC')::date;
        v_end_date := ((v_win_end - INTERVAL '1 microsecond')
                         AT TIME ZONE 'UTC')::date + 1;
        SELECT COALESCE(sum(t.draft_count + t.reserved_count), 0)::int
          INTO v_used
        FROM public.draft_usage_tracking t
        WHERE t.organization_id = p_organization_id
          AND t.period_start = v_start_date
          AND t.period_end = v_end_date;
      ELSE
        -- No period-bearing subscription: the operational quota's
        -- current row, by the UTC date — never CURRENT_DATE, whose
        -- value depends on the session timezone.
        v_today := (pg_catalog.clock_timestamp() AT TIME ZONE 'UTC')::date;
        SELECT COALESCE(sum(t.draft_count + t.reserved_count), 0)::int
          INTO v_used
        FROM public.draft_usage_tracking t
        WHERE t.organization_id = p_organization_id
          AND v_today >= t.period_start
          AND v_today <  t.period_end;
      END IF;

    WHEN 'ai_cost_micros' THEN
      -- The window is the SUBSCRIPTION's period (see the history in
      -- 20260903000006: the draft quota's window would meter spend
      -- against a window the customer is not billed on). The window
      -- now comes from private.subscription_period_window — anchor-
      -- computed timestamptz bounds — instead of the DATE pair cast
      -- through the session timezone.
      --
      -- An organization with no period gets 0, not "everything ever".
      -- Priced spend inside the window that still has no accounting
      -- expression raises P3G05 rather than being skipped, and a
      -- stale FX rate still does not raise (the 2026-09-03 decision;
      -- private.fx_rate_status exposes the age).
      SELECT w.period_start, w.period_end INTO v_win_start, v_win_end
      FROM private.subscription_period_window(
        p_organization_id, pg_catalog.clock_timestamp()) w;

      IF v_win_start IS NOT NULL THEN
        IF EXISTS (
          SELECT 1
          FROM public.provider_usage_events e
          WHERE e.organization_id = p_organization_id
            AND e.occurred_at >= v_win_start
            AND e.occurred_at <  v_win_end
            AND e.cost_micros IS NOT NULL
            AND e.accounting_cost_micros IS NULL
        ) THEN
          RAISE EXCEPTION
            'UNCONVERTIBLE_SPEND_IN_PERIOD: priced spend exists that cannot be '
            'expressed in % -- no FX rate for its currency on or before its date',
            private.accounting_currency()
            USING ERRCODE = 'P3G05';
        END IF;

        SELECT COALESCE(sum(e.accounting_cost_micros), 0)::int INTO v_used
        FROM public.provider_usage_events e
        WHERE e.organization_id = p_organization_id
          AND e.occurred_at >= v_win_start
          AND e.occurred_at <  v_win_end;
      ELSE
        v_used := 0;
      END IF;

    ELSE
      RAISE EXCEPTION 'UNCOUNTABLE_ENTITLEMENT_METRIC: %', p_metric
        USING ERRCODE = 'P3F02';
  END CASE;

  RETURN COALESCE(v_used, 0);
END;
$$;

COMMENT ON FUNCTION private.current_entitlement_usage(UUID, TEXT) IS
  'Current value for a metric. Meter metrics read the subscription''s '
  'billing period (migration 20261129000043). Raises P3F02 for a metric '
  'with no branch, rather than returning 0 — a metric that always reads '
  'zero is an allowance that can never be exceeded, which is worse than '
  'an error.';

-- ---------------------------------------------------------------------------
-- 7. The draft quota lifecycle mints subscription periods
-- ---------------------------------------------------------------------------

-- The enable guard: same precondition, read by the UTC date instead
-- of CURRENT_DATE (session timezone).
CREATE OR REPLACE FUNCTION private.assert_draft_quota_period_exists()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_today DATE := (pg_catalog.clock_timestamp() AT TIME ZONE 'UTC')::date;
BEGIN
  -- Not the key this guard is about.
  IF NEW.key <> 'ai_draft_generation' THEN
    RETURN NEW;
  END IF;

  -- The global row: the owner's supervised switch, no org to check.
  IF NEW.organization_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- Only enabling is guarded.
  IF NOT NEW.is_enabled THEN
    RETURN NEW;
  END IF;

  -- Already enabled: this update is not the transition we guard.
  IF TG_OP = 'UPDATE' AND OLD.is_enabled THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.draft_quota_limits
    WHERE organization_id = NEW.organization_id
      AND v_today >= period_start
      AND v_today <  period_end
  ) THEN
    RAISE EXCEPTION 'DRAFT_QUOTA_PERIOD_REQUIRED'
      USING ERRCODE = 'P3B17',
            DETAIL  = format(
              'Organization %s has no draft_quota_limits row covering %s.',
              NEW.organization_id, v_today
            ),
            HINT    = 'Call public.enable_draft_generation_for_org(org_id, hard_ceiling), '
                      'which creates the quota period and enables the flag in one transaction. '
                      'Enabling the flag alone would make reserve_draft_usage deny every job '
                      'with NO_ACTIVE_QUOTA_PERIOD.';
  END IF;

  RETURN NEW;
END;
$$;

-- Idempotent period creation, re-pointed: when the organization has a
-- period-bearing subscription, the quota period IS the subscription
-- period (its full UTC date span — every date the period touches, so
-- the DATE-bucketed row covers the whole window). Without one, the
-- UTC calendar month, as before but read in UTC. A covering row is
-- still returned untouched and never silently re-ceilinged, and the
-- exclusion constraint still makes overlapping periods a hard error.
CREATE OR REPLACE FUNCTION public.ensure_draft_quota_period(
  p_organization_id UUID,
  p_hard_ceiling    INTEGER,
  OUT quota_limit_id UUID,
  OUT period_start   DATE,
  OUT period_end     DATE,
  OUT hard_ceiling   INTEGER,
  OUT created        BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_start DATE;
  v_end   DATE;
  v_today DATE := (pg_catalog.clock_timestamp() AT TIME ZONE 'UTC')::date;
  v_win_start TIMESTAMPTZ;
  v_win_end   TIMESTAMPTZ;
BEGIN
  IF p_organization_id IS NULL THEN
    RAISE EXCEPTION 'ORGANIZATION_REQUIRED' USING ERRCODE = 'P3B17';
  END IF;

  IF p_hard_ceiling IS NULL OR p_hard_ceiling < 0 THEN
    RAISE EXCEPTION 'INVALID_HARD_CEILING'
      USING ERRCODE = 'P3B17',
            DETAIL  = 'hard_ceiling must be a non-negative integer.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.organizations WHERE id = p_organization_id) THEN
    RAISE EXCEPTION 'ORGANIZATION_NOT_FOUND' USING ERRCODE = 'P3B17';
  END IF;

  -- Lock any covering row so two concurrent callers cannot both decide to
  -- insert. Without FOR UPDATE this is a race the exclusion constraint would
  -- catch as an error rather than as idempotence.
  SELECT l.id, l.period_start, l.period_end, l.hard_ceiling
    INTO quota_limit_id, period_start, period_end, hard_ceiling
  FROM public.draft_quota_limits AS l
  WHERE l.organization_id = p_organization_id
    AND v_today >= l.period_start
    AND v_today <  l.period_end
  ORDER BY l.period_start DESC
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    created := false;
    RETURN;
  END IF;

  SELECT w.period_start, w.period_end INTO v_win_start, v_win_end
  FROM private.subscription_period_window(
    p_organization_id, pg_catalog.clock_timestamp()) w;

  IF v_win_start IS NOT NULL THEN
    -- The subscription period's UTC date span.
    v_start := (v_win_start AT TIME ZONE 'UTC')::date;
    v_end   := ((v_win_end - INTERVAL '1 microsecond')
                  AT TIME ZONE 'UTC')::date + 1;
  ELSE
    v_start := date_trunc('month', v_today)::DATE;
    v_end   := (date_trunc('month', v_today) + INTERVAL '1 month')::DATE;
  END IF;

  INSERT INTO public.draft_quota_limits (organization_id, period_start, period_end, hard_ceiling)
  VALUES (p_organization_id, v_start, v_end, p_hard_ceiling)
  RETURNING id, draft_quota_limits.period_start, draft_quota_limits.period_end, draft_quota_limits.hard_ceiling
    INTO quota_limit_id, period_start, period_end, hard_ceiling;

  created := true;
  RETURN;
END;
$$;

-- private.reserve_draft_usage, recreated verbatim from
-- 20260805000015 with ONE change: step 3 resolves the covering quota
-- period by the UTC date of clock_timestamp() instead of
-- CURRENT_DATE. With lifecycle rows minted for the subscription
-- period's full UTC date span, the covering row is the subscription
-- period's row for the whole window; the session timezone can no
-- longer move the boundary. Everything else — statuses, reasons,
-- locking, the ceiling check — is byte-identical in behaviour.


-- -----------------------------------------------------------------------------
-- private.reserve_draft_usage: Reserve a quota slot for a draft generation job
-- Derives organization_id from the locked job row.
-- Returns: TABLE(status TEXT, reason TEXT)
--   status: 'NEWLY_RESERVED', 'ALREADY_RESERVED', 'ALREADY_CONSUMED',
--           'RESERVATION_RELEASED', 'DENIED'
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.reserve_draft_usage(
  p_draft_generation_job_id UUID,
  OUT status TEXT,
  OUT reason TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_job RECORD;
  v_reservation RECORD;
  v_quota_limit RECORD;
  v_usage RECORD;
  v_inserted_id UUID;
  v_org_id UUID;
BEGIN
  -- Step 1: Lock the job and derive organization_id from it
  SELECT * INTO v_job
  FROM public.draft_generation_jobs
  WHERE id = p_draft_generation_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    status := 'DENIED';
    reason := 'DRAFT_JOB_NOT_FOUND';
    RETURN;
  END IF;

  v_org_id := v_job.organization_id;

  -- Step 2: Check for existing reservation (before resolving quota period)
  SELECT * INTO v_reservation
  FROM public.draft_usage_reservations
  WHERE draft_generation_job_id = p_draft_generation_job_id
  FOR UPDATE;

  IF FOUND THEN
    -- Return existing reservation state regardless of quota period status
    IF v_reservation.status = 'reserved' THEN
      status := 'ALREADY_RESERVED';
      reason := NULL;
    ELSIF v_reservation.status = 'consumed' THEN
      status := 'ALREADY_CONSUMED';
      reason := NULL;
    ELSIF v_reservation.status = 'released' THEN
      status := 'RESERVATION_RELEASED';
      reason := NULL;
    END IF;
    RETURN;
  END IF;

  -- Step 3: No existing reservation. Resolve active quota period.
  SELECT id, hard_ceiling, period_start, period_end INTO v_quota_limit
  FROM public.draft_quota_limits
  WHERE organization_id = v_org_id
    AND (pg_catalog.clock_timestamp() AT TIME ZONE 'UTC')::date >= period_start
    AND (pg_catalog.clock_timestamp() AT TIME ZONE 'UTC')::date < period_end
  ORDER BY period_start DESC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    status := 'DENIED';
    reason := 'NO_ACTIVE_QUOTA_PERIOD';
    RETURN;
  END IF;

  -- Step 4: Create or lock usage tracking row
  INSERT INTO public.draft_usage_tracking (
    organization_id, quota_limit_id, period_start, period_end,
    draft_count, reserved_count
  )
  VALUES (
    v_org_id, v_quota_limit.id, v_quota_limit.period_start,
    v_quota_limit.period_end, 0, 0
  )
  ON CONFLICT (organization_id, quota_limit_id) DO NOTHING;

  SELECT * INTO v_usage
  FROM public.draft_usage_tracking
  WHERE organization_id = v_org_id
    AND quota_limit_id = v_quota_limit.id
  FOR UPDATE;

  -- Step 5: Check hard ceiling
  IF v_usage.draft_count + v_usage.reserved_count >= v_quota_limit.hard_ceiling THEN
    status := 'DENIED';
    reason := 'ENTITLEMENT_EXCEEDED';
    RETURN;
  END IF;

  -- Step 6: Insert reservation with ON CONFLICT DO NOTHING
  INSERT INTO public.draft_usage_reservations (
    organization_id, draft_generation_job_id, quota_limit_id, status
  )
  VALUES (
    v_org_id, p_draft_generation_job_id, v_quota_limit.id, 'reserved'
  )
  ON CONFLICT (draft_generation_job_id) DO NOTHING
  RETURNING id INTO v_inserted_id;

  IF v_inserted_id IS NOT NULL THEN
    -- Step 7: Increment reserved_count
    UPDATE public.draft_usage_tracking
    SET reserved_count = reserved_count + 1
    WHERE organization_id = v_org_id
      AND quota_limit_id = v_quota_limit.id;

    status := 'NEWLY_RESERVED';
    reason := NULL;
  ELSE
    -- Step 8: Another transaction won the race. Reload and return its state.
    SELECT * INTO v_reservation
    FROM public.draft_usage_reservations
    WHERE draft_generation_job_id = p_draft_generation_job_id
    FOR UPDATE;

    IF v_reservation.status = 'reserved' THEN
      status := 'ALREADY_RESERVED';
    ELSIF v_reservation.status = 'consumed' THEN
      status := 'ALREADY_CONSUMED';
    ELSIF v_reservation.status = 'released' THEN
      status := 'RESERVATION_RELEASED';
    END IF;
    reason := NULL;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.reserve_draft_usage(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.reserve_draft_usage(UUID)
  TO service_role;


-- ---------------------------------------------------------------------------
-- 8. reserve_entitlement: 041's capture carried onto the new bounds
-- ---------------------------------------------------------------------------

-- Migration 041's function, with three changes and no others:
--   * the resolving subscription's stored period is advanced from its
--     anchor first (inside the same advisory lock), so the snapshot
--     below is the period actually in force;
--   * the snapshot reads the timestamptz bounds as well as the DATE
--     pair, deriving the timestamptz pair from the DATE pair at UTC
--     midnight when the subscription has no anchor-derived bounds
--     (the backfill's reading), and the new row stores both;
--   * the held-unit count uses private.held_entitlement_units_at
--     against the captured period_start_at.
-- The state machine, the F2 TTL rule, the ambiguous-outcome rule,
-- idempotent replay and revive, the payload shape and every errcode
-- are exactly 041's.
CREATE OR REPLACE FUNCTION public.reserve_entitlement(
  p_organization_id UUID,
  p_metric TEXT,
  p_units INTEGER,
  p_idempotency_key TEXT,
  p_ttl_seconds INTEGER DEFAULT 900
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_res private.entitlement_resolution;
  v_existing public.entitlement_reservations%ROWTYPE;
  v_row public.entitlement_reservations%ROWTYPE;
  v_base_used INTEGER;
  v_used INTEGER;
  v_period_start DATE;
  v_period_end DATE;
  v_period_start_at TIMESTAMPTZ;
  v_period_end_at TIMESTAMPTZ;
  v_subscription_id UUID;
  v_ttl INTEGER := least(greatest(COALESCE(p_ttl_seconds, 900), 30), 86400);
BEGIN
  IF p_units IS NULL OR p_units <= 0 THEN
    RAISE EXCEPTION 'INVALID_RESERVATION_UNITS: %', p_units
      USING ERRCODE = 'P3F03';
  END IF;
  IF p_idempotency_key IS NULL OR pg_catalog.btrim(p_idempotency_key) = '' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED' USING ERRCODE = 'P3F05';
  END IF;

  PERFORM private.assert_entitlement_caller(p_organization_id);

  -- Serialize per organization (the media-quota pattern). Everything
  -- below — rollover, expiry, replay check, resolve, count, insert —
  -- happens under this lock, so a concurrent caller sees this caller's
  -- committed hold, never a stale count.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('entitlement_reservation:' || p_organization_id::text));

  -- Rollover on the reservation path: advance the resolving
  -- subscription's stored period from its anchor before anything
  -- reads it, so correctness never depends on a cron existing.
  SELECT s.id INTO v_subscription_id
    FROM public.organization_subscriptions s
   WHERE s.organization_id = p_organization_id
     AND s.status IN ('active', 'past_due');
  IF v_subscription_id IS NOT NULL THEN
    PERFORM private.advance_subscription_period(v_subscription_id);
  END IF;

  PERFORM private.expire_entitlement_reservations(p_organization_id, p_metric);

  -- Resolve first: an unknown metric raises P3F01 here (the
  -- database's own error), and a not-granted organization is denied
  -- before any replay logic can resurrect a stale key.
  v_res := private.resolve_entitlement(p_organization_id, p_metric);

  -- The resolving subscription's period, captured up front: meter
  -- holds are counted per period (F3) and the new row snapshots the
  -- same period below — now in both representations.
  SELECT s.current_period_start, s.current_period_end,
         s.current_period_start_at, s.current_period_end_at
    INTO v_period_start, v_period_end, v_period_start_at, v_period_end_at
    FROM public.organization_subscriptions s
   WHERE s.organization_id = p_organization_id
     AND s.status IN ('active', 'past_due')
     AND EXISTS (SELECT 1 FROM public.entitlement_metrics m
                  WHERE m.key = p_metric AND m.kind = 'meter');

  -- A legacy subscription (DATE pair, no anchor-derived bounds) still
  -- gets a timestamptz snapshot: the DATE pair at UTC midnight, the
  -- backfill's reading, so the F3 period filter keeps its meaning.
  IF v_period_start_at IS NULL AND v_period_start IS NOT NULL THEN
    v_period_start_at := (v_period_start::timestamp AT TIME ZONE 'UTC');
    v_period_end_at := (v_period_end::timestamp AT TIME ZONE 'UTC');
  END IF;

  v_base_used := private.current_entitlement_usage(p_organization_id, p_metric);
  v_used := v_base_used + private.held_entitlement_units_at(
    p_organization_id, p_metric, v_period_start_at);

  IF NOT v_res.granted THEN
    RETURN pg_catalog.jsonb_build_object(
      'reserved', false, 'reservation_id', NULL, 'replayed', false,
      'granted', false, 'allowance', 0, 'used', v_used,
      'source', 'none', 'denial_reason', 'not_granted');
  END IF;

  -- Idempotency: the same key is the same logical action.
  SELECT * INTO v_existing
    FROM public.entitlement_reservations
   WHERE organization_id = p_organization_id
     AND metric = p_metric
     AND idempotency_key = p_idempotency_key;

  IF FOUND THEN
    IF v_existing.state IN ('reserved', 'reconciliation_pending', 'consumed') THEN
      -- Already holding (or already converted): replay the outcome,
      -- consume nothing twice.
      RETURN pg_catalog.jsonb_build_object(
        'reserved', true, 'reservation_id', v_existing.id, 'replayed', true,
        'granted', true, 'allowance', v_res.allowance, 'used', v_used,
        'source', v_res.source, 'denial_reason', NULL);
    END IF;
    -- released / expired: the action was abandoned or lapsed. A retry
    -- with the same key is a new attempt of the same logical action;
    -- revive the row (never a second row, so the accounting effect
    -- stays exactly once) after re-checking the allowance. The revive
    -- keeps the row's ORIGINAL period capture, as in 041: it is the
    -- same logical action, and its accounting period does not move.
    IF v_res.allowance IS NOT NULL AND v_used + p_units > v_res.allowance THEN
      RETURN pg_catalog.jsonb_build_object(
        'reserved', false, 'reservation_id', v_existing.id, 'replayed', true,
        'granted', true, 'allowance', v_res.allowance, 'used', v_used,
        'source', v_res.source, 'denial_reason', 'exceeded');
    END IF;
    UPDATE public.entitlement_reservations
       SET state = 'reserved', units = p_units,
           expires_at = pg_catalog.now() + pg_catalog.make_interval(secs => v_ttl),
           released_at = NULL, consumed_at = NULL,
           resolution_source = v_res.source,
           allowance_snapshot = v_res.allowance,
           actor_user_id = auth.uid()
     WHERE id = v_existing.id
     RETURNING * INTO v_row;
    RETURN pg_catalog.jsonb_build_object(
      'reserved', true, 'reservation_id', v_row.id, 'replayed', true,
      'granted', true, 'allowance', v_res.allowance, 'used', v_used + p_units,
      'source', v_res.source, 'denial_reason', NULL);
  END IF;

  -- The boundary: used + held + units == allowance passes; +1 fails.
  IF v_res.allowance IS NOT NULL AND v_used + p_units > v_res.allowance THEN
    RETURN pg_catalog.jsonb_build_object(
      'reserved', false, 'reservation_id', NULL, 'replayed', false,
      'granted', true, 'allowance', v_res.allowance, 'used', v_used,
      'source', v_res.source, 'denial_reason', 'exceeded');
  END IF;

  INSERT INTO public.entitlement_reservations (
    organization_id, metric, units, idempotency_key, state,
    actor_user_id, resolution_source, allowance_snapshot,
    period_start, period_end, period_start_at, period_end_at, expires_at)
  VALUES (
    p_organization_id, p_metric, p_units, p_idempotency_key, 'reserved',
    auth.uid(), v_res.source, v_res.allowance,
    v_period_start, v_period_end, v_period_start_at, v_period_end_at,
    pg_catalog.now() + pg_catalog.make_interval(secs => v_ttl))
  RETURNING * INTO v_row;

  RETURN pg_catalog.jsonb_build_object(
    'reserved', true, 'reservation_id', v_row.id, 'replayed', false,
    'granted', true, 'allowance', v_res.allowance, 'used', v_used + p_units,
    'source', v_res.source, 'denial_reason', NULL);
END;
$$;

COMMENT ON FUNCTION public.reserve_entitlement(UUID, TEXT, INTEGER, TEXT, INTEGER) IS
  'Atomically reserve units of a metric against an organization''s resolved '
  'allowance (advisory-lock serialized, idempotent per key). Returns the '
  'payload entitlement-reservations.ts validates. Denials insert nothing. '
  'Migration 20261129000043: advances the subscription period from its '
  'anchor and snapshots the timestamptz period bounds alongside 041''s '
  'DATE snapshot.';

-- ---------------------------------------------------------------------------
-- 9. Access
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION private.billing_period_boundary(TIMESTAMPTZ, TEXT, INTEGER)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.billing_period_containing(TIMESTAMPTZ, TEXT, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.subscription_period_window(UUID, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.advance_subscription_period(UUID, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.held_entitlement_units_at(UUID, TEXT, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;

-- ensure_draft_quota_period keeps the grants 20260826000001 gave it
-- (service_role only); CREATE OR REPLACE does not disturb them.
