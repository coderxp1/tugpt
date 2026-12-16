/**
 * Token-level accounting — app-side layer (Wave 5, Agent 1).
 *
 * The database ledger already exists and is the source this module
 * reads conceptually: `provider_usage_events` (provider + model AS
 * REPORTED by the adapter, provider_reference, per-user attribution)
 * with `provider_usage_components` (one row per dimension:
 * input_tokens / output_tokens / audio_seconds today) and costs in
 * two columns, estimated (from the `provider_prices` book at write
 * time) and actual (NULL until invoice reconciliation writes it).
 *
 * This module holds the pure accounting rules that do not need a
 * migration:
 *
 *  - aggregation of provider-reported usage by provider, model,
 *    feature and user, with cached tokens tracked as their own
 *    dimension (never folded into input tokens);
 *  - model-specific COST WEIGHTS: relative weighted units computed
 *    from a caller-supplied weight table (the price book's shape).
 *    A component whose dimension has no weight yields null, never
 *    an invented rate. This module contains NO provider prices.
 *  - reconciliation: provider-reported (actual) usage is the source
 *    of truth; estimates are compared against it and the variance
 *    is reported, never silently overwritten.
 *  - organization spending limits: state (ok / alert / exhausted)
 *    evaluated against actual cost where present, else estimated,
 *    with the basis labelled on the result.
 *  - prepaid credit balances: image generations and HeyGen video
 *    credits are SEPARATE balance kinds by construction (a keyed
 *    record over a two-member union); a debit against one can
 *    never touch the other, and a balance can never go negative.
 *  - video eligibility: a configurable entitlement flag. Starter
 *    video is DISABLED until the final commercial decision (paul,
 *    2026-12-15); while disabled, no code path in this module
 *    reports Starter video packs as available.
 *
 * Nothing here activates billing, seeds a price, or enforces
 * anything. Enforcement mode continues to live in entitlements.ts
 * and defaults off.
 */

export type UsageDimension =
  | 'input_tokens'
  | 'output_tokens'
  | 'cached_input_tokens'
  | 'audio_seconds';

export type UsageBasis = 'reported' | 'estimated' | 'unavailable';

export interface UsageComponentInput {
  readonly dimension: UsageDimension;
  readonly quantity: number;
}

export interface UsageEventInput {
  readonly provider: string;
  /** The model that ANSWERED, as reported by the adapter. */
  readonly model: string | null;
  readonly feature: string;
  readonly userId: string | null;
  readonly basis: UsageBasis;
  readonly components: readonly UsageComponentInput[];
  /** Micro-units of currency; null when the basis carries none. */
  readonly estimatedCostMicros: number | null;
  /** Provider-reported actual cost; null until reconciled. */
  readonly actualCostMicros: number | null;
}

export interface DimensionTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly audioSeconds: number;
}

const EMPTY_TOTALS: DimensionTotals = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  audioSeconds: 0,
};

function addComponents(
  totals: DimensionTotals,
  components: readonly UsageComponentInput[],
): DimensionTotals {
  let { inputTokens, outputTokens, cachedInputTokens, audioSeconds } = totals;
  for (const c of components) {
    switch (c.dimension) {
      case 'input_tokens':
        inputTokens += c.quantity;
        break;
      case 'output_tokens':
        outputTokens += c.quantity;
        break;
      case 'cached_input_tokens':
        cachedInputTokens += c.quantity;
        break;
      case 'audio_seconds':
        audioSeconds += c.quantity;
        break;
    }
  }
  return { inputTokens, outputTokens, cachedInputTokens, audioSeconds };
}

export interface UsageAggregate extends DimensionTotals {
  readonly events: number;
  readonly reportedEvents: number;
  readonly estimatedEvents: number;
  readonly unavailableEvents: number;
  readonly estimatedCostMicros: number;
  /** Null when NO event in the group carries an actual cost yet. */
  readonly actualCostMicros: number | null;
}

function aggregate(events: readonly UsageEventInput[]): UsageAggregate {
  let totals: DimensionTotals = EMPTY_TOTALS;
  let reported = 0;
  let estimated = 0;
  let unavailable = 0;
  let estCost = 0;
  let actCost: number | null = null;
  for (const e of events) {
    totals = addComponents(totals, e.components);
    if (e.basis === 'reported') reported += 1;
    else if (e.basis === 'estimated') estimated += 1;
    else unavailable += 1;
    estCost += e.estimatedCostMicros ?? 0;
    if (e.actualCostMicros !== null) {
      actCost = (actCost ?? 0) + e.actualCostMicros;
    }
  }
  return {
    ...totals,
    events: events.length,
    reportedEvents: reported,
    estimatedEvents: estimated,
    unavailableEvents: unavailable,
    estimatedCostMicros: estCost,
    actualCostMicros: actCost,
  };
}

/** Aggregate usage by provider + model (the cost-weight axis). */
export function summarizeUsageByModel(
  events: readonly UsageEventInput[],
): ReadonlyMap<string, UsageAggregate> {
  const groups = new Map<string, UsageEventInput[]>();
  for (const e of events) {
    const key = `${e.provider}::${e.model ?? '(provider-level)'}`;
    const list = groups.get(key) ?? [];
    list.push(e);
    groups.set(key, list);
  }
  const out = new Map<string, UsageAggregate>();
  for (const [key, list] of groups) out.set(key, aggregate(list));
  return out;
}

/** Aggregate usage per user (per-user reporting beside org totals). */
export function summarizeUsageByUser(
  events: readonly UsageEventInput[],
): ReadonlyMap<string, UsageAggregate> {
  const groups = new Map<string, UsageEventInput[]>();
  for (const e of events) {
    const key = e.userId ?? '(unattributed)';
    const list = groups.get(key) ?? [];
    list.push(e);
    groups.set(key, list);
  }
  const out = new Map<string, UsageAggregate>();
  for (const [key, list] of groups) out.set(key, aggregate(list));
  return out;
}

/**
 * Model-specific cost weights. `weights` maps a dimension to its
 * relative weight for ONE provider+model (from the price book).
 * Returns weighted units, or null when any present dimension has
 * no weight: a partial weighting presented as a total would be an
 * invented rate.
 */
export type CostWeights = Partial<Record<UsageDimension, number>>;

export function computeWeightedUnits(
  totals: DimensionTotals,
  weights: CostWeights,
): number | null {
  const present: Array<[number, UsageDimension]> = [
    [totals.inputTokens, 'input_tokens'],
    [totals.outputTokens, 'output_tokens'],
    [totals.cachedInputTokens, 'cached_input_tokens'],
    [totals.audioSeconds, 'audio_seconds'],
  ];
  let sum = 0;
  for (const [qty, dim] of present) {
    if (qty === 0) continue;
    const w = weights[dim];
    if (w === undefined) return null;
    sum += qty * w;
  }
  return sum;
}

/**
 * Reconciliation: provider-reported usage is the source of truth.
 * Compares estimated vs actual cost for the same scope and reports
 * the signed variance; a scope with no actuals yet reconciles to
 * null, not to zero variance.
 */
export interface ReconciliationResult {
  readonly estimatedCostMicros: number;
  readonly actualCostMicros: number;
  readonly varianceMicros: number;
  /** Signed fraction of estimate; null when the estimate is 0. */
  readonly varianceFraction: number | null;
}

export function reconcileUsage(
  agg: UsageAggregate,
): ReconciliationResult | null {
  if (agg.actualCostMicros === null) return null;
  const variance = agg.actualCostMicros - agg.estimatedCostMicros;
  return {
    estimatedCostMicros: agg.estimatedCostMicros,
    actualCostMicros: agg.actualCostMicros,
    varianceMicros: variance,
    varianceFraction:
      agg.estimatedCostMicros === 0
        ? null
        : variance / agg.estimatedCostMicros,
  };
}

/** Organization spending limit evaluation. */
export type SpendingState = 'ok' | 'alert' | 'exhausted';

export interface SpendingEvaluation {
  readonly state: SpendingState;
  readonly limitMicros: number;
  readonly spentMicros: number;
  /** Which figure the evaluation used: actuals win over estimates. */
  readonly basis: 'actual' | 'estimated';
  readonly remainingMicros: number;
  /** Thresholds (fractions of the limit) at or past which state=alert. */
  readonly alertThresholds: readonly number[];
}

export function evaluateSpendingLimit(input: {
  readonly limitMicros: number;
  readonly actualCostMicros: number | null;
  readonly estimatedCostMicros: number;
  readonly alertThresholds?: readonly number[];
}): SpendingEvaluation {
  const thresholds = input.alertThresholds ?? [0.8, 0.95];
  const basis: 'actual' | 'estimated' =
    input.actualCostMicros !== null ? 'actual' : 'estimated';
  const spent =
    input.actualCostMicros !== null
      ? input.actualCostMicros
      : input.estimatedCostMicros;
  const remaining = Math.max(0, input.limitMicros - spent);
  let state: SpendingState = 'ok';
  if (spent >= input.limitMicros) state = 'exhausted';
  else if (thresholds.some((t) => spent >= t * input.limitMicros))
    state = 'alert';
  return {
    state,
    limitMicros: input.limitMicros,
    spentMicros: spent,
    basis,
    remainingMicros: remaining,
    alertThresholds: thresholds,
  };
}

/**
 * Prepaid credit balances. Image generations and HeyGen video
 * credits are separate kinds with separate units and cost drivers;
 * the keyed record makes a combined balance unrepresentable.
 */
export type PrepaidBalanceKind = 'image_generations' | 'heygen_video_credits';

export type PrepaidBalances = Readonly<Record<PrepaidBalanceKind, number>>;

export interface BalanceDebit {
  readonly ok: boolean;
  readonly balances: PrepaidBalances;
  /** Units short when ok=false; 0 on success. Balances never go negative. */
  readonly shortfall: number;
}

export function debitPrepaidBalance(
  balances: PrepaidBalances,
  kind: PrepaidBalanceKind,
  units: number,
): BalanceDebit {
  if (!Number.isInteger(units) || units <= 0) {
    return { ok: false, balances, shortfall: units };
  }
  const available = balances[kind];
  if (units > available) {
    return { ok: false, balances, shortfall: units - available };
  }
  return {
    ok: true,
    balances: { ...balances, [kind]: available - units },
    shortfall: 0,
  };
}

/**
 * Video eligibility (paul, 2026-12-15): configurable, and DISABLED
 * for Starter until the final commercial decision. While disabled,
 * Starter video packs are not available through any path that
 * consults this configuration. No price is attached here.
 */
export interface VideoEligibilityConfig {
  /** Plan keys for which purchasing video credit packs is enabled. */
  readonly packPurchaseEnabledForPlans: readonly string[];
}

export const DEFAULT_VIDEO_ELIGIBILITY: VideoEligibilityConfig = {
  // Starter deliberately absent: disabled until the commercial decision.
  packPurchaseEnabledForPlans: ['business', 'enterprise'],
};

export function isVideoPackAvailable(
  planKey: string,
  config: VideoEligibilityConfig = DEFAULT_VIDEO_ELIGIBILITY,
): boolean {
  return config.packPurchaseEnabledForPlans.includes(planKey);
}

/**
 * Price-book VERSIONING (ChatGPT review follow-on, 2026-12-15).
 *
 * The database ledger freezes the rate VALUE: each usage component
 * copies `unit_price` from `provider_prices` at write time and its
 * `cost_micros` is computed then, so a later price change cannot
 * re-price a stored component. What the ledger does NOT capture
 * is version IDENTITY: no component or event records WHICH
 * `provider_prices` row (its id, effective window, or `source`)
 * produced it, and the price book itself permits in-place updates.
 * And at this app layer, `computeWeightedUnits` accepts whatever
 * weights the caller passes TODAY, so any report that recomputes
 * historical totals from the current book silently rewrites
 * history when a weight changes.
 *
 * The capture rule implemented here: a usage record is STAMPED at
 * record time (and the stamp is carried through reconciliation)
 * with the price-book version identifier and a frozen snapshot of
 * the weights that applied to it. Historical cost is thereafter
 * computed ONLY from the stamp, never from the current book.
 *
 * Resolution rules (mirroring `private.resolve_provider_price_row`):
 *  - the exact provider+model entry beats the provider-level entry
 *    (model === null in the book);
 *  - a present dimension with no weight in the resolved entry
 *    yields null, never an invented rate;
 *  - an event whose provider+model resolves to no entry at all is
 *    stamped with a null version and null weights (unpriced is a
 *    visible state, not a zero).
 */
export interface PriceBook {
  /** Identifier of this version of the book, e.g. its revision id. */
  readonly version: string;
  /**
   * Weights keyed by `${provider}::${model}`; the provider-level
   * fallback for a provider is keyed `${provider}::*`.
   */
  readonly weightsByKey: Readonly<Record<string, CostWeights>>;
}

export interface VersionedUsageEvent extends UsageEventInput {
  /** Price-book version in force when this record was stamped. */
  readonly priceBookVersion: string | null;
  /** Frozen copy of the weights resolved for this record. */
  readonly weightSnapshot: CostWeights | null;
}

function resolveWeights(
  book: PriceBook,
  provider: string,
  model: string | null,
): CostWeights | null {
  const exact =
    model === null ? undefined : book.weightsByKey[`${provider}::${model}`];
  const resolved = exact ?? book.weightsByKey[`${provider}::*`];
  if (resolved === undefined) return null;
  // Copy, so later mutation of the book cannot reach into the stamp.
  return { ...resolved };
}

/**
 * Stamp a usage event with the price-book version and the weights
 * that apply to it under `book`. The stamp is a snapshot: changing
 * the book afterwards, even mutating the same object, cannot alter
 * what this record later computes to.
 */
export function stampPriceBookVersion(
  event: UsageEventInput,
  book: PriceBook,
): VersionedUsageEvent {
  const weights = resolveWeights(book, event.provider, event.model);
  return {
    ...event,
    priceBookVersion: weights === null ? null : book.version,
    weightSnapshot: weights === null ? null : Object.freeze(weights),
  };
}

/**
 * Weighted units for a STAMPED record, computed only from its own
 * snapshot. This is the only sanctioned way to (re)compute the
 * weighted cost of a historical record: the current price book is
 * not an input, so a rate change today cannot rewrite it. Returns
 * null for unstamped or partially weighted records.
 */
export function computeStampedWeightedUnits(
  record: VersionedUsageEvent,
): number | null {
  if (record.weightSnapshot === null) return null;
  let totals: DimensionTotals = EMPTY_TOTALS;
  totals = addComponents(totals, record.components);
  return computeWeightedUnits(totals, record.weightSnapshot);
}
