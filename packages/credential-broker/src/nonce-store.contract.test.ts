/**
 * PostgresNonceStore contract against a real database (readiness doc
 * §2.3). Runs only when TUGPT_BROKER_PG_TEST_URL (a login that is a
 * member of `connect_broker`) points at an ISOLATED database with
 * migration 20261129000001 applied — the same gate as
 * store.contract.test.ts, and part of the zero-skipped staging gate.
 * The unit-level protocol (fake pool) is covered in nonce-store.test.ts.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { PostgresNonceStore } from './nonce-store.js';

const PG_URL = process.env.TUGPT_BROKER_PG_TEST_URL;
const pgEnabled = Boolean(PG_URL);

const nonce = () => `pg-nonce-${randomBytes(12).toString('hex')}`;

describe.skipIf(!pgEnabled)('PostgresNonceStore contract (postgres)', () => {
  let pool: pg.Pool;
  let store: PostgresNonceStore;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: PG_URL, max: 4 });
    store = new PostgresNonceStore(pool);
  });
  afterAll(async () => {
    await pool.end().catch(() => undefined);
  });

  it('consumes a nonce exactly once; the second consume is a replay', async () => {
    const n = nonce();
    await expect(store.consume('web', n)).resolves.toBe('consumed');
    await expect(store.consume('web', n)).resolves.toBe('replay');
  });

  it('keys consumption by (caller, nonce): the same nonce under another caller is independent', async () => {
    const n = nonce();
    await expect(store.consume('web', n)).resolves.toBe('consumed');
    await expect(store.consume('worker', n)).resolves.toBe('consumed');
    await expect(store.consume('worker', n)).resolves.toBe('replay');
  });

  it('an expired leftover row does not false-reject a fresh consume of the same nonce', async () => {
    const n = nonce();
    // Seed an already-expired row directly (the broker role may INSERT).
    await pool.query(`INSERT INTO public.broker_request_nonces (caller, nonce, expires_at) VALUES ('web', $1, now() - interval '1 second')`, [n]);
    await expect(store.consume('web', n)).resolves.toBe('consumed');
    await expect(store.consume('web', n)).resolves.toBe('replay');
  });

  it('two store instances racing the same (caller, nonce): exactly one consumes it', async () => {
    const other = new PostgresNonceStore(pool);
    const n = nonce();
    const results = await Promise.all([store.consume('executor', n), other.consume('executor', n), store.consume('executor', n)]);
    expect(results.filter((r) => r === 'consumed')).toHaveLength(1);
    expect(results.filter((r) => r === 'replay')).toHaveLength(2);
  });

  it('(round 3) two independent POOLS (separate connections, as two broker processes) racing: exactly one consumes it', async () => {
    // Stronger than the same-pool race above: the two stores share no
    // connection, so the exactly-once property can only come from the
    // table's PRIMARY KEY + ON CONFLICT semantics under real row
    // contention — the property the in-memory fakes cannot model.
    const poolB = new pg.Pool({ connectionString: PG_URL, max: 4 });
    try {
      const storeB = new PostgresNonceStore(poolB);
      const n = nonce();
      const results = await Promise.all([
        ...Array.from({ length: 4 }, () => store.consume('web', n)),
        ...Array.from({ length: 4 }, () => storeB.consume('web', n)),
      ]);
      expect(results.filter((r) => r === 'consumed')).toHaveLength(1);
      expect(results.filter((r) => r === 'replay')).toHaveLength(7);
    } finally {
      await poolB.end().catch(() => undefined);
    }
  });

  it('(round 3) the TTL is enforced by the DATABASE clock: after expiry the same nonce consumes again', async () => {
    // INSERT computes expires_at from now() in SQL, and the
    // delete-expired compare also uses now() — no application clock is
    // involved. A 1-second TTL plus a real wait proves the DB-side
    // expiry + delete-and-retry path end to end.
    const shortLived = new PostgresNonceStore(pool, { ttlSeconds: 1 });
    const n = nonce();
    await expect(shortLived.consume('web', n)).resolves.toBe('consumed');
    await expect(shortLived.consume('web', n)).resolves.toBe('replay');
    await new Promise((r) => setTimeout(r, 1300));
    await expect(shortLived.consume('web', n)).resolves.toBe('consumed');
    await expect(shortLived.consume('web', n)).resolves.toBe('replay');
  });

  it('(batch 08) grants posture: connect_broker holds exactly the consume protocol verbs — INSERT/DELETE plus the SELECT its own statements require; UPDATE stays denied and no other role can read nonces', async () => {
    // Migration 20261129000004 granted the broker role INSERT and DELETE
    // only — a posture this suite once asserted as a virtue, until the
    // hosted concurrency probes proved the store cannot execute under
    // it (D-NONCE-1): INSERT ... ON CONFLICT ... RETURNING needs SELECT
    // visibility, and the DELETE predicates read caller/nonce/expires_at.
    // Migration 20261129000020 corrects it to the least-privilege set:
    // column-level SELECT (caller, nonce, expires_at) plus one SELECT
    // policy scoped TO connect_broker. The test login is a MEMBER of
    // connect_broker; SET ROLE drops the login's own privileges so what
    // remains is the role's grant set.
    const client = await pool.connect();
    const n = nonce();
    try {
      await client.query('SET ROLE connect_broker');
      // The SELECT the protocol itself needs now works under the role.
      await expect(client.query('SELECT caller, nonce, expires_at FROM public.broker_request_nonces LIMIT 1')).resolves.toBeDefined();
      // UPDATE was never part of the protocol and stays denied.
      await expect(client.query(`UPDATE public.broker_request_nonces SET nonce = 'x' WHERE nonce = $1`, [n])).rejects.toMatchObject({ code: '42501' });
      // The verbs the consume protocol needs do work under the role.
      const ins = await client.query(`INSERT INTO public.broker_request_nonces (caller, nonce, expires_at) VALUES ('web', $1, now() + interval '120 seconds') ON CONFLICT (caller, nonce) DO NOTHING RETURNING nonce`, [n]);
      expect(ins.rowCount).toBe(1);
      const del = await client.query(`DELETE FROM public.broker_request_nonces WHERE caller = 'web' AND nonce = $1`, [n]);
      expect(del.rowCount).toBe(1);
      await client.query('RESET ROLE');
      // Negative: the roles that must NOT read nonces still cannot. The
      // broker login cannot SET ROLE into roles it is not a member of,
      // so this is asserted against the same catalogs the privilege
      // system enforces: no SELECT privilege (directly or via PUBLIC)
      // for anon / authenticated / service_role, and exactly one SELECT
      // policy on the table, attached to connect_broker alone.
      for (const role of ['anon', 'authenticated', 'service_role']) {
        const priv = await client.query('SELECT has_table_privilege($1, $2, $3) AS ok', [role, 'public.broker_request_nonces', 'SELECT']);
        expect(priv.rows[0].ok).toBe(false);
      }
      const policies = await client.query(
        `SELECT roles::text[] AS roles FROM pg_policies WHERE schemaname = 'public' AND tablename = 'broker_request_nonces' AND cmd = 'SELECT'`,
      );
      expect(policies.rows).toHaveLength(1);
      expect(policies.rows[0].roles).toEqual(['connect_broker']);
    } finally {
      await client.query('RESET ROLE').catch(() => undefined);
      client.release();
    }
  });
});
