/**
 * Test support (not exported from the package index): an in-memory fake
 * of the public.broker_request_nonces table, shared by the nonce-store
 * and server-level replay tests.
 *
 * The fake models EXACTLY the properties the consume protocol in
 * nonce-store.ts relies on, and nothing more:
 *  - INSERT ... ON CONFLICT DO NOTHING is atomic: each query() call runs
 *    its check-and-set to completion without interleaving, the same
 *    exactly-once guarantee Postgres gives one INSERT statement. True
 *    cross-connection row contention is NOT modelled here — that is what
 *    the PG-gated contract tests (nonce-store.contract.test.ts) prove
 *    against a real database at staging.
 *  - expires_at is compared against the database clock; the fake uses
 *    the injected manual clock for both the TTL write and the compares.
 *  - DELETE ... WHERE expires_at <= now() removes only expired rows.
 *
 * `failNextQuery` makes the next query throw before any mutation, which
 * models a statement that never executed (outage / dead connection): no
 * row is written, so a nonce is never burned by a failed consume.
 */
import type { PgPoolLike, PgQueryResult } from './postgres-store.js';

export class FakeNoncePool implements PgPoolLike {
  /** key `${caller}|${nonce}` -> expiresAtMs on the manual clock. */
  readonly rows = new Map<string, number>();
  cleanupRuns = 0;
  failNextQuery: Error | null = null;

  constructor(private readonly clock: () => number) {}

  async query(text: string, values: unknown[] = []): Promise<PgQueryResult> {
    if (this.failNextQuery) {
      const err = this.failNextQuery;
      this.failNextQuery = null;
      throw err;
    }
    if (text.includes('INSERT INTO public.broker_request_nonces')) {
      const [caller, nonce, ttlSeconds] = values as [string, string, number];
      const key = `${caller}|${nonce}`;
      if (this.rows.has(key)) return { rows: [], rowCount: 0 };
      this.rows.set(key, this.clock() + ttlSeconds * 1000);
      return { rows: [{ nonce }], rowCount: 1 };
    }
    if (text.includes('DELETE FROM public.broker_request_nonces') && text.includes('caller = $1')) {
      const [caller, nonce] = values as [string, string];
      const key = `${caller}|${nonce}`;
      const exp = this.rows.get(key);
      if (exp !== undefined && exp <= this.clock()) {
        this.rows.delete(key);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (text.includes('DELETE FROM public.broker_request_nonces')) {
      this.cleanupRuns += 1;
      let n = 0;
      for (const [key, exp] of this.rows) {
        if (exp <= this.clock()) {
          this.rows.delete(key);
          n += 1;
        }
      }
      return { rows: [], rowCount: n };
    }
    throw new Error(`unexpected query: ${text}`);
  }

  async connect(): Promise<never> {
    throw new Error('PostgresNonceStore must not need a dedicated connection');
  }
}
