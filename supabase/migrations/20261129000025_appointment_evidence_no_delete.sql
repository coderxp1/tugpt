-- ---------------------------------------------------------------------------
-- 20261129000025: appointment evidence tables — restore the documented
-- service_role posture (no DELETE) that 20261019000001 intended.
--
-- DEFECT (class A; found by appointment_requests.test.sql S5): migration
-- 20261019000001 states the design in its own comments — "service_role is
-- the worker: it records requests and suggestions. It is NOT given DELETE.
-- Evidence is not deletable by the identity that creates it" — and grants
-- service_role exactly SELECT, INSERT, UPDATE. But the same migration's
-- REVOKE ALL covers only anon and authenticated, while the platform default
-- privileges it itself documents ("Supabase's default privileges grant ALL
-- on every new table to anon, authenticated and service_role") had already
-- granted ALL — including DELETE — to service_role at CREATE TABLE time.
-- The later GRANT of three verbs did not remove the fourth, so the worker
-- identity has held DELETE on both evidence tables since the slice landed,
-- contradicting the migration's stated intent and the suite's S5
-- expectation (DELETE refused for service_role).
--
-- CORRECTION: revoke exactly the one verb the design withholds. Nothing
-- else changes: service_role keeps SELECT, INSERT, UPDATE; authenticated
-- keeps SELECT under the existing policies; no policy, grant or behaviour
-- is widened anywhere. This is a privilege reduction restoring documented
-- intent.
-- ---------------------------------------------------------------------------

REVOKE DELETE ON public.appointment_requests FROM service_role;
REVOKE DELETE ON public.appointment_suggestions FROM service_role;
