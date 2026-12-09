/**
 * @file broker-bootstrap.ts
 * @description Composition for the credential-broker process
 * (docs/connect/BROKER-DEPLOYMENT.md §1.2, §1.5, §1.6): org and platform
 * services over one pool, the durable audit sink, and the HTTP server.
 *
 * Kept separate from broker-index.ts so the composition can be exercised in
 * tests with a fake pool — /healthz and the authentication rejection happen
 * before any query is issued.
 */

import type { Server } from 'node:http';
import {
  BrokerService,
  PlatformPostgresCredentialStore,
  PostgresAuditSink,
  PostgresCredentialStore,
  createBrokerServer,
  type KeyRing,
  type PgPoolLike,
  type TokenRefresher,
} from '@tugpt/credential-broker';
import type { BrokerConfig } from './broker-config.js';

export function buildBrokerServer(deps: {
  readonly config: BrokerConfig;
  readonly pool: PgPoolLike;
  readonly refresher: TokenRefresher;
}): Server {
  const { config, pool, refresher } = deps;
  const service = new BrokerService({
    store: new PostgresCredentialStore({ pool }),
    keyRing: config.keyRing,
    writeKeyId: config.writeKeyId,
    refresher,
  });
  const platformService = new BrokerService({
    store: new PlatformPostgresCredentialStore({ pool }),
    keyRing: config.keyRing,
    writeKeyId: config.writeKeyId,
    refresher,
  });
  return createBrokerServer({
    service,
    platformService,
    callerKeys: config.callerKeys,
    audit: new PostgresAuditSink(pool),
  });
}

/**
 * Startup self-check (BROKER-DEPLOYMENT.md §1.6 step 3): the database
 * answers, and every key id already used by a stored credential exists in
 * the loaded ring — the canary the key-custody proposal prescribes. A
 * missing key id means the broker would be unable to decrypt that
 * credential at first use; refuse to start instead. Key ids are identifiers,
 * not key material, so they are safe to name in the error.
 */
export async function checkBrokerDatabase(
  pool: PgPoolLike,
  keyRing: KeyRing
): Promise<void> {
  await pool.query('SELECT 1');
  const result = await pool.query(
    `SELECT DISTINCT key_id FROM public.connected_account_credentials
     UNION
     SELECT DISTINCT key_id FROM public.platform_connection_credentials`
  );
  const missing = result.rows
    .map((row) => row.key_id)
    .filter((keyId): keyId is string => typeof keyId === 'string' && !keyRing.has(keyId));
  if (missing.length > 0) {
    throw new Error(
      `stored credentials reference key ids that are not in the loaded key ring: ${missing.join(', ')}`
    );
  }
}
