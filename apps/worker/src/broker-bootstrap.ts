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
  PostgresNonceStore,
  createBrokerServer,
  type KeyRing,
  type PgPoolLike,
  type TokenRefresher,
  type TokenRevoker,
} from '@tugpt/credential-broker';
import type { BrokerConfig } from './broker-config.js';

export function buildBrokerServer(deps: {
  readonly config: BrokerConfig;
  readonly pool: PgPoolLike;
  readonly refresher: TokenRefresher;
  /**
   * Provider-side revocation for disconnect. The production entry point
   * always passes it; it is optional here only so compositions that
   * never serve a live disconnect (the boot smoke test) can omit it —
   * BrokerService then reports 'not_attempted', the pre-revocation
   * behaviour. Platform connections never match its provider map, so
   * the platform service accepts it harmlessly.
   */
  readonly revoker?: TokenRevoker;
}): Server {
  const { config, pool, refresher, revoker } = deps;
  const service = new BrokerService({
    store: new PostgresCredentialStore({ pool }),
    keyRing: config.keyRing,
    writeKeyId: config.writeKeyId,
    refresher,
    ...(revoker ? { revoker } : {}),
  });
  const platformService = new BrokerService({
    store: new PlatformPostgresCredentialStore({ pool }),
    keyRing: config.keyRing,
    writeKeyId: config.writeKeyId,
    refresher,
    ...(revoker ? { revoker } : {}),
  });
  return createBrokerServer({
    service,
    platformService,
    callerKeys: config.callerKeys,
    audit: new PostgresAuditSink(pool),
    // Distributed replay protection (readiness doc §2.3 / item P-4):
    // nonce consumption is atomic in Postgres, so replay protection no
    // longer depends on this process's memory. The single-instance
    // advisory lock below is retained as the deployment-level guard
    // paul's staging condition requires; retiring it is a separate
    // operational decision, not a side effect of this wiring.
    nonceStore: new PostgresNonceStore(pool),
  });
}

/**
 * Single-instance enforcement (BROKER-DEPLOYMENT.md §5; paul's staging
 * condition, 2026-12-09): deployment pins replicas = 1, and this lock
 * makes a violation loud instead of silent: a session-level Postgres
 * advisory lock is held on a dedicated connection for the process's whole
 * lifetime, and a broker that cannot acquire it refuses to start.
 *
 * History: this lock originally existed because the replay-protection
 * nonce cache was process memory, so a second replica silently degraded
 * replay protection to once-per-replica. Replay protection is now
 * distributed (PostgresNonceStore, readiness doc §2.3), so the lock is
 * no longer load-bearing for correctness — it is retained because paul's
 * staging condition pins the deployment to one replica, and retiring it
 * is a separate operational decision.
 *
 * The lock is session-scoped, so it is released automatically when the
 * holding process exits or its connection drops — a crashed broker never
 * wedges the next start. The key is namespaced away from the
 * per-connection transaction locks in the stores (which key on
 * 'connect:' || connection_id).
 */
const INSTANCE_LOCK_SQL =
  "SELECT pg_try_advisory_lock(hashtext('tugpt:credential-broker-instance'), hashtext('v1')) AS locked";
const INSTANCE_UNLOCK_SQL =
  "SELECT pg_advisory_unlock(hashtext('tugpt:credential-broker-instance'), hashtext('v1'))";

export interface BrokerInstanceLock {
  /** Best-effort release; releasing the held connection drops the lock regardless. */
  release(): Promise<void>;
}

export async function acquireBrokerInstanceLock(
  pool: PgPoolLike
): Promise<BrokerInstanceLock> {
  const client = await pool.connect();
  let locked = false;
  try {
    const result = await client.query(INSTANCE_LOCK_SQL);
    locked = result.rows[0]?.locked === true;
  } catch (err) {
    client.release(err instanceof Error ? err : true);
    throw err;
  }
  if (!locked) {
    client.release();
    throw new Error(
      'another credential-broker instance already holds the single-instance lock: ' +
        'the broker is pinned to exactly one replica for this deployment'
    );
  }
  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      try {
        await client.query(INSTANCE_UNLOCK_SQL);
      } catch {
        // The session lock dies with the connection either way; destroying
        // the connection below is the guarantee, the unlock is the courtesy.
        client.release(true);
        return;
      }
      client.release();
    },
  };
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
