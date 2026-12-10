-- Distributed replay protection for the credential broker
-- (BROKER-CONDITIONS-AND-PROD-READINESS.md §2.3, production-readiness
-- item P-4).
--
-- Until now the broker's single-use nonce seen-set lived in process
-- memory, which capped the broker at exactly one replica (a second
-- replica would silently degrade replay protection to once-per-replica)
-- and made every broker restart a replay-window reset. This table moves
-- the seen-set to Postgres, the broker's existing trust anchor: a nonce
-- is consumed by an atomic INSERT ... ON CONFLICT DO NOTHING *after*
-- signature verification, so exactly one of any number of concurrent
-- broker processes can consume a given (caller, nonce) pair.
--
-- Posture mirrors credential_access_log (migration 20261128000001):
-- RLS on, no policies for anon/authenticated/service_role, and the
-- broker role gets exactly the verbs the consume protocol needs. The
-- DELETE grant is a deliberate, narrow exception to the broker's
-- no-DELETE posture: it can only ever delete nonce rows (expired-row
-- cleanup and the expired-leftover retry), never audit or credential
-- data — the audit log stays INSERT-only.

CREATE TABLE public.broker_request_nonces (
  caller     TEXT        NOT NULL,
  nonce      TEXT        NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (caller, nonce)
);

CREATE INDEX broker_request_nonces_expires_at
  ON public.broker_request_nonces (expires_at);

ALTER TABLE public.broker_request_nonces ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.broker_request_nonces FROM PUBLIC, anon, authenticated, service_role;

GRANT INSERT, DELETE ON public.broker_request_nonces TO connect_broker;

CREATE POLICY connect_broker_nonce_insert ON public.broker_request_nonces
  FOR INSERT TO connect_broker WITH CHECK (true);

CREATE POLICY connect_broker_nonce_delete ON public.broker_request_nonces
  FOR DELETE TO connect_broker USING (true);
