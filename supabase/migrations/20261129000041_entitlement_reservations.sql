-- ===========================================================================
-- 20261129000041_entitlement_reservations.sql
--
-- Atomic entitlement enforcement: the database half
-- (ATOMIC-ENTITLEMENT-ENFORCEMENT-SPEC.md). The app half shipped in
-- Wave 4: apps/web/src/lib/billing/entitlement-reservations.ts calls
-- public.reserve_entitlement / public.release_entitlement_reservation
-- and validates the payload shape this migration returns.
--
-- WHY THE DATABASE OWNS THIS
--
-- private.check_entitlement is check-then-act: two concurrent callers
-- can both read the same `used` and both pass, overshooting the
-- allowance. Atomicity cannot be built in the calling process; it has
-- to live where the count lives. This migration follows the platform's
-- proven media-quota pattern (20260928000002): one transaction,
-- pg_advisory_xact_lock keyed on the organization, then resolve,
-- check, and record, serialized per organization.
--
-- STATE MACHINE (legal transitions enforced by a guard trigger)
--
--   reserved ──► consumed                (the action converted)
--   reserved ──► released                (the action did not convert)
--   reserved ──► expired                 (TTL passed; lazy or swept)
--   reserved ──► reconciliation_pending  (externally submitted billable
--                                         job, provider outcome AMBIGUOUS)
--   reconciliation_pending ──► consumed  (reconciliation: it did happen)
--   reconciliation_pending ──► released  (reconciliation: it did not)
--
-- consumed is terminal. released / expired can return to reserved
-- only through reserve_entitlement's revive arm (same idempotency
-- key, allowance re-checked under the lock).
--
-- THE AMBIGUOUS-OUTCOME RULE: a reservation flagged
-- reconciliation_pending is NEVER auto-released and NEVER expires.
-- Its units keep counting against the allowance until a human or a
-- reconciliation job establishes the provider outcome and calls
-- reconcile_entitlement_reservation. Releasing on ambiguity would
-- free allowance for a duplicate paid submission against a provider
-- charge that may already exist; expiring it would do the same thing
-- more slowly. The reservation holds for reconciliation first.
--
-- ACCOUNTING: `used` for enforcement = private.current_entitlement_usage
-- (the same counter the read path displays) PLUS the units of rows in
-- state 'reserved' (unexpired) or 'reconciliation_pending'. Consumed
-- rows do not add: consumption is what moves the base counter (the
-- member exists, the draft was generated), so counting both would
-- double-count exactly once per conversion.
--
-- PERIODS: for meter metrics the reservation captures the resolving
-- subscription's current period at reserve time. A reservation made
-- in period N that converts after the rollover accounts to period N,
-- the period whose allowance it was checked against; the period
-- boundary cannot move a charge into a window that never granted it.
--
-- AUDIT: every row snapshots the resolution it was decided under
-- (source + allowance). Overrides already require a recorded reason
-- (20260903000001 §5); the snapshot makes each reservation's decision
-- reconstructable after the catalogue or the override changes.
--
-- ENFORCEMENT STAYS OFF: nothing here flips any mode. The functions
-- exist so the app half's enforce mode has a correct database path
-- when rollout is separately approved.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. The reservation ledger
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.entitlement_reservations (
  id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),

  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,

  -- FK to the vocabulary: a typo'd metric is a write failure here, and
  -- reserve_entitlement additionally raises P3F01 through
  -- private.resolve_entitlement before any row exists.
  metric TEXT NOT NULL REFERENCES public.entitlement_metrics(key) ON DELETE RESTRICT,

  units INTEGER NOT NULL CHECK (units > 0),

  -- The caller-stable key for one logical action (for example an
  -- invitation token id). Unique per (organization, metric): the same
  -- key string in another tenant, or for another metric, is a
  -- different action and must not collide.
  idempotency_key TEXT NOT NULL CHECK (pg_catalog.char_length(idempotency_key) BETWEEN 1 AND 200),

  state TEXT NOT NULL DEFAULT 'reserved'
    CHECK (state IN ('reserved', 'consumed', 'released', 'expired',
                     'reconciliation_pending')),

  -- Who asked. NULL on the trusted server path (service_role callers
  -- have no auth.uid()); a user caller is recorded and was membership-
  -- checked inside the function.
  actor_user_id UUID,

  -- The decision snapshot (see header, AUDIT).
  resolution_source TEXT NOT NULL CHECK (resolution_source IN ('override', 'plan')),
  allowance_snapshot INTEGER CHECK (allowance_snapshot IS NULL OR allowance_snapshot >= 0),

  -- The billing period this reservation accounts to (meter metrics
  -- with a period-bearing subscription). Captured at reserve time.
  period_start DATE,
  period_end DATE,

  -- Reconciliation: the external reference and note for a flagged
  -- ambiguous outcome, and the provider-reported actual units when
  -- the outcome is established (which may differ from `units`).
  provider_ref TEXT,
  reconciliation_note TEXT,
  reported_units INTEGER CHECK (reported_units IS NULL OR reported_units >= 0),

  created_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT pg_catalog.now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,

  CONSTRAINT entitlement_reservations_idempotency
    UNIQUE (organization_id, metric, idempotency_key),
  CONSTRAINT entitlement_reservations_period_pairing
    CHECK ((period_start IS NULL) = (period_end IS NULL)),
  CONSTRAINT entitlement_reservations_period_order
    CHECK (period_end IS NULL OR period_end > period_start),
  CONSTRAINT entitlement_reservations_consumed_at_pairing
    CHECK ((state = 'consumed') = (consumed_at IS NOT NULL)),
  CONSTRAINT entitlement_reservations_released_at_pairing
    CHECK ((state = 'released') = (released_at IS NOT NULL)),
  CONSTRAINT entitlement_reservations_pending_needs_ref
    CHECK (state <> 'reconciliation_pending' OR provider_ref IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_entitlement_reservations_held
  ON public.entitlement_reservations (organization_id, metric)
  WHERE state IN ('reserved', 'reconciliation_pending');

COMMENT ON TABLE public.entitlement_reservations IS
  'Atomic entitlement holds. Written only by the definer functions in '
  'migration 20261129000041; see that file for the state machine and the '
  'ambiguous-outcome rule.';

CREATE TRIGGER trigger_entitlement_reservations_updated_at
  BEFORE UPDATE ON public.entitlement_reservations
  FOR EACH ROW EXECUTE FUNCTION public.handle_updated_at();

-- ---------------------------------------------------------------------------
-- 2. Legal transitions only
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION private.guard_entitlement_reservation_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.state = OLD.state THEN
    RETURN NEW;
  END IF;
  IF (OLD.state = 'reserved' AND NEW.state IN
        ('consumed', 'released', 'expired', 'reconciliation_pending'))
     OR (OLD.state = 'reconciliation_pending' AND NEW.state IN
        ('consumed', 'released'))
     OR (OLD.state IN ('released', 'expired') AND NEW.state = 'reserved') THEN
    -- The third arm is the idempotent-retry revive: reserve_entitlement
    -- re-checks the allowance under the lock before using it, and the
    -- table is writable only through these functions, so the arm
    -- cannot be reached by any other path.
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'ILLEGAL_RESERVATION_TRANSITION: % -> %', OLD.state, NEW.state
    USING ERRCODE = 'P3F06';
END;
$$;

CREATE TRIGGER trigger_entitlement_reservations_transition_guard
  BEFORE UPDATE OF state ON public.entitlement_reservations
  FOR EACH ROW EXECUTE FUNCTION private.guard_entitlement_reservation_transition();

-- ---------------------------------------------------------------------------
-- 3. Helpers (private)
-- ---------------------------------------------------------------------------

-- Lazy expiry: a 'reserved' row past its TTL flips to 'expired' inside
-- the caller's lock, so correctness never depends on a cron existing.
-- reconciliation_pending rows are deliberately NOT touched: they do
-- not expire (header, THE AMBIGUOUS-OUTCOME RULE).
CREATE OR REPLACE FUNCTION private.expire_entitlement_reservations(
  p_organization_id UUID,
  p_metric TEXT
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_count INTEGER;
BEGIN
  UPDATE public.entitlement_reservations
     SET state = 'expired'
   WHERE organization_id = p_organization_id
     AND metric = p_metric
     AND state = 'reserved'
     AND expires_at <= pg_catalog.now();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Units currently held against (org, metric): unexpired 'reserved'
-- plus 'reconciliation_pending' (which holds past its nominal TTL by
-- design). Call after lazy expiry, inside the advisory lock.
--
-- PERIOD FILTER (Agent 8 Wave 5, finding F3): for a meter metric the
-- caller passes the resolving subscription's current period start,
-- and only holds captured in that same period count. A hold taken in
-- period N must not block period N+1's allowance until its TTL or an
-- explicit ending; period attribution was already correct (the row
-- keeps its captured period), and with this filter period CAPACITY
-- rolls over at the boundary too. Holds with no captured period
-- (limit metrics, period-less subscriptions) always count, and a
-- NULL filter counts everything, so the unfiltered callers keep the
-- conservative behaviour.
CREATE OR REPLACE FUNCTION private.held_entitlement_units(
  p_organization_id UUID,
  p_metric TEXT,
  p_period_start DATE DEFAULT NULL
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
     AND (p_period_start IS NULL
          OR period_start IS NULL
          OR period_start = p_period_start);
  RETURN COALESCE(v_held, 0);
END;
$$;

-- Caller authorization shared by every public function below: a user
-- caller (auth.uid() present) must belong to the organization; the
-- trusted server path (service_role, no uid) is the platform's own
-- callers, which authorized the user before calling.
CREATE OR REPLACE FUNCTION private.assert_entitlement_caller(
  p_organization_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NOT NULL
     AND NOT private.is_org_member(p_organization_id, auth.uid()) THEN
    RAISE EXCEPTION 'NOT_A_MEMBER' USING ERRCODE = 'P3F04';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. reserve_entitlement — the atomic decision
-- ---------------------------------------------------------------------------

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
  -- below — expiry, replay check, resolve, count, insert — happens
  -- under this lock, so a concurrent caller sees this caller's
  -- committed hold, never a stale count.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('entitlement_reservation:' || p_organization_id::text));

  PERFORM private.expire_entitlement_reservations(p_organization_id, p_metric);

  -- Resolve first: an unknown metric raises P3F01 here (the
  -- database's own error), and a not-granted organization is denied
  -- before any replay logic can resurrect a stale key.
  v_res := private.resolve_entitlement(p_organization_id, p_metric);

  -- The resolving subscription's period, captured up front: meter
  -- holds are counted per period (F3) and the new row snapshots the
  -- same period below.
  SELECT s.current_period_start, s.current_period_end
    INTO v_period_start, v_period_end
    FROM public.organization_subscriptions s
   WHERE s.organization_id = p_organization_id
     AND s.status IN ('active', 'past_due')
     AND EXISTS (SELECT 1 FROM public.entitlement_metrics m
                  WHERE m.key = p_metric AND m.kind = 'meter');

  v_base_used := private.current_entitlement_usage(p_organization_id, p_metric);
  v_used := v_base_used + private.held_entitlement_units(
    p_organization_id, p_metric, v_period_start);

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
    -- stays exactly once) after re-checking the allowance.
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
    period_start, period_end, expires_at)
  VALUES (
    p_organization_id, p_metric, p_units, p_idempotency_key, 'reserved',
    auth.uid(), v_res.source, v_res.allowance,
    v_period_start, v_period_end,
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
  'payload entitlement-reservations.ts validates. Denials insert nothing.';

-- ---------------------------------------------------------------------------
-- 5. release / consume — the ordinary endings
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.release_entitlement_reservation(
  p_reservation_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_org UUID;
BEGIN
  SELECT organization_id INTO v_org
    FROM public.entitlement_reservations WHERE id = p_reservation_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM private.assert_entitlement_caller(v_org);

  -- Only a live hold can be released. A reconciliation_pending row is
  -- refused here on purpose: it may only leave through reconcile.
  UPDATE public.entitlement_reservations
     SET state = 'released', released_at = pg_catalog.now()
   WHERE id = p_reservation_id AND state = 'reserved';
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.consume_entitlement_reservation(
  p_reservation_id UUID,
  p_actual_units INTEGER DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_org UUID;
BEGIN
  SELECT organization_id INTO v_org
    FROM public.entitlement_reservations WHERE id = p_reservation_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM private.assert_entitlement_caller(v_org);

  -- TTL LAPSE (Agent 8 Wave 5, finding F2): a 'reserved' hold whose
  -- expires_at has passed is finished, not convertible. The held
  -- counter is time-based and has already freed its unit, which a
  -- racing reserve may have reused; consuming the lapsed hold would
  -- spend that unit twice. Flip it to 'expired' in this same
  -- statement block (the row lock makes the check-and-flip atomic
  -- against a racing reserve or consume), then refuse.
  UPDATE public.entitlement_reservations
     SET state = 'expired'
   WHERE id = p_reservation_id
     AND state = 'reserved'
     AND expires_at <= pg_catalog.now();
  IF FOUND THEN
    RETURN false;
  END IF;

  UPDATE public.entitlement_reservations
     SET state = 'consumed', consumed_at = pg_catalog.now(),
         reported_units = COALESCE(p_actual_units, reported_units)
   WHERE id = p_reservation_id
     AND (state = 'reconciliation_pending'
          OR (state = 'reserved' AND expires_at > pg_catalog.now()));
  RETURN FOUND;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. The ambiguous-outcome path
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.flag_entitlement_reconciliation(
  p_reservation_id UUID,
  p_provider_ref TEXT,
  p_note TEXT DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_org UUID;
BEGIN
  IF p_provider_ref IS NULL OR pg_catalog.btrim(p_provider_ref) = '' THEN
    RAISE EXCEPTION 'PROVIDER_REF_REQUIRED' USING ERRCODE = 'P3F05';
  END IF;
  SELECT organization_id INTO v_org
    FROM public.entitlement_reservations WHERE id = p_reservation_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM private.assert_entitlement_caller(v_org);

  -- Same TTL rule as consume (F2): flagging a lapsed hold would move
  -- it into the never-expiring pending state and resurrect a unit
  -- the counter already freed. Expire it instead and refuse.
  UPDATE public.entitlement_reservations
     SET state = 'expired'
   WHERE id = p_reservation_id
     AND state = 'reserved'
     AND expires_at <= pg_catalog.now();
  IF FOUND THEN
    RETURN false;
  END IF;

  UPDATE public.entitlement_reservations
     SET state = 'reconciliation_pending',
         provider_ref = p_provider_ref,
         reconciliation_note = p_note
   WHERE id = p_reservation_id
     AND state = 'reserved'
     AND expires_at > pg_catalog.now();
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.reconcile_entitlement_reservation(
  p_reservation_id UUID,
  p_outcome TEXT,
  p_actual_units INTEGER DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_org UUID;
BEGIN
  IF p_outcome NOT IN ('consumed', 'released') THEN
    RAISE EXCEPTION 'INVALID_RECONCILIATION_OUTCOME: %', p_outcome
      USING ERRCODE = 'P3F05';
  END IF;
  SELECT organization_id INTO v_org
    FROM public.entitlement_reservations WHERE id = p_reservation_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM private.assert_entitlement_caller(v_org);

  IF p_outcome = 'consumed' THEN
    UPDATE public.entitlement_reservations
       SET state = 'consumed', consumed_at = pg_catalog.now(),
           reported_units = COALESCE(p_actual_units, reported_units)
     WHERE id = p_reservation_id AND state = 'reconciliation_pending';
  ELSE
    UPDATE public.entitlement_reservations
       SET state = 'released', released_at = pg_catalog.now(),
           reported_units = COALESCE(p_actual_units, reported_units)
     WHERE id = p_reservation_id AND state = 'reconciliation_pending';
  END IF;
  RETURN FOUND;
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. The sweeper (backstop; correctness never depends on it)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.expire_entitlement_reservations()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_count INTEGER;
BEGIN
  UPDATE public.entitlement_reservations
     SET state = 'expired'
   WHERE state = 'reserved' AND expires_at <= pg_catalog.now();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. Access
-- ---------------------------------------------------------------------------

ALTER TABLE public.entitlement_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.entitlement_reservations FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.entitlement_reservations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.entitlement_reservations TO service_role;

REVOKE ALL ON FUNCTION private.expire_entitlement_reservations(UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.held_entitlement_units(UUID, TEXT, DATE)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.assert_entitlement_caller(UUID)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.guard_entitlement_reservation_transition()
  FROM PUBLIC, anon, authenticated;

-- The public functions check membership themselves when a user calls,
-- so authenticated may call them; service_role is the server path.
REVOKE ALL ON FUNCTION public.reserve_entitlement(UUID, TEXT, INTEGER, TEXT, INTEGER)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reserve_entitlement(UUID, TEXT, INTEGER, TEXT, INTEGER)
  TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.release_entitlement_reservation(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_entitlement_reservation(UUID)
  TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.consume_entitlement_reservation(UUID, INTEGER)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.consume_entitlement_reservation(UUID, INTEGER)
  TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.flag_entitlement_reconciliation(UUID, TEXT, TEXT)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.flag_entitlement_reconciliation(UUID, TEXT, TEXT)
  TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.reconcile_entitlement_reservation(UUID, TEXT, INTEGER)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reconcile_entitlement_reservation(UUID, TEXT, INTEGER)
  TO authenticated, service_role;

-- The sweeper is an operator action, not a user one.
REVOKE ALL ON FUNCTION public.expire_entitlement_reservations() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.expire_entitlement_reservations() TO service_role;
