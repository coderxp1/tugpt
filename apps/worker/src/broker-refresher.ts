/**
 * @file broker-refresher.ts
 * @description Production TokenRefresher for the credential broker
 * (docs/connect/BROKER-DEPLOYMENT.md §1.3).
 *
 * The broker service calls this when a stored access token is inside its
 * expiry skew. It performs the OAuth refresh-token grant against the
 * provider's token endpoint — the same endpoints, form encoding and
 * response parsing the Connect code exchange already uses in
 * packages/connect-server/src/{google,microsoft}-oauth.ts — and maps the
 * result onto the broker's RefreshResult contract:
 *
 *   - `invalid_grant` from the vendor is a RefreshRejectedError(permanent),
 *     which the service surfaces as REQUIRES_AUTHORIZATION: the user must
 *     reconnect, and retrying would not help.
 *   - Every other failure (network, non-200 status, malformed body) is a
 *     plain Error, which the service surfaces as REFRESH_FAILED.
 *
 * Client credentials come from the platform vault (`oauth_client` platform
 * secret per provider, the JSON {client_id, client_secret} shape
 * connect-server already loads), never from env and never logged. The fetch
 * is injected so the bootstrap can bind it to the egress proxy dispatcher
 * (docs/connect/broker-egress.md): this module must never reach a token
 * endpoint directly.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { GOOGLE_OAUTH_CLIENT_SECRET_NAME, GOOGLE_TOKEN_URL } from '@tugpt/appointments';
import { readPlatformSecret, type KeyRing } from '@tugpt/security';
import {
  RefreshRejectedError,
  type RefreshResult,
  type TokenRefresher,
} from '@tugpt/credential-broker';

/** Microsoft v2.0 token endpoint (packages/connect-server/src/microsoft-oauth.ts). */
export const MICROSOFT_TOKEN_URL =
  'https://login.microsoftonline.com/common/oauth2/v2.0/token';

/** Platform-secret name for the Microsoft client, as in connect-server. */
const MICROSOFT_CLIENT_SECRET_NAME = 'oauth_client';

export interface BrokerFetchResponse {
  readonly status: number;
  json(): Promise<unknown>;
}

export interface BrokerFetchInit {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export type BrokerFetch = (url: string, init: BrokerFetchInit) => Promise<BrokerFetchResponse>;

export interface OAuthClientCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

export type ClientCredentialsLoader = (
  provider: string
) => Promise<OAuthClientCredentials>;

const TOKEN_URLS: Readonly<Record<string, string>> = {
  google: GOOGLE_TOKEN_URL,
  microsoft: MICROSOFT_TOKEN_URL,
};

const CLIENT_SECRET_NAMES: Readonly<Record<string, string>> = {
  google: GOOGLE_OAUTH_CLIENT_SECRET_NAME,
  microsoft: MICROSOFT_CLIENT_SECRET_NAME,
};

/**
 * Loads a provider's OAuth client credentials from the platform vault,
 * mirroring connect-server's loadOAuthClient: the `oauth_client` platform
 * secret is a JSON document with client_id and client_secret. Errors are
 * generic by design — the vault's plaintext and the vendor's material never
 * appear in messages.
 */
export function createVaultClientCredentialsLoader(deps: {
  readonly client: SupabaseClient;
  readonly keyRing: KeyRing;
}): ClientCredentialsLoader {
  return async (provider: string) => {
    const secretName = CLIENT_SECRET_NAMES[provider];
    if (!secretName) {
      throw new Error(`no OAuth client is configured for provider "${provider}"`);
    }
    const plaintext = await readPlatformSecret(
      deps.client,
      provider,
      secretName,
      deps.keyRing
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext);
    } catch {
      throw new Error('the OAuth client credential is not valid JSON');
    }
    const body = parsed as Record<string, unknown> | null;
    if (
      body === null ||
      typeof body !== 'object' ||
      typeof body.client_id !== 'string' ||
      body.client_id === '' ||
      typeof body.client_secret !== 'string' ||
      body.client_secret === ''
    ) {
      throw new Error('the OAuth client credential is malformed');
    }
    return { clientId: body.client_id, clientSecret: body.client_secret };
  };
}

export function createTokenRefresher(deps: {
  readonly loadClientCredentials: ClientCredentialsLoader;
  readonly fetchFn: BrokerFetch;
}): TokenRefresher {
  return async (provider: string, refreshToken: string): Promise<RefreshResult> => {
    const tokenUrl = TOKEN_URLS[provider];
    if (!tokenUrl) {
      throw new Error(`token refresh is not supported for provider "${provider}"`);
    }
    const client = await deps.loadClientCredentials(provider);

    let response: BrokerFetchResponse;
    try {
      response = await deps.fetchFn(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: client.clientId,
          client_secret: client.clientSecret,
        }).toString(),
      });
    } catch {
      throw new Error('the token refresh did not complete');
    }

    let body: Record<string, unknown> | null = null;
    try {
      const value: unknown = await response.json();
      body =
        typeof value === 'object' && value !== null && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : null;
    } catch {
      body = null;
    }

    if (response.status !== 200) {
      // invalid_grant: the refresh token is dead (revoked, expired, or the
      // grant was withdrawn). Retrying cannot succeed; the user must
      // re-authorize. Vendor detail stays out of the error.
      if (body !== null && body.error === 'invalid_grant') {
        throw new RefreshRejectedError(true);
      }
      throw new Error(`the token refresh was refused (HTTP ${response.status})`);
    }
    if (body === null) {
      throw new Error('the token refresh returned a malformed body');
    }
    if (typeof body.access_token !== 'string' || body.access_token === '') {
      throw new Error('the token refresh returned no access token');
    }
    const expiresInSeconds =
      typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3600;
    return {
      accessToken: body.access_token,
      // Present only when the vendor rotated the refresh token; the service
      // keeps the stored one otherwise.
      refreshToken:
        typeof body.refresh_token === 'string' && body.refresh_token !== ''
          ? body.refresh_token
          : null,
      expiresInSeconds,
    };
  };
}
