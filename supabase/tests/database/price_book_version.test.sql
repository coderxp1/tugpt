-- price_book_version.test.sql
--
-- Price-book version capture (20261129000042) — a usage record must say
-- WHICH price produced it, not only what the price was.
--
-- Four claims, mirroring the migration's four moving parts.
--
-- IDENTITY IS STAMPED AT RECORD TIME (I1-I9). record_provider_usage writes
-- the resolved provider_prices row id onto each component and derives the
-- event's price_book_version from those ids. I7 recomputes the expected
-- version from the FIXTURE price ids, not from the components, so the
-- derivation is checked against an independent computation rather than
-- against itself.
--
-- A LATER RATE CHANGE MOVES NOTHING (H1-H6). Closing the old window and
-- inserting a dearer row is the only legal way to change a rate after 042.
-- The historical event keeps its cost, its version and its component ids;
-- the resolver asked as-of the old instant still returns the old row, and
-- asked as-of a new instant returns the new one (the positive control —
-- without it, "history did not move" could pass because nothing moved at
-- all).
--
-- IN-PLACE REPRICING IS REFUSED (G1-G2). The trigger rejects a unit_price
-- UPDATE with P3G06, while a provenance correction to the same row is
-- allowed: the guard refuses repricing, not editing.
--
-- UNPRICED MEANS UNIDENTIFIED, NEVER ZERO (U1-U9). A component with no
-- price carries a NULL provider_price_id and an event with no priced
-- component carries a NULL version. A MIXED event (one priced, one
-- unpriced dimension) keeps its total NULL — the standing unpriced rule —
-- but its version is derived from the priced subset, because those
-- components really were priced by an identifiable row.
--
-- RECONCILIATION INHERITS THE VERSION (R1-R5). Writing actuals without
-- naming a version stamps the event's own price_book_version beside them;
-- an explicitly named version is respected; a version cannot be stored
-- without actuals (23514); and reconciling an unpriced event leaves its
-- actual version NULL — its actuals carry no book identity because its
-- estimate never had one.

BEGIN;
SELECT plan(36);

-- --- Fixtures ---------------------------------------------------------------

INSERT INTO public.organizations (id, name, slug) VALUES
  ('bbbbbbbb-0042-0000-0000-000000000001', 'Version Test Org', 'version-test');

INSERT INTO public.provider_prices
  (provider, model, dimension, unit_price, source, effective_from)
VALUES
  ('pbprov', 'model-a', 'input_tokens',  0.0000100000,
   'fixture: round input rate for version tests', '2020-01-01'),
  ('pbprov', 'model-a', 'output_tokens', 0.0000300000,
   'fixture: round output rate for version tests', '2020-01-01');

CREATE TEMP TABLE pb_fixture AS
  SELECT dimension, id AS price_id
  FROM public.provider_prices
  WHERE provider = 'pbprov' AND model = 'model-a';

-- --- S: shape -----------------------------------------------------------------

SELECT has_column('public', 'provider_usage_components', 'provider_price_id',
  'S1: components carry the price row identity');
SELECT has_column('public', 'provider_usage_events', 'price_book_version',
  'S2: events carry the price-book version');
SELECT has_column('public', 'provider_usage_events', 'actual_price_book_version',
  'S3: events carry the version their actuals were reconciled under');

-- --- I: identity is stamped at record time ------------------------------------

SELECT is(
  (SELECT price_id FROM private.resolve_provider_price_row(
     'pbprov', 'model-a', 'input_tokens', '2021-06-01'::timestamptz)),
  (SELECT price_id FROM pb_fixture WHERE dimension = 'input_tokens'),
  'I1: the resolver returns the price row id');

SELECT is(
  (SELECT effective_from FROM private.resolve_provider_price_row(
     'pbprov', 'model-a', 'input_tokens', '2021-06-01'::timestamptz)),
  '2020-01-01'::timestamptz,
  'I2: and its effective_from');

SELECT is(
  (SELECT source FROM private.resolve_provider_price_row(
     'pbprov', 'model-a', 'input_tokens', '2021-06-01'::timestamptz)),
  'fixture: round input rate for version tests',
  'I3: and its source');

SELECT lives_ok(
  $$SELECT private.record_provider_usage(
      'bbbbbbbb-0042-0000-0000-000000000001', 'text', 'pbprov', 'model-a',
      '{"input_tokens": 1200, "output_tokens": 340}'::jsonb,
      NULL, 'pb-req-1', NULL, NULL, '{}'::jsonb,
      '2021-06-01T00:00:00Z'::timestamptz)$$,
  'I4: a priced call records');

SELECT is(
  (SELECT c.provider_price_id FROM public.provider_usage_components c
     JOIN public.provider_usage_events e ON e.id = c.event_id
    WHERE e.request_id = 'pb-req-1' AND c.dimension = 'input_tokens'),
  (SELECT price_id FROM pb_fixture WHERE dimension = 'input_tokens'),
  'I5: the input component is stamped with the input price row');

SELECT is(
  (SELECT c.provider_price_id FROM public.provider_usage_components c
     JOIN public.provider_usage_events e ON e.id = c.event_id
    WHERE e.request_id = 'pb-req-1' AND c.dimension = 'output_tokens'),
  (SELECT price_id FROM pb_fixture WHERE dimension = 'output_tokens'),
  'I6: the output component is stamped with the output price row');

-- The expected version, computed from the fixture ids alone.
CREATE TEMP TABLE pb_expected AS
  SELECT 'pb1:' || pg_catalog.md5(pg_catalog.string_agg(x, ',' ORDER BY x)) AS version
  FROM (SELECT price_id::text AS x FROM pb_fixture) s;

SELECT is(
  (SELECT price_book_version FROM public.provider_usage_events
    WHERE request_id = 'pb-req-1'),
  (SELECT version FROM pb_expected),
  'I7: the event version is the derivation over exactly its two price ids');

SELECT is(
  (SELECT price_book_version FROM public.provider_usage_events
    WHERE request_id = 'pb-req-1'),
  private.price_book_version_for_event(
    (SELECT id FROM public.provider_usage_events WHERE request_id = 'pb-req-1')),
  'I8: and it equals a fresh derivation from the stamped components — '
  'the stored value is reproducible from the ids alone');

SELECT ok(
  (SELECT price_book_version ~ '^pb1:[0-9a-f]{32}$'
     FROM public.provider_usage_events WHERE request_id = 'pb-req-1'),
  'I9: the version has the pb1 shape, not a price, not a zero, not a guess');

-- Snapshot the identity before the rate change, for the H assertions.
CREATE TEMP TABLE pb_before AS
  SELECT price_book_version AS version, cost_micros AS cost
  FROM public.provider_usage_events WHERE request_id = 'pb-req-1';

-- --- H: a later rate change moves nothing --------------------------------------

-- The only legal rate change after 042: close the window, insert a new row.
UPDATE public.provider_prices
   SET effective_to = '2022-01-01'::timestamptz
 WHERE provider = 'pbprov' AND model = 'model-a' AND dimension = 'input_tokens';

INSERT INTO public.provider_prices
  (provider, model, dimension, unit_price, source, effective_from)
VALUES ('pbprov', 'model-a', 'input_tokens', 0.0001000000,
        'fixture: the ten-times rate that replaces the first one', '2022-01-01');

SELECT is(
  (SELECT cost_micros FROM public.provider_usage_events
    WHERE request_id = 'pb-req-1'),
  (SELECT cost FROM pb_before),
  'H1: the recorded cost does not move when the rate changes');

SELECT is(
  (SELECT price_book_version FROM public.provider_usage_events
    WHERE request_id = 'pb-req-1'),
  (SELECT version FROM pb_before),
  'H2: nor does its stamped version');

SELECT is(
  (SELECT c.provider_price_id FROM public.provider_usage_components c
     JOIN public.provider_usage_events e ON e.id = c.event_id
    WHERE e.request_id = 'pb-req-1' AND c.dimension = 'input_tokens'),
  (SELECT price_id FROM pb_fixture WHERE dimension = 'input_tokens'),
  'H3: nor the component''s price identity');

SELECT is(
  (SELECT unit_price FROM public.provider_prices
    WHERE id = (SELECT price_id FROM pb_fixture WHERE dimension = 'input_tokens')),
  0.0000100000::numeric,
  'H4: and the old row still names the old rate');

SELECT is(
  (SELECT price_id FROM private.resolve_provider_price_row(
     'pbprov', 'model-a', 'input_tokens', '2021-06-01'::timestamptz)),
  (SELECT price_id FROM pb_fixture WHERE dimension = 'input_tokens'),
  'H5: the resolver as-of the old instant still returns the old row');

SELECT ok(
  (SELECT price_id IS DISTINCT FROM
            (SELECT price_id FROM pb_fixture WHERE dimension = 'input_tokens')
     FROM private.resolve_provider_price_row(
            'pbprov', 'model-a', 'input_tokens', '2023-01-01'::timestamptz)),
  'H6: while as-of a later instant it returns the NEW row — the positive '
  'control for H1-H5, which would also pass if the rate change had '
  'silently not taken');

-- --- G: in-place repricing is refused ------------------------------------------

SELECT lives_ok(
  $$UPDATE public.provider_prices
       SET source = source || ' (provenance corrected)'
     WHERE id = (SELECT price_id FROM pb_fixture WHERE dimension = 'output_tokens')$$,
  'G1: a provenance correction on a price row is allowed — the guard '
  'refuses repricing, not editing');

SELECT throws_ok(
  $$UPDATE public.provider_prices SET unit_price = 0.5
     WHERE id = (SELECT price_id FROM pb_fixture WHERE dimension = 'output_tokens')$$,
  'P3G06',
  NULL,
  'G2: an in-place unit_price edit is refused — a rate change closes the '
  'window and inserts a new row, so a stamped id can never come to name a '
  'different rate');

-- --- U: unpriced means unidentified, never zero ---------------------------------

SELECT lives_ok(
  $$SELECT private.record_provider_usage(
      'bbbbbbbb-0042-0000-0000-000000000001', 'text', 'noprices', 'mystery',
      '{"input_tokens": 500}'::jsonb,
      NULL, 'pb-req-unpriced', NULL, NULL, '{}'::jsonb,
      '2021-06-01T00:00:00Z'::timestamptz)$$,
  'U1: an unpriced call still records');

SELECT is(
  (SELECT c.provider_price_id FROM public.provider_usage_components c
     JOIN public.provider_usage_events e ON e.id = c.event_id
    WHERE e.request_id = 'pb-req-unpriced'),
  NULL,
  'U2: its component carries a NULL price identity — not a zero, not a '
  'sentinel row, not the nearest price');

SELECT is(
  (SELECT price_book_version FROM public.provider_usage_events
    WHERE request_id = 'pb-req-unpriced'),
  NULL,
  'U3: and its event carries a NULL version');

-- A mixed event: input priced, audio unpriced for this provider.
SELECT lives_ok(
  $$SELECT private.record_provider_usage(
      'bbbbbbbb-0042-0000-0000-000000000001', 'text', 'pbprov', 'model-a',
      '{"input_tokens": 100, "audio_seconds": 10}'::jsonb,
      NULL, 'pb-req-mixed', NULL, NULL, '{}'::jsonb,
      '2021-06-01T00:00:00Z'::timestamptz)$$,
  'U4: a partially priced call records');

SELECT is(
  (SELECT cost_micros FROM public.provider_usage_events
    WHERE request_id = 'pb-req-mixed'),
  NULL,
  'U5: with a NULL total, per the standing unpriced rule');

SELECT is(
  (SELECT price_book_version FROM public.provider_usage_events
    WHERE request_id = 'pb-req-mixed'),
  'pb1:' || pg_catalog.md5(
    (SELECT price_id::text FROM pb_fixture WHERE dimension = 'input_tokens')),
  'U6: but its version is derived from the priced subset — those '
  'components really were priced by an identifiable row');

SELECT is(
  (SELECT count(*)::int FROM public.provider_usage_components c
     JOIN public.provider_usage_events e ON e.id = c.event_id
    WHERE e.request_id = 'pb-req-mixed' AND c.provider_price_id IS NULL),
  1,
  'U7: exactly the unpriced component of the mixed event is unidentified');

-- The empty-quantities event (the record_chat_usage 'unavailable' shape):
-- no components, so no identity and no version.
SELECT lives_ok(
  $$SELECT private.record_provider_usage(
      'bbbbbbbb-0042-0000-0000-000000000001', 'text', 'pbprov', 'model-a',
      '{}'::jsonb,
      NULL, 'pb-req-empty', NULL, NULL, '{}'::jsonb,
      '2021-06-01T00:00:00Z'::timestamptz, true)$$,
  'U8: an explicitly-allowed empty recording still records');

SELECT is(
  (SELECT price_book_version FROM public.provider_usage_events
    WHERE request_id = 'pb-req-empty'),
  NULL,
  'U9: and carries a NULL version');

-- --- R: reconciliation inherits the version -------------------------------------

UPDATE public.provider_usage_events
   SET actual_cost_micros = 23000, actual_cost_currency = 'USD',
       actual_cost_source = 'invoice:pb-2021-06', actual_cost_recorded_at = pg_catalog.now()
 WHERE request_id = 'pb-req-1';

SELECT is(
  (SELECT actual_price_book_version FROM public.provider_usage_events
    WHERE request_id = 'pb-req-1'),
  (SELECT version FROM pb_before),
  'R1: writing actuals stamps the event''s own version beside them');

SELECT lives_ok(
  $$SELECT private.record_provider_usage(
      'bbbbbbbb-0042-0000-0000-000000000001', 'text', 'pbprov', 'model-a',
      '{"input_tokens": 10}'::jsonb,
      NULL, 'pb-req-2', NULL, NULL, '{}'::jsonb,
      '2021-06-01T00:00:00Z'::timestamptz)$$,
  'R2: a second priced call records');

UPDATE public.provider_usage_events
   SET actual_cost_micros = 100, actual_cost_currency = 'USD',
       actual_cost_source = 'invoice:pb-correction',
       actual_cost_recorded_at = pg_catalog.now(),
       actual_price_book_version = 'pb1:explicit-correction'
 WHERE request_id = 'pb-req-2';

SELECT is(
  (SELECT actual_price_book_version FROM public.provider_usage_events
    WHERE request_id = 'pb-req-2'),
  'pb1:explicit-correction',
  'R3: an explicitly named reconciliation version is respected — a '
  'correction that re-prices against another revision says so in the data');

SELECT throws_ok(
  $$UPDATE public.provider_usage_events
       SET actual_price_book_version = 'pb1:floating'
     WHERE request_id = 'pb-req-unpriced'$$,
  '23514',
  NULL,
  'R4: a version cannot be stored without the actuals it belongs to');

UPDATE public.provider_usage_events
   SET actual_cost_micros = 999, actual_cost_currency = 'USD',
       actual_cost_source = 'invoice:pb-unpriced',
       actual_cost_recorded_at = pg_catalog.now()
 WHERE request_id = 'pb-req-unpriced';

SELECT is(
  (SELECT actual_price_book_version FROM public.provider_usage_events
    WHERE request_id = 'pb-req-unpriced'),
  NULL,
  'R5: reconciling an unpriced event leaves its actual version NULL — '
  'the actuals carry no book identity because the estimate never had one');

-- --- X: access -------------------------------------------------------------------

SELECT ok(
  NOT has_function_privilege('authenticated',
    'private.price_book_version_for_event(uuid)', 'EXECUTE'),
  'X1: authenticated cannot derive versions — the price book is '
  'commercial information, as the rest of the ledger already treats it');

SELECT ok(
  NOT has_function_privilege('authenticated',
    'private.resolve_provider_price_row(text,text,text,timestamptz)', 'EXECUTE'),
  'X2: nor resolve price rows with their identity');

SELECT * FROM finish();
ROLLBACK;
