/**
 * @file google-oauth.test.ts
 * @description Unit tests for the Connect (v2) Google OAuth flow
 * (ADR-021): start creates the pending connection + pending authorization
 * and returns a consent URL carrying exactly the free/busy scope; complete
 * verifies and consumes the single-use state, exchanges the code, and
 * stores the credential through the broker exactly once.
 *
 * The properties under test are the flow's refusals: a tampered, expired,
 * replayed, or foreign-user state stores nothing; a scope downgrade or a
 * failed exchange never reaches the broker. Google's token endpoint, the
 * database, and the broker are stubbed at the flow's seams; the platform
 * vault rows are really encrypted, so client loading is verified against
 * genuine ciphertext.
 */

import { describe, it, expect } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { encodeBytea, encryptSecret, type KeyRing } from '@tugpt/security';
import {
  GOOGLE_FREEBUSY_SCOPE,
  GOOGLE_TOKEN_URL,
  createGoogleConsent,
  type FreeBusyFetch,
  type GoogleOAuthDeps,
} from '@tugpt/appointments';
import { completeGoogleConnectOAuth, startGoogleConnectOAuth } from './google-oauth.js';
import { FakeBroker, FakeSupabase } from '../tests/fake-supabase.js';

const NOW = Date.parse('2026-01-15T12:00:00.000Z');
const ORG = '11111111-2222-3333-4444-555555555555';
const USER = '99999999-8888-7777-6666-555555555555';
const OTHER_USER = '88888888-7777-6666-5555-444444444444';
const KEY_ID = 'platform.v1';
const KEYS: KeyRing = new Map([[KEY_ID, randomBytes(32)]]);
const REDIRECT = 'https://staging.tugpt.pro/api/v1/connect/oauth/callback/google';
const PROVIDER = 'google';

function sealPlatform(db: FakeSupabase, secretName: string, plaintext: string): void {
  const sealed = encryptSecret(
    plaintext,
    { organizationId: null, provider: PROVIDER, secretName },
    KEY_ID,
    KEYS,
  );
  db.seed('platform_secrets', [
    {
      provider: PROVIDER,
      secret_name: secretName,
      algorithm: sealed.algorithm,
      key_id: sealed.keyId,
      iv: encodeBytea(sealed.iv),
      ciphertext: encodeBytea(sealed.ciphertext),
      auth_tag: encodeBytea(sealed.authTag),
    },
  ]);
}

const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const DRIVE_METADATA_SCOPE = 'https://www.googleapis.com/auth/drive.metadata.readonly';

function provisionedDb(): FakeSupabase {
  const db = new FakeSupabase();
  sealPlatform(db, 'oauth_client', JSON.stringify({ client_id: 'cid', client_secret: 'cs' }));
  sealPlatform(db, 'oauth_state_secret', 'state-signing-key');
  // Registry rows (migration 20261112000001 + 20261129000040): the flow
  // resolves scopes from the registry, never from code.
  db.seed('integration_provider_capabilities', [
    { provider_key: PROVIDER, capability_key: 'calendar.find_availability', required_scopes: [GOOGLE_FREEBUSY_SCOPE] },
    { provider_key: PROVIDER, capability_key: 'mail.read_message', required_scopes: [GMAIL_READONLY_SCOPE] },
    { provider_key: PROVIDER, capability_key: 'files.list', required_scopes: [DRIVE_METADATA_SCOPE] },
  ]);
  return db;
}

class FetchStub {
  readonly calls: Array<{ url: string; body: string | undefined }> = [];
  tokenStatus = 200;
  tokenBody: unknown = {
    access_token: 'access-1',
    refresh_token: 'refresh-1',
    expires_in: 3600,
    scope: `openid ${GOOGLE_FREEBUSY_SCOPE}`,
  };
  throwOnFetch = false;

  readonly fetchFn: FreeBusyFetch = async (url, init) => {
    this.calls.push({ url, body: typeof init?.body === 'string' ? init.body : undefined });
    if (this.throwOnFetch) throw new Error('network down');
    return { status: this.tokenStatus, json: async () => this.tokenBody };
  };

  get tokenCalls(): number {
    return this.calls.filter((c) => c.url === GOOGLE_TOKEN_URL).length;
  }
}

function deps(db: FakeSupabase, fetchStub: FetchStub, now: () => number = () => NOW): GoogleOAuthDeps {
  return {
    client: db.asClient(),
    fetchFn: fetchStub.fetchFn,
    now,
    keyRing: KEYS,
    env: {},
  };
}

async function startedFlow(db: FakeSupabase, fetchStub: FetchStub) {
  const start = await startGoogleConnectOAuth({
    db: db.asClient(),
    oauth: deps(db, fetchStub),
    organizationId: ORG,
    userId: USER,
    redirectUri: REDIRECT,
  });
  const state = new URL(start.url).searchParams.get('state') as string;
  return { start, state };
}

describe('google connect oauth — start', () => {
  it('creates the pending connection and authorization; consent URL carries exactly the free/busy scope and the pinned redirect URI', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();

    const { start, state } = await startedFlow(db, fetchStub);

    const parsed = new URL(start.url);
    expect(parsed.origin + parsed.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(parsed.searchParams.get('scope')).toBe(GOOGLE_FREEBUSY_SCOPE);
    expect(parsed.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(parsed.searchParams.get('client_id')).toBe('cid');
    expect(state).toBeTruthy();

    const connections = db.rows('connected_accounts');
    expect(connections).toHaveLength(1);
    expect(connections[0]).toMatchObject({
      id: start.connectionId,
      organization_id: ORG,
      provider_key: PROVIDER,
      owner_type: 'organization',
      scopes: [GOOGLE_FREEBUSY_SCOPE],
      status: 'requires_authorization',
      created_by: USER,
    });

    const pending = db.rows('oauth_pending_authorizations');
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      organization_id: ORG,
      user_id: USER,
      provider_key: PROVIDER,
      state_hash: createHash('sha256').update(state).digest('hex'),
      requested_scopes: [GOOGLE_FREEBUSY_SCOPE],
    });
    // The raw state is never stored — only its hash.
    expect(JSON.stringify(pending[0])).not.toContain(state);
  });

  it('fails closed when the OAuth client is not provisioned: no URL, no pending authorization', async () => {
    const db = new FakeSupabase(); // no platform secrets at all
    // Registry seeded, so resolution succeeds and the failure is the
    // unprovisioned client vault (the wave-4 ordering: registry first).
    db.seed('integration_provider_capabilities', [
      { provider_key: PROVIDER, capability_key: 'calendar.find_availability', required_scopes: [GOOGLE_FREEBUSY_SCOPE] },
    ]);
    const fetchStub = new FetchStub();

    await expect(
      startGoogleConnectOAuth({
        db: db.asClient(),
        oauth: deps(db, fetchStub),
        organizationId: ORG,
        userId: USER,
        redirectUri: REDIRECT,
      }),
    ).rejects.toMatchObject({ code: 'CONFIG_MISSING' });
    expect(db.rows('oauth_pending_authorizations')).toHaveLength(0);
    expect(fetchStub.calls).toHaveLength(0);
  });

  it('fails closed on an unknown capability BEFORE any row is written', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();

    await expect(
      startGoogleConnectOAuth({
        db: db.asClient(),
        oauth: deps(db, fetchStub),
        organizationId: ORG,
        userId: USER,
        redirectUri: REDIRECT,
        capabilities: ['mail.read_message', 'calendar.delete_everything'],
      }),
    ).rejects.toThrow('not available for Google');
    expect(db.rows('connected_accounts')).toHaveLength(0);
    expect(db.rows('oauth_pending_authorizations')).toHaveLength(0);
  });

  it('capability-driven start: consent URL and rows carry the registry union for the requested capabilities', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();

    const start = await startGoogleConnectOAuth({
      db: db.asClient(),
      oauth: deps(db, fetchStub),
      organizationId: ORG,
      userId: USER,
      redirectUri: REDIRECT,
      capabilities: ['mail.read_message', 'files.list'],
    });

    const scopeParam = new URL(start.url).searchParams.get('scope');
    expect(scopeParam).toBe(`${GMAIL_READONLY_SCOPE} ${DRIVE_METADATA_SCOPE}`);
    const connections = db.rows('connected_accounts');
    expect(connections[0]).toMatchObject({ scopes: [GMAIL_READONLY_SCOPE, DRIVE_METADATA_SCOPE] });
    const pending = db.rows('oauth_pending_authorizations');
    expect(pending[0]).toMatchObject({ requested_scopes: [GMAIL_READONLY_SCOPE, DRIVE_METADATA_SCOPE] });
  });
});

describe('google connect oauth — complete', () => {
  it('exchanges the code and stores the credential through the broker exactly once, bound to org and connection', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();
    const broker = new FakeBroker();
    const { start, state } = await startedFlow(db, fetchStub);

    const result = await completeGoogleConnectOAuth({
      db: db.asClient(),
      broker: broker.asClient(),
      oauth: deps(db, fetchStub),
      code: 'auth-code-1',
      state,
      redirectUri: REDIRECT,
      userId: USER,
    });

    expect(result).toEqual({ organizationId: ORG, connectionId: start.connectionId });
    expect(broker.storeCalls).toHaveLength(1);
    expect(broker.storeCalls[0]?.scope).toEqual({ organizationId: ORG, connectionId: start.connectionId });
    expect(broker.storeCalls[0]?.tokenSet).toEqual({
      access_token: 'access-1',
      refresh_token: 'refresh-1',
      expires_at: '2026-01-15T13:00:00.000Z',
    });
    const tokenCall = fetchStub.calls.find((c) => c.url === GOOGLE_TOKEN_URL);
    expect(tokenCall?.body).toContain('grant_type=authorization_code');
    expect(tokenCall?.body).toContain('code=auth-code-1');
    // The pending authorization was consumed.
    const pending = db.rows('oauth_pending_authorizations');
    expect(pending[0]?.['consumed_at']).toBeTruthy();
  });

  it('rejects a replayed state after success: no second exchange, no second broker store', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();
    const broker = new FakeBroker();
    const { state } = await startedFlow(db, fetchStub);
    // The real broker marks the connection connected on store; mirror that.
    broker.storeResult = { ok: true, value: {} };
    const origStore = broker.storeOAuthResult.bind(broker);
    broker.storeOAuthResult = async (scope, tokenSet) => {
      const row = db.rows('connected_accounts').find((r) => r['id'] === scope.connectionId);
      if (row) row['status'] = 'connected';
      return origStore(scope, tokenSet);
    };

    await completeGoogleConnectOAuth({
      db: db.asClient(),
      broker: broker.asClient(),
      oauth: deps(db, fetchStub),
      code: 'auth-code-1',
      state,
      redirectUri: REDIRECT,
      userId: USER,
    });

    await expect(
      completeGoogleConnectOAuth({
        db: db.asClient(),
        broker: broker.asClient(),
        oauth: deps(db, fetchStub),
        code: 'auth-code-2',
        state,
        redirectUri: REDIRECT,
        userId: USER,
      }),
    ).rejects.toThrow('has already been used');
    expect(broker.storeCalls).toHaveLength(1);
    expect(fetchStub.tokenCalls).toBe(1);
  });

  it('rejects a replay after a FAILED exchange at the consume: no second exchange while the connection stays pending', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();
    const broker = new FakeBroker();
    const { start, state } = await startedFlow(db, fetchStub);

    // First attempt: the state is consumed, then the exchange fails. The
    // connection is still pending — the exact shape that used to let a
    // replay proceed, because the consume update matched zero rows and
    // PostgREST still reported success.
    fetchStub.tokenStatus = 500;
    await expect(
      completeGoogleConnectOAuth({
        db: db.asClient(),
        broker: broker.asClient(),
        oauth: deps(db, fetchStub),
        code: 'auth-code-1',
        state,
        redirectUri: REDIRECT,
        userId: USER,
      }),
    ).rejects.toThrow('Google refused the authorization code');
    expect(db.rows('connected_accounts').find((r) => r['id'] === start.connectionId)?.['status']).toBe('requires_authorization');
    expect(broker.storeCalls).toHaveLength(0);

    // Replay with a fresh code and a now-healthy Google: refused at the
    // consume, before any exchange or store.
    fetchStub.tokenStatus = 200;
    await expect(
      completeGoogleConnectOAuth({
        db: db.asClient(),
        broker: broker.asClient(),
        oauth: deps(db, fetchStub),
        code: 'auth-code-2',
        state,
        redirectUri: REDIRECT,
        userId: USER,
      }),
    ).rejects.toThrow('has already been used');
    expect(fetchStub.tokenCalls).toBe(1); // only the first, failed exchange
    expect(broker.storeCalls).toHaveLength(0);
  });

  it('rejects a tampered state before any exchange or store', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();
    const broker = new FakeBroker();
    const { state } = await startedFlow(db, fetchStub);
    const tampered = state.slice(0, -2) + (state.endsWith('AA') ? 'BB' : 'AA');

    await expect(
      completeGoogleConnectOAuth({
        db: db.asClient(),
        broker: broker.asClient(),
        oauth: deps(db, fetchStub),
        code: 'auth-code-1',
        state: tampered,
        redirectUri: REDIRECT,
        userId: USER,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(fetchStub.calls).toHaveLength(0);
    expect(broker.storeCalls).toHaveLength(0);
  });

  it('rejects an expired state and stores nothing', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();
    const broker = new FakeBroker();
    const { state } = await startedFlow(db, fetchStub);

    await expect(
      completeGoogleConnectOAuth({
        db: db.asClient(),
        broker: broker.asClient(),
        oauth: deps(db, fetchStub, () => NOW + 11 * 60 * 1000),
        code: 'auth-code-1',
        state,
        redirectUri: REDIRECT,
        userId: USER,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(broker.storeCalls).toHaveLength(0);
    expect(fetchStub.calls).toHaveLength(0);
  });

  it('refuses completion by a different user than the state was minted for', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();
    const broker = new FakeBroker();
    const { state } = await startedFlow(db, fetchStub);

    await expect(
      completeGoogleConnectOAuth({
        db: db.asClient(),
        broker: broker.asClient(),
        oauth: deps(db, fetchStub),
        code: 'auth-code-1',
        state,
        redirectUri: REDIRECT,
        userId: OTHER_USER,
      }),
    ).rejects.toThrow('minted for a different user');
    expect(fetchStub.calls).toHaveLength(0);
    expect(broker.storeCalls).toHaveLength(0);
  });

  it('scope downgrade: a grant without calendar.freebusy stores nothing', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();
    fetchStub.tokenBody = {
      access_token: 'access-1',
      refresh_token: 'refresh-1',
      expires_in: 3600,
      scope: 'openid email',
    };
    const broker = new FakeBroker();
    const { state } = await startedFlow(db, fetchStub);

    await expect(
      completeGoogleConnectOAuth({
        db: db.asClient(),
        broker: broker.asClient(),
        oauth: deps(db, fetchStub),
        code: 'auth-code-1',
        state,
        redirectUri: REDIRECT,
        userId: USER,
      }),
    ).rejects.toThrow('do not include all requested scopes');
    expect(broker.storeCalls).toHaveLength(0);
  });

  it('capability-driven completion: the grant is reconciled against the requested set, not the free/busy scope', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();
    const broker = new FakeBroker();
    const start = await startGoogleConnectOAuth({
      db: db.asClient(),
      oauth: deps(db, fetchStub),
      organizationId: ORG,
      userId: USER,
      redirectUri: REDIRECT,
      capabilities: ['mail.read_message'],
    });
    const state = new URL(start.url).searchParams.get('state') as string;

    // A grant of the requested scope (and NOT freebusy) completes.
    fetchStub.tokenBody = {
      access_token: 'access-1',
      refresh_token: 'refresh-1',
      expires_in: 3600,
      scope: `openid ${GMAIL_READONLY_SCOPE}`,
    };
    const result = await completeGoogleConnectOAuth({
      db: db.asClient(),
      broker: broker.asClient(),
      oauth: deps(db, fetchStub),
      code: 'auth-code-1',
      state,
      redirectUri: REDIRECT,
      userId: USER,
    });
    expect(result).toEqual({ organizationId: ORG, connectionId: start.connectionId });
    expect(broker.storeCalls).toHaveLength(1);
  });

  it('capability-driven completion: a grant missing a requested scope stores nothing', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();
    fetchStub.tokenBody = {
      access_token: 'access-1',
      refresh_token: 'refresh-1',
      expires_in: 3600,
      scope: `openid ${GOOGLE_FREEBUSY_SCOPE}`, // freebusy granted, gmail.readonly requested
    };
    const broker = new FakeBroker();
    const start = await startGoogleConnectOAuth({
      db: db.asClient(),
      oauth: deps(db, fetchStub),
      organizationId: ORG,
      userId: USER,
      redirectUri: REDIRECT,
      capabilities: ['mail.read_message'],
    });
    const state = new URL(start.url).searchParams.get('state') as string;
    expect(start.connectionId).toBeTruthy();

    await expect(
      completeGoogleConnectOAuth({
        db: db.asClient(),
        broker: broker.asClient(),
        oauth: deps(db, fetchStub),
        code: 'auth-code-1',
        state,
        redirectUri: REDIRECT,
        userId: USER,
      }),
    ).rejects.toThrow('do not include all requested scopes');
    expect(broker.storeCalls).toHaveLength(0);
  });

  it('a consent without offline access (no refresh token) stores nothing', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();
    fetchStub.tokenBody = {
      access_token: 'access-1',
      expires_in: 3600,
      scope: GOOGLE_FREEBUSY_SCOPE,
    };
    const broker = new FakeBroker();
    const { state } = await startedFlow(db, fetchStub);

    await expect(
      completeGoogleConnectOAuth({
        db: db.asClient(),
        broker: broker.asClient(),
        oauth: deps(db, fetchStub),
        code: 'auth-code-1',
        state,
        redirectUri: REDIRECT,
        userId: USER,
      }),
    ).rejects.toThrow('no refresh token');
    expect(broker.storeCalls).toHaveLength(0);
  });

  it('exchange HTTP error: rejects and the broker is never called', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();
    fetchStub.tokenStatus = 400;
    const broker = new FakeBroker();
    const { state } = await startedFlow(db, fetchStub);

    await expect(
      completeGoogleConnectOAuth({
        db: db.asClient(),
        broker: broker.asClient(),
        oauth: deps(db, fetchStub),
        code: 'bad-code',
        state,
        redirectUri: REDIRECT,
        userId: USER,
      }),
    ).rejects.toThrow('Google refused the authorization code (HTTP 400)');
    expect(broker.storeCalls).toHaveLength(0);
  });

  it('exchange transport failure: rejects and the broker is never called', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();
    fetchStub.throwOnFetch = true;
    const broker = new FakeBroker();
    const { state } = await startedFlow(db, fetchStub);

    await expect(
      completeGoogleConnectOAuth({
        db: db.asClient(),
        broker: broker.asClient(),
        oauth: deps(db, fetchStub),
        code: 'auth-code-1',
        state,
        redirectUri: REDIRECT,
        userId: USER,
      }),
    ).rejects.toThrow('did not complete');
    expect(broker.storeCalls).toHaveLength(0);
  });

  it('broker store failure surfaces with the broker code and stores nothing locally', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();
    const broker = new FakeBroker();
    broker.storeResult = { ok: false, code: 'UNAVAILABLE' };
    const { state } = await startedFlow(db, fetchStub);

    await expect(
      completeGoogleConnectOAuth({
        db: db.asClient(),
        broker: broker.asClient(),
        oauth: deps(db, fetchStub),
        code: 'auth-code-1',
        state,
        redirectUri: REDIRECT,
        userId: USER,
      }),
    ).rejects.toThrow('could not store the credential (UNAVAILABLE)');
    expect(broker.storeCalls).toHaveLength(1);
  });

  it('no pending authorization (state minted elsewhere) rejects before the exchange', async () => {
    const db = provisionedDb();
    const fetchStub = new FetchStub();
    const broker = new FakeBroker();
    // Mint a state through the v1 consent helper without a v2 start: the
    // signature verifies, but there is neither a pending authorization nor
    // a pending connected_accounts row. Since the consume-row check
    // landed, the refusal happens at the consume — one step earlier than
    // the connection lookup it used to reach.
    const consent = await createGoogleConsent(deps(db, fetchStub), {
      organizationId: ORG,
      userId: USER,
      redirectUri: REDIRECT,
    });
    const state = new URL(consent.url).searchParams.get('state') as string;

    await expect(
      completeGoogleConnectOAuth({
        db: db.asClient(),
        broker: broker.asClient(),
        oauth: deps(db, fetchStub),
        code: 'auth-code-1',
        state,
        redirectUri: REDIRECT,
        userId: USER,
      }),
    ).rejects.toThrow('was not found or has already been used');
    expect(fetchStub.calls).toHaveLength(0);
    expect(broker.storeCalls).toHaveLength(0);
  });
});
