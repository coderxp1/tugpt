import { describe, expect, it } from 'vitest';

import { stampPriceBookVersion, type PriceBook, type UsageEventInput } from './accounting';
import {
  applyPlanChange,
  assessBaseMeterAlignment,
  attributeEventToPeriod,
  billingPeriodAt,
  evaluatePeriodAllowance,
  isWithinPeriod,
  periodContaining,
  reconcileLateCompletion,
  refreshPeriodContext,
  subscriptionPeriodContext,
  usageInPeriod,
  withPeriodScopedUsage,
  type PeriodUsageEvent,
} from './billing-periods';
import { decideEntitlement, type ResolvedEntitlement } from './entitlements';

// A subscription that starts mid-month, mid-day: the case the
// calendar-month counter gets wrong.
const ANCHOR_15TH = '2026-11-15T10:00:00.000Z';

describe('periodContaining — monthly anchor on the 15th', () => {
  it('renews and resets on the 15th, not the 1st', () => {
    const p0 = periodContaining(ANCHOR_15TH, 'monthly', '2026-12-14T09:59:59.000Z');
    expect(p0).toEqual({
      index: 0,
      start: '2026-11-15T10:00:00.000Z',
      end: '2026-12-15T10:00:00.000Z',
    });

    // The boundary instant itself belongs to the NEW period.
    const p1 = periodContaining(ANCHOR_15TH, 'monthly', '2026-12-15T10:00:00.000Z');
    expect(p1).toEqual({
      index: 1,
      start: '2026-12-15T10:00:00.000Z',
      end: '2027-01-15T10:00:00.000Z',
    });

    // January 1st is NOT a boundary for this subscription: it sits
    // inside period 1. This is the assertion the calendar-month
    // counter fails.
    const newYearsDay = periodContaining(ANCHOR_15TH, 'monthly', '2027-01-01T00:00:00.000Z');
    expect(newYearsDay.index).toBe(1);
    expect(newYearsDay.start).toBe('2026-12-15T10:00:00.000Z');
  });

  it('resets the allowance on the 15th: prior-period usage does not carry', () => {
    const events: PeriodUsageEvent[] = [
      { occurredAt: '2026-12-14T12:00:00.000Z', units: 40 }, // period 0
      { occurredAt: '2026-12-15T10:00:00.000Z', units: 5 }, // period 1, first instant
      { occurredAt: '2027-01-01T09:00:00.000Z', units: 7 }, // period 1 — Jan 1 resets nothing
    ];
    const p1 = periodContaining(ANCHOR_15TH, 'monthly', '2026-12-20T00:00:00.000Z');
    expect(usageInPeriod(events, p1)).toBe(12);

    const evaluation = evaluatePeriodAllowance({
      allowance: 50,
      events,
      period: p1,
      additional: 1,
    });
    // 40 units were consumed in period 0, but the period-1 figure is
    // 12: the allowance reset on Dec 15, the subscription's own day.
    expect(evaluation.used).toBe(12);
    expect(evaluation.remaining).toBe(38);
    expect(evaluation.allowed).toBe(true);

    // After Jan 15 the figure resets again, on the 15th.
    const p2 = periodContaining(ANCHOR_15TH, 'monthly', '2027-01-15T10:00:00.000Z');
    expect(usageInPeriod(events, p2)).toBe(0);
  });

  it('keeps the anchor day forever: refresh at a later instant renews on the 15th', () => {
    const ctx = subscriptionPeriodContext({
      anchorStart: ANCHOR_15TH,
      cycle: 'monthly',
      at: '2026-11-20T00:00:00.000Z',
    });
    const rolled = refreshPeriodContext(ctx, '2027-06-14T10:00:00.000Z');
    expect(rolled.currentPeriod.start).toBe('2027-05-15T10:00:00.000Z');
    expect(rolled.currentPeriod.end).toBe('2027-06-15T10:00:00.000Z');
    expect(rolled.anchorStart).toBe(ANCHOR_15TH);
  });
});

describe('annual cycle boundaries', () => {
  it('renews on the anchor date each year', () => {
    const anchor = '2026-03-15T00:00:00.000Z';
    expect(billingPeriodAt(anchor, 'annual', 0)).toEqual({
      index: 0,
      start: '2026-03-15T00:00:00.000Z',
      end: '2027-03-15T00:00:00.000Z',
    });
    expect(periodContaining(anchor, 'annual', '2027-03-14T23:59:59.000Z').index).toBe(0);
    expect(periodContaining(anchor, 'annual', '2027-03-15T00:00:00.000Z')).toEqual({
      index: 1,
      start: '2027-03-15T00:00:00.000Z',
      end: '2028-03-15T00:00:00.000Z',
    });
    // Monthly boundaries inside the year are not renewals.
    expect(periodContaining(anchor, 'annual', '2026-12-15T00:00:00.000Z').index).toBe(0);
  });

  it('clamps a Feb 29 anchor to Feb 28 in common years, and returns to Feb 29 in leap years', () => {
    const leapAnchor = '2028-02-29T08:30:00.000Z';
    expect(billingPeriodAt(leapAnchor, 'annual', 1).start).toBe('2029-02-28T08:30:00.000Z');
    expect(billingPeriodAt(leapAnchor, 'annual', 2).start).toBe('2030-02-28T08:30:00.000Z');
    // Non-sticky: computed from the anchor, so the leap day returns.
    expect(billingPeriodAt(leapAnchor, 'annual', 4).start).toBe('2032-02-29T08:30:00.000Z');
  });

  it('clamps a monthly 31st anchor without drifting', () => {
    const anchor = '2026-01-31T00:00:00.000Z';
    expect(billingPeriodAt(anchor, 'monthly', 1).start).toBe('2026-02-28T00:00:00.000Z');
    expect(billingPeriodAt(anchor, 'monthly', 2).start).toBe('2026-03-31T00:00:00.000Z');
    expect(billingPeriodAt(anchor, 'monthly', 3).start).toBe('2026-04-30T00:00:00.000Z');
  });
});

describe('UTC safety', () => {
  it('never consults local time: boundaries hold under a UTC+14 host zone', () => {
    const previous = process.env.TZ;
    process.env.TZ = 'Pacific/Kiritimati';
    try {
      // 10:00 UTC on the 15th is already the 16th in Kiritimati
      // local time; the period must still begin on the 15th UTC.
      const p = periodContaining(ANCHOR_15TH, 'monthly', '2026-12-15T10:00:00.000Z');
      expect(p.start).toBe('2026-12-15T10:00:00.000Z');
      expect(p.end).toBe('2027-01-15T10:00:00.000Z');
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });

  it('rejects bare dates and unparseable instants', () => {
    expect(() => periodContaining('2026-11-15', 'monthly', ANCHOR_15TH)).toThrow(/ISO 8601 instant/);
    expect(() => periodContaining(ANCHOR_15TH, 'monthly', 'not-a-date')).toThrow();
    expect(() => periodContaining(ANCHOR_15TH, 'monthly', '2026-11-01T00:00:00.000Z')).toThrow(
      /precedes the subscription anchor/,
    );
  });

  it('isWithinPeriod is half-open', () => {
    const p = billingPeriodAt(ANCHOR_15TH, 'monthly', 0);
    expect(isWithinPeriod(p, p.start)).toBe(true);
    expect(isWithinPeriod(p, p.end)).toBe(false);
  });
});

describe('mid-cycle plan changes', () => {
  const ctx = () =>
    subscriptionPeriodContext({
      anchorStart: ANCHOR_15TH,
      cycle: 'monthly',
      at: '2026-12-20T00:00:00.000Z',
    });
  const events: PeriodUsageEvent[] = [
    { occurredAt: '2026-12-16T09:00:00.000Z', units: 30 },
    { occurredAt: '2026-11-20T09:00:00.000Z', units: 999 }, // previous period: not carried
  ];

  it('upgrade: new allowance applies immediately, usage carries, boundaries unmoved', () => {
    const outcome = applyPlanChange({
      context: ctx(),
      changeAt: '2026-12-20T12:00:00.000Z',
      newAllowance: 500,
      events,
    });
    expect(outcome.usedCarriedOver).toBe(30);
    expect(outcome.headroom).toBe(470);
    expect(outcome.overAllowance).toBe(false);
    // A plan change is not a renewal: the period is the same object
    // with the same bounds, and the anchor is untouched.
    expect(outcome.period).toEqual(ctx().currentPeriod);
    expect(outcome.period.end).toBe('2027-01-15T10:00:00.000Z');
  });

  it('downgrade below current usage: no clawback, further consumption denied until rollover', () => {
    const outcome = applyPlanChange({
      context: ctx(),
      changeAt: '2026-12-20T12:00:00.000Z',
      newAllowance: 20,
      events,
    });
    expect(outcome.usedCarriedOver).toBe(30);
    expect(outcome.headroom).toBe(0);
    expect(outcome.overAllowance).toBe(true);

    const evaluation = evaluatePeriodAllowance({
      allowance: 20,
      events,
      period: ctx().currentPeriod,
      additional: 1,
    });
    expect(evaluation.allowed).toBe(false);
    expect(evaluation.used).toBe(30);
  });

  it('rejects a change instant outside the current period', () => {
    expect(() =>
      applyPlanChange({
        context: ctx(),
        changeAt: '2027-02-01T00:00:00.000Z',
        newAllowance: 500,
        events,
      }),
    ).toThrow(/outside the current period/);
  });
});

describe('supersession of the calendar counter in the evaluation path', () => {
  const rows: ResolvedEntitlement[] = [
    {
      metric: 'ai_drafts',
      kind: 'meter',
      unit: 'draft',
      granted: true,
      allowance: 50,
      // The database counter's figure: calendar-month based, and
      // here deliberately inflated past the allowance.
      used: 999,
      source: 'plan',
    },
  ];
  const events: PeriodUsageEvent[] = [
    { occurredAt: '2026-12-16T09:00:00.000Z', units: 12 },
    { occurredAt: '2026-11-16T09:00:00.000Z', units: 900 }, // previous subscription period
  ];

  it('decideEntitlement decides from the period-scoped figure, not the calendar figure', () => {
    const period = periodContaining(ANCHOR_15TH, 'monthly', '2026-12-20T00:00:00.000Z');
    const scoped = withPeriodScopedUsage(rows, 'ai_drafts', events, period);
    expect(scoped[0]?.used).toBe(12);

    const scopedDecision = decideEntitlement(scoped, 'ai_drafts', 1, 'enforce');
    expect(scopedDecision.allowed).toBe(true);
    expect(scopedDecision.used).toBe(12);

    // Control: the unscoped (calendar) figure denies the same
    // request in enforce mode — the two figures are not the same
    // answer, which is the defect.
    const calendarDecision = decideEntitlement(rows, 'ai_drafts', 1, 'enforce');
    expect(calendarDecision.allowed).toBe(false);
    expect(calendarDecision.denialReason).toBe('exceeded');
  });

  it('the bridge: a calendar tracking row does not align with a 15th-anchored period', () => {
    const period = periodContaining(
      '2026-11-15T00:00:00.000Z',
      'monthly',
      '2026-12-20T00:00:00.000Z',
    );
    const alignment = assessBaseMeterAlignment({
      trackingPeriodStart: '2026-12-01',
      trackingPeriodEnd: '2027-01-01',
      period,
    });
    expect(alignment.aligned).toBe(false);
    expect(alignment.reason).toContain('does not equal subscription period');
  });

  it('the bridge: a 1st-anchored subscription at UTC midnight does align', () => {
    const period = periodContaining(
      '2026-11-01T00:00:00.000Z',
      'monthly',
      '2026-12-20T00:00:00.000Z',
    );
    const alignment = assessBaseMeterAlignment({
      trackingPeriodStart: '2026-12-01',
      trackingPeriodEnd: '2027-01-01',
      period,
    });
    expect(alignment.aligned).toBe(true);
  });

  it('the bridge: a mid-day anchor can never align with a DATE-bounded row', () => {
    const period = periodContaining(ANCHOR_15TH, 'monthly', '2026-12-20T00:00:00.000Z');
    const alignment = assessBaseMeterAlignment({
      trackingPeriodStart: '2026-12-15',
      trackingPeriodEnd: '2027-01-15',
      period,
    });
    expect(alignment.aligned).toBe(false);
    expect(alignment.reason).toContain('UTC midnights');
  });
});

describe('late completion reconciles into the original period, under its original stamp', () => {
  const bookV1: PriceBook = {
    version: 'pb-2026-12-01',
    weightsByKey: {
      'langdock::model-a': { input_tokens: 1, output_tokens: 3 },
    },
  };
  const bookV2: PriceBook = {
    version: 'pb-2027-01-15',
    weightsByKey: {
      'langdock::model-a': { input_tokens: 2, output_tokens: 6 }, // doubled
    },
  };

  it('attributes by occurrence instant and keeps the recording-time price-book stamp', () => {
    const occurred: UsageEventInput = {
      provider: 'langdock',
      model: 'model-a',
      feature: 'chat',
      userId: 'user-1',
      basis: 'reported',
      components: [
        { dimension: 'input_tokens', quantity: 1000 },
        { dimension: 'output_tokens', quantity: 200 },
      ],
      estimatedCostMicros: 5000,
      actualCostMicros: null,
    };
    // Usage OCCURRED on Dec 10 (period 0), stamped under the
    // December book. The provider completion is only reconciled on
    // Jan 20, when period 2 is current and the book has moved on.
    const stamped = {
      ...stampPriceBookVersion(occurred, bookV1),
      occurredAt: '2026-12-10T09:00:00.000Z',
    };
    const context = { anchorStart: ANCHOR_15TH, cycle: 'monthly' as const };

    const result = reconcileLateCompletion({
      event: stamped,
      context,
      reconciledAt: '2027-01-20T09:00:00.000Z',
    });

    // Original period, not the reconciliation period.
    expect(result.period).toEqual({
      index: 0,
      start: '2026-11-15T10:00:00.000Z',
      end: '2026-12-15T10:00:00.000Z',
    });
    expect(attributeEventToPeriod(stamped, context).index).toBe(0);

    // Original stamp: version and weighted units are the December
    // book's (1000*1 + 200*3 = 1600), even though the current book
    // would compute 3200 for the same quantities.
    expect(result.priceBookVersion).toBe('pb-2026-12-01');
    expect(result.weightedUnits).toBe(1600);
    expect(bookV2.version).toBe('pb-2027-01-15'); // the book really did move

    // And the units land in period 0's usage, not period 2's.
    const events: PeriodUsageEvent[] = [{ occurredAt: stamped.occurredAt, units: 3 }];
    expect(usageInPeriod(events, result.period)).toBe(3);
    const currentPeriod = periodContaining(ANCHOR_15TH, 'monthly', '2027-01-20T09:00:00.000Z');
    expect(currentPeriod.index).toBe(2);
    expect(usageInPeriod(events, currentPeriod)).toBe(0);
  });
});
