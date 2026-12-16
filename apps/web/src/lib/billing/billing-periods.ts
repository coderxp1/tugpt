/**
 * Billing periods — app-side layer (Agent 1, ChatGPT-review follow-on,
 * 2026-12-15).
 *
 * WHY THIS MODULE EXISTS
 *
 * ChatGPT's ruling on the Wave 5 entitlement work: the base meter
 * counter's calendar-date boundary is a potential BLOCKER to
 * commercial activation, not a documentation item. Verified in
 * source, the defect is concrete:
 *
 *   - `organization_subscriptions` DECLARES a contractual period
 *     (`current_period_start` / `current_period_end`, migration
 *     20260903000001), but they are DATEs with no cycle, no anchor
 *     instant, and nothing that advances them at rollover.
 *   - The base meter never reads them. For `ai_drafts`,
 *     `private.current_entitlement_usage` sums the
 *     `draft_usage_tracking` row whose [period_start, period_end)
 *     contains CURRENT_DATE — and those rows are minted by the
 *     draft quota lifecycle (migration 20260826000001) as CALENDAR
 *     MONTHS via `date_trunc('month', CURRENT_DATE)`, compared in
 *     the database session's timezone.
 *   - Net effect: an organization whose subscription starts on the
 *     15th has its allowance reset on the 1st. Migration 041's
 *     reservations capture the subscription row's period and
 *     period-filter held units (the F3 fix), which is correct
 *     attribution GIVEN correct period fields — but the fields
 *     themselves are decoupled from the contract.
 *
 * WHAT THIS MODULE IS
 *
 * The reference arithmetic and the evaluation-layer rule, in pure
 * functions over ISO 8601 UTC instants:
 *
 *   - A subscription carries an explicit period context: its cycle
 *     (monthly / annual), the anchor instant it started, and the
 *     current period as a half-open [start, end) pair of UTC
 *     instants. Boundaries are computed FROM THE ANCHOR every time
 *     (never by adding to the previous boundary), with the anchor
 *     day clamped to the target month's length — Jan 31 anchors to
 *     Feb 28 and back to Mar 31; a Feb 29 annual anchor lands on
 *     Feb 28 in common years and Feb 29 again in leap years.
 *   - All arithmetic uses UTC accessors and epoch milliseconds
 *     only. Local time is never consulted, so the host or session
 *     timezone cannot move a boundary.
 *   - Meter evaluation is keyed to the subscription period:
 *     `usageInPeriod` sums timestamped usage whose occurrence
 *     instant falls in the period, and `withPeriodScopedUsage`
 *     feeds that figure into the EXISTING `decideEntitlement`, so
 *     there is still exactly one decision function (the
 *     entitlements module's warning against a second, drifting
 *     decision copy is respected: this module computes the `used`
 *     input, it does not re-decide).
 *   - The database counter is BRIDGED, not trusted blindly:
 *     `assessBaseMeterAlignment` compares the tracking row's
 *     calendar bounds against the subscription period's UTC dates.
 *     Evaluation may rely on the database figure only when the two
 *     are aligned; when they are not, period-scoped event sums are
 *     the evaluation figure and the database counter is display
 *     only. Until the database migration (spec'd in
 *     ACCOUNTING-ARCHITECTURE-V2 §4 item 8, identifier to be
 *     assigned by the coordinator) makes the meter itself read the
 *     subscription period, enforce mode must not bind commercially
 *     on meter metrics — the reservation path still reads the base
 *     counter in the database, and no app-layer rule can re-bucket
 *     a single stored integer.
 *
 * MID-CYCLE PLAN CHANGES — THE POLICY
 *
 * A plan change is not a renewal. The anchor and the current
 * period's boundaries DO NOT MOVE; usage already consumed in the
 * period carries over in full; the new plan's allowance applies
 * from the change instant. Allowances are counts, not money, so
 * they are NOT prorated: prorating a count would invent fractional
 * entitlements nobody decided. On a downgrade below current usage,
 * nothing is clawed back; further consumption is simply denied
 * until the period rolls. Price proration is not computed anywhere
 * in this module — no prices exist (the catalogue ships empty and
 * the payment provider is an open owner decision), and inventing
 * amounts is out of bounds.
 *
 * COMPOSITION WITH ACCOUNTING
 *
 * A usage event is attributed to the period containing its
 * OCCURRENCE instant (when the work was submitted / reserved),
 * never the instant its provider completion is reconciled. A job
 * that completes late — after TTL, after rollover — reconciles
 * into its original period, carrying the price-book version stamp
 * it was recorded under (accounting.ts `stampPriceBookVersion`);
 * `reconcileLateCompletion` returns both attributions together so
 * neither can be recomputed from "now" or from the current book.
 *
 * Nothing here activates billing, seeds a price, or enforces
 * anything. Enforcement mode continues to live in entitlements.ts
 * and defaults off.
 */

import {
  computeStampedWeightedUnits,
  type VersionedUsageEvent,
} from './accounting';
import type { ResolvedEntitlement } from './entitlements';

export type BillingCycle = 'monthly' | 'annual';

/**
 * One billing period: half-open [start, end) over UTC instants,
 * `index` counting from the anchor (period 0 starts at the anchor).
 */
export interface BillingPeriod {
  readonly index: number;
  /** ISO 8601 UTC instant, inclusive. */
  readonly start: string;
  /** ISO 8601 UTC instant, exclusive. */
  readonly end: string;
}

/**
 * The period context a subscription carries into entitlement
 * evaluation: the cycle, the anchor instant the subscription
 * began, and the period currently in force.
 */
export interface SubscriptionPeriodContext {
  readonly cycle: BillingCycle;
  /** ISO 8601 UTC instant the subscription started (period 0 start). */
  readonly anchorStart: string;
  readonly currentPeriod: BillingPeriod;
}

interface AnchorParts {
  readonly year: number;
  readonly month: number; // 0-based, UTC
  readonly day: number; // 1-based, UTC
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly ms: number;
}

/**
 * Parse an ISO 8601 INSTANT. A bare date ('2026-12-15') is rejected
 * on purpose: a date has no UTC-safe instant meaning — reading one
 * as midnight in some local zone is exactly the defect this module
 * exists to remove — so callers must supply the instant explicitly.
 */
function parseInstant(value: string, field: string): number {
  if (typeof value !== 'string' || !value.includes('T')) {
    throw new Error(
      `billing-periods: ${field} must be an ISO 8601 instant with a time component, got ${JSON.stringify(value)}`,
    );
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new Error(
      `billing-periods: ${field} is not a parseable instant: ${JSON.stringify(value)}`,
    );
  }
  return ms;
}

function anchorParts(anchorStart: string): AnchorParts {
  const d = new Date(parseInstant(anchorStart, 'anchorStart'));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(),
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    ms: d.getUTCMilliseconds(),
  };
}

function daysInUtcMonth(year: number, month: number): number {
  // Day 0 of the next month is the last day of this one.
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/**
 * The instant at which period `index` begins, computed from the
 * anchor (never from the previous boundary, so clamping cannot
 * drift): advance the anchor's year/month by the cycle, clamp the
 * anchor day to the target month's length, keep the anchor's UTC
 * time of day.
 */
function boundaryMs(parts: AnchorParts, cycle: BillingCycle, index: number): number {
  const monthsPerPeriod = cycle === 'monthly' ? 1 : 12;
  const totalMonths = parts.year * 12 + parts.month + monthsPerPeriod * index;
  const year = Math.floor(totalMonths / 12);
  const month = totalMonths - year * 12;
  const day = Math.min(parts.day, daysInUtcMonth(year, month));
  return Date.UTC(year, month, day, parts.hour, parts.minute, parts.second, parts.ms);
}

function toPeriod(parts: AnchorParts, cycle: BillingCycle, index: number): BillingPeriod {
  return {
    index,
    start: new Date(boundaryMs(parts, cycle, index)).toISOString(),
    end: new Date(boundaryMs(parts, cycle, index + 1)).toISOString(),
  };
}

/** The period with the given index for a subscription anchored at `anchorStart`. */
export function billingPeriodAt(
  anchorStart: string,
  cycle: BillingCycle,
  index: number,
): BillingPeriod {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error(`billing-periods: period index must be a non-negative integer, got ${index}`);
  }
  return toPeriod(anchorParts(anchorStart), cycle, index);
}

/**
 * The period containing instant `at`. An instant exactly on a
 * boundary belongs to the period that STARTS there (half-open
 * intervals). Instants before the anchor are rejected: a
 * subscription has no period before it starts, and silently
 * returning period 0 would attribute pre-subscription usage to it.
 */
export function periodContaining(
  anchorStart: string,
  cycle: BillingCycle,
  at: string,
): BillingPeriod {
  const parts = anchorParts(anchorStart);
  const atMs = parseInstant(at, 'at');
  if (atMs < boundaryMs(parts, cycle, 0)) {
    throw new Error(
      `billing-periods: instant ${at} precedes the subscription anchor ${anchorStart}`,
    );
  }
  // Estimate from the whole-month distance, then correct by at most
  // a step or two: the estimate can only be off where the anchor
  // day / time of day shifts the boundary within the target month.
  const atDate = new Date(atMs);
  const monthDistance =
    (atDate.getUTCFullYear() - parts.year) * 12 + (atDate.getUTCMonth() - parts.month);
  const monthsPerPeriod = cycle === 'monthly' ? 1 : 12;
  let index = Math.max(0, Math.floor(monthDistance / monthsPerPeriod));
  while (boundaryMs(parts, cycle, index + 1) <= atMs) index += 1;
  while (boundaryMs(parts, cycle, index) > atMs) index -= 1;
  return toPeriod(parts, cycle, index);
}

/** Build the period context for a subscription, as of instant `at`. */
export function subscriptionPeriodContext(input: {
  readonly anchorStart: string;
  readonly cycle: BillingCycle;
  readonly at: string;
}): SubscriptionPeriodContext {
  return {
    cycle: input.cycle,
    anchorStart: input.anchorStart,
    currentPeriod: periodContaining(input.anchorStart, input.cycle, input.at),
  };
}

/**
 * The same context rolled forward (or to any instant): renewal is
 * just re-evaluating which period contains `at` — the anchor and
 * cycle never change, so a mid-month anchor renews mid-month
 * forever.
 */
export function refreshPeriodContext(
  context: SubscriptionPeriodContext,
  at: string,
): SubscriptionPeriodContext {
  return {
    ...context,
    currentPeriod: periodContaining(context.anchorStart, context.cycle, at),
  };
}

/** Half-open membership: start inclusive, end exclusive. */
export function isWithinPeriod(period: BillingPeriod, at: string): boolean {
  const atMs = parseInstant(at, 'at');
  return (
    atMs >= parseInstant(period.start, 'period.start') &&
    atMs < parseInstant(period.end, 'period.end')
  );
}

/** A timestamped unit of metered usage, for period-scoped evaluation. */
export interface PeriodUsageEvent {
  /** ISO 8601 UTC instant the usage OCCURRED (submission / reservation). */
  readonly occurredAt: string;
  readonly units: number;
}

/**
 * Usage attributable to `period`: the sum over events whose
 * occurrence instant falls in [start, end). This is the figure
 * meter evaluation must use — keyed to the subscription period,
 * not to the calendar month the database counter happens to read.
 */
export function usageInPeriod(
  events: readonly PeriodUsageEvent[],
  period: BillingPeriod,
): number {
  const startMs = parseInstant(period.start, 'period.start');
  const endMs = parseInstant(period.end, 'period.end');
  let total = 0;
  for (const e of events) {
    if (!Number.isFinite(e.units) || e.units < 0) {
      throw new Error(`billing-periods: usage units must be a non-negative number, got ${e.units}`);
    }
    const atMs = parseInstant(e.occurredAt, 'occurredAt');
    if (atMs >= startMs && atMs < endMs) total += e.units;
  }
  return total;
}

export interface PeriodAllowanceEvaluation {
  readonly used: number;
  /** allowance - used; null when the allowance is unlimited. */
  readonly remaining: number | null;
  readonly allowed: boolean;
}

/**
 * The allowance arithmetic over a period-scoped usage figure. Null
 * allowance means unlimited, matching the house convention (never a
 * sentinel integer). The DECISION (granted? source? enforcement
 * mode?) stays in `decideEntitlement`; this is the period-scoped
 * usage input to it, via `withPeriodScopedUsage`.
 */
export function evaluatePeriodAllowance(input: {
  readonly allowance: number | null;
  readonly events: readonly PeriodUsageEvent[];
  readonly period: BillingPeriod;
  readonly additional?: number;
}): PeriodAllowanceEvaluation {
  const additional = input.additional ?? 1;
  if (additional < 0) {
    throw new Error(`billing-periods: negative additional (${additional})`);
  }
  const used = usageInPeriod(input.events, input.period);
  if (input.allowance === null) {
    return { used, remaining: null, allowed: true };
  }
  return {
    used,
    remaining: Math.max(input.allowance - used, 0),
    allowed: used + additional <= input.allowance,
  };
}

/**
 * SUPERSESSION, in the evaluation path: return the resolved
 * entitlement rows with the named metric's `used` replaced by the
 * period-scoped sum, ready for `decideEntitlement`. The database
 * row's calendar-based figure is not consulted for that metric
 * afterwards. Rows for other metrics pass through untouched, and a
 * metric with no row stays absent (unknown metric semantics are
 * the entitlements module's, unchanged).
 */
export function withPeriodScopedUsage(
  rows: readonly ResolvedEntitlement[],
  metric: string,
  events: readonly PeriodUsageEvent[],
  period: BillingPeriod,
): readonly ResolvedEntitlement[] {
  const used = usageInPeriod(events, period);
  return rows.map((row) => (row.metric === metric ? { ...row, used } : row));
}

export interface BaseMeterAlignment {
  readonly aligned: boolean;
  /**
   * Why: 'aligned' when the tracking row's bounds are exactly the
   * subscription period's UTC calendar dates; otherwise the
   * specific mismatch, stated for the operator.
   */
  readonly reason: string;
}

function utcDateOf(isoInstant: string): string {
  return new Date(parseInstant(isoInstant, 'period bound')).toISOString().slice(0, 10);
}

/**
 * THE BRIDGE to the existing database counter. The meter reads a
 * `draft_usage_tracking` row bounded by DATEs; those bounds are the
 * subscription period's bounds ONLY when the lifecycle happened to
 * mint a row for the same window. Alignment is therefore a checked
 * fact, not an assumption: it holds exactly when the tracking
 * row's [start, end) dates equal the subscription period's UTC
 * start and end dates (which in turn requires the period to begin
 * and end at UTC midnight — a mid-day anchor can never align with
 * a DATE-bounded row, and that is stated rather than rounded away).
 *
 * When this returns aligned=false, the database `used` figure must
 * not be used for meter evaluation: use `usageInPeriod` over
 * timestamped records instead. The counter remains what the
 * Dashboard displays and what migration 041's reserve path adds
 * held units to, which is why the durable fix is the database
 * migration in ACCOUNTING-ARCHITECTURE-V2 §4 item 8, not this
 * check.
 */
export function assessBaseMeterAlignment(input: {
  /** DATE (yyyy-mm-dd) bounds of the tracking row the meter would read. */
  readonly trackingPeriodStart: string;
  readonly trackingPeriodEnd: string;
  readonly period: BillingPeriod;
}): BaseMeterAlignment {
  const periodStartDate = utcDateOf(input.period.start);
  const periodEndDate = utcDateOf(input.period.end);
  const startsAtMidnight = input.period.start.endsWith('T00:00:00.000Z');
  const endsAtMidnight = input.period.end.endsWith('T00:00:00.000Z');
  if (!startsAtMidnight || !endsAtMidnight) {
    return {
      aligned: false,
      reason:
        'subscription period is not bounded by UTC midnights, so no DATE-bounded tracking row can represent it',
    };
  }
  if (
    input.trackingPeriodStart === periodStartDate &&
    input.trackingPeriodEnd === periodEndDate
  ) {
    return { aligned: true, reason: 'tracking row bounds equal the subscription period' };
  }
  return {
    aligned: false,
    reason: `tracking row [${input.trackingPeriodStart}, ${input.trackingPeriodEnd}) does not equal subscription period [${periodStartDate}, ${periodEndDate})`,
  };
}

export interface PlanChangeOutcome {
  /** The change instant; the new allowance applies from here. */
  readonly effectiveFrom: string;
  /** UNCHANGED by the change: a plan change is not a renewal. */
  readonly period: BillingPeriod;
  /** Usage already consumed in the period; carries over in full. */
  readonly usedCarriedOver: number;
  /** New allowance minus carried usage; null when unlimited. */
  readonly headroom: number | null;
  /**
   * True when carried usage already meets or exceeds the new
   * allowance (a downgrade): nothing is clawed back, but further
   * consumption is denied until the period rolls.
   */
  readonly overAllowance: boolean;
}

/**
 * A mid-cycle plan change, under the policy stated in the module
 * header: boundaries and anchor unmoved, usage carried over, the
 * new allowance effective immediately, no proration of counts and
 * no price arithmetic anywhere.
 */
export function applyPlanChange(input: {
  readonly context: SubscriptionPeriodContext;
  readonly changeAt: string;
  readonly newAllowance: number | null;
  readonly events: readonly PeriodUsageEvent[];
}): PlanChangeOutcome {
  if (!isWithinPeriod(input.context.currentPeriod, input.changeAt)) {
    throw new Error(
      `billing-periods: plan change at ${input.changeAt} is outside the current period ` +
        `[${input.context.currentPeriod.start}, ${input.context.currentPeriod.end})`,
    );
  }
  const used = usageInPeriod(input.events, input.context.currentPeriod);
  return {
    effectiveFrom: input.changeAt,
    period: input.context.currentPeriod,
    usedCarriedOver: used,
    headroom:
      input.newAllowance === null ? null : Math.max(input.newAllowance - used, 0),
    overAllowance: input.newAllowance !== null && used >= input.newAllowance,
  };
}

/** A price-book-stamped usage event with its occurrence instant. */
export interface PeriodAttributedUsageEvent extends VersionedUsageEvent {
  /** ISO 8601 UTC instant the usage OCCURRED (submission / reservation). */
  readonly occurredAt: string;
}

/** The period a usage event accounts to: the one containing its occurrence. */
export function attributeEventToPeriod(
  event: Pick<PeriodAttributedUsageEvent, 'occurredAt'>,
  context: Pick<SubscriptionPeriodContext, 'anchorStart' | 'cycle'>,
): BillingPeriod {
  return periodContaining(context.anchorStart, context.cycle, event.occurredAt);
}

export interface LateCompletionReconciliation {
  /** The ORIGINAL period the completion accounts to. */
  readonly period: BillingPeriod;
  /** The price-book version the event was stamped under, carried through. */
  readonly priceBookVersion: string | null;
  /** Weighted units from the event's own stamp; the current book is not consulted. */
  readonly weightedUnits: number | null;
}

/**
 * Late provider completion: a job whose usage occurred in period N
 * but whose provider result is reconciled in a later period still
 * accounts to period N, under its original price-book stamp. The
 * reconciliation instant is accepted (and validated) so callers
 * must state it, but it deliberately plays no part in the
 * attribution — that is the whole rule.
 */
export function reconcileLateCompletion(input: {
  readonly event: PeriodAttributedUsageEvent;
  readonly context: Pick<SubscriptionPeriodContext, 'anchorStart' | 'cycle'>;
  readonly reconciledAt: string;
}): LateCompletionReconciliation {
  parseInstant(input.reconciledAt, 'reconciledAt');
  return {
    period: attributeEventToPeriod(input.event, input.context),
    priceBookVersion: input.event.priceBookVersion,
    weightedUnits: computeStampedWeightedUnits(input.event),
  };
}
