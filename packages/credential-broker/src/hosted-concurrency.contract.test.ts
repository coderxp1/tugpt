/**
 * HOSTED-CONCURRENCY PROBES — broker side (paul directive 2026-12-11 §2
 * addition; record: ~/workspace/tugpt-handover/HOSTED-CONCURRENCY-PROBES.md).
 *
 * These probes race the REAL broker stores (PostgresNonceStore,
 * PostgresCredentialStore) through parallel client sessions, the way
 * multiple broker processes on hosted Supabase would. They complement —
 * never replace — the shipped race files and the contract suites:
 *
 *   B1  nonce exactly-once under cross-pool contention (16 racers,
 *       4 pools) + the expired-leftover race (8 racers): exactly one
 *       'consumed', all others 'replay'. Extends the contract suite's
 *       3-way and 8-way same-shape races to process-scale contention
 *       and to the delete-expired-and-retry path under simultaneity.
 *   B2  credential rotation CAS races: two concurrent rotations from
 *       the same expected version — exactly one wins; the stored
 *       ciphertext is the winner's, at the winner's version.
 *   B3  cross-tenant CAS race: a wrong-org rotation racing the
 *       legitimate owner's rotation on the same connection id loses;
 *       the foreign org can never load the credential.
 *   B4  revoke-vs-rotate race: exactly one wins; the final state is
 *       exactly one of (rotated, connected, decryptable) XOR
 *       (revoked, ciphertext gone, revoked_at set) — never a mix.
 *
 * ZERO-SKIPPED SEMANTICS (deliberate deviation from the contract
 * suites' describe.skipIf convention): if TUGPT_BROKER_PG_TEST_URL or
 * TUGPT_BROKER_PG_TEST_ADMIN_URL is missing, beforeAll THROWS and every
 * probe fails. A hosted-concurrency gate that silently skips proves
 * nothing.
 *
 * Fixtures follow the repo's own convention (store.contract.test.ts):
 * organizations are soft-delete-only, so fixture orgs are random UUIDs
 * inserted idempotently by the admin login and never deleted; every
 * test uses fresh connection ids and fresh nonces, keeping runs
 * independent. The broker pool connects as a login that is a member of
 * connect_broker — the same executor shape as production.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { decryptCredential, encryptCredential, type CredentialIdentity, type KeyRing } from './crypto-v2.js';
import { PostgresNonceStore } from './nonce-store.js';
import { PostgresCredentialStore } from './postgres-store.js';
import type { CredentialWrite } from './store.js';
import { testRing } from './test-fixtures.js';

const PG_URL = process.env.TUGPT_BROKER_PG_TEST_URL;
const PG_ADMIN_URL = process.env.TUGPT_BROKER_PG_TEST_ADMIN_URL;

const KIND = 'oauth_token_set';
const PROVIDER = 'google';
const ring: KeyRing = testRing();

function identity(org: string, conn: string, version: number): CredentialIdentity {
  return { organizationId: org, connectionId: conn, provider: PROVIDER, kind: KIND, credentialVersion: version };
}

function write(org: string, conn: string, version: number, plaintext: string): CredentialWrite {
  return {
    credentialVersion: version,
    encrypted: encryptCredential(plaintext, identity(org, conn, version), 'org.v1', ring),
    expiresAt: '2030-01-01T00:00:00.000Z',
    status: 'connected',
  };
}

const REVOKE_WRITE: CredentialWrite = { credentialVersion: 2, encrypted: null, expiresAt: null, status: 'disconnected' };

describe('hosted-concurrency probes: broker stores (fail-closed, zero-skipped)', () => {
  let brokerPool: pg.Pool;
  let adminPool: pg.Pool;
  let store: PostgresCredentialStore;

  beforeAll(() => {
    if (!PG_URL || !PG_ADMIN_URL) {
      throw new Error(
        'HOSTED-CONCURRENCY PROBES REFUSE TO SKIP: set TUGPT_BROKER_PG_TEST_URL ' +
          '(a login that is a member of connect_broker) and TUGPT_BROKER_PG_TEST_ADMIN_URL ' +
          '(fixture setup) to an isolated database with the release migrations applied.',
      );
    }
    brokerPool = new pg.Pool({ connectionString: PG_URL, max: 10 });
    adminPool = new pg.Pool({ connectionString: PG_ADMIN_URL, max: 2 });
    store = new PostgresCredentialStore({ pool: brokerPool });
  });

  afterAll(async () => {
    await brokerPool?.end().catch(() => undefined);
    await adminPool?.end().catch(() => undefined);
  });

  async function newOrg(): Promise<string> {
    const id = randomUUID();
    await adminPool.query(`INSERT INTO public.organizations (id, name, slug) VALUES ($1, $2, $2)`, [
      id,
      `hosted-probe-${id.slice(0, 8)}`,
    ]);
    return id;
  }

  async function createPending(org: string, conn: string): Promise<void> {
    await adminPool.query(
      `INSERT INTO public.connected_accounts (id, organization_id, provider_key, owner_type, credential_kind)
       VALUES ($1, $2, $3, 'organization', $4)`,
      [conn, org, PROVIDER, KIND],
    );
  }

  it(
    'B1: 16 concurrent consumes across 4 independent pools — exactly one consumed, 15 replay',
    async () => {
      const pools = Array.from({ length: 4 }, () => new pg.Pool({ connectionString: PG_URL, max: 4 }));
      try {
        const stores = pools.map((p) => new PostgresNonceStore(p));
        const n = `hprobe-${randomBytes(12).toString('hex')}`;
        const results = await Promise.all(
          stores.flatMap((s) => Array.from({ length: 4 }, () => s.consume('web', n))),
        );
        expect(results).toHaveLength(16);
        expect(results.filter((r) => r === 'consumed')).toHaveLength(1);
        expect(results.filter((r) => r === 'replay')).toHaveLength(15);
        // Cleanup: the broker login may delete its own nonce rows.
        await brokerPool.query(`DELETE FROM public.broker_request_nonces WHERE caller = 'web' AND nonce = $1`, [n]);
      } finally {
        await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
      }
    },
    30_000,
  );

  it(
    'B1b: expired-leftover race — 8 concurrent consumes over an expired row: exactly one consumed',
    async () => {
      const s = new PostgresNonceStore(brokerPool);
      const n = `hprobe-${randomBytes(12).toString('hex')}`;
      // Seed an already-expired row directly (the broker role may INSERT).
      await brokerPool.query(
        `INSERT INTO public.broker_request_nonces (caller, nonce, expires_at) VALUES ('web', $1, now() - interval '1 second')`,
        [n],
      );
      const results = await Promise.all(Array.from({ length: 8 }, () => s.consume('web', n)));
      expect(results.filter((r) => r === 'consumed')).toHaveLength(1);
      expect(results.filter((r) => r === 'replay')).toHaveLength(7);
      await expect(s.consume('web', n)).resolves.toBe('replay');
      await brokerPool.query(`DELETE FROM public.broker_request_nonces WHERE caller = 'web' AND nonce = $1`, [n]);
    },
    30_000,
  );

  it(
    'B2: concurrent rotations from the same expected version — exactly one CAS wins, twice in a row',
    async () => {
      const org = await newOrg();
      const conn = randomUUID();
      await createPending(org, conn);

      // Round 1: 0 -> 1, two different plaintexts race.
      const round1 = await Promise.all([
        store.withConnectionLock(org, conn, (tx) => tx.compareAndSwap(org, conn, 0, write(org, conn, 1, 'alpha-v1'))),
        store.withConnectionLock(org, conn, (tx) => tx.compareAndSwap(org, conn, 0, write(org, conn, 1, 'bravo-v1'))),
      ]);
      expect(round1.filter(Boolean)).toHaveLength(1);
      const winner1 = round1[0] ? 'alpha-v1' : 'bravo-v1';
      const after1 = await store.load(org, conn);
      expect(after1?.credentialVersion).toBe(1);
      expect(decryptCredential(after1!.encrypted!, identity(org, conn, 1), ring)).toBe(winner1);

      // Round 2: 1 -> 2, same race shape from the advanced version.
      const round2 = await Promise.all([
        store.withConnectionLock(org, conn, (tx) => tx.compareAndSwap(org, conn, 1, write(org, conn, 2, 'alpha-v2'))),
        store.withConnectionLock(org, conn, (tx) => tx.compareAndSwap(org, conn, 1, write(org, conn, 2, 'bravo-v2'))),
      ]);
      expect(round2.filter(Boolean)).toHaveLength(1);
      const winner2 = round2[0] ? 'alpha-v2' : 'bravo-v2';
      const after2 = await store.load(org, conn);
      expect(after2?.credentialVersion).toBe(2);
      expect(decryptCredential(after2!.encrypted!, identity(org, conn, 2), ring)).toBe(winner2);
    },
    30_000,
  );

  it(
    'B3: cross-tenant CAS race — the wrong org racing the owner on one connection id always loses',
    async () => {
      const orgA = await newOrg();
      const orgB = await newOrg();
      const conn = randomUUID();
      await createPending(orgA, conn);

      const [legit, foreign] = await Promise.all([
        store.withConnectionLock(orgA, conn, (tx) => tx.compareAndSwap(orgA, conn, 0, write(orgA, conn, 1, 'tenant-a-secret'))),
        store.withConnectionLock(orgB, conn, (tx) => tx.compareAndSwap(orgB, conn, 0, write(orgB, conn, 1, 'tenant-b-forgery'))),
      ]);
      expect(legit).toBe(true);
      expect(foreign).toBe(false);
      expect(await store.load(orgB, conn)).toBeNull();
      const row = await store.load(orgA, conn);
      expect(row?.credentialVersion).toBe(1);
      expect(decryptCredential(row!.encrypted!, identity(orgA, conn, 1), ring)).toBe('tenant-a-secret');
    },
    30_000,
  );

  it(
    'B4: revoke-vs-rotate race — exactly one wins and the final state is never a mix',
    async () => {
      const org = await newOrg();
      const conn = randomUUID();
      await createPending(org, conn);
      const seeded = await store.withConnectionLock(org, conn, (tx) =>
        tx.compareAndSwap(org, conn, 0, write(org, conn, 1, 'pre-race-v1')),
      );
      expect(seeded).toBe(true);

      const [rotated, revoked] = await Promise.all([
        store.withConnectionLock(org, conn, (tx) => tx.compareAndSwap(org, conn, 1, write(org, conn, 2, 'rotated-v2'))),
        store.withConnectionLock(org, conn, (tx) => tx.compareAndSwap(org, conn, 1, REVOKE_WRITE)),
      ]);
      expect([rotated, revoked].filter(Boolean)).toHaveLength(1);

      const row = await store.load(org, conn);
      const acct = await adminPool.query(
        `SELECT status, revoked_at FROM public.connected_accounts WHERE id = $1`,
        [conn],
      );
      const creds = await adminPool.query(
        `SELECT credential_version FROM public.connected_account_credentials WHERE connection_id = $1`,
        [conn],
      );
      if (rotated) {
        // Rotation won: version 2, connected, ciphertext decrypts.
        expect(revoked).toBe(false);
        expect(row?.credentialVersion).toBe(2);
        expect(row?.status).toBe('connected');
        expect(decryptCredential(row!.encrypted!, identity(org, conn, 2), ring)).toBe('rotated-v2');
        expect(acct.rows[0]?.revoked_at).toBeNull();
        expect(creds.rowCount).toBe(1);
      } else {
        // Revocation won: ciphertext gone, terminal revoked_at set,
        // and the broker-facing load sees no live credential.
        expect(rotated).toBe(false);
        expect(row === null || row.encrypted === null).toBe(true);
        expect(acct.rows[0]?.status).toBe('disconnected');
        expect(acct.rows[0]?.revoked_at).not.toBeNull();
        expect(creds.rowCount).toBe(0);
      }
    },
    30_000,
  );
});
