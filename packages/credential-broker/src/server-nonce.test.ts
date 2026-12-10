/**
 * Server-level replay protection with an injected nonce store
 * (readiness doc §2.3): two broker server instances sharing ONE store
 * must together consume a signed request's nonce exactly once — the
 * distributed property the in-memory cache cannot provide — and a
 * nonce-store failure must fail the request closed
 * (503 NONCE_STORE_UNAVAILABLE) without performing the operation.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { encryptCredential } from './crypto-v2.js';
import { InMemoryCredentialStore } from './store.js';
import { BrokerService } from './service.js';
import { createBrokerServer } from './server.js';
import { MemoryAuditSink } from './audit.js';
import { InMemoryNonceStore, PostgresNonceStore, type NonceStore } from './nonce-store.js';
import { FakeNoncePool } from './nonce-test-fake.js';
import { NonceCache, signRequest, type Caller, type SignedHeaders } from './signing.js';
import { CONN_A1, CONN_A2, ORG_A, testRing } from './test-fixtures.js';

const ring = testRing();
const workerKey = randomBytes(32);
const audit = new MemoryAuditSink();
const sharedStore = new InMemoryNonceStore(new NonceCache(120_000));
const servers: Server[] = [];
const bases: string[] = [];

function makeService(): BrokerService {
  const store = new InMemoryCredentialStore();
  const id = { organizationId: ORG_A, connectionId: CONN_A1, provider: 'google', kind: 'oauth_token_set', credentialVersion: 1 };
  store.seed({ ...id, status: 'connected', expiresAt: '2099-01-01T00:00:00Z',
    encrypted: encryptCredential(JSON.stringify({ access_token: 'AT-SECRET', refresh_token: 'RT-SECRET', expires_at: '2099-01-01T00:00:00Z' }), id, 'org.v1', ring) });
  return new BrokerService({ store, keyRing: ring, writeKeyId: 'org.v1', refresher: async () => { throw new Error('unused'); } });
}

async function start(nonceStore: NonceStore, service: BrokerService = makeService()): Promise<string> {
  const server = createBrokerServer({
    service,
    audit,
    callerKeys: new Map<Caller, Buffer[]>([['worker', [workerKey]]]),
    nonceStore,
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  bases.push(base);
  return base;
}

/** Counts every BrokerService method invocation reaching the service. */
function countingService(): { service: BrokerService; calls: string[] } {
  const calls: string[] = [];
  const inner = makeService();
  const service = new Proxy(inner, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        calls.push(String(prop));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { service, calls };
}

const counting = countingService();
/** Fails its first consume (outage), then delegates to a working store. */
const flakyDelegate = new InMemoryNonceStore(new NonceCache(120_000));
let flakyFailuresLeft = 1;
const flakyStore: NonceStore = {
  consume: async (caller, nonce, now) => {
    if (flakyFailuresLeft > 0) {
      flakyFailuresLeft -= 1;
      throw new Error('nonce store unavailable');
    }
    return flakyDelegate.consume(caller, nonce, now);
  },
};
/** One PostgresNonceStore shared by two server instances (round 3). */
const pgSharedStore = new PostgresNonceStore(new FakeNoncePool(() => Date.now()));

beforeAll(async () => {
  await start(sharedStore); // instance A
  await start(sharedStore); // instance B, same store
  await start({ consume: async () => { throw new Error('nonce store unavailable'); } }); // failing store
  await start(pgSharedStore); // Postgres-store instance A (bases[3])
  await start(pgSharedStore); // Postgres-store instance B (bases[4])
  await start({ consume: async () => { throw new Error('nonce store unavailable'); } }, counting.service); // bases[5]
  await start(flakyStore); // bases[6]
});
afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
});

const ids = { organizationId: ORG_A, connectionId: CONN_A1 };

async function sendSigned(base: string, headers: SignedHeaders, body: string) {
  const res = await fetch(base + '/v1/access-token', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  return { status: res.status, text: await res.text() };
}

describe('broker nonce store integration', () => {
  it('a signed request replayed against a SECOND instance sharing the store is rejected', async () => {
    const body = JSON.stringify(ids);
    const headers = signRequest({ caller: 'worker', key: workerKey, method: 'POST', path: '/v1/access-token', body, nonce: 'shared-nonce-00000001' });
    const first = await sendSigned(bases[0]!, headers, body);
    expect(first.status).toBe(200);
    expect(first.text).toContain('AT-SECRET');
    const replay = await sendSigned(bases[1]!, headers, body);
    expect(replay.status).toBe(401);
    expect(replay.text).not.toContain('AT-SECRET');
    // The replay attempt is audited as unauthenticated/REPLAY.
    expect(audit.events.some((e) => e.outcome === 'unauthenticated' && e.detail === 'REPLAY')).toBe(true);
  });

  it('a forged signature does not burn the nonce: the genuine request still succeeds', async () => {
    const body = JSON.stringify(ids);
    const forged = signRequest({ caller: 'worker', key: randomBytes(32), method: 'POST', path: '/v1/access-token', body, nonce: 'shared-nonce-00000002' });
    expect((await sendSigned(bases[0]!, forged, body)).status).toBe(401);
    const genuine = signRequest({ caller: 'worker', key: workerKey, method: 'POST', path: '/v1/access-token', body, nonce: 'shared-nonce-00000002' });
    expect((await sendSigned(bases[1]!, genuine, body)).status).toBe(200);
  });

  it('a nonce-store failure fails closed: 503 NONCE_STORE_UNAVAILABLE and no token is released', async () => {
    const body = JSON.stringify(ids);
    const headers = signRequest({ caller: 'worker', key: workerKey, method: 'POST', path: '/v1/access-token', body, nonce: 'shared-nonce-00000003' });
    const r = await sendSigned(bases[2]!, headers, body);
    expect(r.status).toBe(503);
    expect(r.text).toBe(JSON.stringify({ error: 'NONCE_STORE_UNAVAILABLE' }));
    expect(r.text).not.toContain('AT-SECRET');
    expect(audit.events.some((e) => e.outcome === 'error' && e.detail === 'NONCE_STORE_UNAVAILABLE')).toBe(true);
  });

  it('(round 3, property b) with the POSTGRES nonce store, a request replayed against a second instance is rejected at the nonce layer', async () => {
    const body = JSON.stringify(ids);
    const headers = signRequest({ caller: 'worker', key: workerKey, method: 'POST', path: '/v1/access-token', body, nonce: 'shared-nonce-00000004' });
    const first = await sendSigned(bases[3]!, headers, body);
    expect(first.status).toBe(200);
    expect(first.text).toContain('AT-SECRET');
    const replay = await sendSigned(bases[4]!, headers, body);
    expect(replay.status).toBe(401);
    expect(replay.text).not.toContain('AT-SECRET');
  });

  it('(round 3, property d) a nonce-store outage performs NO operation: the service is never invoked', async () => {
    const body = JSON.stringify(ids);
    const headers = signRequest({ caller: 'worker', key: workerKey, method: 'POST', path: '/v1/access-token', body, nonce: 'shared-nonce-00000005' });
    const r = await sendSigned(bases[5]!, headers, body);
    expect(r.status).toBe(503);
    expect(r.text).toBe(JSON.stringify({ error: 'NONCE_STORE_UNAVAILABLE' }));
    // Stronger than "no token in the response": the protected operation
    // did not run at all — zero service method invocations were recorded.
    expect(counting.calls).toEqual([]);
  });

  it('(round 3, property e) a FAILED consume does not burn the nonce: the identical request succeeds after the store recovers', async () => {
    // Design (readiness doc §2.3): consumption is one atomic INSERT; a
    // store failure means nothing was written, so the client's unchanged
    // retry must be accepted once the store is back.
    const body = JSON.stringify(ids);
    const headers = signRequest({ caller: 'worker', key: workerKey, method: 'POST', path: '/v1/access-token', body, nonce: 'shared-nonce-00000006' });
    expect((await sendSigned(bases[6]!, headers, body)).status).toBe(503);
    const retry = await sendSigned(bases[6]!, headers, body);
    expect(retry.status).toBe(200);
    expect(retry.text).toContain('AT-SECRET');
    // And now it IS burned: a third identical request is a replay.
    expect((await sendSigned(bases[6]!, headers, body)).status).toBe(401);
  });

  it('(round 3, property e) a SUCCESSFUL consume burns the nonce even when the operation then fails', async () => {
    // The converse half of the design: the nonce is consumed after
    // signature verification and BEFORE the operation runs, so a request
    // whose operation fails (here: unknown connection) cannot be
    // replayed verbatim — the client must re-sign with a fresh nonce.
    const unknown = { organizationId: ORG_A, connectionId: CONN_A2 };
    const body = JSON.stringify(unknown);
    const headers = signRequest({ caller: 'worker', key: workerKey, method: 'POST', path: '/v1/access-token', body, nonce: 'shared-nonce-00000007' });
    expect((await sendSigned(bases[0]!, headers, body)).status).toBe(404); // operation ran, NOT_FOUND
    expect((await sendSigned(bases[0]!, headers, body)).status).toBe(401); // replay, not another 404
    const fresh = signRequest({ caller: 'worker', key: workerKey, method: 'POST', path: '/v1/access-token', body, nonce: 'shared-nonce-00000008' });
    expect((await sendSigned(bases[0]!, fresh, body)).status).toBe(404); // fresh nonce: operation runs again
  });
});
