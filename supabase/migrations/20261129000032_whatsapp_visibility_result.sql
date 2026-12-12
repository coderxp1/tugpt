-- ---------------------------------------------------------------------------
-- 20261129000032: set_whatsapp_inbound_visibility — report success
-- truthfully for the messages the whatsapp_inbound queue actually holds.
--
-- DEFECT (class A; Batch 09 failure matrix section 7 — the F-03 sibling
-- pattern, confirmed live on the Batch 09 chain): the wrapper in
-- 20260804000013 ends with
--   v_record := pgmq.set_vt('whatsapp_inbound', p_msg_id, p_timeout);
--   RETURN v_record IS NOT NULL;
-- For a composite value, `IS NOT NULL` is true only when EVERY field is
-- non-null. pgmq 1.5.1's message_record carries `headers`, and the
-- queue's only producer (the ingest RPC in 20260804000009) uses the
-- 3-argument pgmq.send form, which never sets headers — so the record
-- set_vt returns for a real message ALWAYS has headers NULL, and the
-- wrapper returns false on every successful call. Measured on a live
-- database: set_vt advanced the queue row's vt by the requested offset,
-- yet the wrapper returned false; the same wrapper returned true for a
-- message sent WITH headers, isolating `headers` as the trigger field;
-- a nonexistent msg_id correctly returned false. The one caller that
-- branches on this boolean (the inbound worker's retry path in
-- apps/worker) therefore dead-letters every retryable failure instead
-- of retrying it, whenever the path runs.
--
-- CORRECTION: test the record's identity instead of the whole composite,
-- exactly as 20261129000026 did for set_transcription_visibility.
-- pgmq.set_vt returns no row when the message does not exist, and
-- msg_id is the message's primary key (never NULL on a real row), so
-- `v_record.msg_id IS NOT NULL` is true exactly when a message was
-- updated. The validation branch, the 90007 error, the argument/return
-- shape, SECURITY DEFINER, the pinned search_path and the grant posture
-- are unchanged; the REVOKE/GRANT pair is re-asserted verbatim from
-- 20260804000013, following the convention of 20261129000026.
-- Regression: supabase/tests/database/pgmq_visibility_wrappers.test.sql
-- (W1 fails before this migration, passes after; W2-W6 are controls).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.set_whatsapp_inbound_visibility(
  p_msg_id BIGINT,
  p_visibility_timeout_seconds INT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_record pgmq.message_record;
BEGIN
  -- Validate visibility timeout (reject, do not clamp)
  IF p_visibility_timeout_seconds < 1 OR p_visibility_timeout_seconds > 3600 THEN
    RAISE EXCEPTION 'INVALID_VISIBILITY_TIMEOUT' USING ERRCODE = '90007';
  END IF;

  -- pgmq.set_vt(queue_name text, msg_id bigint, vt_offset integer) -> pgmq.message_record
  -- The native function returns a message record, not a boolean.
  -- We convert the presence of the returned record into a boolean result.
  v_record := pgmq.set_vt('whatsapp_inbound', p_msg_id, p_visibility_timeout_seconds);
  RETURN v_record.msg_id IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.set_whatsapp_inbound_visibility(BIGINT, INT)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_whatsapp_inbound_visibility(BIGINT, INT)
TO service_role;
