-- billing_periods.test.sql
--
-- Migration 20261129000043: billing periods as timestamptz, driven by
-- the ALLOWANCE cycle (never the payment cycle).
--
-- The claims that carry this file:
--
-- ANCHOR ARITHMETIC. Boundaries are computed from the anchor with
-- the app layer's clamping rules (billing-periods.ts): a Jan 31
-- monthly anchor lands on Feb 28 and returns to Mar 31; a Feb 29
-- annual anchor lands on Feb 28 in common years and Feb 29 again in
-- leap years. An instant on a boundary belongs to the period that
-- starts there; an instant before the anchor raises P3F07.
--
-- TWO CYCLES, ONE DRIVER. A subscription with ANNUAL payment and
-- MONTHLY allowance rolls its allowance period monthly. The payment
-- cycle is never consulted by rollover, the meter, or capture.
--
-- ROLLOVER IS STORED AND IDEMPOTENT. advance_subscription_period
-- moves the stored bounds (and the synced DATE pair) to the period
-- containing the given instant, and a second advance to the same
-- instant changes nothing.
--
-- THE METER READS THE SUBSCRIPTION PERIOD. Counts in the tracking
-- row minted for the subscription period's UTC date span are the
-- period's usage; counts in a calendar-month row are a different
-- window's and are not read. A legacy DATE-pair subscription (no
-- anchor) still reads its DATE window.
--
-- 041 CAPTURE ON THE NEW BOUNDS. A reservation snapshots
-- period_start_at from the subscription's in-force period, the F3
-- period filter compares timestamptz bounds (a prior period's hold
-- does not consume this period's capacity, and the boundary is
-- exact), the F2 TTL rule still refuses a lapsed consume, and a
-- legacy hold with NULL period_start_at counts in every period
-- (the explicit legacy/unknown classification, never silently
-- attributed).

BEGIN;
SELECT plan(46);

-- --- Fixtures ---------------------------------------------------------------

INSERT INTO public.organizations (id, name, slug) VALUES
  ('aaaaaaaa-4300-0000-0000-000000000001', 'Mig043 Org A', 'mig043-org-a'),
  ('aaaaaaaa-4300-0000-0000-000000000002', 'Mig043 Org B', 'mig043-org-b'),
  ('aaaaaaaa-4300-0000-0000-000000000003', 'Mig043 Org C', 'mig043-org-c'),
  ('aaaaaaaa-4300-0000-0000-000000000004', 'Mig043 Org D', 'mig043-org-d'),
  ('aaaaaaaa-4300-0000-0000-000000000006', 'Mig043 Org F', 'mig043-org-f'),
  ('aaaaaaaa-4300-0000-0000-000000000007', 'Mig043 Org G', 'mig043-org-g'),
  ('aaaaaaaa-4300-0000-0000-000000000008', 'Mig043 Org H', 'mig043-org-h');

INSERT INTO public.plans (id, key, name) VALUES
  ('cccccccc-4300-0000-0000-000000000001', 'mig043_plan', 'Mig043 Plan');

INSERT INTO public.plan_entitlements (plan_id, metric, allowance) VALUES
  ('cccccccc-4300-0000-0000-000000000001', 'ai_drafts', 10),
  ('cccccccc-4300-0000-0000-000000000001', 'seats', 3);

-- Org A: monthly payment, monthly allowance, anchored on the 15th at
-- 10:00 UTC. Stored bounds start stale at period 0.
INSERT INTO public.organization_subscriptions
  (id, organization_id, plan_id, status,
   payment_cycle, allowance_cycle, billing_anchor_at,
   current_period_start_at, current_period_end_at,
   current_period_start, current_period_end)
VALUES
  ('dddddddd-4300-0000-0000-000000000001',
   'aaaaaaaa-4300-0000-0000-000000000001',
   'cccccccc-4300-0000-0000-000000000001', 'active',
   'monthly', 'monthly', '2026-10-15T10:00:00Z',
   '2026-10-15T10:00:00Z', '2026-11-15T10:00:00Z',
   DATE '2026-10-15', DATE '2026-11-16');

-- Org B: legacy subscription — DATE pair only, no anchor, no cycles.
INSERT INTO public.organization_subscriptions
  (organization_id, plan_id, status, current_period_start, current_period_end)
VALUES
  ('aaaaaaaa-4300-0000-0000-000000000002',
   'cccccccc-4300-0000-0000-000000000001', 'active',
   DATE '2026-12-01', DATE '2027-01-01');

-- Org C: annual allowance anchored on a leap day.
INSERT INTO public.organization_subscriptions
  (id, organization_id, plan_id, status,
   payment_cycle, allowance_cycle, billing_anchor_at,
   current_period_start_at, current_period_end_at,
   current_period_start, current_period_end)
VALUES
  ('dddddddd-4300-0000-0000-000000000003',
   'aaaaaaaa-4300-0000-0000-000000000003',
   'cccccccc-4300-0000-0000-000000000001', 'active',
   'annual', 'annual', '2028-02-29T00:00:00Z',
   '2028-02-29T00:00:00Z', '2029-02-28T00:00:00Z',
   DATE '2028-02-29', DATE '2029-02-28');

-- Org D: ANNUAL payment, MONTHLY allowance — the separation case.
INSERT INTO public.organization_subscriptions
  (id, organization_id, plan_id, status,
   payment_cycle, allowance_cycle, billing_anchor_at,
   current_period_start_at, current_period_end_at,
   current_period_start, current_period_end)
VALUES
  ('dddddddd-4300-0000-0000-000000000004',
   'aaaaaaaa-4300-0000-0000-000000000004',
   'cccccccc-4300-0000-0000-000000000001', 'active',
   'annual', 'monthly', '2026-10-15T10:00:00Z',
   '2026-10-15T10:00:00Z', '2026-11-15T10:00:00Z',
   DATE '2026-10-15', DATE '2026-11-16');

-- Org F: monthly allowance anchored on the 15th, like A — but its
-- only usage sits in a calendar-month tracking row.
INSERT INTO public.organization_subscriptions
  (organization_id, plan_id, status,
   payment_cycle, allowance_cycle, billing_anchor_at,
   current_period_start_at, current_period_end_at,
   current_period_start, current_period_end)
VALUES
  ('aaaaaaaa-4300-0000-0000-000000000006',
   'cccccccc-4300-0000-0000-000000000001', 'active',
   'monthly', 'monthly', '2026-10-15T10:00:00Z',
   '2026-10-15T10:00:00Z', '2026-11-15T10:00:00Z',
   DATE '2026-10-15', DATE '2026-11-16');

-- Org G: subscribed, no period at all (capture and held checks).
INSERT INTO public.organization_subscriptions
  (organization_id, plan_id, status)
VALUES
  ('aaaaaaaa-4300-0000-0000-000000000007',
   'cccccccc-4300-0000-0000-000000000001', 'active');
-- Org H: no subscription (lifecycle calendar fallback).

-- --- B: anchor arithmetic ---------------------------------------------------

SELECT is(
  private.billing_period_boundary('2026-01-31T10:00:00Z', 'monthly', 1),
  '2026-02-28T10:00:00Z'::timestamptz,
  'B1: Jan 31 monthly anchor clamps to Feb 28');
SELECT is(
  private.billing_period_boundary('2026-01-31T10:00:00Z', 'monthly', 2),
  '2026-03-31T10:00:00Z'::timestamptz,
  'B2: and returns to Mar 31 (computed from the anchor, no drift)');
SELECT is(
  private.billing_period_boundary('2026-01-31T10:00:00Z', 'monthly', 3),
  '2026-04-30T10:00:00Z'::timestamptz,
  'B3: then Apr 30');
SELECT is(
  private.billing_period_boundary('2028-02-29T00:00:00Z', 'annual', 1),
  '2029-02-28T00:00:00Z'::timestamptz,
  'B4: Feb 29 annual anchor lands on Feb 28 in a common year');
SELECT is(
  private.billing_period_boundary('2028-02-29T00:00:00Z', 'annual', 4),
  '2032-02-29T00:00:00Z'::timestamptz,
  'B5: and on Feb 29 again in the next leap year (non-sticky clamp)');
SELECT is(
  (private.billing_period_containing(
    '2026-11-15T10:00:00Z', 'monthly', '2027-01-01T00:00:00Z')).period_index,
  1,
  'B6: Jan 1 is mid-period 1 for a 15th-anchored subscription, not a boundary');
SELECT is(
  (private.billing_period_containing(
    '2026-11-15T10:00:00Z', 'monthly', '2027-01-01T00:00:00Z')).period_start,
  '2026-12-15T10:00:00Z'::timestamptz,
  'B7: period 1 starts Dec 15 at the anchor time of day');
SELECT is(
  (private.billing_period_containing(
    '2026-11-15T10:00:00Z', 'monthly', '2027-01-01T00:00:00Z')).period_end,
  '2027-01-15T10:00:00Z'::timestamptz,
  'B8: and ends Jan 15');
SELECT is(
  (private.billing_period_containing(
    '2026-11-15T10:00:00Z', 'monthly', '2026-12-15T10:00:00Z')).period_index,
  1,
  'B9: an instant exactly on a boundary belongs to the period starting there');
SELECT throws_ok(
  $$SELECT private.billing_period_containing(
      '2026-11-15T10:00:00Z', 'monthly', '2026-11-15T09:59:59Z')$$,
  'P3F07', NULL,
  'B10: an instant before the anchor raises P3F07, never a silent period 0');

-- --- S: schema ---------------------------------------------------------------

SELECT has_column('organization_subscriptions', 'payment_cycle',
  'S1: payment_cycle exists');
SELECT has_column('organization_subscriptions', 'allowance_cycle',
  'S2: allowance_cycle exists, separate from payment_cycle');
SELECT has_column('organization_subscriptions', 'billing_anchor_at',
  'S3: billing_anchor_at exists');
SELECT has_column('organization_subscriptions', 'current_period_start_at',
  'S4: current_period_start_at exists');
SELECT has_column('entitlement_reservations', 'period_start_at',
  'S5: reservations snapshot period_start_at');
SELECT throws_ok(
  $$INSERT INTO public.organization_subscriptions
      (organization_id, plan_id, status, payment_cycle)
    VALUES ('aaaaaaaa-4300-0000-0000-000000000008',
            'cccccccc-4300-0000-0000-000000000001', 'active', 'monthly')$$,
  '23514', NULL,
  'S6: a cycle with no anchor is rejected');
SELECT throws_ok(
  $$INSERT INTO public.organization_subscriptions
      (organization_id, plan_id, status,
       payment_cycle, billing_anchor_at,
       current_period_start_at, current_period_end_at)
    VALUES ('aaaaaaaa-4300-0000-0000-000000000008',
            'cccccccc-4300-0000-0000-000000000001', 'active',
            'annual', '2026-10-15T10:00:00Z',
            '2026-10-15T10:00:00Z', '2027-10-15T10:00:00Z')$$,
  '23514', NULL,
  'S7: period bounds with no ALLOWANCE cycle are rejected');

-- --- R: rollover ---------------------------------------------------------------

SELECT is(
  private.advance_subscription_period(
    'dddddddd-4300-0000-0000-000000000001', '2026-12-20T00:00:00Z'),
  true,
  'R1: advancing Org A to Dec 20 moves the stored period');
SELECT is(
  (SELECT current_period_start_at FROM public.organization_subscriptions
    WHERE id = 'dddddddd-4300-0000-0000-000000000001'),
  '2026-12-15T10:00:00Z'::timestamptz,
  'R2: the mid-month anchor rolls on the 15th, not the 1st');
SELECT is(
  (SELECT current_period_end_at FROM public.organization_subscriptions
    WHERE id = 'dddddddd-4300-0000-0000-000000000001'),
  '2027-01-15T10:00:00Z'::timestamptz,
  'R3: period end is Jan 15');
SELECT is(
  (SELECT current_period_start FROM public.organization_subscriptions
    WHERE id = 'dddddddd-4300-0000-0000-000000000001'),
  DATE '2026-12-15',
  'R4: the DATE pair is synced to the period''s UTC date span');
SELECT is(
  (SELECT current_period_end FROM public.organization_subscriptions
    WHERE id = 'dddddddd-4300-0000-0000-000000000001'),
  DATE '2027-01-16',
  'R5: the span covers every date the period touches');
SELECT is(
  private.advance_subscription_period(
    'dddddddd-4300-0000-0000-000000000001', '2026-12-20T00:00:00Z'),
  false,
  'R6: advancing again to the same instant is idempotent (no move)');
SELECT is(
  private.advance_subscription_period(
    'dddddddd-4300-0000-0000-000000000001', '2026-12-21T00:00:00Z'),
  false,
  'R7: and stays put anywhere inside the same period');
SELECT is(
  private.advance_subscription_period(
    'dddddddd-4300-0000-0000-000000000003', '2029-03-01T00:00:00Z'),
  true,
  'R8: advancing the leap-anchored annual subscription moves it');
SELECT is(
  (SELECT current_period_start_at FROM public.organization_subscriptions
    WHERE id = 'dddddddd-4300-0000-0000-000000000003'),
  '2029-02-28T00:00:00Z'::timestamptz,
  'R9: its new period starts Feb 28 of the common year');
SELECT is(
  (SELECT current_period_end_at FROM public.organization_subscriptions
    WHERE id = 'dddddddd-4300-0000-0000-000000000003'),
  '2030-02-28T00:00:00Z'::timestamptz,
  'R10: and ends Feb 28 the year after');
SELECT is(
  private.advance_subscription_period(
    'dddddddd-4300-0000-0000-000000000004', '2026-12-20T00:00:00Z'),
  true,
  'R11: advancing Org D (annual payment) moves its period');
SELECT is(
  (SELECT current_period_start_at FROM public.organization_subscriptions
    WHERE id = 'dddddddd-4300-0000-0000-000000000004'),
  '2026-12-15T10:00:00Z'::timestamptz,
  'R12: and it rolls MONTHLY — the allowance cycle, not the annual payment cycle');

-- --- M: the meter reads the subscription period ------------------------------
--
-- Bounds are computed from the same anchor arithmetic the pure tests
-- above pin to literals, so these stay correct on any run date.

-- Org A: the subscription-period row carries 4 consumed + 1 reserved.
INSERT INTO public.draft_quota_limits (id, organization_id, period_start, period_end, hard_ceiling)
SELECT 'eeeeeeee-4300-0000-0000-000000000001',
       'aaaaaaaa-4300-0000-0000-000000000001',
       ((p).period_start AT TIME ZONE 'UTC')::date,
       (((p).period_end - INTERVAL '1 microsecond') AT TIME ZONE 'UTC')::date + 1,
       1000
FROM (SELECT private.billing_period_containing(
        '2026-10-15T10:00:00Z', 'monthly', clock_timestamp()) AS p) s;

INSERT INTO public.draft_usage_tracking
  (organization_id, quota_limit_id, period_start, period_end, draft_count, reserved_count)
SELECT 'aaaaaaaa-4300-0000-0000-000000000001', id, period_start, period_end, 4, 1
FROM public.draft_quota_limits
WHERE id = 'eeeeeeee-4300-0000-0000-000000000001';

SELECT is(
  private.current_entitlement_usage(
    'aaaaaaaa-4300-0000-0000-000000000001', 'ai_drafts'),
  5,
  'M1: Org A''s meter reads the subscription-period row (4 + 1 reserved)');

-- Org F: 7 drafts sit in the current CALENDAR month's row only.
INSERT INTO public.draft_quota_limits (id, organization_id, period_start, period_end, hard_ceiling)
VALUES ('eeeeeeee-4300-0000-0000-000000000006',
        'aaaaaaaa-4300-0000-0000-000000000006',
        date_trunc('month', (clock_timestamp() AT TIME ZONE 'UTC')::date)::date,
        (date_trunc('month', (clock_timestamp() AT TIME ZONE 'UTC')::date)
           + INTERVAL '1 month')::date,
        1000);
INSERT INTO public.draft_usage_tracking
  (organization_id, quota_limit_id, period_start, period_end, draft_count, reserved_count)
SELECT 'aaaaaaaa-4300-0000-0000-000000000006', id, period_start, period_end, 7, 0
FROM public.draft_quota_limits
WHERE id = 'eeeeeeee-4300-0000-0000-000000000006';

SELECT is(
  private.current_entitlement_usage(
    'aaaaaaaa-4300-0000-0000-000000000006', 'ai_drafts'),
  0,
  'M2: Org F''s calendar-month counts are a different window''s and do not read as this period''s usage');

-- Org B: legacy DATE-pair subscription reads its DATE window.
INSERT INTO public.draft_quota_limits (id, organization_id, period_start, period_end, hard_ceiling)
VALUES ('eeeeeeee-4300-0000-0000-000000000002',
        'aaaaaaaa-4300-0000-0000-000000000002',
        DATE '2026-12-01', DATE '2027-01-01', 1000);
INSERT INTO public.draft_usage_tracking
  (organization_id, quota_limit_id, period_start, period_end, draft_count, reserved_count)
VALUES ('aaaaaaaa-4300-0000-0000-000000000002',
        'eeeeeeee-4300-0000-0000-000000000002',
        DATE '2026-12-01', DATE '2027-01-01', 3, 0);

SELECT is(
  private.current_entitlement_usage(
    'aaaaaaaa-4300-0000-0000-000000000002', 'ai_drafts'),
  3,
  'M3: Org B (legacy DATE pair, no anchor) still reads its DATE window');

-- --- C: 041 capture on the new bounds -----------------------------------------

CREATE TEMP TABLE _c1 AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4300-0000-0000-000000000001', 'ai_drafts', 2, 'mig043-k1') AS payload;

SELECT is(_c1.payload ->> 'reserved', 'true',
  'C1: Org A reserves 2 against base 5 of allowance 10') FROM _c1;

SELECT is(
  (SELECT period_start_at FROM public.entitlement_reservations
    WHERE organization_id = 'aaaaaaaa-4300-0000-0000-000000000001'
      AND idempotency_key = 'mig043-k1'),
  (SELECT (private.billing_period_containing(
      '2026-10-15T10:00:00Z', 'monthly', clock_timestamp())).period_start),
  'C2: the reservation snapshots the in-force period_start_at');

SELECT is(
  (SELECT period_start FROM public.entitlement_reservations
    WHERE organization_id = 'aaaaaaaa-4300-0000-0000-000000000001'
      AND idempotency_key = 'mig043-k1'),
  (SELECT current_period_start FROM public.organization_subscriptions
    WHERE organization_id = 'aaaaaaaa-4300-0000-0000-000000000001'),
  'C3: and the DATE snapshot matches the subscription''s synced DATE pair');

-- A hold captured in a PRIOR period (3 units) must not consume this
-- period's capacity: base 5 + held 2 + 3 more == allowance 10 passes.
INSERT INTO public.entitlement_reservations
  (organization_id, metric, units, idempotency_key, state,
   resolution_source, allowance_snapshot, period_start_at, period_end_at,
   expires_at)
SELECT 'aaaaaaaa-4300-0000-0000-000000000001', 'ai_drafts', 3, 'mig043-old',
       'reserved', 'plan', 10,
       (q.p).period_start, (q.p).period_end,
       clock_timestamp() + INTERVAL '1 hour'
FROM (SELECT private.billing_period_containing(
        '2026-10-15T10:00:00Z', 'monthly',
        clock_timestamp() - INTERVAL '40 days') AS p) q;

CREATE TEMP TABLE _c2 AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4300-0000-0000-000000000001', 'ai_drafts', 3, 'mig043-k2') AS payload;

SELECT is(_c2.payload ->> 'reserved', 'true',
  'C4: F3 on the new bounds — the prior period''s hold does not block (5 + 2 + 3 == 10)') FROM _c2;

CREATE TEMP TABLE _c3 AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4300-0000-0000-000000000001', 'ai_drafts', 1, 'mig043-k3') AS payload;

SELECT is(_c3.payload ->> 'denial_reason', 'exceeded',
  'C5: and one more unit crosses the exact boundary') FROM _c3;

-- F2 still holds, on Org G: a lapsed hold cannot be consumed.
CREATE TEMP TABLE _g1 AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4300-0000-0000-000000000007', 'ai_drafts', 1, 'mig043-f2') AS payload;

UPDATE public.entitlement_reservations
   SET expires_at = clock_timestamp() - INTERVAL '1 minute'
 WHERE organization_id = 'aaaaaaaa-4300-0000-0000-000000000007'
   AND idempotency_key = 'mig043-f2';

SELECT is(
  public.consume_entitlement_reservation(
    (SELECT id FROM public.entitlement_reservations
      WHERE organization_id = 'aaaaaaaa-4300-0000-0000-000000000007'
        AND idempotency_key = 'mig043-f2')),
  false,
  'C6: F2 — consuming a TTL-lapsed hold is refused');

SELECT is(
  (SELECT state FROM public.entitlement_reservations
    WHERE organization_id = 'aaaaaaaa-4300-0000-0000-000000000007'
      AND idempotency_key = 'mig043-f2'),
  'expired',
  'C7: and the lapsed hold ends expired');

-- A legacy hold (NULL period_start_at, the pre-043 shape) counts in
-- every period: the explicit legacy/unknown classification.
INSERT INTO public.entitlement_reservations
  (organization_id, metric, units, idempotency_key, state,
   resolution_source, allowance_snapshot, expires_at)
VALUES ('aaaaaaaa-4300-0000-0000-000000000007', 'ai_drafts', 2, 'mig043-legacy',
        'reserved', 'plan', 10, clock_timestamp() + INTERVAL '1 hour');

SELECT is(
  private.held_entitlement_units_at(
    'aaaaaaaa-4300-0000-0000-000000000007', 'ai_drafts',
    '2027-06-15T10:00:00Z'::timestamptz),
  2,
  'C8: a legacy NULL-period hold counts against any period (never silently attributed)');

-- --- L: the lifecycle mints subscription periods ------------------------------

CREATE TEMP TABLE _l1 AS
SELECT * FROM public.ensure_draft_quota_period(
  'aaaaaaaa-4300-0000-0000-000000000004', 500);

SELECT is(_l1.created, true,
  'L1: Org D gets a fresh quota period from ensure') FROM _l1;
SELECT is(_l1.period_start,
  (SELECT (private.billing_period_containing(
      '2026-10-15T10:00:00Z', 'monthly', clock_timestamp())).period_start
     AT TIME ZONE 'UTC')::date,
  'L2: minted for the ALLOWANCE period (monthly, despite annual payment)') FROM _l1;
SELECT is(_l1.period_end,
  (SELECT (((private.billing_period_containing(
      '2026-10-15T10:00:00Z', 'monthly', clock_timestamp())).period_end
      - INTERVAL '1 microsecond') AT TIME ZONE 'UTC')::date + 1),
  'L3: spanning every date the period touches') FROM _l1;

CREATE TEMP TABLE _l2 AS
SELECT * FROM public.ensure_draft_quota_period(
  'aaaaaaaa-4300-0000-0000-000000000004', 500);

SELECT is(_l2.created, false,
  'L4: a second ensure returns the covering row, created = false') FROM _l2;

CREATE TEMP TABLE _l3 AS
SELECT * FROM public.ensure_draft_quota_period(
  'aaaaaaaa-4300-0000-0000-000000000008', 500);

SELECT is(_l3.period_start,
  date_trunc('month', (clock_timestamp() AT TIME ZONE 'UTC')::date)::date,
  'L5: Org H (no subscription) still gets the UTC calendar month') FROM _l3;
SELECT is(_l3.period_end,
  (date_trunc('month', (clock_timestamp() AT TIME ZONE 'UTC')::date)
     + INTERVAL '1 month')::date,
  'L6: ending at the next UTC month boundary') FROM _l3;

SELECT * FROM finish();
ROLLBACK;
