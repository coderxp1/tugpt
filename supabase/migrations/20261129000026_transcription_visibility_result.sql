-- ---------------------------------------------------------------------------
-- 20261129000026: set_transcription_visibility — report success truthfully
-- for a message that has never been read.
--
-- DEFECT (class A; found by transcription_worker_rpcs.test.sql V1, and
-- reproduced deterministically — it is NOT timing-sensitive): the wrapper
-- in 20260905000001 ends with
--   v_record := pgmq.set_vt('transcription', p_msg_id, p_timeout);
--   RETURN v_record IS NOT NULL;
-- For a composite value, `IS NOT NULL` is true only when EVERY field is
-- non-null. pgmq.message_record.last_attempted_at is NULL for a message
-- that has never been read (read_ct = 0) — which is precisely the state of
-- a freshly enqueued job whose visibility the worker is extending before
-- its first read. Measured on a live database: set_vt advanced the queue
-- row's vt by exactly the requested 45 seconds, yet the wrapper returned
-- false. The function reports failure for a visibility change that
-- succeeded, on the most common call pattern it exists for.
--
-- CORRECTION: test the record's identity instead of the whole composite.
-- pgmq.set_vt returns no row when the message does not exist, and msg_id
-- is the message's primary key (never NULL on a real row), so
-- `v_record.msg_id IS NOT NULL` is true exactly when a message was
-- updated. The validation branch, the 90007 error, the argument/return
-- shape, SECURITY DEFINER, the pinned search_path and the grant posture
-- are unchanged; the REVOKE/GRANT pair is re-asserted verbatim from
-- 20260905000001, following the convention of 20261129000023.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.set_transcription_visibility(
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

  v_record := pgmq.set_vt('transcription', p_msg_id, p_visibility_timeout_seconds);
  RETURN v_record.msg_id IS NOT NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.set_transcription_visibility(BIGINT, INT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_transcription_visibility(BIGINT, INT) TO service_role;
