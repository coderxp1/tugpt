-- Durable credential-broker audit writes.
-- The broker can append audit events but cannot read, update, or delete them.
-- Existing web/service-role access is intentionally unchanged.

ALTER TABLE public.credential_access_log
  DROP CONSTRAINT IF EXISTS credential_access_log_operation_check;

ALTER TABLE public.credential_access_log
  ADD CONSTRAINT credential_access_log_operation_check
  CHECK (operation IN (
    'store_oauth_result',
    'connection_status',
    'get_access_token',
    'revoke',
    'store_static_secret',
    'get_static_secret'
  ));

REVOKE ALL ON TABLE public.credential_access_log FROM connect_broker;
GRANT INSERT ON TABLE public.credential_access_log TO connect_broker;

DROP POLICY IF EXISTS connect_broker_audit_insert ON public.credential_access_log;
CREATE POLICY connect_broker_audit_insert
  ON public.credential_access_log
  FOR INSERT
  TO connect_broker
  WITH CHECK (true);
