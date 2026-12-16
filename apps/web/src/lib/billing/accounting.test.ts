import { describe, expect, it } from 'vitest';

import {
  computeStampedWeightedUnits,
  computeWeightedUnits,
  debitPrepaidBalance,
  evaluateSpendingLimit,
  isVideoPackAvailable,
  reconcileUsage,
  stampPriceBookVersion,
  summarizeUsageByModel,
  summarizeUsageByUser,
  type PriceBook,
  type UsageEventInput,
} from './accounting';

const ev = (over: Partial<UsageEventInput>): UsageEventInput => ({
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
  ...over,
});

describe('summarizeUsageByModel', () => {
  it('aggregates per provider+model with cached tokens separate', () => {
    const byModel = summarizeUsageByModel([
      ev({}),
      ev({
        components: [
          { dimension: 'input_tokens', quantity: 500 },
          { dimension: 'cached_input_tokens', quantity: 4000 },
        ],
      }),
      ev({ model: 'model-b', provider: 'other' }),
    ]);
    const a = byModel.get('langdock::model-a');
    expect(a?.inputTokens).toBe(1500);
    expect(a?.outputTokens).toBe(200);
    // Cached tokens are their own dimension, never folded into input.
    expect(a?.cachedInputTokens).toBe(4000);
    expect(a?.events).toBe(2);
    expect(byModel.get('other::model-b')?.events).toBe(1);
  });

  it('counts basis honestly and leaves actual null until reconciled', () => {
    const agg = summarizeUsageByModel([
      ev({}),
      ev({ basis: 'estimated' }),
      ev({ basis: 'unavailable', estimatedCostMicros: null }),
    ]).get('langdock::model-a');
    expect(agg?.reportedEvents).toBe(1);
    expect(agg?.estimatedEvents).toBe(1);
    expect(agg?.unavailableEvents).toBe(1);
    expect(agg?.actualCostMicros).toBeNull();
  });
});

describe('summarizeUsageByUser', () => {
  it('reports per user beside the org total, unattributed kept separate', () => {
    const byUser = summarizeUsageByUser([
      ev({}),
      ev({ userId: 'user-2' }),
      ev({ userId: null }),
    ]);
    expect(byUser.get('user-1')?.events).toBe(1);
    expect(byUser.get('user-2')?.events).toBe(1);
    expect(byUser.get('(unattributed)')?.events).toBe(1);
  });
});

describe('computeWeightedUnits', () => {
  const totals = {
    inputTokens: 1000,
    outputTokens: 200,
    cachedInputTokens: 4000,
    audioSeconds: 0,
  };
  it('applies model-specific weights per dimension', () => {
    expect(
      computeWeightedUnits(totals, {
        input_tokens: 1,
        output_tokens: 4,
        cached_input_tokens: 0.25,
      }),
    ).toBe(1000 + 800 + 1000);
  });
  it('returns null when a present dimension has no weight (no invented rate)', () => {
    expect(
      computeWeightedUnits(totals, { input_tokens: 1, output_tokens: 4 }),
    ).toBeNull();
  });
});

describe('reconcileUsage', () => {
  it('treats provider-reported actuals as truth and reports variance', () => {
    const agg = summarizeUsageByModel([
      ev({ estimatedCostMicros: 5000, actualCostMicros: 6000 }),
      ev({ estimatedCostMicros: 5000, actualCostMicros: 4000 }),
    ]).get('langdock::model-a');
    const rec = reconcileUsage(agg!);
    expect(rec?.actualCostMicros).toBe(10000);
    expect(rec?.varianceMicros).toBe(0);
  });
  it('returns null before any actual exists', () => {
    const agg = summarizeUsageByModel([ev({})]).get('langdock::model-a');
    expect(reconcileUsage(agg!)).toBeNull();
  });
});

describe('evaluateSpendingLimit', () => {
  it('alerts at thresholds and exhausts at the limit, actuals preferred', () => {
    expect(
      evaluateSpendingLimit({
        limitMicros: 100_000,
        actualCostMicros: null,
        estimatedCostMicros: 50_000,
      }).state,
    ).toBe('ok');
    const alert = evaluateSpendingLimit({
      limitMicros: 100_000,
      actualCostMicros: null,
      estimatedCostMicros: 85_000,
    });
    expect(alert.state).toBe('alert');
    expect(alert.basis).toBe('estimated');
    const out = evaluateSpendingLimit({
      limitMicros: 100_000,
      actualCostMicros: 120_000,
      estimatedCostMicros: 85_000,
    });
    expect(out.state).toBe('exhausted');
    expect(out.basis).toBe('actual');
    expect(out.remainingMicros).toBe(0);
  });
});

describe('debitPrepaidBalance', () => {
  const balances = { image_generations: 20, heygen_video_credits: 100 };
  it('debits one kind without touching the other', () => {
    const r = debitPrepaidBalance(balances, 'heygen_video_credits', 20);
    expect(r.ok).toBe(true);
    expect(r.balances.heygen_video_credits).toBe(80);
    expect(r.balances.image_generations).toBe(20);
  });
  it('never goes negative and reports the shortfall', () => {
    const r = debitPrepaidBalance(balances, 'image_generations', 25);
    expect(r.ok).toBe(false);
    expect(r.shortfall).toBe(5);
    expect(r.balances.image_generations).toBe(20);
  });
});

describe('price-book versioning (historical records keep their version)', () => {
  const bookV1: PriceBook = {
    version: 'pb-2026-12-01',
    weightsByKey: {
      'langdock::model-a': {
        input_tokens: 1,
        output_tokens: 4,
        cached_input_tokens: 0.25,
      },
      'langdock::*': { input_tokens: 2, output_tokens: 2 },
    },
  };
  // ev({}) totals: input 1000, output 200, cached 0.
  // Under v1 exact weights: 1000*1 + 200*4 = 1800.
  it('stamps the version and resolved weights onto the record', () => {
    const stamped = stampPriceBookVersion(ev({}), bookV1);
    expect(stamped.priceBookVersion).toBe('pb-2026-12-01');
    expect(computeStampedWeightedUnits(stamped)).toBe(1800);
  });

  it('changing a cost weight today does not alter a historical record', () => {
    const historical = stampPriceBookVersion(ev({}), bookV1);
    const before = computeStampedWeightedUnits(historical);

    // The book moves on: v2 doubles the output weight.
    const bookV2: PriceBook = {
      version: 'pb-2026-12-15',
      weightsByKey: {
        'langdock::model-a': {
          input_tokens: 1,
          output_tokens: 8,
          cached_input_tokens: 0.25,
        },
      },
    };
    // Control: recomputing from the CURRENT book really would change
    // the number, which is what the stamp exists to prevent.
    const totals = {
      inputTokens: 1000,
      outputTokens: 200,
      cachedInputTokens: 0,
      audioSeconds: 0,
    };
    expect(
      computeWeightedUnits(totals, bookV2.weightsByKey['langdock::model-a']),
    ).toBe(2600);
    // The stamped historical record is untouched by the new version.
    expect(computeStampedWeightedUnits(historical)).toBe(before);
    expect(computeStampedWeightedUnits(historical)).toBe(1800);
    expect(historical.priceBookVersion).toBe('pb-2026-12-01');
    // A record stamped under v2 carries v2 and computes at v2 rates.
    const fresh = stampPriceBookVersion(ev({}), bookV2);
    expect(fresh.priceBookVersion).toBe('pb-2026-12-15');
    expect(computeStampedWeightedUnits(fresh)).toBe(2600);
  });

  it('the stamp is a snapshot: mutating the book object cannot reach it', () => {
    const mutableBook: PriceBook = {
      version: 'pb-x',
      weightsByKey: {
        'langdock::model-a': { input_tokens: 1, output_tokens: 4 },
      },
    };
    const stamped = stampPriceBookVersion(ev({}), mutableBook);
    mutableBook.weightsByKey['langdock::model-a'].output_tokens = 99;
    expect(computeStampedWeightedUnits(stamped)).toBe(1800);
  });

  it('resolution: exact model beats provider-level; missing weight is null', () => {
    // model-b has no exact entry, so the provider-level entry applies.
    const fallback = stampPriceBookVersion(ev({ model: 'model-b' }), bookV1);
    expect(fallback.priceBookVersion).toBe('pb-2026-12-01');
    expect(computeStampedWeightedUnits(fallback)).toBe(
      1000 * 2 + 200 * 2,
    );
    // A present dimension with no weight in the resolved entry: null.
    const partial: PriceBook = {
      version: 'pb-partial',
      weightsByKey: { 'langdock::model-a': { input_tokens: 1 } },
    };
    const stamped = stampPriceBookVersion(ev({}), partial);
    expect(computeStampedWeightedUnits(stamped)).toBeNull();
  });

  it('an unresolvable provider+model is stamped unpriced, never zero', () => {
    const stamped = stampPriceBookVersion(
      ev({ provider: 'unknown', model: 'nope' }),
      bookV1,
    );
    expect(stamped.priceBookVersion).toBeNull();
    expect(stamped.weightSnapshot).toBeNull();
    expect(computeStampedWeightedUnits(stamped)).toBeNull();
  });
});

describe('isVideoPackAvailable (Starter resolution)', () => {
  it('is disabled for Starter until the commercial decision', () => {
    expect(isVideoPackAvailable('starter')).toBe(false);
  });
  it('is enabled for Business and Enterprise, and stays configurable', () => {
    expect(isVideoPackAvailable('business')).toBe(true);
    expect(isVideoPackAvailable('enterprise')).toBe(true);
    expect(
      isVideoPackAvailable('starter', {
        packPurchaseEnabledForPlans: ['starter'],
      }),
    ).toBe(true);
  });
});
