-- 20261129000022: D-MEDIA-1 — restore 'submission_uncertain' to the
-- media job status vocabulary.
--
-- DEFECT (found by the hosted concurrency probes, HOSTED-CONCURRENCY-
-- PROBES.md): 20261129000019 §2 dropped the status CHECK on
-- public.media_generation_jobs and re-added it with 'held' but WITHOUT
-- 'submission_uncertain', which 20261129000017 §1 had added two
-- migrations earlier. At the pin, mark_media_submission_uncertain can
-- never store its state — the UPDATE violates the CHECK (23514) — while
-- the one-active partial index still lists the state, so the schema is
-- internally inconsistent and the whole uncertain-submission protection
-- flow (Batch 05) is unreachable.
--
-- THE FULL STATUS SET, derived from every definition in the chain and
-- confirmed against both code enums (packages/database/src/types.ts
-- media_generation_jobs.status; apps/web MediaJobStatus) — the new
-- CHECK is exactly this union, no status added, none removed:
--
--   queued, processing, completed, skipped, cancelled, dead_lettered
--       — the base vocabulary, 20260927000001 (table creation).
--   submission_uncertain
--       — added by 20261129000017 §1; dropped in error by
--         20261129000019 §2; restored here.
--   held
--       — added by 20261129000019 §2; retained.
--
-- The one-active partial index needs no change: 20261129000017 already
-- covers ('queued', 'processing', 'submission_uncertain'), and 'held'
-- is deliberately NOT an active status (a parked job never blocks the
-- organization's next render — 20261129000019's design, preserved).
--
-- The sandbox shape of this correction (probe record, correction R1 —
-- the union of the 17 and 19 vocabularies) was verified live: with it,
-- the H4/H4b uncertain-submission probes reach the state and pass.

ALTER TABLE public.media_generation_jobs
  DROP CONSTRAINT IF EXISTS media_generation_jobs_status_check;

ALTER TABLE public.media_generation_jobs
  ADD CONSTRAINT media_generation_jobs_status_check
  CHECK (status IN (
    'queued', 'processing', 'completed', 'skipped', 'cancelled',
    'dead_lettered', 'submission_uncertain', 'held'
  ));
