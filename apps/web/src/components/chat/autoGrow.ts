/**
 * Composer auto-grow (F-9): how tall the message textarea should be for the
 * text it currently holds.
 *
 * The height decision is this pure function so it can be unit-tested without
 * a layout engine (jsdom reports scrollHeight 0 and no line-height, which is
 * why F-9 was deferred in round 3). The component measures the real values
 * in the browser, asks here, and applies the answer; CSS keeps its own
 * max-height as a second, independent cap.
 *
 * `scrollHeight` and the returned height are both CSS pixels of the
 * textarea's border-box height contribution: scrollHeight already includes
 * the vertical padding, so the row caps are lineHeight*rows + paddingY.
 */
export interface AutoGrowMetrics {
  readonly lineHeight: number;
  readonly maxRows: number;
  readonly minRows?: number;
  readonly paddingY?: number;
}

export function autoGrowHeight(scrollHeight: number, m: AutoGrowMetrics): number {
  const paddingY = m.paddingY ?? 0;
  const minRows = m.minRows ?? 1;
  const floor = m.lineHeight * minRows + paddingY;
  if (!Number.isFinite(m.lineHeight) || m.lineHeight <= 0) return Number.isFinite(scrollHeight) ? scrollHeight : 0;
  if (!Number.isFinite(scrollHeight)) return floor;
  const cap = m.lineHeight * m.maxRows + paddingY;
  return Math.min(Math.max(scrollHeight, floor), cap);
}
