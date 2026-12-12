-- ---------------------------------------------------------------------------
-- 20261129000033: set_draft_generation_visibility — report success
-- truthfully for the messages the draft_generation queue actually holds.
--
-- DEFECT (class A; Batch 09 failure matrix section 7 — the F-03 sibling
-- pattern, confirmed live on the Batch 09 chain): the wrapper in
-- 20260805000015 ends with
--   v_record := pgmq.set_vt('draft_generation', p_msg_id, p_timeout);
--   RETURN v_record IS NOT NULL;
-- For a composite value, `IS NOT NULL` is true only when EVERY field is
-- non-null. pgmq 1.5.1's message_record carries `headers`, and the
-- queue's producer (process_inbound_message in 20260805000017) uses the
-- 3-argument pgmq.send form, which never sets headers — so the record
-- set_vt returns for a real message ALWAYS has headers NULL, and the
-- wrapper returns false on every successful call. Measured on a live
-- database: set_vt advanced the queue row's vt by the requested offset,
-- yet the wrapper returned false; the same wrapper returned true for a
-- message sent WITH headers, isolating `headers` as the trigger field;
-- a nonexistent msg_id correctly returned false. Today's draft worker
-- awaits the result without branching on it, so the retry still happens
-- mechanically — but the RPC's contract is broken for any caller that
-- trusts it, exactly as it was for transcription before F-03.
--
-- CORRECTION: test the record's identity instead of the whole composite,
-- exactly as 20261129000026 did for set_transcription_visibility.
-- pgmq.set_vt returns no row when the message does not exist, and
-- msg_id is the message's primary key (never NULL on a real row), so
-- `v_record.msg_id IS NOT NULL` is true exactly when a message was
-- updated. The validation branch, the 90007 error, the argument/return
-- shape, SECURITY DEFINER, the pinned search_path and the grant posture
-- are unchanged; the REVOKE/GRANT pair is re-asserted verbatim from
-- 20260805000015, following the convention of 20261129000026.
-- Regression: supabase/tests/database/pgmq_visibility_wrappers.test.sql
-- (D1 fails before this migration, passes after; D2-D6 are controls).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.set_draft_generation_visibility(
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
  IF p_visibility_timeout_seconds < 1 OR p_visibility_timeout_seconds > 3600 THEN
    RAISE EXCEPTION 'INVALID_VISIBILITY_TIMEOUT' USING ERRCODE = '90007';
  END IF;

  v_record := pgmq.set_vt('draft_generation', p_msg_id, p_visibility_timeout_seconds);
  RETURN v_record.msg_id IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.set_draft_generation_visibility(BIGINT, INT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_draft_generation_visibility(BIGINT, INT)
  TO service_role;
