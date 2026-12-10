import { describe, expect, it, vi } from 'vitest';
import { encryptCredential, type KeyRing } from './crypto-v2.js';
import { InMemoryCredentialStore, type CredentialTx, type StoredCredential } from './store.js';
import { BrokerService, RefreshRejectedError, type RefreshResult, type TokenRefresher } from './service.js';
import { CONN_A1, CONN_A2, CONN_B1, ORG_A, ORG_B, testRing } from './test-fixtures.js';

const NOW = Date.parse('2026-11-12T12:00:00Z');

function seeded(ring: KeyRing, opts: { expiresAt: string; refresh?: string | null; org?: string; conn?: string; version?: number; lastErrorCode?: string | null }) {
  const store = new InMemoryCredentialStore();
  const organizationId = opts.org ?? ORG_A;
  const connectionId = opts.conn ?? CONN_A1;
  const credentialVersion = opts.version ?? 1;
  const plaintext = JSON.stringify({ access_token: 'old-access', refresh_token: opts.refresh === undefined ? 'rt-1' : opts.refresh, expires_at: opts.expiresAt });
  const row: StoredCredential = {
    organizationId, connectionId, provider: 'google', kind: 'oauth_token_set', credentialVersion, status: 'connected', expiresAt: opts.expiresAt,
    encrypted: encryptCredential(plaintext, { organizationId, connectionId, provider: 'google', kind: 'oauth_token_set', credentialVersion }, 'org.v1', ring),
    ...(opts.lastErrorCode !== undefined ? { lastErrorCode: opts.lastErrorCode } : {}),
  };
  store.seed(row);
  return store;
}

const svc = (store: InMemoryCredentialStore, ring: KeyRing, refresher: TokenRefresher) =>
  new BrokerService({ store, keyRing: ring, writeKeyId: 'org.v2', refresher, now: () => NOW });

describe('BrokerService.getAccessToken', () => {
  it('returns the stored token without calling the vendor when fresh', async () => {
    const ring = testRing();
    const refresher = vi.fn<TokenRefresher>();
    const out = await svc(seeded(ring, { expiresAt: '2026-11-12T13:00:00Z' }), ring, refresher).getAccessToken(ORG_A, CONN_A1);
    expect(out.accessToken).toBe('old-access');
    expect(refresher).not.toHaveBeenCalled();
  });

  it('is org-scoped: the right connection id with the wrong org is NOT_FOUND', async () => {
    const ring = testRing();
    const s = svc(seeded(ring, { expiresAt: '2026-11-12T13:00:00Z' }), ring, vi.fn());
    await expect(s.getAccessToken(ORG_B, CONN_A1)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(s.getAccessToken(ORG_A, CONN_B1)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refreshes, persists BEFORE returning, bumps the version and keeps a rotated refresh token', async () => {
    const ring = testRing();
    const store = seeded(ring, { expiresAt: '2026-11-12T11:59:00Z' });
    const refresher = vi.fn<TokenRefresher>().mockResolvedValue({ accessToken: 'new-access', refreshToken: 'rt-2', expiresInSeconds: 3600 });
    const s = svc(store, ring, refresher);
    const out = await s.getAccessToken(ORG_A, CONN_A1);
    expect(out).toMatchObject({ accessToken: 'new-access', credentialVersion: 2 });
    expect(store.snapshot(CONN_A1)?.credentialVersion).toBe(2);
    expect(store.snapshot(CONN_A1)?.encrypted?.keyId).toBe('org.v2'); // re-encrypted under the current write key
    // The persisted token set holds the rotated refresh token: next refresh uses rt-2.
    store.seed({ ...store.snapshot(CONN_A1)!, expiresAt: '2026-11-12T11:00:00Z' });
    const s2 = new BrokerService({ store, keyRing: ring, writeKeyId: 'org.v2', refresher, now: () => NOW + 3_600_000 });
    await s2.getAccessToken(ORG_A, CONN_A1);
    expect(refresher).toHaveBeenLastCalledWith('google', 'rt-2');
  });

  it('serializes concurrent refreshes: the vendor is called exactly once', async () => {
    const ring = testRing();
    const store = seeded(ring, { expiresAt: '2026-11-12T11:59:00Z' });
    let calls = 0;
    const refresher: TokenRefresher = async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { accessToken: `new-${calls}`, refreshToken: `rt-${calls + 1}`, expiresInSeconds: 3600 };
    };
    const s = svc(store, ring, refresher);
    const results = await Promise.all(Array.from({ length: 8 }, () => s.getAccessToken(ORG_A, CONN_A1)));
    expect(calls).toBe(1);
    expect(new Set(results.map((r) => r.accessToken))).toEqual(new Set(['new-1']));
    expect(store.snapshot(CONN_A1)?.credentialVersion).toBe(2);
  });

  it('fails (and does not hand out the token) when persistence fails — regression for the best-effort write-back', async () => {
    const ring = testRing();
    const store = seeded(ring, { expiresAt: '2026-11-12T11:59:00Z' });
    store.failNextWrites = 1;
    const s = svc(store, ring, vi.fn<TokenRefresher>().mockResolvedValue({ accessToken: 'new-access', refreshToken: 'rt-2', expiresInSeconds: 3600 }));
    await expect(s.getAccessToken(ORG_A, CONN_A1)).rejects.toMatchObject({ code: 'PERSIST_FAILED' });
    expect(store.snapshot(CONN_A1)?.credentialVersion).toBe(1);
  });

  it('C1-G2: a persist failure marks the connection requires_authorization with the reason recorded, and still returns no token', async () => {
    const ring = testRing();
    const store = seeded(ring, { expiresAt: '2026-11-12T11:59:00Z' });
    const before = store.snapshot(CONN_A1)!;
    store.failNextWrites = 1; // the refresh CAS throws; the markStatus CAS is the next write and succeeds
    const s = svc(store, ring, vi.fn<TokenRefresher>().mockResolvedValue({ accessToken: 'new-access', refreshToken: 'rt-2', expiresInSeconds: 3600 }));
    await expect(s.getAccessToken(ORG_A, CONN_A1)).rejects.toMatchObject({ code: 'PERSIST_FAILED' });
    const after = store.snapshot(CONN_A1)!;
    // Degraded immediately, not left 'connected' over a possibly-rotated-away refresh token.
    expect(after.status).toBe('requires_authorization');
    expect(after.lastErrorCode).toBe('PERSIST_FAILED');
    // The stored credential itself is untouched: same version, same ciphertext.
    expect(after.credentialVersion).toBe(1);
    expect(after.encrypted).toBe(before.encrypted);
    // And the degraded state is enforced: further token use is refused as NOT_CONNECTED.
    await expect(s.getAccessToken(ORG_A, CONN_A1)).rejects.toMatchObject({ code: 'NOT_CONNECTED', status: 'requires_authorization' });
  });

  it('C1-G1: when the marking write ALSO fails in-transaction (dead lock tx), the post-lock backstop still marks immediately', async () => {
    // Models the idle-in-transaction abort: the refresh CAS fails AND
    // the in-transaction markStatus fails with it, so nothing in that
    // transaction can persist. Before the backstop, the row stayed
    // 'connected' until the next token use (lazy entry, C1-G1). Now the
    // mark is retried in a fresh transaction once the lock unwinds.
    const ring = testRing();
    const store = seeded(ring, { expiresAt: '2026-11-12T11:59:00Z' });
    const before = store.snapshot(CONN_A1)!;
    store.failNextWrites = 2; // write 1: refresh CAS throws; write 2: in-tx markStatus throws (swallowed, C1-G3)
    const s = svc(store, ring, vi.fn<TokenRefresher>().mockResolvedValue({ accessToken: 'new-access', refreshToken: 'rt-2', expiresInSeconds: 3600 }));
    await expect(s.getAccessToken(ORG_A, CONN_A1)).rejects.toMatchObject({ code: 'PERSIST_FAILED' });
    const after = store.snapshot(CONN_A1)!;
    expect(after.status).toBe('requires_authorization');
    expect(after.lastErrorCode).toBe('PERSIST_FAILED');
    // The credential itself was never touched: same version, same ciphertext.
    expect(after.credentialVersion).toBe(1);
    expect(after.encrypted).toBe(before.encrypted);
    await expect(s.getAccessToken(ORG_A, CONN_A1)).rejects.toMatchObject({ code: 'NOT_CONNECTED', status: 'requires_authorization' });
  });

  it('C1-G1 backstop guard: a credential stored AFTER the failed persist (reauthorization) is never degraded by the stale failure', async () => {
    const ring = testRing();
    // A store whose SECOND lock acquisition (the backstop's) is preceded
    // by a reauthorization landing a fresh v2 credential — the exact
    // interleaving the version guard exists for.
    class ReauthRacingStore extends InMemoryCredentialStore {
      private lockCalls = 0;
      override async withConnectionLock<T>(o: string, c: string, fn: (tx: CredentialTx) => Promise<T>): Promise<T> {
        this.lockCalls += 1;
        if (this.lockCalls === 2) {
          const plaintext = JSON.stringify({ access_token: 'reauth-access', refresh_token: 'rt-9', expires_at: '2026-11-12T13:00:00Z' });
          this.seed({
            organizationId: ORG_A, connectionId: CONN_A1, provider: 'google', kind: 'oauth_token_set', credentialVersion: 2,
            status: 'connected', expiresAt: '2026-11-12T13:00:00Z',
            encrypted: encryptCredential(plaintext, { organizationId: ORG_A, connectionId: CONN_A1, provider: 'google', kind: 'oauth_token_set', credentialVersion: 2 }, 'org.v2', ring),
          });
        }
        return super.withConnectionLock(o, c, fn);
      }
    }
    const store = new ReauthRacingStore();
    const plaintext = JSON.stringify({ access_token: 'old-access', refresh_token: 'rt-1', expires_at: '2026-11-12T11:59:00Z' });
    store.seed({
      organizationId: ORG_A, connectionId: CONN_A1, provider: 'google', kind: 'oauth_token_set', credentialVersion: 1,
      status: 'connected', expiresAt: '2026-11-12T11:59:00Z',
      encrypted: encryptCredential(plaintext, { organizationId: ORG_A, connectionId: CONN_A1, provider: 'google', kind: 'oauth_token_set', credentialVersion: 1 }, 'org.v1', ring),
    });
    store.failNextWrites = 2; // refresh CAS + in-tx mark both fail, as in the dead-tx case
    const s = svc(store, ring, vi.fn<TokenRefresher>().mockResolvedValue({ accessToken: 'new-access', refreshToken: 'rt-2', expiresInSeconds: 3600 }));
    await expect(s.getAccessToken(ORG_A, CONN_A1)).rejects.toMatchObject({ code: 'PERSIST_FAILED' });
    // The backstop saw version 2, not the failed version 1, and skipped:
    // the fresh credential stays connected and fully usable.
    expect(store.snapshot(CONN_A1)).toMatchObject({ status: 'connected', credentialVersion: 2 });
    await expect(s.getAccessToken(ORG_A, CONN_A1)).resolves.toMatchObject({ accessToken: 'reauth-access', credentialVersion: 2 });
  });

  it('marks requires_authorization on a permanent vendor rejection', async () => {
    const ring = testRing();
    const store = seeded(ring, { expiresAt: '2026-11-12T11:59:00Z' });
    const s = svc(store, ring, vi.fn<TokenRefresher>().mockRejectedValue(new RefreshRejectedError(true)));
    await expect(s.getAccessToken(ORG_A, CONN_A1)).rejects.toMatchObject({ code: 'REQUIRES_AUTHORIZATION' });
    expect(store.snapshot(CONN_A1)?.status).toBe('requires_authorization');
    expect(store.snapshot(CONN_A1)?.lastErrorCode).toBe('REFRESH_REJECTED');
  });

  it('keeps status connected on a transient vendor failure', async () => {
    const ring = testRing();
    const store = seeded(ring, { expiresAt: '2026-11-12T11:59:00Z' });
    const s = svc(store, ring, vi.fn<TokenRefresher>().mockRejectedValue(new RefreshRejectedError(false)));
    await expect(s.getAccessToken(ORG_A, CONN_A1)).rejects.toMatchObject({ code: 'REFRESH_FAILED' });
    expect(store.snapshot(CONN_A1)?.status).toBe('connected');
    // A transient failure is not a degradation: no error is recorded against the connection.
    expect(store.snapshot(CONN_A1)?.lastErrorCode ?? null).toBeNull();
  });

  it('marks expired when there is no refresh token', async () => {
    const ring = testRing();
    const store = seeded(ring, { expiresAt: '2026-11-12T11:59:00Z', refresh: null });
    await expect(svc(store, ring, vi.fn()).getAccessToken(ORG_A, CONN_A1)).rejects.toMatchObject({ code: 'REQUIRES_AUTHORIZATION' });
    expect(store.snapshot(CONN_A1)?.status).toBe('expired');
    expect(store.snapshot(CONN_A1)?.lastErrorCode).toBe('REFRESH_TOKEN_MISSING');
  });

  it('C1-G6: a successful refresh clears a previously recorded lastErrorCode', async () => {
    const ring = testRing();
    const store = seeded(ring, { expiresAt: '2026-11-12T11:59:00Z', lastErrorCode: 'PERSIST_FAILED' });
    const s = svc(store, ring, vi.fn<TokenRefresher>().mockResolvedValue({ accessToken: 'new-access', refreshToken: 'rt-2', expiresInSeconds: 3600 }));
    await expect(s.getAccessToken(ORG_A, CONN_A1)).resolves.toMatchObject({ accessToken: 'new-access' });
    expect(store.snapshot(CONN_A1)?.status).toBe('connected');
    expect(store.snapshot(CONN_A1)?.lastErrorCode).toBeNull();
  });

  it('refuses a transplanted ciphertext from another connection', async () => {
    const ring = testRing();
    const victim = seeded(ring, { expiresAt: '2026-11-12T13:00:00Z', org: ORG_B, conn: CONN_B1 });
    const store = seeded(ring, { expiresAt: '2026-11-12T13:00:00Z' });
    store.seed({ ...store.snapshot(CONN_A1)!, encrypted: victim.snapshot(CONN_B1)!.encrypted });
    await expect(svc(store, ring, vi.fn()).getAccessToken(ORG_A, CONN_A1)).rejects.toMatchObject({ code: 'DECRYPT_FAILED' });
  });
});

describe('BrokerService.revoke / storeOAuthResult', () => {
  it('revoke drops ciphertext, keeps the row, and blocks further token use', async () => {
    const ring = testRing();
    const store = seeded(ring, { expiresAt: '2026-11-12T13:00:00Z' });
    const s = svc(store, ring, vi.fn());
    await s.revoke(ORG_A, CONN_A1);
    expect(store.snapshot(CONN_A1)).toMatchObject({ status: 'disconnected', encrypted: null });
    await expect(s.getAccessToken(ORG_A, CONN_A1)).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
  });

  it('revocation is terminal: storing into a revoked connection is NOT_FOUND (reconnect uses a new connection id)', async () => {
    // Was: "storeOAuthResult reconnects and the new token is usable" on the SAME id.
    // Changed with PostgresCredentialStore: docs/connect/broker-durable-storage.md §2 and the
    // DB (revoked_at, connected_accounts_revoked_is_disconnected) make revocation terminal,
    // so a credential version can never restart for a connection id that is bound into the AAD.
    const ring = testRing();
    const store = seeded(ring, { expiresAt: '2026-11-12T13:00:00Z' });
    const s = svc(store, ring, vi.fn());
    await s.revoke(ORG_A, CONN_A1);
    await expect(s.storeOAuthResult(ORG_A, CONN_A1, { access_token: 'fresh', refresh_token: 'rt-9', expires_at: '2026-11-12T14:00:00Z' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(s.getAccessToken(ORG_A, CONN_A1)).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    store.insert({ organizationId: ORG_A, connectionId: CONN_A2, provider: 'google', kind: 'oauth_token_set', credentialVersion: 0, status: 'requires_authorization', encrypted: null, expiresAt: null });
    const { credentialVersion } = await s.storeOAuthResult(ORG_A, CONN_A2, { access_token: 'fresh', refresh_token: 'rt-9', expires_at: '2026-11-12T14:00:00Z' });
    expect(credentialVersion).toBe(1);
    expect((await s.getAccessToken(ORG_A, CONN_A2)).accessToken).toBe('fresh');
  });

  it('C1-G6: storeOAuthResult (reauthorization) clears a recorded lastErrorCode', async () => {
    const ring = testRing();
    const store = new InMemoryCredentialStore();
    store.insert({ organizationId: ORG_A, connectionId: CONN_A2, provider: 'google', kind: 'oauth_token_set', credentialVersion: 0, status: 'requires_authorization', encrypted: null, expiresAt: null, lastErrorCode: 'REFRESH_REJECTED' });
    const s = svc(store, ring, vi.fn());
    await s.storeOAuthResult(ORG_A, CONN_A2, { access_token: 'fresh', refresh_token: 'rt-9', expires_at: '2026-11-12T14:00:00Z' });
    expect(store.snapshot(CONN_A2)).toMatchObject({ status: 'connected', lastErrorCode: null });
  });

  it('storeOAuthResult rejects malformed token sets', async () => {
    const ring = testRing();
    const s = svc(seeded(ring, { expiresAt: '2026-11-12T13:00:00Z' }), ring, vi.fn());
    await expect(s.storeOAuthResult(ORG_A, CONN_A1, { access_token: '', refresh_token: null, expires_at: 'x' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('race: revoke issued while a refresh is in flight — revocation waits for the lock, then drops the REFRESHED ciphertext', async () => {
    const ring = testRing();
    const store = seeded(ring, { expiresAt: '2026-11-12T11:59:00Z' });
    let releaseVendor!: (r: RefreshResult) => void;
    let vendorEntered!: () => void;
    const entered = new Promise<void>((r) => (vendorEntered = r));
    const refresher: TokenRefresher = () => new Promise<RefreshResult>((resolve) => { vendorEntered(); releaseVendor = resolve; });
    const s = svc(store, ring, refresher);
    const refreshPromise = s.getAccessToken(ORG_A, CONN_A1);
    await entered; // the refresh holds the connection lock; the vendor call is in flight
    let revokeDone = false;
    const revokePromise = s.revoke(ORG_A, CONN_A1).then(() => { revokeDone = true; });
    await new Promise((r) => setTimeout(r, 25));
    expect(revokeDone).toBe(false); // serialized behind the refresh's lock — no mid-refresh interleave
    releaseVendor({ accessToken: 'new-access', refreshToken: 'rt-2', expiresInSeconds: 3600 });
    // The refresh linearized BEFORE the revocation took effect, so it
    // returns its token (a grant issued an instant before revocation is
    // not a resurrection — nothing is written back afterwards).
    await expect(refreshPromise).resolves.toMatchObject({ accessToken: 'new-access', credentialVersion: 2 });
    await revokePromise;
    // Revocation then dropped the refreshed ciphertext and is terminal.
    expect(store.snapshot(CONN_A1)).toMatchObject({ status: 'disconnected', encrypted: null, credentialVersion: 3 });
    await expect(s.getAccessToken(ORG_A, CONN_A1)).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    await expect(s.storeOAuthResult(ORG_A, CONN_A1, { access_token: 'fresh', refresh_token: 'rt-9', expires_at: '2026-11-12T14:00:00Z' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('race: revoke landing in the load→lock gap — the waiting refresh refuses and never calls the vendor', async () => {
    const ring = testRing();
    // getAccessToken loads the row unlocked, then takes the lock. This
    // store completes a full revocation inside that gap: after the
    // unlocked load saw 'connected', before the lock is acquired.
    class GapStore extends InMemoryCredentialStore {
      onFirstLock: (() => Promise<void>) | null = null;
      override async withConnectionLock<T>(o: string, c: string, fn: (tx: CredentialTx) => Promise<T>): Promise<T> {
        const hook = this.onFirstLock;
        if (hook) {
          this.onFirstLock = null;
          await hook();
        }
        return super.withConnectionLock(o, c, fn);
      }
    }
    const store = new GapStore();
    const plaintext = JSON.stringify({ access_token: 'old-access', refresh_token: 'rt-1', expires_at: '2026-11-12T11:59:00Z' });
    store.seed({
      organizationId: ORG_A, connectionId: CONN_A1, provider: 'google', kind: 'oauth_token_set', credentialVersion: 1,
      status: 'connected', expiresAt: '2026-11-12T11:59:00Z',
      encrypted: encryptCredential(plaintext, { organizationId: ORG_A, connectionId: CONN_A1, provider: 'google', kind: 'oauth_token_set', credentialVersion: 1 }, 'org.v1', ring),
    });
    const refresher = vi.fn<TokenRefresher>();
    const s = svc(store, ring, refresher);
    store.onFirstLock = async () => { await s.revoke(ORG_A, CONN_A1); };
    // The locked re-read sees the revocation and refuses — under Postgres
    // the revoked row is invisible (NOT_FOUND); in memory it is
    // disconnected (NOT_CONNECTED). Either way: no vendor call, no token.
    await expect(s.getAccessToken(ORG_A, CONN_A1)).rejects.toMatchObject({ code: 'NOT_CONNECTED', status: 'disconnected' });
    expect(refresher).not.toHaveBeenCalled();
    expect(store.snapshot(CONN_A1)).toMatchObject({ status: 'disconnected', encrypted: null });
  });
});
