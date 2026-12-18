/**
 * @file broker-instance-lock.test.ts
 * @description Single-instance enforcement for the credential broker
 * (apps/worker/src/broker-bootstrap.ts, BROKER-DEPLOYMENT.md §5).
 *
 * The deployment pins the broker to exactly one replica, so a second
 * replica must refuse to start rather than violate the pin. (Replay
 * protection itself is distributed via PostgresNonceStore; the lock is
 * the retained deployment-level guard.)
 * These tests exercise acquireBrokerInstanceLock against a fake pool that
 * models the one property of Postgres the mechanism relies on: a
 * session-level advisory lock is held by exactly one session at a time
 * and is dropped when that session ends.
 */

import { describe, it, expect } from 'vitest';
import type {
  PgClientLike,
  PgPoolLike,
  PgQueryResult,
} from '@tugpt/credential-broker';
import { acquireBrokerInstanceLock } from '../src/broker-bootstrap.js';

/** A fake "database": one advisory lock, held by at most one client. */
function fakeDatabase() {
  let holder: FakeClient | null = null;

  class FakeClient implements PgClientLike {
    released = false;
    destroyed = false;

    async query(text: string): Promise<PgQueryResult> {
      if (this.released) throw new Error('client already released');
      if (text.includes('pg_try_advisory_lock')) {
        if (holder !== null && holder !== this) {
          return { rows: [{ locked: false }], rowCount: 1 };
        }
        // The fake database must record WHICH client holds its one advisory
        // lock; identity comparison against the closure variable is the
        // mechanism under test, so `this` is stored deliberately here.
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        holder = this;
        return { rows: [{ locked: true }], rowCount: 1 };
      }
      if (text.includes('pg_advisory_unlock')) {
        if (holder === this) holder = null;
        return { rows: [{ pg_advisory_unlock: true }], rowCount: 1 };
      }
      throw new Error(`unexpected query: ${text}`);
    }

    release(err?: Error | boolean): void {
      this.released = true;
      if (err) this.destroyed = true;
      // A session lock dies with its session, however the session ends.
      if (holder === this) holder = null;
    }
  }

  const pool: PgPoolLike = {
    query: async () => {
      throw new Error('the instance lock must use a dedicated connection');
    },
    connect: async () => new FakeClient(),
  };

  return { pool, isHeld: () => holder !== null };
}

describe('acquireBrokerInstanceLock', () => {
  it('acquires the lock on a dedicated connection and holds it until release', async () => {
    const db = fakeDatabase();
    const lock = await acquireBrokerInstanceLock(db.pool);
    expect(db.isHeld()).toBe(true);
    await lock.release();
    expect(db.isHeld()).toBe(false);
  });

  it('refuses to start when another instance already holds the lock', async () => {
    const db = fakeDatabase();
    const first = await acquireBrokerInstanceLock(db.pool);
    await expect(acquireBrokerInstanceLock(db.pool)).rejects.toThrow(
      /exactly one replica/
    );
    // The first instance is unaffected by the refused start.
    expect(db.isHeld()).toBe(true);
    await first.release();
    expect(db.isHeld()).toBe(false);
  });

  it('allows a new instance after the previous one released (restart is not wedged)', async () => {
    const db = fakeDatabase();
    const first = await acquireBrokerInstanceLock(db.pool);
    await first.release();
    const second = await acquireBrokerInstanceLock(db.pool);
    expect(db.isHeld()).toBe(true);
    await second.release();
  });

  it('release is idempotent', async () => {
    const db = fakeDatabase();
    const lock = await acquireBrokerInstanceLock(db.pool);
    await lock.release();
    await expect(lock.release()).resolves.toBeUndefined();
    expect(db.isHeld()).toBe(false);
  });
});
