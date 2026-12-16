/**
 * Nonce store unit tests (readiness doc §2.3). The Postgres store is
 * exercised against a fake pool that models exactly the properties the
 * consume protocol relies on: INSERT ... ON CONFLICT DO NOTHING is
 * atomic (check-and-set in one step), and expires_at is compared
 * against the database clock. The real schema/grants behaviour is
 * covered by nonce-store.contract.test.ts (PG-gated).
 */
import { describe, expect, it } from 'vitest';
import { InMemoryNonceStore, PostgresNonceStore } from './nonce-store.js';
import { NonceCache, type Caller } from './signing.js';
import { FakeNoncePool } from './nonce-test-fake.js';

const WEB: Caller = 'web';
const WORKER: Caller = 'worker';

describe('InMemoryNonceStore', () => {
  it('consumes a nonce once, then reports replay; the same nonce under another caller is independent', async () => {
    const store = new InMemoryNonceStore(new NonceCache(120_000));
    const now = 1_000_000;
    await expect(store.consume(WEB, 'nonce-abcdefghij', now)).resolves.toBe('consumed');
    await expect(store.consume(WEB, 'nonce-abcdefghij', now)).resolves.toBe('replay');
    await expect(store.consume(WORKER, 'nonce-abcdefghij', now)).resolves.toBe('consumed');
  });

  it('forgets a nonce after its TTL', async () => {
    const store = new InMemoryNonceStore(new NonceCache(1_000));
    await expect(store.consume(WEB, 'nonce-abcdefghij', 0)).resolves.toBe('consumed');
    await expect(store.consume(WEB, 'nonce-abcdefghij', 1_001)).resolves.toBe('consumed');
  });
});

describe('PostgresNonceStore (fake pool)', () => {
  function setup() {
    let nowMs = 1_700_000_000_000;
    const pool = new FakeNoncePool(() => nowMs);
    const store = new PostgresNonceStore(pool, { ttlSeconds: 120, cleanupIntervalMs: 60_000, now: () => nowMs });
    return { pool, store, advance: (ms: number) => { nowMs += ms; } };
  }

  it('consumes once; the same (caller, nonce) again is a replay; another caller is independent', async () => {
    const { store } = setup();
    await expect(store.consume(WEB, 'nonce-1')).resolves.toBe('consumed');
    await expect(store.consume(WEB, 'nonce-1')).resolves.toBe('replay');
    await expect(store.consume(WORKER, 'nonce-1')).resolves.toBe('consumed');
  });

  it('two concurrent consumes of the same pair: exactly one wins', async () => {
    const { store } = setup();
    const results = await Promise.all([store.consume(WEB, 'nonce-race'), store.consume(WEB, 'nonce-race')]);
    expect(results.sort()).toEqual(['consumed', 'replay']);
  });

  it('an expired leftover row does not false-reject a fresh nonce (delete-expired + retry)', async () => {
    const { store, advance } = setup();
    await expect(store.consume(WEB, 'nonce-2')).resolves.toBe('consumed');
    advance(121_000); // past the 120 s TTL; the row is still physically present
    await expect(store.consume(WEB, 'nonce-2')).resolves.toBe('consumed');
    // ...and the new consumption is live: an immediate retry is a replay.
    await expect(store.consume(WEB, 'nonce-2')).resolves.toBe('replay');
  });

  it('cleanup is throttled to at most once per interval per process', async () => {
    const { pool, store, advance } = setup();
    await store.consume(WEB, 'nonce-a');
    await store.consume(WEB, 'nonce-b');
    expect(pool.cleanupRuns).toBe(1);
    advance(61_000);
    await store.consume(WEB, 'nonce-c');
    expect(pool.cleanupRuns).toBe(2);
  });

  it('a store failure propagates (the server fails closed on it)', async () => {
    const { pool, store } = setup();
    pool.failNextQuery = new Error('database unavailable');
    await expect(store.consume(WEB, 'nonce-3')).rejects.toThrow('database unavailable');
  });

  it('(round 3, property a/b) two independent store instances sharing one database race the same pair: exactly one consumes it', async () => {
    // The multi-instance property the per-process in-memory cache cannot
    // provide: two PostgresNonceStore instances (two broker processes)
    // over ONE shared table. The fake models the atomicity of a single
    // INSERT ... ON CONFLICT statement; real cross-connection contention
    // is proven by the PG-gated contract test at staging.
    const nowMs = 1_700_000_000_000;
    const pool = new FakeNoncePool(() => nowMs);
    const instanceA = new PostgresNonceStore(pool, { ttlSeconds: 120, now: () => nowMs });
    const instanceB = new PostgresNonceStore(pool, { ttlSeconds: 120, now: () => nowMs });
    const attempts = [
      ...Array.from({ length: 4 }, () => instanceA.consume(WEB, 'nonce-shared')),
      ...Array.from({ length: 4 }, () => instanceB.consume(WEB, 'nonce-shared')),
    ];
    const results = await Promise.all(attempts);
    expect(results.filter((r) => r === 'consumed')).toHaveLength(1);
    expect(results.filter((r) => r === 'replay')).toHaveLength(7);
    // And it stays consumed for both instances afterwards.
    await expect(instanceA.consume(WEB, 'nonce-shared')).resolves.toBe('replay');
    await expect(instanceB.consume(WEB, 'nonce-shared')).resolves.toBe('replay');
  });

  it('(round 3, property c) opportunistic cleanup physically removes expired rows and keeps live ones', async () => {
    const { pool, store, advance } = setup();
    await store.consume(WEB, 'nonce-old-1');
    await store.consume(WEB, 'nonce-old-2');
    expect(pool.rows.size).toBe(2);
    advance(121_000); // both rows past the 120 s TTL
    await store.consume(WEB, 'nonce-fresh'); // triggers the (throttled) cleanup sweep
    expect(pool.rows.has('web|nonce-old-1')).toBe(false);
    expect(pool.rows.has('web|nonce-old-2')).toBe(false);
    expect(pool.rows.has('web|nonce-fresh')).toBe(true);
    expect(pool.rows.size).toBe(1);
  });

  it('(round 3, property e) a consume whose INSERT fails does NOT burn the nonce: the legitimate retry consumes it', async () => {
    // Design (readiness doc §2.3): consumption is the single atomic
    // INSERT. If that statement fails (outage), nothing was written, so
    // the nonce is not consumed and the client's retry — after
    // re-signing nothing, the request is unchanged — must succeed once
    // the store recovers. The converse (a SUCCESSFUL consume burns the
    // nonce even if the protected operation then fails) is proven at
    // the server level in server-nonce.test.ts.
    const { pool, store } = setup();
    pool.failNextQuery = new Error('database unavailable');
    await expect(store.consume(WEB, 'nonce-retry')).rejects.toThrow('database unavailable');
    expect(pool.rows.has('web|nonce-retry')).toBe(false);
    await expect(store.consume(WEB, 'nonce-retry')).resolves.toBe('consumed');
    await expect(store.consume(WEB, 'nonce-retry')).resolves.toBe('replay');
  });
});
