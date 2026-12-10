/**
 * microsoft-oauth — the Microsoft Connect flow's tests (M365 milestone,
 * with the negative-case set from the backend-runtime suite merged in at
 * Landing Batch 02 integration: tampered/malformed/expired state,
 * no-refresh-token, transport failure, broker failure, unprovisioned start).
 *
 * Everything is mocked: an in-memory fake of the PostgREST builder over plain
 * row arrays, platform secrets sealed with a throwaway key ring, a fetch stub
 * for the Entra token endpoint + Graph `/me`, and a broker stub. No network,
 * no live Microsoft tenant. The behaviours pinned here are the milestone's
 * contracts:
 *   - default start reproduces the original single-scope flow byte-for-byte;
 *   - scopes resolve from the registry by capability, never from code;
 *   - an unknown capability fails the start before any row is written;
 *   - completion consumes the single-use pending authorization (state replay
 *     fails closed), reconciles granted scopes (under-grant stores nothing),
 *     captures the mailbox identity, and stores through the broker;
 *   - a scope-upgrade reconnect stores against the existing live connection
 *     and supersedes the pending row instead of duplicating the connection.
 */
import { describe, it, expect, vi } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { encryptSecret, encodeBytea, type KeyRing } from '@tugpt/security';
import type { BrokerClient } from '@tugpt/credential-broker';
import {
  startMicrosoftConnectOAuth,
  completeMicrosoftConnectOAuth,
  type MicrosoftOAuthDeps,
} from './microsoft-oauth.js';

/* ---------------- fixtures ---------------- */

const ORG = '11111111-1111-4111-8111-111111111111';
const USER = 'cccccccc-0000-4000-8000-000000000001';
const REDIRECT = 'https://staging.tugpt.pro/api/v1/connect/oauth/callback/microsoft';
const NOW = Date.parse('2026-11-29T00:00:00Z');
const KEY_ID = 'platform.v1';
const KEYS: KeyRing = new Map([[KEY_ID, randomBytes(32)]]);
const UPN = 'owner@contoso.example';
const CLIENT_JSON = JSON.stringify({ client_id: 'ms-client-id', client_secret: 'ms-client-secret' });
const STATE_SECRET = 'state-secret-for-tests';

type Row = Record<string, unknown>;

/* ---------------- in-memory PostgREST fake ---------------- */

class FakeBuilder implements PromiseLike<{ data: unknown; error: unknown }> {
  private op: 'select' | 'insert' | 'update' = 'select';
  private payload: Row | null = null;
  private filters: Array<(r: Row) => boolean> = [];
  private orderSpec: { col: string; ascending: boolean } | null = null;
  private limitN: number | null = null;

  constructor(
    private readonly rows: Row[],
    private readonly stamp: () => string,
  ) {}

  select(_cols?: string): this {
    return this;
  }
  insert(row: Row): this {
    this.op = 'insert';
    this.payload = row;
    return this;
  }
  update(row: Row): this {
    this.op = 'update';
    this.payload = row;
    return this;
  }
  eq(col: string, val: unknown): this {
    this.filters.push((r) => r[col] === val);
    return this;
  }
  neq(col: string, val: unknown): this {
    this.filters.push((r) => r[col] !== val);
    return this;
  }
  in(col: string, vals: readonly unknown[]): this {
    this.filters.push((r) => vals.includes(r[col]));
    return this;
  }
  is(col: string, val: unknown): this {
    this.filters.push((r) => (r[col] ?? null) === val);
    return this;
  }
  order(col: string, opts: { ascending: boolean }): this {
    this.orderSpec = { col, ascending: opts.ascending };
    return this;
  }
  limit(n: number): this {
    this.limitN = n;
    return this;
  }

  private exec(): { data: unknown; error: unknown } {
    if (this.op === 'insert') {
      const row: Row = { id: randomUUID(), created_at: this.stamp(), ...this.payload };
      this.rows.push(row);
      return { data: [row], error: null };
    }
    const matched = this.rows.filter((r) => this.filters.every((f) => f(r)));
    if (this.op === 'update') {
      for (const r of matched) Object.assign(r, this.payload);
      return { data: matched, error: null };
    }
    let out = matched;
    if (this.orderSpec) {
      const { col, ascending } = this.orderSpec;
      out = [...out].sort((a, b) => {
        const av = String(a[col] ?? '');
        const bv = String(b[col] ?? '');
        return (av < bv ? -1 : av > bv ? 1 : 0) * (ascending ? 1 : -1);
      });
    }
    if (this.limitN !== null) out = out.slice(0, this.limitN);
    return { data: out, error: null };
  }

  async single(): Promise<{ data: unknown; error: unknown }> {
    const { data, error } = this.exec();
    const rows = data as Row[];
    if (error || rows.length === 0) return { data: null, error: error ?? { message: 'no rows' } };
    return { data: rows[0], error: null };
  }

  async maybeSingle(): Promise<{ data: unknown; error: unknown }> {
    const { data, error } = this.exec();
    const rows = data as Row[];
    return { data: rows[0] ?? null, error };
  }

  then<TResult1 = { data: unknown; error: unknown }, TResult2 = never>(
    onFulfilled?: ((value: { data: unknown; error: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.exec()).then(onFulfilled, onRejected);
  }
}

function sealedRow(provider: string, secretName: string, plaintext: string): Row {
  const sealed = encryptSecret(plaintext, { organizationId: null, provider, secretName }, KEY_ID, KEYS);
  return {
    provider,
    secret_name: secretName,
    algorithm: sealed.algorithm,
    key_id: sealed.keyId,
    iv: encodeBytea(sealed.iv),
    ciphertext: encodeBytea(sealed.ciphertext),
    auth_tag: encodeBytea(sealed.authTag),
  };
}

interface Harness {
  readonly db: SupabaseClient;
  readonly tables: Record<string, Row[]>;
  readonly oauth: MicrosoftOAuthDeps;
  readonly broker: BrokerClient;
  readonly storeCalls: Array<{ scope: unknown; tokenSet: unknown }>;
  readonly fetchCalls: Array<{ url: string; init: RequestInit }>;
}

function harness(opts: {
  tokenResponse?: { status: number; body: unknown };
  meResponse?: { status: number; body: unknown };
} = {}): Harness {
  let tick = 0;
  const tables: Record<string, Row[]> = {
    platform_secrets: [
      sealedRow('microsoft', 'oauth_client', CLIENT_JSON),
      sealedRow('microsoft', 'oauth_state_secret', STATE_SECRET),
    ],
    integration_provider_capabilities: [
      { provider_key: 'microsoft', capability_key: 'calendar.find_availability', required_scopes: ['Calendars.ReadBasic'] },
      { provider_key: 'microsoft', capability_key: 'mail.list_messages', required_scopes: ['Mail.Read'] },
    ],
    connected_accounts: [],
    oauth_pending_authorizations: [],
  };
  const db = {
    from: (table: string) => new FakeBuilder(tables[table] ?? [], () => new Date(NOW + tick++ * 1000).toISOString()),
  } as unknown as SupabaseClient;

  const tokenResponse = opts.tokenResponse ?? {
    status: 200,
    body: { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, scope: 'Calendars.ReadBasic' },
  };
  const meResponse = opts.meResponse ?? {
    status: 200,
    body: { id: 'aad-object-id', userPrincipalName: UPN, displayName: 'Org Owner' },
  };
  const fetchCalls: Harness['fetchCalls'] = [];
  const fetchFn = async (url: string, init: RequestInit) => {
    fetchCalls.push({ url, init });
    if (url.includes('login.microsoftonline.com')) {
      return { status: tokenResponse.status, json: async () => tokenResponse.body } as Response;
    }
    if (url.includes('graph.microsoft.com')) {
      return { status: meResponse.status, json: async () => meResponse.body } as Response;
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  const storeCalls: Harness['storeCalls'] = [];
  const broker = {
    storeOAuthResult: vi.fn(async (scope: unknown, tokenSet: unknown) => {
      storeCalls.push({ scope, tokenSet });
      return { ok: true, value: { credentialVersion: 1 } };
    }),
  } as unknown as BrokerClient;

  return {
    db,
    tables,
    broker,
    storeCalls,
    fetchCalls,
    oauth: { client: db, fetchFn, now: () => NOW, keyRing: KEYS },
  };
}

async function start(h: Harness, capabilities?: readonly string[]) {
  return startMicrosoftConnectOAuth({
    db: h.db,
    oauth: h.oauth,
    organizationId: ORG,
    userId: USER,
    redirectUri: REDIRECT,
    ...(capabilities ? { capabilities } : {}),
  });
}

function stateOf(url: string): string {
  return new URL(url).searchParams.get('state') ?? '';
}

/* ---------------- start ---------------- */

describe('startMicrosoftConnectOAuth', () => {
  it("default start reproduces the original flow's scope set byte-for-byte", async () => {
    const h = harness();
    const result = await start(h);
    const url = new URL(result.url);
    expect(url.origin + url.pathname).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
    expect(url.searchParams.get('client_id')).toBe('ms-client-id');
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('scope')).toBe('Calendars.ReadBasic offline_access');
    expect(url.searchParams.get('state')).toBeTruthy();

    const conn = h.tables.connected_accounts[0];
    expect(conn).toMatchObject({ provider_key: 'microsoft', status: 'requires_authorization', scopes: ['Calendars.ReadBasic'] });
    expect(result.connectionId).toBe(conn.id);
    const pending = h.tables.oauth_pending_authorizations[0];
    expect(pending).toMatchObject({ provider_key: 'microsoft', requested_scopes: ['Calendars.ReadBasic'] });
  });

  it('unions registry scopes across a capability set, in request order', async () => {
    const h = harness();
    const result = await start(h, ['calendar.find_availability', 'mail.list_messages']);
    const url = new URL(result.url);
    expect(url.searchParams.get('scope')).toBe('Calendars.ReadBasic Mail.Read offline_access');
    expect(h.tables.connected_accounts[0].scopes).toEqual(['Calendars.ReadBasic', 'Mail.Read']);
    expect(h.tables.oauth_pending_authorizations[0].requested_scopes).toEqual(['Calendars.ReadBasic', 'Mail.Read']);
  });

  it('fails closed on an unknown capability before any row is written', async () => {
    const h = harness();
    await expect(start(h, ['calendar.find_availability', 'bogus.capability'])).rejects.toThrow(/not available/);
    expect(h.tables.connected_accounts).toHaveLength(0);
    expect(h.tables.oauth_pending_authorizations).toHaveLength(0);
  });
});

/* ---------------- complete ---------------- */

describe('completeMicrosoftConnectOAuth', () => {
  it('captures identity, reconciles scopes, and stores through the broker', async () => {
    const h = harness({
      // Microsoft decorates the granted list with OIDC scopes; only the
      // Graph permission may land on the connection row.
      tokenResponse: {
        status: 200,
        body: { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, scope: 'openid profile Calendars.ReadBasic' },
      },
    });
    const started = await start(h);
    const result = await completeMicrosoftConnectOAuth({
      db: h.db, broker: h.broker, oauth: h.oauth,
      code: 'code-1', state: stateOf(started.url), redirectUri: REDIRECT, userId: USER,
    });
    expect(result).toEqual({ organizationId: ORG, connectionId: started.connectionId });
    expect(h.storeCalls).toHaveLength(1);
    expect(h.storeCalls[0].scope).toEqual({ organizationId: ORG, connectionId: started.connectionId });
    // The /me lookup carried the fresh access token.
    const meCall = h.fetchCalls.find((c) => c.url.includes('graph.microsoft.com'));
    expect((meCall?.init.headers as Record<string, string>).Authorization).toBe('Bearer at-1');
    const conn = h.tables.connected_accounts[0];
    expect(conn).toMatchObject({
      external_account_id: UPN,
      display_name: 'Org Owner',
      scopes: ['Calendars.ReadBasic'],
    });
  });

  it('rejects a replayed state and never reaches the token endpoint twice', async () => {
    const h = harness();
    const started = await start(h);
    const state = stateOf(started.url);
    await completeMicrosoftConnectOAuth({
      db: h.db, broker: h.broker, oauth: h.oauth,
      code: 'code-1', state, redirectUri: REDIRECT, userId: USER,
    });
    await expect(completeMicrosoftConnectOAuth({
      db: h.db, broker: h.broker, oauth: h.oauth,
      code: 'code-1', state, redirectUri: REDIRECT, userId: USER,
    })).rejects.toThrow(/already used or has expired/);
    expect(h.storeCalls).toHaveLength(1);
    expect(h.fetchCalls.filter((c) => c.url.includes('login.microsoftonline.com'))).toHaveLength(1);
  });

  it('rejects a state minted for a different user', async () => {
    const h = harness();
    const started = await start(h);
    await expect(completeMicrosoftConnectOAuth({
      db: h.db, broker: h.broker, oauth: h.oauth,
      code: 'code-1', state: stateOf(started.url), redirectUri: REDIRECT,
      userId: 'cccccccc-0000-4000-8000-000000000099',
    })).rejects.toThrow(/different user/);
    expect(h.storeCalls).toHaveLength(0);
  });

  it('fails closed on an under-grant: nothing is stored, no identity written', async () => {
    const h = harness({
      tokenResponse: {
        status: 200,
        body: { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, scope: 'Calendars.ReadBasic' },
      },
    });
    const started = await start(h, ['calendar.find_availability', 'mail.list_messages']);
    await expect(completeMicrosoftConnectOAuth({
      db: h.db, broker: h.broker, oauth: h.oauth,
      code: 'code-1', state: stateOf(started.url), redirectUri: REDIRECT, userId: USER,
    })).rejects.toThrow(/do not cover/);
    expect(h.storeCalls).toHaveLength(0);
    expect(h.tables.connected_accounts[0].external_account_id).toBeUndefined();
    // No /me lookup happens before the reconciliation gate.
    expect(h.fetchCalls.some((c) => c.url.includes('graph.microsoft.com'))).toBe(false);
  });

  it('fails closed when the token exchange is refused: nothing is stored', async () => {
    const h = harness({ tokenResponse: { status: 400, body: { error: 'invalid_grant' } } });
    const started = await start(h);
    await expect(completeMicrosoftConnectOAuth({
      db: h.db, broker: h.broker, oauth: h.oauth,
      code: 'bad-code', state: stateOf(started.url), redirectUri: REDIRECT, userId: USER,
    })).rejects.toThrow(/refused the authorization code/);
    expect(h.storeCalls).toHaveLength(0);
  });

  it('fails closed when the identity lookup fails: nothing is stored', async () => {
    const h = harness({ meResponse: { status: 500, body: { error: 'boom' } } });
    const started = await start(h);
    await expect(completeMicrosoftConnectOAuth({
      db: h.db, broker: h.broker, oauth: h.oauth,
      code: 'code-1', state: stateOf(started.url), redirectUri: REDIRECT, userId: USER,
    })).rejects.toThrow(/identity lookup failed/);
    expect(h.storeCalls).toHaveLength(0);
  });

  it('scope-upgrade reconnect stores against the existing live connection and supersedes the pending row', async () => {
    const h = harness({
      tokenResponse: {
        status: 200,
        body: { access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600, scope: 'Calendars.ReadBasic Mail.Read' },
      },
    });
    const existingId = randomUUID();
    h.tables.connected_accounts.push({
      id: existingId,
      organization_id: ORG,
      provider_key: 'microsoft',
      owner_type: 'organization',
      owner_user_id: null,
      external_account_id: UPN,
      display_name: 'Org Owner',
      scopes: ['Calendars.ReadBasic'],
      status: 'connected',
      revoked_at: null,
      created_at: new Date(NOW - 60_000).toISOString(),
    });
    const started = await start(h, ['calendar.find_availability', 'mail.list_messages']);
    const result = await completeMicrosoftConnectOAuth({
      db: h.db, broker: h.broker, oauth: h.oauth,
      code: 'code-2', state: stateOf(started.url), redirectUri: REDIRECT, userId: USER,
    });
    expect(result.connectionId).toBe(existingId);
    expect(h.storeCalls).toHaveLength(1);
    expect(h.storeCalls[0].scope).toEqual({ organizationId: ORG, connectionId: existingId });
    const existing = h.tables.connected_accounts.find((r) => r.id === existingId);
    expect(existing?.scopes).toEqual(['Calendars.ReadBasic', 'Mail.Read']);
    const pending = h.tables.connected_accounts.find((r) => r.id === started.connectionId);
    expect(pending?.status).toBe('disconnected');
  });
});

/* -------- negative cases ported from the backend-runtime suite -------- */

describe('startMicrosoftConnectOAuth — provisioning', () => {
  it('fails closed when the OAuth client is not provisioned: no URL, no pending rows', async () => {
    const h = harness();
    h.tables.platform_secrets = h.tables.platform_secrets.filter((r) => r.secret_name !== 'oauth_client');
    await expect(start(h)).rejects.toThrow(/no microsoft\/oauth_client row in platform_secrets/);
    expect(h.tables.connected_accounts).toHaveLength(0);
    expect(h.tables.oauth_pending_authorizations).toHaveLength(0);
  });
});

describe('completeMicrosoftConnectOAuth — state and exchange negatives', () => {
  it('rejects a tampered state signature before any exchange or store', async () => {
    const h = harness();
    const started = await start(h);
    const [payload, signature] = stateOf(started.url).split('.') as [string, string];
    const flipped = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);
    await expect(completeMicrosoftConnectOAuth({
      db: h.db, broker: h.broker, oauth: h.oauth,
      code: 'code-1', state: `${payload}.${flipped}`, redirectUri: REDIRECT, userId: USER,
    })).rejects.toThrow(/signature does not verify/);
    expect(h.fetchCalls).toHaveLength(0);
    expect(h.storeCalls).toHaveLength(0);
  });

  it('rejects a malformed state', async () => {
    const h = harness();
    await start(h);
    await expect(completeMicrosoftConnectOAuth({
      db: h.db, broker: h.broker, oauth: h.oauth,
      code: 'code-1', state: 'not-a-state', redirectUri: REDIRECT, userId: USER,
    })).rejects.toThrow(/state is malformed/);
    expect(h.storeCalls).toHaveLength(0);
  });

  it('rejects an expired state and stores nothing', async () => {
    const h = harness();
    let clock = NOW;
    const oauth = { ...h.oauth, now: () => clock };
    const started = await startMicrosoftConnectOAuth({
      db: h.db, oauth, organizationId: ORG, userId: USER, redirectUri: REDIRECT,
    });
    clock = NOW + 10 * 60 * 1000 + 1000; // past the 10-minute state TTL
    await expect(completeMicrosoftConnectOAuth({
      db: h.db, broker: h.broker, oauth,
      code: 'code-1', state: stateOf(started.url), redirectUri: REDIRECT, userId: USER,
    })).rejects.toThrow(/state has expired/);
    expect(h.storeCalls).toHaveLength(0);
  });

  it('a token response without a refresh token (no offline access) stores nothing', async () => {
    const h = harness({
      tokenResponse: {
        status: 200,
        body: { access_token: 'at-1', expires_in: 3600, scope: 'Calendars.ReadBasic' },
      },
    });
    const started = await start(h);
    await expect(completeMicrosoftConnectOAuth({
      db: h.db, broker: h.broker, oauth: h.oauth,
      code: 'code-1', state: stateOf(started.url), redirectUri: REDIRECT, userId: USER,
    })).rejects.toThrow(/no refresh token/);
    expect(h.storeCalls).toHaveLength(0);
  });

  it('exchange transport failure: rejects and the broker is never called', async () => {
    const h = harness();
    const started = await start(h);
    const oauth = {
      ...h.oauth,
      fetchFn: async () => {
        throw new Error('socket hang up');
      },
    };
    await expect(completeMicrosoftConnectOAuth({
      db: h.db, broker: h.broker, oauth,
      code: 'code-1', state: stateOf(started.url), redirectUri: REDIRECT, userId: USER,
    })).rejects.toThrow(/did not complete/);
    expect(h.storeCalls).toHaveLength(0);
  });

  it('broker store failure surfaces with the broker code', async () => {
    const h = harness();
    const started = await start(h);
    const broker = {
      storeOAuthResult: vi.fn(async () => ({ ok: false, code: 'BROKER_UNAVAILABLE' })),
    } as unknown as BrokerClient;
    await expect(completeMicrosoftConnectOAuth({
      db: h.db, broker, oauth: h.oauth,
      code: 'code-1', state: stateOf(started.url), redirectUri: REDIRECT, userId: USER,
    })).rejects.toThrow(/credential broker could not store the credential \(BROKER_UNAVAILABLE\)/);
  });
});
