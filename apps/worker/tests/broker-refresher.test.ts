/**
 * @file broker-refresher.test.ts
 * @description The production TokenRefresher (src/broker-refresher.ts)
 * against a mocked fetch: request construction for Google and Microsoft,
 * response mapping onto RefreshResult, and the invalid_grant -> permanent
 * rejection mapping the broker service turns into REQUIRES_AUTHORIZATION.
 * No live calls, no real credentials.
 */

import { describe, it, expect, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { GOOGLE_TOKEN_URL } from '@tugpt/appointments';
import { encryptSecret, encodeBytea, type KeyRing } from '@tugpt/security';
import { RefreshRejectedError } from '@tugpt/credential-broker';
import {
  MICROSOFT_TOKEN_URL,
  createTokenRefresher,
  createVaultClientCredentialsLoader,
  type BrokerFetch,
  type OAuthClientCredentials,
} from '../src/broker-refresher.js';

const CREDS: OAuthClientCredentials = { clientId: 'client-id', clientSecret: 'client-secret' };

function captureFetch(response: { status: number; body?: unknown; jsonThrows?: boolean }) {
  const calls: { url: string; init: { method: string; headers: Readonly<Record<string, string>>; body: string } }[] = [];
  const fetchFn: BrokerFetch = async (url, init) => {
    calls.push({ url, init });
    return {
      status: response.status,
      json: async () => {
        if (response.jsonThrows) throw new Error('not json');
        return response.body;
      },
    };
  };
  return { calls, fetchFn };
}

function refresherWith(fetchFn: BrokerFetch) {
  const loadClientCredentials = vi.fn(async () => CREDS);
  return {
    loadClientCredentials,
    refresher: createTokenRefresher({ loadClientCredentials, fetchFn }),
  };
}

describe('createTokenRefresher', () => {
  it('builds the Google refresh grant and maps the response', async () => {
    const { calls, fetchFn } = captureFetch({
      status: 200,
      body: { access_token: 'access-1', refresh_token: 'refresh-2', expires_in: 1200 },
    });
    const { refresher, loadClientCredentials } = refresherWith(fetchFn);
    const result = await refresher('google', 'refresh-1');
    expect(loadClientCredentials).toHaveBeenCalledWith('google');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(GOOGLE_TOKEN_URL);
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    const params = new URLSearchParams(calls[0]?.init.body);
    expect(params.get('grant_type')).toBe('refresh_token');
    expect(params.get('refresh_token')).toBe('refresh-1');
    expect(params.get('client_id')).toBe('client-id');
    expect(params.get('client_secret')).toBe('client-secret');
    expect(result).toEqual({
      accessToken: 'access-1',
      refreshToken: 'refresh-2',
      expiresInSeconds: 1200,
    });
  });

  it('keeps the stored refresh token when the vendor does not rotate it', async () => {
    const { fetchFn } = captureFetch({ status: 200, body: { access_token: 'access-1' } });
    const { refresher } = refresherWith(fetchFn);
    const result = await refresher('google', 'refresh-1');
    expect(result.refreshToken).toBeNull();
    expect(result.expiresInSeconds).toBe(3600);
  });

  it('uses the Microsoft token endpoint for microsoft', async () => {
    const { calls, fetchFn } = captureFetch({
      status: 200,
      body: { access_token: 'ms-access', expires_in: 3599 },
    });
    const { refresher } = refresherWith(fetchFn);
    const result = await refresher('microsoft', 'ms-refresh');
    expect(calls[0]?.url).toBe(MICROSOFT_TOKEN_URL);
    expect(new URLSearchParams(calls[0]?.init.body).get('grant_type')).toBe('refresh_token');
    expect(result.accessToken).toBe('ms-access');
  });

  it('maps invalid_grant to a permanent RefreshRejectedError', async () => {
    const { fetchFn } = captureFetch({
      status: 400,
      body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked' },
    });
    const { refresher } = refresherWith(fetchFn);
    const err = await refresher('google', 'dead-refresh').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RefreshRejectedError);
    expect((err as RefreshRejectedError).permanent).toBe(true);
  });

  it('maps other HTTP failures to a plain (transient) error', async () => {
    const { fetchFn } = captureFetch({ status: 500, body: { error: 'server_error' } });
    const { refresher } = refresherWith(fetchFn);
    const err = await refresher('google', 'refresh-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RefreshRejectedError);
  });

  it('maps a network failure to a plain error', async () => {
    const fetchFn: BrokerFetch = async () => {
      throw new Error('socket hang up');
    };
    const { refresher } = refresherWith(fetchFn);
    await expect(refresher('google', 'refresh-1')).rejects.toThrow(
      'the token refresh did not complete'
    );
  });

  it('refuses a 200 response with no access token', async () => {
    const { fetchFn } = captureFetch({ status: 200, body: { expires_in: 10 } });
    const { refresher } = refresherWith(fetchFn);
    await expect(refresher('google', 'refresh-1')).rejects.toThrow('no access token');
  });

  it('refuses a malformed 200 body', async () => {
    const { fetchFn } = captureFetch({ status: 200, jsonThrows: true });
    const { refresher } = refresherWith(fetchFn);
    await expect(refresher('google', 'refresh-1')).rejects.toThrow('malformed body');
  });

  it('refuses an unsupported provider without calling the vendor', async () => {
    const { calls, fetchFn } = captureFetch({ status: 200, body: {} });
    const { refresher, loadClientCredentials } = refresherWith(fetchFn);
    await expect(refresher('dropbox', 'refresh-1')).rejects.toThrow('not supported');
    expect(calls).toHaveLength(0);
    expect(loadClientCredentials).not.toHaveBeenCalled();
  });
});

describe('createVaultClientCredentialsLoader', () => {
  const KEY_ID = 'platform.v1';
  const KEY = randomBytes(32);
  const RING: KeyRing = new Map([[KEY_ID, KEY]]);

  /** A platform_secrets row exactly as PostgREST renders it. */
  function storedRow(plaintext: string) {
    const sealed = encryptSecret(
      plaintext,
      { organizationId: null, provider: 'google', secretName: 'oauth_client' },
      KEY_ID,
      RING
    );
    return {
      algorithm: sealed.algorithm,
      key_id: sealed.keyId,
      iv: encodeBytea(sealed.iv),
      ciphertext: encodeBytea(sealed.ciphertext),
      auth_tag: encodeBytea(sealed.authTag),
    };
  }

  function fakeClient(row: unknown) {
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      maybeSingle: async () => ({ data: row, error: null }),
    };
    return { from: () => builder } as never;
  }

  it('decrypts and parses the oauth_client platform secret', async () => {
    const row = storedRow(JSON.stringify({ client_id: 'gid', client_secret: 'gsecret' }));
    const load = createVaultClientCredentialsLoader({ client: fakeClient(row), keyRing: RING });
    await expect(load('google')).resolves.toEqual({ clientId: 'gid', clientSecret: 'gsecret' });
  });

  it('rejects a malformed client credential document', async () => {
    const row = storedRow(JSON.stringify({ client_id: 'gid' }));
    const load = createVaultClientCredentialsLoader({ client: fakeClient(row), keyRing: RING });
    await expect(load('google')).rejects.toThrow('malformed');
  });

  it('rejects an unknown provider before touching the vault', async () => {
    const load = createVaultClientCredentialsLoader({ client: fakeClient(null), keyRing: RING });
    await expect(load('dropbox')).rejects.toThrow('no OAuth client is configured');
  });
});
