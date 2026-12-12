-- ---------------------------------------------------------------------------
-- 20261129000034: set_media_visibility — report success truthfully for
-- the messages the media_jobs queue actually holds.
--
-- DEFECT (class A; Batch 09 failure matrix section 7 — the F-03 sibling
-- pattern, confirmed live on the Batch 09 chain): the wrapper in
-- 20260927000001 ends with
--   v_record := pgmq.set_vt('media_jobs', p_msg_id, p_timeout);
--   RETURN v_record IS NOT NULL;
-- For a composite value, `IS NOT NULL` is true only when EVERY field is
-- non-null. pgmq 1.5.1's message_record carries `headers`, and the
-- queue's only producer (private.enqueue_media_job in 20260927000001)
-- uses the 3-argument pgmq.send form, which never sets headers — so the
-- record set_vt returns for a real message ALWAYS has headers NULL, and
-- the wrapper returns false on every successful call. Measured on a
-- live database: set_vt advanced the queue row's vt by the requested
-- offset, yet the wrapper returned false; the same wrapper returned
-- true for a message sent WITH headers, isolating `headers` as the
-- trigger field; a nonexistent msg_id correctly returned false. This
-- RPC is the media worker's lease heartbeat: the vt extension itself
-- works, and today's worker call sites ignore the boolean (errors are
-- caught, the value is not branched on) — but the scoped worker's only
-- lease signal is a value that is always false, and any present or
-- future caller that trusts it will abandon live renders as unleased.
--
-- CORRECTION: test the record's identity instead of the whole composite,
-- exactly as 20261129000026 did for set_transcription_visibility.
-- pgmq.set_vt returns no row when the message does not exist, and
-- msg_id is the message's primary key (never NULL on a real row), so
-- `v_record.msg_id IS NOT NULL` is true exactly when a message was
-- updated. The validation branch, the 90007 error, the argument/return
-- shape, SECURITY DEFINER, the pinned search_path and the grant posture
-- are unchanged; the grant posture is re-asserted verbatim from BOTH of
-- its sources — the service_role pair from 20260927000001 and the
-- tugpt_media_worker pair from 20261129000016 — following the
-- convention of 20261129000026.
-- Regression: supabase/tests/database/pgmq_visibility_wrappers.test.sql
-- (M1 fails before this migration, passes after; M2-M6 are controls).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.set_media_visibility(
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

  -- Lease heartbeat: the worker calls this while ComfyUI reports the prompt
  -- queued/running, so a 15-minute quality render never looks abandoned.
  v_record := pgmq.set_vt('media_jobs', p_msg_id, p_visibility_timeout_seconds);
  RETURN v_record.msg_id IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.set_media_visibility(BIGINT, INT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_media_visibility(BIGINT, INT) TO service_role;

REVOKE ALL ON FUNCTION public.set_media_visibility(BIGINT, INT) FROM tugpt_media_worker;
GRANT EXECUTE ON FUNCTION public.set_media_visibility(BIGINT, INT) TO tugpt_media_worker;
