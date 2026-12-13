/**
 * @file broker-index.ts
 * @description Entry point for the credential broker (ADR-021).
 *
 * A SEPARATE PROCESS, and exactly one instance of it in this deployment:
 * replicas are pinned to 1 (paul's staging condition, 2026-12-09;
 * docs/connect/BROKER-DEPLOYMENT.md §5), and startup enforces it:
 * acquireBrokerInstanceLock (broker-bootstrap.ts) refuses to start a
 * second instance against the same database. Replay protection itself
 * no longer depends on the pin — nonce consumption is atomic in
 * Postgres (PostgresNonceStore) — but the pin stays until a separate
 * operational decision retires it.
 *
 * The broker lives in apps/worker — not in packages/credential-broker —
 * because the broker package is deliberately dependency-free (its stores
 * take an injected pool "so this module adds no runtime dependency"), while
 * this composition needs pg, the platform-vault client and the egress
 * dispatcher, and the worker app already holds all of them and owns the
 * repo's *-index.ts process convention.
 *
 * BINDING: the port is internal-only by deployment (no published port, no
 * Caddy route — BROKER-DEPLOYMENT.md §4). Nothing in this process may log
 * key material: startup output is key ids and caller names only.
 */

import { Pool } from 'pg';
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import { createAdminSupabaseClient } from '@tugpt/database';
import type { PgPoolLike, TokenRefresher } from '@tugpt/credential-broker';
import { BrokerConfigError, loadBrokerConfig } from './broker-config.js';
import {
  acquireBrokerInstanceLock,
  buildBrokerServer,
  checkBrokerDatabase,
  type BrokerInstanceLock,
} from './broker-bootstrap.js';
import {
  createTokenRefresher,
  createTokenRevoker,
  createVaultClientCredentialsLoader,
  type BrokerFetch,
} from './broker-refresher.js';

async function main(): Promise<void> {
  let config;
  try {
    config = loadBrokerConfig(process.env);
  } catch (err) {
    if (err instanceof BrokerConfigError) {
      console.error(
        JSON.stringify({ error: 'credential broker configuration invalid', message: err.message })
      );
      process.exit(1);
    }
    throw err;
  }

  // Sized separately from the web app (docs/connect/broker-durable-storage.md:
  // start at 10). Connect directly or via a session-mode pooler: the stores
  // set session-level timeouts and hold advisory locks across vendor calls.
  const pool = new Pool({ connectionString: config.databaseUrl, max: 10 });

  try {
    await checkBrokerDatabase(pool as unknown as PgPoolLike, config.keyRing);
  } catch (err) {
    console.error(
      JSON.stringify({
        error: 'credential broker database check failed',
        message: err instanceof Error ? err.message : String(err),
      })
    );
    await pool.end().catch(() => undefined);
    process.exit(1);
  }

  // Single-instance enforcement: hold the advisory lock for the process's
  // lifetime. A second replica against this database exits here, loudly,
  // instead of violating the deployment's replicas = 1 pin.
  let instanceLock: BrokerInstanceLock;
  try {
    instanceLock = await acquireBrokerInstanceLock(pool as unknown as PgPoolLike);
  } catch (err) {
    console.error(
      JSON.stringify({
        error: 'credential broker single-instance check failed',
        message: err instanceof Error ? err.message : String(err),
      })
    );
    await pool.end().catch(() => undefined);
    process.exit(1);
  }

  // The refresher and the revoker are the broker's only egress, and both
  // go through the CONNECT proxy (docs/connect/broker-egress.md): an
  // explicit dispatcher on every call, never the global dispatcher,
  // never direct.
  const dispatcher = new ProxyAgent(config.egressProxyUrl);
  const fetchFn: BrokerFetch = async (url, init) => {
    const res = await undiciFetch(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      dispatcher,
    });
    return { status: res.status, json: () => res.json() };
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase = createAdminSupabaseClient(config.supabaseUrl, config.supabaseServiceRoleKey) as any;
  const loadClientCredentials = createVaultClientCredentialsLoader({
    client: supabase,
    keyRing: config.vaultKeyRing,
  });
  const refresher: TokenRefresher = createTokenRefresher({
    loadClientCredentials,
    fetchFn,
  });
  // The revoker is the broker's only other egress: same vault-loaded
  // client credentials, same explicit proxy dispatcher on every call.
  const revoker = createTokenRevoker({
    loadClientCredentials,
    fetchFn,
  });

  const server = buildBrokerServer({
    config,
    pool: pool as unknown as PgPoolLike,
    refresher,
    revoker,
  });

  await new Promise<void>((resolve) => {
    server.listen(config.port, config.host, resolve);
  });
  console.log(
    JSON.stringify({
      event: 'credential-broker listening',
      port: config.port,
      host: config.host ?? 'all-interfaces (internal network only)',
      keyRingSource: config.keyRingSource,
      keyIds: [...config.keyRing.keys()],
      writeKeyId: config.writeKeyId,
      callers: [...config.callerKeys.keys()],
      singleInstance:
        'enforced by Postgres advisory lock: exactly one replica holds this database',
    })
  );

  const shutdown = (signal: string): void => {
    console.log(JSON.stringify({ event: 'credential-broker shutting down', signal }));
    server.close(() => {
      void instanceLock
        .release()
        .catch(() => undefined)
        .then(() => pool.end())
        .finally(() => process.exit(0));
    });
    // Do not let a hung connection hold the process open forever.
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      error: 'credential broker fatal error',
      message: err instanceof Error ? err.message : String(err),
    })
  );
  process.exit(1);
});
