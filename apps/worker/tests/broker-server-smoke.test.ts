/**
 * @file broker-server-smoke.test.ts
 * @description Boot smoke test for the real broker composition
 * (src/broker-bootstrap.ts): configuration from loadBrokerConfig, org +
 * platform services over a fake pool, the durable audit sink. Asserts the
 * two behaviours that prove the process came up correctly without a
 * database: GET /healthz answers 200, and an unsigned operation request is
 * rejected 401 UNAUTHENTICATED. Neither path issues a query.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PgPoolLike } from '@tugpt/credential-broker';
import { loadBrokerConfig } from '../src/broker-config.js';
import { buildBrokerServer } from '../src/broker-bootstrap.js';

const fakePool: PgPoolLike = {
  query: async () => ({ rows: [], rowCount: 0 }),
  connect: async () => {
    throw new Error('the smoke test must not open a connection');
  },
};

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const hex = randomBytes(32).toString('hex');
  const config = loadBrokerConfig(
    {
      CONNECT_EGRESS_PROXY: 'http://egress-proxy:3128',
      TUGPT_BROKER_DATABASE_URL: 'postgres://broker@db.invalid:5432/tugpt',
      NEXT_PUBLIC_SUPABASE_URL: 'https://staging-project.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
      TUGPT_SECRET_KEY_PLATFORM_V1: randomBytes(32).toString('base64'),
      TUGPT_SECRET_WRITE_KEY_ID: 'platform.v1',
      TUGPT_BROKER_CALLER_KEY: hex,
      TUGPT_BROKER_WORKER_KEY: hex,
      TUGPT_BROKER_EXECUTOR_KEY: hex,
      TUGPT_BROKER_PLATFORM_KEY: hex,
    },
    {
      readFile: () => {
        throw new Error('ENOENT');
      },
    }
  );
  server = buildBrokerServer({
    config,
    pool: fakePool,
    refresher: async () => {
      throw new Error('unused in the smoke test');
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('credential broker boot smoke', () => {
  it('answers GET /healthz with 200 {ok:true}', async () => {
    const res = await fetch(`${baseUrl}/healthz`);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true });
  });

  it('rejects an unsigned operation request with 401 UNAUTHENTICATED', async () => {
    const res = await fetch(`${baseUrl}/v1/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        organizationId: '11111111-1111-4111-8111-111111111111',
        connectionId: 'aaaaaaaa-0000-4000-8000-000000000001',
      }),
    });
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ error: 'UNAUTHENTICATED' });
  });
});
