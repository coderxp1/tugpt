/**
 * Deterministic regression tests for the nonce-store expired-row race
 * (SESSION2-RUN11-STEP-H-FINDING.md; ChatGPT reply #25).
 *
 * The defect: consume() concluded 'replay' when its conditional
 * DELETE ... WHERE expires_at <= now() reported 0 rows — but 0 rows
 * also occurs when another broker process's opportunistic cleanup
 * swept the expired leftover row in the window between the victim's
 * conflicting INSERT and its DELETE. Nobody had consumed the nonce.
 *
 * These tests control the interleaving EXACTLY, with a sequenced pool
 * wrapper around FakeNoncePool: a hook fires a chosen statement (the
 * store's own table-wide cleanup, or a competing live consumption) at
 * a precise point in the victim's statement sequence. No sleeps, no
 * timing dependence: the same interleaving is produced on every run,
 * against any implementation of consume().
 *
 * The headline test fails against the original consume() (single
 * delete + single retry, 'replay' on a 0-row delete) and passes
 * against the corrected one (bounded retry of the insert /
 * delete-expired cycle).
 */
import { describe, expect, it } from 'vitest';
import { PostgresNonceStore } from './nonce-store.js';
import type { Caller } from './signing.js';
import type { PgPoolLike, PgQueryResult } from './postgres-store.js';
import { FakeNoncePool } from './nonce-test-fake.js';

const WEB: Caller = 'web';

const CLEANUP_SQL = `DELETE FROM public.broker_request_nonces WHERE expires_at <= now()`;

function isInsert(text: string): boolean {
  return text.includes('INSERT INTO public.broker_request_nonces');
}
function isDeleteOne(text: string): boolean {
  return text.includes('DELETE FROM public.broker_request_nonces') && text.includes('caller = $1');
}

type Hook = (stmt: { text: string; values: unknown[] }) => Promise<void>;

/**
 * A pool wrapper that runs `hook` immediately BEFORE the first
 * statement matching `trigger` is delegated to the inner pool — i.e.
 * it splices another process's work into the exact window between
 * two of the victim's own statements. Also counts statements by kind
 * and records the row counts the victim's conditional deletes see.
 */
class SequencedPool implements PgPoolLike {
  insertCount = 0;
  deleteOneCount = 0;
  readonly deleteOneRowCounts: (number | null)[] = [];
  private hookFired = false;

  constructor(
    private readonly inner: FakeNoncePool,
    private readonly trigger: (text: string) => boolean,
    private readonly hook: Hook,
  ) {}

  async query(text: string, values: unknown[] = []): Promise<PgQueryResult> {
    if (!this.hookFired && this.trigger(text)) {
      this.hookFired = true;
      await this.hook({ text, values });
    }
    if (isInsert(text)) this.insertCount += 1;
    if (isDeleteOne(text)) this.deleteOneCount += 1;
    const result = await this.inner.query(text, values);
    if (isDeleteOne(text)) this.deleteOneRowCounts.push(result.rowCount);
    return result;
  }

  async connect(): Promise<never> {
    throw new Error('PostgresNonceStore must not need a dedicated connection');
  }
}

/** A pool wrapper that throws a chosen error on the first statement matching `trigger`. */
class FailingPool implements PgPoolLike {
  private fired = false;
  constructor(
    private readonly inner: FakeNoncePool,
    private readonly trigger: (text: string) => boolean,
    private readonly error: Error,
  ) {}

  async query(text: string, values: unknown[] = []): Promise<PgQueryResult> {
    if (!this.fired && this.trigger(text)) {
      this.fired = true;
      throw this.error;
    }
    return this.inner.query(text, values);
  }

  async connect(): Promise<never> {
    throw new Error('PostgresNonceStore must not need a dedicated connection');
  }
}

function setup() {
  const nowMs = 1_700_000_000_000;
  const pool = new FakeNoncePool(() => nowMs);
  const makeStore = (p: PgPoolLike) =>
    new PostgresNonceStore(p, { ttlSeconds: 120, cleanupIntervalMs: 60_000, now: () => nowMs });
  return { pool, makeStore, now: () => nowMs };
}

describe('PostgresNonceStore expired-row race (deterministic regression)', () => {
  it('cleanup sweeping the expired row between the conflicting INSERT and the conditional DELETE does not false-reject the consume', async () => {
    const { pool, makeStore, now } = setup();
    const nonce = 'nonce-swept-mid-consume';
    // Seed an already-expired leftover row for (web, nonce).
    pool.rows.set(`${WEB}|${nonce}`, now() - 1_000);

    // Interleaving, fired deterministically: the victim's first
    // INSERT has conflicted against the expired row; before its
    // conditional DELETE runs, an independent process's opportunistic
    // cleanup (the store's own CLEANUP_SQL, verbatim) removes the
    // expired row. The victim's DELETE therefore affects 0 rows.
    const sequenced = new SequencedPool(pool, isDeleteOne, async () => {
      await pool.query(CLEANUP_SQL);
      expect(pool.rows.has(`${WEB}|${nonce}`)).toBe(false); // the sweep really removed it
    });
    const store = makeStore(sequenced);

    await expect(store.consume(WEB, nonce)).resolves.toBe('consumed');
    // Proof the intended interleaving is the one that ran: the
    // victim's first conditional delete saw 0 rows, and acceptance
    // came from a retried INSERT (initial + at least one retry).
    expect(sequenced.deleteOneRowCounts[0]).toBe(0);
    expect(sequenced.insertCount).toBeGreaterThanOrEqual(2);
    // The nonce is now genuinely consumed: a second consume is a replay.
    await expect(store.consume(WEB, nonce)).resolves.toBe('replay');
  });

  it('expired nonce replacement without interference: an expired leftover row is replaced, then the fresh consumption is live', async () => {
    const { pool, makeStore, now } = setup();
    const nonce = 'nonce-expired-replacement';
    pool.rows.set(`${WEB}|${nonce}`, now() - 1_000);
    const store = makeStore(pool);
    await expect(store.consume(WEB, nonce)).resolves.toBe('consumed');
    expect(pool.rows.get(`${WEB}|${nonce}`)).toBeGreaterThan(now());
    await expect(store.consume(WEB, nonce)).resolves.toBe('replay');
  });

  it('live nonce replay is rejected, and the retry cycle never deletes a live nonce', async () => {
    const { pool, makeStore, now } = setup();
    const nonce = 'nonce-live';
    const store = makeStore(pool);
    await expect(store.consume(WEB, nonce)).resolves.toBe('consumed');
    const liveExpiry = pool.rows.get(`${WEB}|${nonce}`);
    expect(liveExpiry).toBeGreaterThan(now());
    // The replay attempt runs the full delete-expired + retry cycle;
    // the live row must survive it untouched.
    await expect(store.consume(WEB, nonce)).resolves.toBe('replay');
    expect(pool.rows.get(`${WEB}|${nonce}`)).toBe(liveExpiry);
  });

  it('multiple simultaneous consumers of the same nonce: exactly one consumes it', async () => {
    const { pool, makeStore } = setup();
    const nonce = 'nonce-simultaneous';
    const instanceA = makeStore(pool);
    const instanceB = makeStore(pool);
    const results = await Promise.all([
      ...Array.from({ length: 4 }, () => instanceA.consume(WEB, nonce)),
      ...Array.from({ length: 4 }, () => instanceB.consume(WEB, nonce)),
    ]);
    expect(results.filter((r) => r === 'consumed')).toHaveLength(1);
    expect(results.filter((r) => r === 'replay')).toHaveLength(7);
    await expect(instanceA.consume(WEB, nonce)).resolves.toBe('replay');
  });

  it('a consume that loses the nonce to a live consumption inside its retry window is not accepted', async () => {
    const { pool, makeStore, now } = setup();
    const nonce = 'nonce-lost-in-window';
    pool.rows.set(`${WEB}|${nonce}`, now() - 1_000); // expired leftover
    // In the victim's window, another consumer sweeps the expired row
    // AND consumes the nonce itself, leaving a LIVE row. The victim —
    // whose view of the nonce is now superseded — must not be
    // accepted: its retried INSERT conflicts with the live row on
    // every attempt.
    const sequenced = new SequencedPool(pool, isDeleteOne, async () => {
      await pool.query(CLEANUP_SQL);
      pool.rows.set(`${WEB}|${nonce}`, now() + 120_000); // the other consumer's live row
    });
    const store = makeStore(sequenced);
    await expect(store.consume(WEB, nonce)).resolves.toBe('replay');
    // The live row is the other consumer's, untouched by the victim.
    expect(pool.rows.get(`${WEB}|${nonce}`)).toBe(now() + 120_000);
  });

  it('retry budget exhaustion is safe and bounded: a persistently live row yields replay, never a throw or a double-accept', async () => {
    const { pool, makeStore, now } = setup();
    const nonce = 'nonce-budget';
    pool.rows.set(`${WEB}|${nonce}`, now() + 120_000); // live row blocks every attempt
    const sequenced = new SequencedPool(pool, () => false, async () => undefined);
    const store = makeStore(sequenced);
    await expect(store.consume(WEB, nonce)).resolves.toBe('replay');
    // Bounded: 1 initial INSERT + 3 retried cycles (DELETE + INSERT).
    expect(sequenced.insertCount).toBe(4);
    expect(sequenced.deleteOneCount).toBe(3);
    expect(sequenced.deleteOneRowCounts).toEqual([0, 0, 0]);
    expect(pool.rows.get(`${WEB}|${nonce}`)).toBe(now() + 120_000);
  });

  it('database errors remain fail-closed at every point of the cycle', async () => {
    // (a) Error on the recovery DELETE: propagates, does not degrade
    // to 'replay' or 'consumed', and burns nothing.
    {
      const { pool, makeStore, now } = setup();
      const nonce = 'nonce-error-on-delete';
      pool.rows.set(`${WEB}|${nonce}`, now() - 1_000);
      const failing = new FailingPool(pool, isDeleteOne, new Error('database unavailable'));
      await expect(makeStore(failing).consume(WEB, nonce)).rejects.toThrow('database unavailable');
      // The expired leftover is still there (the delete never ran) and
      // a healthy retry performs the replacement normally.
      await expect(makeStore(pool).consume(WEB, nonce)).resolves.toBe('consumed');
    }
    // (b) Error on the retried INSERT: propagates; the nonce is not
    // burned (the failed statement wrote nothing).
    {
      const { pool, makeStore, now } = setup();
      const nonce = 'nonce-error-on-retry-insert';
      pool.rows.set(`${WEB}|${nonce}`, now() - 1_000);
      let inserts = 0;
      const failing = new FailingPool(
        pool,
        (text) => isInsert(text) && ++inserts === 2,
        new Error('database unavailable'),
      );
      await expect(makeStore(failing).consume(WEB, nonce)).rejects.toThrow('database unavailable');
      await expect(makeStore(pool).consume(WEB, nonce)).resolves.toBe('consumed');
      await expect(makeStore(pool).consume(WEB, nonce)).resolves.toBe('replay');
    }
  });
});
