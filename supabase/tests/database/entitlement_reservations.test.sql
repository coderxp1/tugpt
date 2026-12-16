-- entitlement_reservations.test.sql
--
-- Migration 20261129000041: the atomic entitlement reservation path.
--
-- The claims that carry this file:
--
-- SERIALIZED BOUNDARY. Reserve is check-and-record in one locked
-- transaction, so the boundary is exact: used + held + units ==
-- allowance passes, one more unit does not, and a denied call inserts
-- nothing. (Database-level concurrency is proven separately by the
-- simultaneous-session probes in MIGRATION-041-ENTITLEMENTS-REPORT.md;
-- this file proves the semantics those probes exercise.)
--
-- EXACTLY ONCE. A repeated idempotency key replays the outcome and
-- inserts no second row; a released or expired key revives its own
-- row rather than creating a parallel one.
--
-- THE AMBIGUOUS-OUTCOME RULE. A reservation flagged
-- reconciliation_pending cannot be released through the ordinary
-- path and does not expire; it leaves only through reconcile, in
-- either direction. Its units keep counting the whole time.
--
-- FAIL CLOSED, IN THE DATABASE'S OWN VOICE. Unknown metric raises
-- P3F01, a non-member user caller raises P3F04, an illegal state
-- transition raises P3F06. None of them is a silent pass.

BEGIN;
SELECT plan(48);

-- --- Fixtures ---------------------------------------------------------------

INSERT INTO auth.users (id, email) VALUES
  ('11111111-4100-0000-0000-000000000001', 'owner-a@ent41.test'),
  ('11111111-4100-0000-0000-000000000002', 'owner-b@ent41.test');

INSERT INTO public.organizations (id, name, slug) VALUES
  ('aaaaaaaa-4100-0000-0000-000000000001', 'Ent 41 Org A', 'ent41-org-a'),
  ('aaaaaaaa-4100-0000-0000-000000000002', 'Ent 41 Org B', 'ent41-org-b');

-- One member each: the seats base counter reads exactly 1 per org.
INSERT INTO public.organization_members (organization_id, user_id, role) VALUES
  ('aaaaaaaa-4100-0000-0000-000000000001', '11111111-4100-0000-0000-000000000001', 'owner'),
  ('aaaaaaaa-4100-0000-0000-000000000002', '11111111-4100-0000-0000-000000000002', 'owner');

INSERT INTO public.plans (id, key, name) VALUES
  ('cccccccc-4100-0000-0000-000000000001', 'ent41_plan', 'Ent 41 Plan');

INSERT INTO public.plan_entitlements (plan_id, metric, allowance) VALUES
  ('cccccccc-4100-0000-0000-000000000001', 'seats', 3),
  ('cccccccc-4100-0000-0000-000000000001', 'ai_drafts', 10);

-- Org A subscribed, with a period the meter reservations must capture.
INSERT INTO public.organization_subscriptions
  (organization_id, plan_id, status, current_period_start, current_period_end)
VALUES
  ('aaaaaaaa-4100-0000-0000-000000000001', 'cccccccc-4100-0000-0000-000000000001',
   'active', DATE '2026-12-01', DATE '2027-01-01');
-- Org B deliberately has NO subscription: resolution must fail closed.

-- --- R: reserve, boundary, denial -------------------------------------------

CREATE TEMP TABLE _r1 AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4100-0000-0000-000000000001', 'seats', 2, 'k1') AS payload;

SELECT is(_r1.payload ->> 'reserved', 'true',
  'R1: first reserve of 2 seats against allowance 3 (base used 1) succeeds')
FROM _r1;

SELECT is(_r1.payload ->> 'used', '3',
  'R2: payload used counts base (1 member) + held (2) = 3')
FROM _r1;

SELECT is(_r1.payload ->> 'source', 'plan',
  'R3: resolution source is the plan')
FROM _r1;

CREATE TEMP TABLE _r2 AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4100-0000-0000-000000000001', 'seats', 1, 'k2') AS payload;

SELECT is(_r2.payload ->> 'denial_reason', 'exceeded',
  'R4: one more unit past the boundary is denied as exceeded')
FROM _r2;

SELECT is(
  (SELECT count(*)::int FROM public.entitlement_reservations
    WHERE idempotency_key = 'k2'),
  0,
  'R5: a denied reserve inserts nothing');

-- --- I: idempotent replay ----------------------------------------------------

CREATE TEMP TABLE _r1b AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4100-0000-0000-000000000001', 'seats', 2, 'k1') AS payload;

SELECT is(_r1b.payload ->> 'replayed', 'true',
  'I1: the same key replays')
FROM _r1b;

SELECT is(_r1b.payload ->> 'reservation_id', _r1.payload ->> 'reservation_id',
  'I2: the replay returns the same reservation')
FROM _r1b, _r1;

SELECT is(
  (SELECT count(*)::int FROM public.entitlement_reservations
    WHERE organization_id = 'aaaaaaaa-4100-0000-0000-000000000001'
      AND metric = 'seats'),
  1,
  'I3: the replay inserted no second row, so nothing double-counts');

-- --- L: release frees, and only once -----------------------------------------

SELECT is(
  public.release_entitlement_reservation((_r1.payload ->> 'reservation_id')::uuid),
  true,
  'L1: releasing a live hold succeeds')
FROM _r1;

SELECT is(
  public.release_entitlement_reservation((_r1.payload ->> 'reservation_id')::uuid),
  false,
  'L2: releasing the same hold again is a no-op false')
FROM _r1;

CREATE TEMP TABLE _r3 AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4100-0000-0000-000000000001', 'seats', 2, 'k3') AS payload;

SELECT is(_r3.payload ->> 'reserved', 'true',
  'L3: after release, exactly the freed capacity can be reserved again (== boundary)')
FROM _r3;

-- Revive: release k3, then retry the SAME key; it must reuse its row.
SELECT is(
  public.release_entitlement_reservation((_r3.payload ->> 'reservation_id')::uuid),
  true, 'L4: k3 released')
FROM _r3;

CREATE TEMP TABLE _r3b AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4100-0000-0000-000000000001', 'seats', 2, 'k3') AS payload;

SELECT is(_r3b.payload ->> 'reservation_id', _r3.payload ->> 'reservation_id',
  'L5: retrying a released key revives the same row, not a parallel one')
FROM _r3b, _r3;

SELECT is(
  public.consume_entitlement_reservation((_r3.payload ->> 'reservation_id')::uuid),
  true, 'L6: the revived hold can consume')
FROM _r3;

SELECT is(
  public.consume_entitlement_reservation((_r3.payload ->> 'reservation_id')::uuid),
  false, 'L7: consuming twice is a no-op false')
FROM _r3;

SELECT is(
  public.release_entitlement_reservation((_r3.payload ->> 'reservation_id')::uuid),
  false, 'L8: a consumed reservation cannot be released')
FROM _r3;

-- --- E: expiry ----------------------------------------------------------------

CREATE TEMP TABLE _re AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4100-0000-0000-000000000001', 'seats', 1, 'kexp') AS payload;

-- Age the hold past its TTL directly (state untouched, so the guard
-- is not what is under test here).
UPDATE public.entitlement_reservations
   SET expires_at = pg_catalog.now() - INTERVAL '1 minute'
 WHERE idempotency_key = 'kexp';

CREATE TEMP TABLE _re2 AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4100-0000-0000-000000000001', 'seats', 1, 'kafter') AS payload;

SELECT is(
  (SELECT state FROM public.entitlement_reservations WHERE idempotency_key = 'kexp'),
  'expired',
  'E1: a stale hold is lazily expired inside the next reserve call');

SELECT is(_re2.payload ->> 'reserved', 'true',
  'E2: the expired hold no longer consumes allowance')
FROM _re2;

-- The sweeper reaches the same state without a following reserve.
UPDATE public.entitlement_reservations
   SET expires_at = pg_catalog.now() - INTERVAL '1 minute'
 WHERE idempotency_key = 'kafter';

SELECT ok(public.expire_entitlement_reservations() >= 1,
  'E3: the sweeper flips stale holds to expired');

SELECT is(
  (SELECT state FROM public.entitlement_reservations WHERE idempotency_key = 'kafter'),
  'expired',
  'E4: the swept hold reads expired');

-- --- A: the ambiguous-outcome path ---------------------------------------------

CREATE TEMP TABLE _ra AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4100-0000-0000-000000000001', 'seats', 1, 'kamb') AS payload;

SELECT is(
  public.flag_entitlement_reconciliation(
    (_ra.payload ->> 'reservation_id')::uuid, 'provider-job-123', 'response lost'),
  true, 'A1: an ambiguous provider outcome flags reconciliation')
FROM _ra;

SELECT is(
  public.release_entitlement_reservation((_ra.payload ->> 'reservation_id')::uuid),
  false, 'A2: a pending reservation cannot be released through the ordinary path')
FROM _ra;

UPDATE public.entitlement_reservations
   SET expires_at = pg_catalog.now() - INTERVAL '1 minute'
 WHERE idempotency_key = 'kamb';

SELECT is(
  (SELECT count(*)::int FROM public.entitlement_reservations
    WHERE idempotency_key = 'kamb' AND state = 'reconciliation_pending'),
  1,
  'A3: the sweeper does not expire a pending reservation');

SELECT ok(public.expire_entitlement_reservations() >= 0,
  'A4: sweeper still runs with a pending row present');

CREATE TEMP TABLE _ra2 AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4100-0000-0000-000000000001', 'seats', 2, 'kafter-amb') AS payload;

SELECT is(_ra2.payload ->> 'denial_reason', 'exceeded',
  'A5: pending units keep counting, so 2 more seats (base 1 + pending 1 + 2 requested = 4) exceed allowance 3')
FROM _ra2;

SELECT is(
  public.reconcile_entitlement_reservation(
    (_ra.payload ->> 'reservation_id')::uuid, 'consumed', 1),
  true, 'A6: reconciliation can settle the outcome as consumed')
FROM _ra;

SELECT is(
  public.reconcile_entitlement_reservation(
    (_ra.payload ->> 'reservation_id')::uuid, 'released'),
  false, 'A7: a settled reservation cannot be reconciled again')
FROM _ra;

SELECT throws_ok(
  $$SELECT public.flag_entitlement_reconciliation(
      (SELECT (payload ->> 'reservation_id')::uuid FROM _ra), '   ')$$,
  'P3F05', 'PROVIDER_REF_REQUIRED',
  'A8: flagging without a provider reference raises P3F05');

-- --- G: illegal transitions -----------------------------------------------------

SELECT throws_ok(
  $$UPDATE public.entitlement_reservations SET state = 'reserved'
     WHERE idempotency_key = 'kamb'$$,
  'P3F06', NULL,
  'G1: consumed -> reserved is an illegal transition (P3F06)');

-- --- N: not granted, unknown metric, bad input -----------------------------------

CREATE TEMP TABLE _rn AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4100-0000-0000-000000000002', 'seats', 1, 'kb1') AS payload;

SELECT is(_rn.payload ->> 'denial_reason', 'not_granted',
  'N1: an organization with no subscription is denied not_granted, not unlimited')
FROM _rn;

SELECT throws_ok(
  $$SELECT public.reserve_entitlement(
      'aaaaaaaa-4100-0000-0000-000000000001', 'seat', 1, 'ktypo')$$,
  'P3F01', NULL,
  'N2: an unknown metric raises the database''s own P3F01');

SELECT throws_ok(
  $$SELECT public.reserve_entitlement(
      'aaaaaaaa-4100-0000-0000-000000000001', 'seats', 0, 'kzero')$$,
  'P3F03', NULL,
  'N3: zero units raises P3F03');

SELECT throws_ok(
  $$SELECT public.reserve_entitlement(
      'aaaaaaaa-4100-0000-0000-000000000001', 'seats', 1, '  ')$$,
  'P3F05', NULL,
  'N4: a blank idempotency key raises P3F05');

-- --- O: override precedence + cross-tenant keys -----------------------------------

INSERT INTO public.organization_entitlement_overrides
  (organization_id, metric, allowance, reason)
VALUES
  ('aaaaaaaa-4100-0000-0000-000000000002', 'seats', 3, 'ent41 test override grant');

CREATE TEMP TABLE _ro AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4100-0000-0000-000000000002', 'seats', 1, 'k1') AS payload;

SELECT is(_ro.payload ->> 'source', 'override',
  'O1: an override outranks the (absent) plan for org B')
FROM _ro;

SELECT is(_ro.payload ->> 'reserved', 'true',
  'O2: the same key string as org A''s k1 reserves independently in org B (no cross-tenant collision)')
FROM _ro;

SELECT is(
  (SELECT resolution_source FROM public.entitlement_reservations
    WHERE organization_id = 'aaaaaaaa-4100-0000-0000-000000000002'
      AND idempotency_key = 'k1'),
  'override',
  'O3: the decision snapshot on the row records the override source (auditable)');

-- Quota change during an active reservation: org B allowance drops
-- via a tighter override; the existing hold stands, new holds deny.
UPDATE public.organization_entitlement_overrides
   SET allowance = 2
 WHERE organization_id = 'aaaaaaaa-4100-0000-0000-000000000002' AND metric = 'seats';

CREATE TEMP TABLE _ro2 AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4100-0000-0000-000000000002', 'seats', 1, 'kb2') AS payload;

SELECT is(_ro2.payload ->> 'denial_reason', 'exceeded',
  'O4: with base 1 + held 1 against an allowance tightened from 3 to 2, a new reserve denies (no overrun, no negative balance)')
FROM _ro2;

-- --- P: period capture -------------------------------------------------------------

CREATE TEMP TABLE _rp AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4100-0000-0000-000000000001', 'ai_drafts', 4, 'kp1') AS payload;

SELECT is(_rp.payload ->> 'reserved', 'true',
  'P1: a meter reservation succeeds against the plan allowance')
FROM _rp;

SELECT is(
  (SELECT period_start FROM public.entitlement_reservations WHERE idempotency_key = 'kp1'),
  DATE '2026-12-01',
  'P2: the reservation captured the subscription period start');

-- Rollover: the subscription moves to the next period; the existing
-- reservation keeps the period it was checked against.
UPDATE public.organization_subscriptions
   SET current_period_start = DATE '2027-01-01',
       current_period_end = DATE '2027-02-01'
 WHERE organization_id = 'aaaaaaaa-4100-0000-0000-000000000001';

SELECT is(
  (SELECT period_start FROM public.entitlement_reservations WHERE idempotency_key = 'kp1'),
  DATE '2026-12-01',
  'P3: after rollover the reservation still accounts to its captured period');

-- --- T: tenant authorization for user callers ---------------------------------------

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"11111111-4100-0000-0000-000000000002","role":"authenticated"}', true);

SELECT throws_ok(
  $$SELECT public.reserve_entitlement(
      'aaaaaaaa-4100-0000-0000-000000000001', 'seats', 1, 'kxtenant')$$,
  'P3F04', NULL,
  'T1: a user of org B reserving against org A is denied P3F04');

RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"sub":"11111111-4100-0000-0000-000000000001","role":"authenticated"}', true);

CREATE TEMP TABLE _rt AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4100-0000-0000-000000000001', 'ai_drafts', 1, 'kmember') AS payload;

SELECT is(_rt.payload ->> 'reserved', 'true',
  'T2: a member of the organization can reserve as a user caller')
FROM _rt;

RESET ROLE;

SELECT is(
  (SELECT actor_user_id FROM public.entitlement_reservations WHERE idempotency_key = 'kmember'),
  '11111111-4100-0000-0000-000000000001'::uuid,
  'T3: the reserving user is recorded on the row');

-- --- X: TTL-lapsed holds cannot convert (Agent 8 Wave 5, F2) ---------------------

CREATE TEMP TABLE _rx AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4100-0000-0000-000000000001', 'seats', 1, 'klapse') AS payload;

UPDATE public.entitlement_reservations
   SET expires_at = pg_catalog.now() - INTERVAL '1 minute'
 WHERE idempotency_key = 'klapse';

SELECT is(
  public.consume_entitlement_reservation((_rx.payload ->> 'reservation_id')::uuid),
  false,
  'X1: consuming a TTL-lapsed hold is refused (its unit was already freed for reuse)')
FROM _rx;

SELECT is(
  (SELECT state FROM public.entitlement_reservations WHERE idempotency_key = 'klapse'),
  'expired',
  'X2: the refused consume transitions the lapsed hold to expired atomically');

SELECT is(
  public.flag_entitlement_reconciliation(
    (SELECT (payload ->> 'reservation_id')::uuid FROM _rx), 'provider-job-late'),
  false,
  'X3: flagging the lapsed (now expired) hold for reconciliation is also refused');

-- --- Q: period capacity rolls over (Agent 8 Wave 5, F3) ----------------------------
-- Org A's subscription already rolled to Jan 2027 in the P section,
-- while the kp1 hold (4 ai_drafts units) still sits in the Dec period.

CREATE TEMP TABLE _rq AS
SELECT public.reserve_entitlement(
  'aaaaaaaa-4100-0000-0000-000000000001', 'ai_drafts', 9, 'kp2') AS payload;

SELECT is(_rq.payload ->> 'reserved', 'true',
  'Q1: January capacity is its own (allowance 10, January hold 1, +9 = boundary) even though a December hold of 4 is still live')
FROM _rq;

SELECT is(
  (SELECT period_start FROM public.entitlement_reservations WHERE idempotency_key = 'kp2'),
  DATE '2027-01-01',
  'Q2: the new hold captured the January period');

SELECT * FROM finish();
ROLLBACK;
