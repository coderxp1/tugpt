/**
 * Single-use nonce stores for broker request replay protection
 * (BROKER-CONDITIONS-AND-PROD-READINESS.md §2.3, production-readiness
 * item P-4).
 *
 * A nonce is consumed ONLY after the request signature has verified
 * (signing.ts verifySignature), so an attacker cannot burn nonces.
 * Consumption is keyed by (caller, nonce) — strictly stronger than the
 * original process-memory cache, which keyed on the nonce alone.
 *
 * Two implementations share one contract:
 *  - InMemoryNonceStore: the original NonceCache. Process memory, so it
 *    is only sound for a single broker instance; it remains the default
 *    for unit tests and embedders that have no database.
 *  - PostgresNonceStore: the distributed store. Consumption is an
 *    atomic INSERT ... ON CONFLICT DO NOTHING against
 *    public.broker_request_nonces (migration 20261129000001), so any
 *    number of broker processes sharing one database consume a nonce
 *    exactly once. This is what the broker process wires in
 *    (apps/worker broker-bootstrap).
 *
 * Failure contract: consume() THROWS on store failure. The server turns
 * that into 503 NONCE_STORE_UNAVAILABLE and performs no operation — a
 * replay-protection outage must never degrade to "skip the check".
 */
import { NonceCache, type Caller } from './signing.js';
import type { PgPoolLike } from './postgres-store.js';

export type NonceConsumeResult = 'consumed' | 'replay';

export interface NonceStore {
  consume(caller: Caller, nonce: string, now: number): Promise<NonceConsumeResult>;
}

export class InMemoryNonceStore implements NonceStore {
  constructor(private readonly cache: NonceCache) {}

  async consume(caller: Caller, nonce: string, now: number): Promise<NonceConsumeResult> {
    return this.cache.useOnce(`${caller}:${nonce}`, now) ? 'consumed' : 'replay';
  }
}

export interface PostgresNonceStoreOptions {
  /** How long a consumed nonce is remembered. 120 s = 2 x the 60 s signature skew (the cache's lifetime). */
  readonly ttlSeconds?: number;
  /** Opportunistic expired-row cleanup runs at most this often per process. */
  readonly cleanupIntervalMs?: number;
  readonly now?: () => number;
}

const INSERT_SQL = `
INSERT INTO public.broker_request_nonces (caller, nonce, expires_at)
VALUES ($1, $2, now() + make_interval(secs => $3))
ON CONFLICT (caller, nonce) DO NOTHING
RETURNING nonce`;

const DELETE_EXPIRED_ONE_SQL = `
DELETE FROM public.broker_request_nonces
 WHERE caller = $1 AND nonce = $2 AND expires_at <= now()`;

const CLEANUP_SQL = `DELETE FROM public.broker_request_nonces WHERE expires_at <= now()`;

export class PostgresNonceStore implements NonceStore {
  private readonly ttlSeconds: number;
  private readonly cleanupIntervalMs: number;
  private readonly nowFn: () => number;
  private lastCleanupMs = 0;

  constructor(
    private readonly pool: PgPoolLike,
    opts: PostgresNonceStoreOptions = {},
  ) {
    this.ttlSeconds = opts.ttlSeconds ?? 120;
    this.cleanupIntervalMs = opts.cleanupIntervalMs ?? 60_000;
    this.nowFn = opts.now ?? Date.now;
  }

  async consume(caller: Caller, nonce: string): Promise<NonceConsumeResult> {
    const first = await this.pool.query(INSERT_SQL, [caller, nonce, this.ttlSeconds]);
    if (first.rowCount === 1) {
      await this.maybeCleanup();
      return 'consumed';
    }
    // Conflict: either a live replay, or an expired leftover row for the
    // same nonce value. Nonces are random per request, so a collision
    // with an expired row is cryptographically negligible — but handle
    // it anyway: delete the row only if it is expired, then retry the
    // INSERT.
    //
    // The delete's row count does NOT settle the question. A delete
    // that reports 0 rows can mean the row is live (a genuine replay)
    // — or that another broker process's opportunistic cleanup swept
    // the expired row in the window between the conflicting INSERT and
    // this DELETE, in which case nobody consumed the nonce and the
    // retried INSERT will succeed. So the insert/delete-expired cycle
    // is retried a bounded number of times (3 attempts) instead of
    // concluding 'replay' from a 0-row delete: each attempt re-runs
    // the INSERT, and only if a live row still blocks every attempt is
    // the outcome 'replay'. Exactly-once is unaffected — the primary
    // key plus ON CONFLICT remains the sole arbiter of consumption;
    // the loop only retries the recovery path.
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.pool.query(DELETE_EXPIRED_ONE_SQL, [caller, nonce]);
      const retry = await this.pool.query(INSERT_SQL, [caller, nonce, this.ttlSeconds]);
      if (retry.rowCount === 1) {
        await this.maybeCleanup();
        return 'consumed';
      }
    }
    return 'replay';
  }

  /** Bounded opportunistic cleanup; its failure never fails a consume. */
  private async maybeCleanup(): Promise<void> {
    const now = this.nowFn();
    if (now - this.lastCleanupMs < this.cleanupIntervalMs) return;
    this.lastCleanupMs = now;
    await this.pool.query(CLEANUP_SQL).catch(() => undefined);
  }
}
