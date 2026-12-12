-- pgmq_visibility_wrappers.test.sql
--
-- The three set_*_visibility queue wrappers that share the F-03 idiom
-- (Batch 09 failure matrix section 7): set_whatsapp_inbound_visibility
-- (20260804000013), set_draft_generation_visibility (20260805000015) and
-- set_media_visibility (20260927000001). Each ends with
--   v_record := pgmq.set_vt(<queue>, p_msg_id, p_timeout);
--   RETURN v_record IS NOT NULL;
-- For a composite value, IS NOT NULL is true only when EVERY field is
-- non-null. pgmq 1.5.1's message_record carries `headers`, and every
-- producer of these three queues uses the 3-argument pgmq.send form,
-- which never sets headers -- so the record set_vt returns for a real
-- message ALWAYS has headers NULL, and each wrapper reports false for a
-- visibility change that demonstrably succeeded. (F-03 fixed the fourth
-- sibling, set_transcription_visibility, in 20261129000026 by testing
-- v_record.msg_id instead.)
--
-- Per queue, X1 is the regression assertion and fails against the
-- uncorrected definitions; X2-X6 are controls that pass before and after:
-- X2 proves set_vt really advanced the lease (the fixture-trap defence:
-- X1 is not passing or failing because nothing happened), X3 isolates
-- headers as the trigger field, X4 pins the true negative (a message
-- that does not exist must still report false), X5/X6 pin the 90007
-- validation branch the corrections must preserve.
--
-- Fixtures are enqueued with the producers' own 3-argument send form,
-- inside the test transaction; everything rolls back.

BEGIN;
SELECT plan(18);

-- ===========================================================================
-- W: whatsapp_inbound / set_whatsapp_inbound_visibility
-- ===========================================================================

CREATE TEMP TABLE _w_msg AS
SELECT pgmq.send('whatsapp_inbound',
  '{"probe":"pgmq-visibility-wrappers"}'::jsonb, 0) AS msg_id;
CREATE TEMP TABLE _w_msg_h AS
SELECT pgmq.send('whatsapp_inbound',
  '{"probe":"pgmq-visibility-wrappers-h"}'::jsonb, '{"h":"1"}'::jsonb, 0) AS msg_id;

SELECT is(
  (SELECT public.set_whatsapp_inbound_visibility((SELECT msg_id FROM _w_msg), 120)),
  true,
  'W1: a headerless message''s lease extension reports success'
);

SELECT ok(
  (SELECT EXTRACT(EPOCH FROM (vt - pg_catalog.now())) BETWEEN 100 AND 130
   FROM pgmq.q_whatsapp_inbound WHERE msg_id = (SELECT msg_id FROM _w_msg)),
  'W2: the lease actually advanced by the requested seconds (control for W1)'
);

SELECT is(
  (SELECT public.set_whatsapp_inbound_visibility((SELECT msg_id FROM _w_msg_h), 120)),
  true,
  'W3: a message carrying headers also reports success (control isolating the trigger)'
);

SELECT is(
  (SELECT public.set_whatsapp_inbound_visibility(999999999::bigint, 120)),
  false,
  'W4: a message that does not exist still reports false'
);

SELECT throws_ok(
  $$SELECT public.set_whatsapp_inbound_visibility(1::bigint, 0)$$,
  '90007',
  'INVALID_VISIBILITY_TIMEOUT',
  'W5: a zero timeout is rejected'
);

SELECT throws_ok(
  $$SELECT public.set_whatsapp_inbound_visibility(1::bigint, 3601)$$,
  '90007',
  'INVALID_VISIBILITY_TIMEOUT',
  'W6: a timeout above one hour is rejected'
);

-- ===========================================================================
-- D: draft_generation / set_draft_generation_visibility
-- ===========================================================================

CREATE TEMP TABLE _d_msg AS
SELECT pgmq.send('draft_generation',
  '{"probe":"pgmq-visibility-wrappers"}'::jsonb, 0) AS msg_id;
CREATE TEMP TABLE _d_msg_h AS
SELECT pgmq.send('draft_generation',
  '{"probe":"pgmq-visibility-wrappers-h"}'::jsonb, '{"h":"1"}'::jsonb, 0) AS msg_id;

SELECT is(
  (SELECT public.set_draft_generation_visibility((SELECT msg_id FROM _d_msg), 120)),
  true,
  'D1: a headerless message''s lease extension reports success'
);

SELECT ok(
  (SELECT EXTRACT(EPOCH FROM (vt - pg_catalog.now())) BETWEEN 100 AND 130
   FROM pgmq.q_draft_generation WHERE msg_id = (SELECT msg_id FROM _d_msg)),
  'D2: the lease actually advanced by the requested seconds (control for D1)'
);

SELECT is(
  (SELECT public.set_draft_generation_visibility((SELECT msg_id FROM _d_msg_h), 120)),
  true,
  'D3: a message carrying headers also reports success (control isolating the trigger)'
);

SELECT is(
  (SELECT public.set_draft_generation_visibility(999999999::bigint, 120)),
  false,
  'D4: a message that does not exist still reports false'
);

SELECT throws_ok(
  $$SELECT public.set_draft_generation_visibility(1::bigint, 0)$$,
  '90007',
  'INVALID_VISIBILITY_TIMEOUT',
  'D5: a zero timeout is rejected'
);

SELECT throws_ok(
  $$SELECT public.set_draft_generation_visibility(1::bigint, 3601)$$,
  '90007',
  'INVALID_VISIBILITY_TIMEOUT',
  'D6: a timeout above one hour is rejected'
);

-- ===========================================================================
-- M: media_jobs / set_media_visibility
-- ===========================================================================

CREATE TEMP TABLE _m_msg AS
SELECT pgmq.send('media_jobs',
  '{"probe":"pgmq-visibility-wrappers"}'::jsonb, 0) AS msg_id;
CREATE TEMP TABLE _m_msg_h AS
SELECT pgmq.send('media_jobs',
  '{"probe":"pgmq-visibility-wrappers-h"}'::jsonb, '{"h":"1"}'::jsonb, 0) AS msg_id;

SELECT is(
  (SELECT public.set_media_visibility((SELECT msg_id FROM _m_msg), 120)),
  true,
  'M1: a headerless message''s lease extension reports success'
);

SELECT ok(
  (SELECT EXTRACT(EPOCH FROM (vt - pg_catalog.now())) BETWEEN 100 AND 130
   FROM pgmq.q_media_jobs WHERE msg_id = (SELECT msg_id FROM _m_msg)),
  'M2: the lease actually advanced by the requested seconds (control for M1)'
);

SELECT is(
  (SELECT public.set_media_visibility((SELECT msg_id FROM _m_msg_h), 120)),
  true,
  'M3: a message carrying headers also reports success (control isolating the trigger)'
);

SELECT is(
  (SELECT public.set_media_visibility(999999999::bigint, 120)),
  false,
  'M4: a message that does not exist still reports false'
);

SELECT throws_ok(
  $$SELECT public.set_media_visibility(1::bigint, 0)$$,
  '90007',
  'INVALID_VISIBILITY_TIMEOUT',
  'M5: a zero timeout is rejected'
);

SELECT throws_ok(
  $$SELECT public.set_media_visibility(1::bigint, 3601)$$,
  '90007',
  'INVALID_VISIBILITY_TIMEOUT',
  'M6: a timeout above one hour is rejected'
);

SELECT finish();
ROLLBACK;
