/**
 * Connect (v2) Microsoft 365 OAuth flow — the M365 counterpart of
 * google-oauth.ts. Stores credentials through the credential broker (v2
 * `connected_account_credentials`), never the v1 vault.
 *
 * Mirrors the Google flow (HMAC-signed single-use state, code exchange,
 * broker store) with Microsoft Entra endpoints. Scopes are NOT hardcoded:
 * the caller asks for registry capabilities and the requested scope set is
 * the union of `integration_provider_capabilities.required_scopes` for
 * Microsoft (the registry is the single source of truth). At completion the
 * granted scopes from the token response are reconciled against the
 * requested set — an under-grant fails closed and nothing is stored — and
 * the mailbox identity (Graph `/me`) is captured onto the connection row so
 * tools can address the account and the live-identity unique index engages.
 * A scope-upgrade reconnect for the same mailbox stores against the existing
 * live connection instead of creating a duplicate.
 *
 * Token material never appears in logs or errors.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { keyRingFromEnv, readPlatformSecret, type KeyRing } from '@tugpt/security';
import type { BrokerClient } from '@tugpt/credential-broker';

const PROVIDER = 'microsoft';
export const OUTLOOK_FREEBUSY_SCOPE = 'Calendars.ReadBasic';
/** Default capability set for start: reproduces the original single-scope flow. */
export const DEFAULT_MICROSOFT_CAPABILITIES: readonly string[] = ['calendar.find_availability'];
const MICROSOFT_AUTHORIZATION_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize';
const MICROSOFT_TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
const GRAPH_ME_URL = 'https://graph.microsoft.com/v1.0/me';
const GRAPH_SCOPE_PREFIX = 'https://graph.microsoft.com/';
/** Granted-scope entries that are not Graph permissions and never belong on a connection row. */
const NON_GRAPH_SCOPES: ReadonlySet<string> = new Set(['openid', 'profile', 'email', 'offline_access']);
const CLIENT_SECRET_NAME = 'oauth_client';
const STATE_SECRET_NAME = 'oauth_state_secret';
const STATE_TTL_MS = 10 * 60 * 1000;

export interface MicrosoftOAuthDeps {
  readonly client: SupabaseClient;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
  readonly now?: () => number;
  readonly keyRing?: KeyRing;
}

interface Resolved {
  readonly client: SupabaseClient;
  readonly fetchFn: (url: string, init: RequestInit) => Promise<Response>;
  readonly now: () => number;
  readonly keys: () => KeyRing;
}

function resolveDeps(deps: MicrosoftOAuthDeps): Resolved {
  const env = deps.env ?? process.env;
  return {
    client: deps.client,
    fetchFn: deps.fetchFn ?? ((url, init) => fetch(url, init)),
    now: deps.now ?? (() => Date.now()),
    keys: () => deps.keyRing ?? keyRingFromEnv(env),
  };
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function loadPlatformSecret(d: Resolved, name: string): Promise<string> {
  const plaintext = await readPlatformSecret(d.client, PROVIDER, name, d.keys());
  if (plaintext.length === 0) throw new Error(`${name} is not provisioned`);
  return plaintext;
}

async function loadClient(d: Resolved): Promise<{ clientId: string; clientSecret: string }> {
  const plaintext = await loadPlatformSecret(d, CLIENT_SECRET_NAME);
  let body: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(plaintext);
    body = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    throw new Error('the Microsoft OAuth client credential is not valid JSON');
  }
  if (typeof body.client_id !== 'string' || typeof body.client_secret !== 'string') {
    throw new Error('the Microsoft OAuth client credential is malformed');
  }
  return { clientId: body.client_id, clientSecret: body.client_secret };
}

function signState(secret: string, organizationId: string, userId: string, now: number): string {
  const payload = { org: organizationId, sub: userId, exp: now + STATE_TTL_MS, nonce: randomBytes(16).toString('hex') };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

function verifyState(
  secret: string,
  state: string,
  now: number,
): { organizationId: string; userId: string; expiresAtMs: number } {
  const parts = state.split('.');
  if (parts.length !== 2) throw new Error('state is malformed');
  const [encoded, signature] = parts as [string, string];
  const expected = createHmac('sha256', secret).update(encoded).digest();
  const actual = Buffer.from(signature, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new Error('state signature does not verify');
  }
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new Error('state payload is malformed');
  }
  const org = payload.org;
  const sub = payload.sub;
  const exp = payload.exp;
  if (typeof org !== 'string' || typeof sub !== 'string' || typeof exp !== 'number') {
    throw new Error('state payload is malformed');
  }
  if (exp <= now) throw new Error('state has expired');
  return { organizationId: org, userId: sub, expiresAtMs: exp };
}

async function loadStateSecret(d: Resolved): Promise<string> {
  return loadPlatformSecret(d, STATE_SECRET_NAME);
}

/**
 * Resolve the requested scope union for a capability set from the registry.
 * The registry is the single source of truth — no scope strings live in
 * code — and an unknown capability key fails the start closed BEFORE any
 * row is written, so a tampered capability parameter cannot widen consent
 * beyond what the catalogue declares.
 */
async function resolveRequestedScopes(
  db: SupabaseClient,
  capabilities: readonly string[],
): Promise<readonly string[]> {
  const { data, error } = await db
    .from('integration_provider_capabilities')
    .select('capability_key, required_scopes')
    .eq('provider_key', PROVIDER)
    .in('capability_key', [...capabilities]);
  if (error) throw new Error('failed to resolve the requested Microsoft capabilities');
  const byKey = new Map<string, readonly string[]>();
  for (const row of (data ?? []) as Array<Record<string, unknown>>) {
    if (typeof row.capability_key === 'string' && Array.isArray(row.required_scopes)) {
      byKey.set(row.capability_key, row.required_scopes.map(String));
    }
  }
  const scopes: string[] = [];
  for (const capability of capabilities) {
    const required = byKey.get(capability);
    if (!required) throw new Error(`the capability ${capability} is not available for Microsoft 365`);
    for (const scope of required) {
      if (!scopes.includes(scope)) scopes.push(scope);
    }
  }
  return scopes;
}

export interface MicrosoftTokenSet {
  readonly access_token: string;
  readonly refresh_token: string;
  readonly expires_at: string;
}

/**
 * Normalize the token response's granted `scope` list to the short form the
 * registry stores: strip the Graph resource prefix when present and drop
 * the OIDC/refresh constants, which are not Graph permissions.
 */
function parseGrantedScopes(body: Record<string, unknown>): readonly string[] {
  if (typeof body.scope !== 'string') return [];
  const scopes: string[] = [];
  for (const raw of body.scope.split(/\s+/)) {
    if (raw === '') continue;
    const short = raw.startsWith(GRAPH_SCOPE_PREFIX) ? raw.slice(GRAPH_SCOPE_PREFIX.length) : raw;
    if (NON_GRAPH_SCOPES.has(short)) continue;
    if (!scopes.includes(short)) scopes.push(short);
  }
  return scopes;
}

async function exchangeAuthorizationCode(
  d: Resolved,
  redirectUri: string,
  code: string,
): Promise<{ tokenSet: MicrosoftTokenSet; grantedScopes: readonly string[] }> {
  const client = await loadClient(d);
  let response: Response;
  try {
    response = await d.fetchFn(MICROSOFT_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: client.clientId,
        client_secret: client.clientSecret,
      }).toString(),
    });
  } catch {
    throw new Error('the Microsoft token exchange did not complete');
  }
  if (response.status !== 200) {
    throw new Error(`Microsoft refused the authorization code (HTTP ${response.status})`);
  }
  let body: Record<string, unknown> | null = null;
  try {
    const value: unknown = await response.json();
    body = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    body = null;
  }
  if (body === null) throw new Error('the token exchange returned a malformed body');
  if (typeof body.access_token !== 'string' || body.access_token === '') throw new Error('no access token');
  if (typeof body.refresh_token !== 'string' || body.refresh_token === '') throw new Error('no refresh token (offline access was not granted)');
  const expiresInSeconds = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3600;
  const expiresAt = new Date(d.now() + expiresInSeconds * 1000).toISOString();
  return {
    tokenSet: { access_token: body.access_token, refresh_token: body.refresh_token, expires_at: expiresAt },
    grantedScopes: parseGrantedScopes(body),
  };
}

export interface MicrosoftIdentity {
  readonly externalAccountId: string;
  readonly displayName: string | null;
}

/**
 * Capture the mailbox identity via Graph `/me` with the fresh access token.
 * Fails closed: without an identity there is no usable org connection (the
 * live-identity unique index cannot engage and tools cannot address the
 * account), so any failure aborts the completion before anything is stored.
 */
async function fetchIdentity(d: Resolved, accessToken: string): Promise<MicrosoftIdentity> {
  let response: Response;
  try {
    response = await d.fetchFn(GRAPH_ME_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  } catch {
    throw new Error('the Microsoft identity lookup did not complete');
  }
  if (response.status !== 200) {
    throw new Error(`Microsoft identity lookup failed (HTTP ${response.status})`);
  }
  let body: Record<string, unknown> | null = null;
  try {
    const value: unknown = await response.json();
    body = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    body = null;
  }
  if (body === null) throw new Error('the Microsoft identity lookup returned a malformed body');
  const upn = typeof body.userPrincipalName === 'string' && body.userPrincipalName !== '' ? body.userPrincipalName : null;
  const id = typeof body.id === 'string' && body.id !== '' ? body.id : null;
  const externalAccountId = upn ?? id;
  if (externalAccountId === null) throw new Error('the Microsoft identity lookup returned no account id');
  const displayName = typeof body.displayName === 'string' && body.displayName !== '' ? body.displayName : null;
  return { externalAccountId, displayName };
}

export interface StartMicrosoftConnectOAuthResult {
  readonly connectionId: string;
  readonly url: string;
}

export async function startMicrosoftConnectOAuth(opts: {
  readonly db: SupabaseClient;
  readonly oauth: MicrosoftOAuthDeps;
  readonly organizationId: string;
  readonly userId: string;
  readonly redirectUri: string;
  /**
   * Registry capability keys to request consent for. Defaults to
   * ['calendar.find_availability'], which reproduces the original flow's
   * scope set (`Calendars.ReadBasic offline_access`) exactly.
   */
  readonly capabilities?: readonly string[];
}): Promise<StartMicrosoftConnectOAuthResult> {
  const d = resolveDeps(opts.oauth);
  const capabilities = opts.capabilities ?? DEFAULT_MICROSOFT_CAPABILITIES;
  const requestedScopes = await resolveRequestedScopes(opts.db, capabilities);

  // Provisioning is resolved BEFORE any row is written: an unprovisioned
  // client fails the start closed with zero side effects (the Google flow's
  // contract, pinned by the backend-runtime suite; Batch 02 integration).
  const client = await loadClient(d);
  const stateSecret = await loadStateSecret(d);

  const { data: conn, error: connErr } = await opts.db
    .from('connected_accounts')
    .insert({
      organization_id: opts.organizationId,
      provider_key: PROVIDER,
      owner_type: 'organization',
      owner_user_id: null,
      scopes: [...requestedScopes],
      status: 'requires_authorization',
      created_by: opts.userId,
    })
    .select('id')
    .single();
  if (connErr || !conn) throw new Error('failed to create the pending connection');

  const state = signState(stateSecret, opts.organizationId, opts.userId, d.now());
  const url = new URL(MICROSOFT_AUTHORIZATION_URL);
  url.searchParams.set('client_id', client.clientId);
  url.searchParams.set('redirect_uri', opts.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', [...requestedScopes, 'offline_access'].join(' '));
  url.searchParams.set('state', state);

  const { error: pendErr } = await opts.db.from('oauth_pending_authorizations').insert({
    organization_id: opts.organizationId,
    user_id: opts.userId,
    provider_key: PROVIDER,
    owner_type: 'organization',
    state_hash: sha256(state),
    requested_scopes: [...requestedScopes],
    expires_at: new Date(d.now() + STATE_TTL_MS).toISOString(),
  });
  if (pendErr) throw new Error('failed to record the pending authorization');

  return { connectionId: conn.id as string, url: url.toString() };
}

export interface CompleteMicrosoftConnectOAuthResult {
  readonly organizationId: string;
  readonly connectionId: string;
}

export async function completeMicrosoftConnectOAuth(opts: {
  readonly db: SupabaseClient;
  readonly broker: BrokerClient;
  readonly oauth: MicrosoftOAuthDeps;
  readonly code: string;
  readonly state: string;
  readonly redirectUri: string;
  readonly userId: string;
}): Promise<CompleteMicrosoftConnectOAuthResult> {
  const d = resolveDeps(opts.oauth);

  const stateSecret = await loadStateSecret(d);
  const verified = verifyState(stateSecret, opts.state, d.now());
  if (verified.userId !== opts.userId) throw new Error('the OAuth state was minted for a different user');
  const organizationId = verified.organizationId;

  // The pending authorization is the single-use record: it must exist,
  // unconsumed, for this state — a replayed state finds nothing and fails
  // closed here, before any exchange or store. Its requested_scopes are the
  // grant contract the token response is reconciled against below.
  const { data: pending, error: pendErr } = await opts.db
    .from('oauth_pending_authorizations')
    .select('id, requested_scopes')
    .eq('state_hash', sha256(opts.state))
    .eq('organization_id', organizationId)
    .eq('provider_key', PROVIDER)
    .is('consumed_at', null)
    .maybeSingle();
  if (pendErr) throw new Error('failed to load the pending authorization');
  if (!pending) throw new Error('the pending authorization was already used or has expired');
  const pendingRow = pending as { id: string; requested_scopes: unknown };
  const requestedScopes: readonly string[] = Array.isArray(pendingRow.requested_scopes)
    ? pendingRow.requested_scopes.map(String)
    : [];

  const { data: consumed, error: consumeErr } = await opts.db
    .from('oauth_pending_authorizations')
    .update({ consumed_at: new Date(d.now()).toISOString() })
    .eq('id', pendingRow.id)
    .is('consumed_at', null)
    .select('id');
  if (consumeErr || !consumed || consumed.length === 0) throw new Error('failed to consume the pending authorization');

  const { data: conns, error: connsErr } = await opts.db
    .from('connected_accounts')
    .select('id')
    .eq('organization_id', organizationId)
    .eq('provider_key', PROVIDER)
    .eq('status', 'requires_authorization')
    .order('created_at', { ascending: false })
    .limit(1);
  if (connsErr || !conns || conns.length === 0) throw new Error('no pending connection found');

  const pendingConnectionId = (conns[0] as { id: string }).id;
  const { tokenSet, grantedScopes } = await exchangeAuthorizationCode(d, opts.redirectUri, opts.code);

  // Granted-scope reconciliation: the granted set (truth from the provider)
  // must cover everything the pending authorization requested. An
  // under-grant — including a token response with no scope list at all —
  // fails closed: no identity write, no broker store.
  const missing = requestedScopes.filter((s) => !grantedScopes.includes(s));
  if (missing.length > 0) throw new Error('the granted scopes do not cover the requested capabilities');

  const identity = await fetchIdentity(d, tokenSet.access_token);

  // Scope-upgrade reconnect: a live connection for this mailbox already
  // exists. Store the new token set against THAT connection (widening its
  // scopes to the granted set) and supersede the freshly minted pending
  // row, so one mailbox keeps exactly one live connection.
  const { data: live, error: liveErr } = await opts.db
    .from('connected_accounts')
    .select('id')
    .eq('organization_id', organizationId)
    .eq('provider_key', PROVIDER)
    .eq('owner_type', 'organization')
    .eq('external_account_id', identity.externalAccountId)
    .eq('status', 'connected')
    .is('revoked_at', null)
    .neq('id', pendingConnectionId)
    .limit(1);
  if (liveErr) throw new Error('failed to look up the existing connection');

  if (live && live.length > 0) {
    const existingId = (live[0] as { id: string }).id;
    // Supersede first (fail closed): if the broker store then fails, no
    // half-connected duplicate remains — the existing connection keeps its
    // previously stored credential.
    const { error: supErr } = await opts.db
      .from('connected_accounts')
      .update({ status: 'disconnected' })
      .eq('id', pendingConnectionId);
    if (supErr) throw new Error('failed to supersede the pending connection');
    const { error: updErr } = await opts.db
      .from('connected_accounts')
      .update({
        scopes: [...grantedScopes],
        ...(identity.displayName !== null ? { display_name: identity.displayName } : {}),
      })
      .eq('id', existingId);
    if (updErr) throw new Error('failed to update the existing connection');
    const stored = await opts.broker.storeOAuthResult({ organizationId, connectionId: existingId }, tokenSet);
    if (!stored.ok) throw new Error(`the credential broker could not store the credential (${stored.code})`);
    return { organizationId, connectionId: existingId };
  }

  // First connection for this mailbox: record identity + granted scopes on
  // the pending row BEFORE the broker store flips it to connected, so a
  // connected row never exists without its identity.
  const { error: updErr } = await opts.db
    .from('connected_accounts')
    .update({
      external_account_id: identity.externalAccountId,
      scopes: [...grantedScopes],
      ...(identity.displayName !== null ? { display_name: identity.displayName } : {}),
    })
    .eq('id', pendingConnectionId);
  if (updErr) throw new Error('failed to record the connection identity');
  const stored = await opts.broker.storeOAuthResult({ organizationId, connectionId: pendingConnectionId }, tokenSet);
  if (!stored.ok) throw new Error(`the credential broker could not store the credential (${stored.code})`);

  return { organizationId, connectionId: pendingConnectionId };
}
