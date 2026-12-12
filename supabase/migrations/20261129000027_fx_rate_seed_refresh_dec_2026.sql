-- ===========================================================================
-- FX seed refresh: EUR->USD ECB reference rate, 2026-12-10.
--
-- Migration: 20261129000027_fx_rate_seed_refresh_dec_2026.sql
--
-- WHY THIS EXISTS
--
-- The newest EUR->USD row was the 2026-10-21 rate (1.1234) seeded by
-- 20261022000002. `private.fx_rate_status()` reports a rate stale once
-- it is more than 45 days old (private.fx_rate_max_age_days()); the
-- 2026-10-21 row crossed that threshold on 2026-12-05, and
-- fx_conversion.test.sql S1 — "the seeded rate is not stale" — has
-- failed on every suite run since. Staleness warns and never blocks
-- conversions; the failing assertion is the maintenance signal working
-- as designed, exactly as 20261022000002's header described for its own
-- refresh. This is that maintenance, second occurrence.
--
-- THE RATE
--
-- ECB daily euro reference rate for reference date 2026-12-10:
-- EUR->USD 1.0855, from the ECB's published euro foreign exchange
-- reference rates for 2026-12-10, read on 2026-12-11. Reference date
-- 2026-12-10 rather than the run day because the ECB publishes the
-- current day's rate late in the day — the same reason the original
-- seed carries 2026-09-02 read on 2026-09-03, and the reason a
-- same-day seed would also collide with fx_conversion R5's
-- CURRENT_DATE fixture row.
--
-- SHAPE
--
-- Same guarded insert as both prior seeds: one row, only if that
-- (pair, date) is absent. Rates are never updated in place — a later
-- rate is a new dated row, and `resolve_fx_rate` answers as-of any
-- instant from the rows in force then, so history is not re-priced
-- (fx_conversion R6 keeps asserting the 2026-09-02 rate for a
-- 2026-09-02 instant, and the 2026-10-21 rate keeps governing its own
-- window).
--
-- TESTS ADJUSTED IN THE SAME CHANGE
--
-- Assertions that resolve the NEWEST rate by definition follow it:
-- fx_conversion R2 (1.1234 -> 1.0855), R3 (rate date -> 2026-12-10),
-- C1/C2 (an event recorded now converts at the newest rate: 833 µEUR
-- -> 904 µUSD), S4 (an event 200 days out still converts at the rate
-- in force for it, now this one: 904 µUSD), and multi_currency T2 with
-- its worked figures (req-eur-1 833 µEUR -> 904 µUSD; req-mixed-2
-- 100 µEUR -> 109 µUSD; period total 11180 µUSD). No other assertion
-- moves: dated resolutions are pinned to their own windows.
-- ===========================================================================

INSERT INTO public.fx_rates (base_currency, quote_currency, rate, rate_date, source)
SELECT 'EUR', 'USD', 1.0855000000, '2026-12-10'::date,
       'ECB reference rate, 2026-12-10 (read from the ECB daily reference feed on 2026-12-11)'
WHERE NOT EXISTS (
  SELECT 1 FROM public.fx_rates
  WHERE base_currency = 'EUR' AND quote_currency = 'USD'
    AND rate_date = '2026-12-10'::date
);
