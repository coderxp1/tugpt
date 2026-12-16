/**
 * Broker operations. Every operation is scoped by (organizationId, connectionId).
 *
 * Refresh invariants (fixes the best-effort, unlocked write-back in
 * apps/worker/src/appointments-deps-factory.ts):
 *  1. All refreshes of one connection are serialized (lock).
 *  2. After acquiring the lock the row is re-read; if another caller already
 *     refreshed, its token is used and the vendor is NOT called again.
 *  3. The refreshed token set is persisted with compare-and-swap on
 *     credentialVersion BEFORE the access token is returned. If persistence
 *     fails, the call fails: a rotated refresh token that was not stored would
 *     otherwise be lost forever.
 */
import { decryptCredential, encryptCredential, type CredentialIdentity, type KeyRing } from './crypto-v2.js';
import type { ConnectionStatus, CredentialStore, StoredCredential } from './store.js';

export interface TokenSet {
  readonly access_token: string;
  readonly refresh_token: string | null;
  /** ISO timestamp. */
  readonly expires_at: string;
}

export interface RefreshResult {
  readonly accessToken: string;
  /** Present only if the vendor rotated it. */
  readonly refreshToken?: string | null;
  readonly expiresInSeconds: number;
}

export class RefreshRejectedError extends Error {
  /** `invalid_grant` style: the user must re-authorize. */
  constructor(readonly permanent: boolean) {
    super(permanent ? 'refresh rejected by vendor' : 'refresh temporarily failed');
    this.name = 'RefreshRejectedError';
  }
}

/**
 * Internal marker: the stored credential cannot be read at all. Never
 * crosses the service boundary — callers convert it into the durable
 * DECRYPT_FAILED mark plus a BrokerError, so no crypto detail (and no
 * raw CredentialCryptoError) ever reaches an API surface.
 */
class CredentialUnreadableError extends Error {
  constructor() {
    super('stored credential could not be read');
    this.name = 'CredentialUnreadableError';
  }
}

export type TokenRefresher = (provider: string, refreshToken: string) => Promise<RefreshResult>;

/**
 * The provider-side half of revocation: invalidate the grant at the vendor
 * where the vendor offers a per-grant surface (Google's /revoke endpoint).
 * Microsoft offers none an app may use for its own grant — its only
 * session surface, Graph revokeSignInSessions, invalidates ALL of the
 * user's refresh tokens and session cookies across every application,
 * so the production revoker reports Microsoft 'unsupported' and the
 * local destruction below stands alone (wave 3 correction, 2026-12-15).
 * Injected like the refresher —
 * the production implementation is the broker's only other egress and
 * rides the same CONNECT proxy (apps/worker/src/broker-refresher.ts);
 * this package never reaches a vendor directly.
 *
 * Resolves 'revoked' when the vendor confirmed, 'already_revoked' when
 * the grant was already gone (the goal state — not a failure), and
 * 'unsupported' for providers with no upstream revocation surface
 * (platform providers). Throws on failure; the service retries a bounded
 * number of times and then records the failure durably — the local
 * revocation never depends on this call succeeding.
 */
export type UpstreamRevocationOutcome = 'revoked' | 'already_revoked' | 'unsupported';
export type TokenRevoker = (
  provider: string,
  tokenSet: { readonly refreshToken: string | null; readonly accessToken: string },
) => Promise<UpstreamRevocationOutcome>;

/** What the upstream half of a revoke did, as returned to the caller. */
export type RevokeUpstreamOutcome = UpstreamRevocationOutcome | 'failed' | 'not_attempted';

export interface RevokeResult {
  readonly upstreamRevocation: RevokeUpstreamOutcome;
  /** The last_error_code the revocation left on the row (null when clean). */
  readonly recordedErrorCode: string | null;
}

export type BrokerErrorCode =
  | 'NOT_FOUND'
  | 'NOT_CONNECTED'
  | 'REFRESH_FAILED'
  | 'REQUIRES_AUTHORIZATION'
  | 'PERSIST_FAILED'
  | 'BAD_REQUEST';

/** Static bearer / API-key credential for a customer MCP endpoint (migration 20261120000013). */
export const STATIC_BEARER_KIND = 'mcp_static_bearer';
export const STATIC_BEARER_PROVIDER = 'mcp_custom';
/** Visible ASCII only (no space, CR, LF or control characters): safe as an HTTP header value. */
const STATIC_SECRET_RE = /^[\x21-\x7e]{8,4096}$/;

export interface StaticSecretGrant {
  readonly secret: string;
  readonly credentialVersion: number;
}

export class BrokerError extends Error {
  constructor(readonly code: BrokerErrorCode, readonly status?: ConnectionStatus) {
    super(code);
    this.name = 'BrokerError';
  }
}

/**
 * Durable degradation reasons written to connected_accounts.last_error_code
 * (C1-G6). Values must satisfy that column's CHECK
 * (`^[A-Z][A-Z0-9_]{1,63}$`, migration 20261112000001). They are recorded on
 * every path that marks a connection degraded, and cleared (NULL) by the
 * next successful store/refresh, so the row always answers "why did this
 * connection last stop working" until it works again.
 */
export const LAST_ERROR_REFRESH_REJECTED = 'REFRESH_REJECTED';
export const LAST_ERROR_REFRESH_TOKEN_MISSING = 'REFRESH_TOKEN_MISSING';
export const LAST_ERROR_PERSIST_FAILED = 'PERSIST_FAILED';
/** The stored credential could not be decrypted/read at use time (task: credential-health correction). */
export const LAST_ERROR_DECRYPT_FAILED = 'DECRYPT_FAILED';
/** Disconnect destroyed the credential locally, but the vendor grant could not be revoked upstream. */
export const LAST_ERROR_UPSTREAM_REVOKE_FAILED = 'UPSTREAM_REVOKE_FAILED';
/** Disconnect destroyed the credential locally, but it could not be read, so no upstream revocation was attempted. */
export const LAST_ERROR_UPSTREAM_REVOKE_SKIPPED = 'UPSTREAM_REVOKE_SKIPPED';

export interface BrokerServiceOptions {
  readonly store: CredentialStore;
  readonly keyRing: KeyRing;
  readonly writeKeyId: string;
  readonly refresher: TokenRefresher;
  /**
   * Provider-side revocation for disconnect. Optional only so non-broker
   * compositions (tests, the staging smoke service) can omit it; the
   * production broker always wires it. Without it, revoke is local-only
   * and reports upstreamRevocation 'not_attempted' with no error code —
   * exactly the pre-revocation behaviour.
   */
  readonly revoker?: TokenRevoker;
  /** Bounded in-call attempts for the upstream revocation (default 3). */
  readonly upstreamRevokeAttempts?: number;
  readonly now?: () => number;
  /** Refresh this many seconds before expiry. */
  readonly expirySkewSeconds?: number;
}

export interface AccessTokenGrant {
  readonly accessToken: string;
  readonly expiresAt: string;
  readonly credentialVersion: number;
}

function identityOf(row: Pick<StoredCredential, 'organizationId' | 'connectionId' | 'provider' | 'kind'>, version: number): CredentialIdentity {
  return { organizationId: row.organizationId, connectionId: row.connectionId, provider: row.provider, kind: row.kind, credentialVersion: version };
}

function parseTokenSet(plaintext: string): TokenSet {
  const v = JSON.parse(plaintext) as Partial<TokenSet>;
  if (typeof v.access_token !== 'string' || v.access_token === '' || typeof v.expires_at !== 'string') {
    throw new BrokerError('NOT_CONNECTED', 'error');
  }
  return { access_token: v.access_token, refresh_token: typeof v.refresh_token === 'string' && v.refresh_token !== '' ? v.refresh_token : null, expires_at: v.expires_at };
}

export class BrokerService {
  private readonly now: () => number;
  private readonly skewMs: number;

  constructor(private readonly opts: BrokerServiceOptions) {
    this.now = opts.now ?? Date.now;
    this.skewMs = (opts.expirySkewSeconds ?? 120) * 1000;
    if (!opts.keyRing.has(opts.writeKeyId)) throw new Error('write key id is not in the key ring');
  }

  private decrypt(row: StoredCredential): TokenSet {
    if (!row.encrypted) throw new BrokerError('NOT_CONNECTED', row.status);
    try {
      return parseTokenSet(decryptCredential(row.encrypted, identityOf(row, row.credentialVersion), this.opts.keyRing));
    } catch {
      // Decryption failed (wrong key, tampered or transplanted ciphertext)
      // or the plaintext is not a token set. Either way the stored bytes
      // will never become readable again; callers turn this into the
      // durable DECRYPT_FAILED health mark, not a transient error.
      throw new CredentialUnreadableError();
    }
  }

  /**
   * Read the stored token set for a token use. An unreadable credential
   * is a durable health fact: mark the connection requires_authorization
   * with DECRYPT_FAILED (the C1-G6 pattern) so every surface that reads
   * the row — the integrations picker, the runtime's connection
   * directory, connectionStatus — stops presenting it as 'connected',
   * then refuse as REQUIRES_AUTHORIZATION (recovery is reconnecting,
   * exactly as for a vendor-rejected refresh). The mark is guarded like
   * markDegradedAfterPersistFailure's: only a still-'connected' row at
   * exactly the version that failed to read is marked, so a credential
   * stored meanwhile is never degraded by this stale failure. The mark
   * is best-effort (C1-G3 posture): if it cannot be written, the refusal
   * still stands and the state re-derives at the next use.
   */
  private async decryptForUse(organizationId: string, connectionId: string, row: StoredCredential): Promise<TokenSet> {
    try {
      return this.decrypt(row);
    } catch (err) {
      if (err instanceof CredentialUnreadableError) {
        await this.markCredentialUnreadable(organizationId, connectionId, row.credentialVersion).catch(() => undefined);
        throw new BrokerError('REQUIRES_AUTHORIZATION', 'requires_authorization');
      }
      throw err;
    }
  }

  private async markCredentialUnreadable(organizationId: string, connectionId: string, fromVersion: number): Promise<void> {
    await this.opts.store.withConnectionLock(organizationId, connectionId, async (tx) => {
      const row = await tx.load(organizationId, connectionId);
      if (!row || row.status !== 'connected' || row.credentialVersion !== fromVersion) return;
      await this.markStatus(tx, row, 'requires_authorization', LAST_ERROR_DECRYPT_FAILED);
    });
  }

  private fresh(ts: TokenSet): boolean {
    return Date.parse(ts.expires_at) - this.skewMs > this.now();
  }

  async connectionStatus(organizationId: string, connectionId: string): Promise<{ status: ConnectionStatus; expiresAt: string | null; credentialVersion: number }> {
    const row = await this.opts.store.load(organizationId, connectionId);
    if (!row) throw new BrokerError('NOT_FOUND');
    return { status: row.status, expiresAt: row.expiresAt, credentialVersion: row.credentialVersion };
  }

  /** Persist the result of an OAuth code exchange for an existing (pending) connection row. */
  async storeOAuthResult(organizationId: string, connectionId: string, tokenSet: TokenSet): Promise<{ credentialVersion: number }> {
    if (!tokenSet.access_token || !tokenSet.expires_at || Number.isNaN(Date.parse(tokenSet.expires_at))) {
      throw new BrokerError('BAD_REQUEST');
    }
    return this.opts.store.withConnectionLock(organizationId, connectionId, async (tx) => {
      const row = await tx.load(organizationId, connectionId);
      // A revoked connection is terminal (Postgres hides it entirely); reconnecting uses a new id.
      if (!row || (row.status === 'disconnected' && row.encrypted === null)) throw new BrokerError('NOT_FOUND');
      if (row.kind === STATIC_BEARER_KIND) throw new BrokerError('BAD_REQUEST');
      const version = row.credentialVersion + 1;
      const encrypted = encryptCredential(JSON.stringify(tokenSet), identityOf(row, version), this.opts.writeKeyId, this.opts.keyRing);
      const ok = await tx
        .compareAndSwap(organizationId, connectionId, row.credentialVersion, { credentialVersion: version, encrypted, expiresAt: tokenSet.expires_at, status: 'connected', lastErrorCode: null })
        .catch(() => false);
      if (!ok) throw new BrokerError('PERSIST_FAILED');
      return { credentialVersion: version };
    });
  }

  async getAccessToken(organizationId: string, connectionId: string): Promise<AccessTokenGrant> {
    const row = await this.opts.store.load(organizationId, connectionId);
    if (!row) throw new BrokerError('NOT_FOUND');
    if (row.kind === STATIC_BEARER_KIND) throw new BrokerError('BAD_REQUEST');
    if (row.status !== 'connected') throw new BrokerError('NOT_CONNECTED', row.status);
    const current = await this.decryptForUse(organizationId, connectionId, row);
    if (this.fresh(current)) {
      return { accessToken: current.access_token, expiresAt: current.expires_at, credentialVersion: row.credentialVersion };
    }

    // Set when the vendor refresh succeeded but persisting its result
    // failed; the catch below then retries the degradation mark in a
    // fresh transaction (see markDegradedAfterPersistFailure).
    let persistFailedFromVersion: number | null = null;
    try {
      return await this.opts.store.withConnectionLock(organizationId, connectionId, async (tx) => {
      const locked = await tx.load(organizationId, connectionId);
      if (!locked) throw new BrokerError('NOT_FOUND');
      if (locked.status !== 'connected') throw new BrokerError('NOT_CONNECTED', locked.status);
      let latest: TokenSet;
      try {
        latest = this.decrypt(locked);
      } catch (err) {
        if (err instanceof CredentialUnreadableError) {
          // Same health correction as the unlocked read, written inside
          // this transaction so the mark and the refusal are atomic.
          await this.markStatus(tx, locked, 'requires_authorization', LAST_ERROR_DECRYPT_FAILED);
          throw new BrokerError('REQUIRES_AUTHORIZATION', 'requires_authorization');
        }
        throw err;
      }
      if (this.fresh(latest)) {
        // Someone refreshed while we waited for the lock.
        return { accessToken: latest.access_token, expiresAt: latest.expires_at, credentialVersion: locked.credentialVersion };
      }
      if (!latest.refresh_token) {
        await this.markStatus(tx, locked, 'expired', LAST_ERROR_REFRESH_TOKEN_MISSING);
        throw new BrokerError('REQUIRES_AUTHORIZATION', 'expired');
      }

      let refreshed: RefreshResult;
      try {
        refreshed = await this.opts.refresher(locked.provider, latest.refresh_token);
      } catch (err) {
        if (err instanceof RefreshRejectedError && err.permanent) {
          await this.markStatus(tx, locked, 'requires_authorization', LAST_ERROR_REFRESH_REJECTED);
          throw new BrokerError('REQUIRES_AUTHORIZATION', 'requires_authorization');
        }
        throw new BrokerError('REFRESH_FAILED');
      }

      const next: TokenSet = {
        access_token: refreshed.accessToken,
        refresh_token: refreshed.refreshToken ?? latest.refresh_token,
        expires_at: new Date(this.now() + Math.max(60, refreshed.expiresInSeconds) * 1000).toISOString(),
      };
      const version = locked.credentialVersion + 1;
      const encrypted = encryptCredential(JSON.stringify(next), identityOf(locked, version), this.opts.writeKeyId, this.opts.keyRing);
      let ok = false;
      try {
        ok = await tx.compareAndSwap(organizationId, connectionId, locked.credentialVersion, { credentialVersion: version, encrypted, expiresAt: next.expires_at, status: 'connected', lastErrorCode: null });
      } catch {
        ok = false;
      }
      if (!ok) {
        // C1-G2: the vendor refresh succeeded — and may have rotated the
        // refresh token — but the new token set could not be persisted, so
        // the stored refresh token may already be dead at the vendor. Mark
        // the connection degraded NOW, while this process is alive to do
        // it, instead of leaving it 'connected' over a possibly-dead
        // credential until the next use forces the failing refresh.
        // Recovery is the same as a vendor rejection: explicit
        // reauthorization. markStatus is best-effort (C1-G3); if its CAS
        // also fails, the next token use re-derives the state — and if the
        // whole transaction is dead (the C1-G1 sub-case below), the catch
        // outside retries the mark in a fresh transaction.
        persistFailedFromVersion = locked.credentialVersion;
        await this.markStatus(tx, locked, 'requires_authorization', LAST_ERROR_PERSIST_FAILED);
        throw new BrokerError('PERSIST_FAILED');
      }
      return { accessToken: next.access_token, expiresAt: next.expires_at, credentialVersion: version };
      });
    } catch (err) {
      if (err instanceof BrokerError && err.code === 'PERSIST_FAILED' && persistFailedFromVersion !== null) {
        await this.markDegradedAfterPersistFailure(organizationId, connectionId, persistFailedFromVersion).catch(() => undefined);
      }
      throw err;
    }
  }

  /**
   * C1-G1 backstop for the persist-failure branch. The in-transaction
   * markStatus cannot persist when the lock transaction itself is dead —
   * the concrete case is the idle-in-transaction timeout aborting the
   * transaction while the vendor refresh call was in flight: every later
   * statement in that transaction fails, the rollback discards the mark,
   * and without this retry the row would stay 'connected' over a
   * possibly-rotated-away refresh token until the next token use (the
   * lazy entry C1-G1 records). Retrying the mark in a FRESH transaction
   * after the lock unwinds makes the degraded state accurate immediately
   * after the failure, in every sub-case the broker process survives.
   *
   * Guarded, so the retry can never degrade the wrong credential: it
   * marks only if the row is still 'connected' at exactly the version
   * whose refresh failed to persist. If the version moved, a newer
   * credential was stored meanwhile (e.g. the user re-authorized) and
   * this stale failure must not touch it; if the row was revoked, there
   * is nothing to mark. Best-effort (C1-G3 posture): a failure here is
   * swallowed and the state corrects at next use, as before.
   *
   * The one sub-case NO marking can cover is process death between the
   * vendor rotation and COMMIT — the crash window paul accepted for
   * staging (readiness doc §1.3, C1-G1): no code survives to mark
   * anything, and the state is derived at the next token use instead.
   */
  private async markDegradedAfterPersistFailure(organizationId: string, connectionId: string, fromVersion: number): Promise<void> {
    await this.opts.store.withConnectionLock(organizationId, connectionId, async (tx) => {
      const row = await tx.load(organizationId, connectionId);
      if (!row || row.status !== 'connected' || row.credentialVersion !== fromVersion) return;
      await this.markStatus(tx, row, 'requires_authorization', LAST_ERROR_PERSIST_FAILED);
    });
  }

  /**
   * Store (or rotate) the static secret of an MCP connection. The secret is
   * encrypted with AAD = (org, connection, provider, kind, version), so it is
   * bound to exactly this connection. The result carries no secret.
   */
  async storeStaticSecret(organizationId: string, connectionId: string, secret: string): Promise<{ credentialVersion: number }> {
    if (typeof secret !== 'string' || !STATIC_SECRET_RE.test(secret)) throw new BrokerError('BAD_REQUEST');
    return this.opts.store.withConnectionLock(organizationId, connectionId, async (tx) => {
      const row = await tx.load(organizationId, connectionId);
      if (!row || (row.status === 'disconnected' && row.encrypted === null)) throw new BrokerError('NOT_FOUND');
      if (row.kind !== STATIC_BEARER_KIND) throw new BrokerError('BAD_REQUEST');
      const version = row.credentialVersion + 1;
      const encrypted = encryptCredential(JSON.stringify({ v: 1, secret }), identityOf(row, version), this.opts.writeKeyId, this.opts.keyRing);
      const ok = await tx
        .compareAndSwap(organizationId, connectionId, row.credentialVersion, { credentialVersion: version, encrypted, expiresAt: null, status: 'connected', lastErrorCode: null })
        .catch(() => false);
      if (!ok) throw new BrokerError('PERSIST_FAILED');
      return { credentialVersion: version };
    });
  }

  /**
   * The static secret of a connected MCP connection. Never refreshes. A
   * decrypt/shape failure is the same health defect as on the OAuth path:
   * the row is marked requires_authorization with DECRYPT_FAILED (so it
   * stops presenting as 'connected') and the refusal carries that status,
   * so the error surface and the stored state agree.
   */
  async getStaticSecret(organizationId: string, connectionId: string): Promise<StaticSecretGrant> {
    const row = await this.opts.store.load(organizationId, connectionId);
    if (!row) throw new BrokerError('NOT_FOUND');
    if (row.kind !== STATIC_BEARER_KIND) throw new BrokerError('BAD_REQUEST');
    if (row.status !== 'connected' || !row.encrypted) throw new BrokerError('NOT_CONNECTED', row.status);
    let secret: unknown;
    try {
      secret = (JSON.parse(decryptCredential(row.encrypted, identityOf(row, row.credentialVersion), this.opts.keyRing)) as { secret?: unknown }).secret;
    } catch {
      secret = undefined;
    }
    if (typeof secret !== 'string' || !STATIC_SECRET_RE.test(secret)) {
      await this.markCredentialUnreadable(organizationId, connectionId, row.credentialVersion).catch(() => undefined);
      throw new BrokerError('NOT_CONNECTED', 'requires_authorization');
    }
    return { secret, credentialVersion: row.credentialVersion };
  }

  /**
   * Revoke a connection: destroy the stored credential locally (terminal)
   * and, for OAuth providers, invalidate the grant at the vendor through
   * the injected revoker.
   *
   * Ordering is deliberate, and differs from the refresh path in one
   * respect: the upstream call does NOT run inside the connection lock.
   * The token set is captured first (the upstream call needs it), the
   * upstream revocation is attempted second — with bounded in-call
   * retries — and the local destruction runs last and UNCONDITIONALLY:
   * it never depends on the upstream outcome, and no upstream result can
   * resurrect the connection. Holding a database transaction open across
   * repeated vendor calls would let a hung vendor abort the local
   * destruction via the store's idle-in-transaction timeout — exactly
   * the dependency this ordering breaks. The destruction re-loads under
   * the lock and CASes at the version it finds there, so the credential
   * destroyed is the current one even if a refresh rotated it in the gap
   * (the upstream call then used the pre-rotation token; a vendor that
   * already rotated it away answers 'already_revoked', which is the
   * goal state).
   *
   * The upstream outcome is durable, not just returned: failure leaves
   * UPSTREAM_REVOKE_FAILED as the row's last_error_code, and a credential
   * that could not even be read leaves UPSTREAM_REVOKE_SKIPPED; the
   * server also records the code in the audit log. In both cases the
   * vendor grant may still be live and operations can follow up (the
   * user can be asked to revoke at the vendor). A durable retry of the
   * upstream call after this method returns is impossible by design:
   * the token it would need is destroyed here, and retaining a copy for
   * retry would defeat the revocation.
   */
  async revoke(organizationId: string, connectionId: string): Promise<RevokeResult> {
    // Phase 1: capture what the upstream call needs.
    const row = await this.opts.store.load(organizationId, connectionId);
    if (!row) throw new BrokerError('NOT_FOUND');

    let upstream: RevokeUpstreamOutcome = 'not_attempted';
    let unreadable = false;
    if (row.encrypted && row.kind !== STATIC_BEARER_KIND && this.opts.revoker) {
      let tokenSet: TokenSet | null = null;
      try {
        tokenSet = this.decrypt(row);
      } catch (err) {
        if (err instanceof CredentialUnreadableError) {
          // Nothing readable to revoke with; the local destruction below
          // still proceeds, and the skip is recorded on the row.
          unreadable = true;
        } else {
          throw err;
        }
      }
      if (tokenSet) {
        upstream = await this.attemptUpstreamRevocation(row.provider, tokenSet);
      }
    }

    const recordedErrorCode =
      upstream === 'failed'
        ? LAST_ERROR_UPSTREAM_REVOKE_FAILED
        : unreadable
          ? LAST_ERROR_UPSTREAM_REVOKE_SKIPPED
          : null;

    // Phase 2: destroy locally, whatever happened upstream.
    await this.opts.store.withConnectionLock(organizationId, connectionId, async (tx) => {
      const current = await tx.load(organizationId, connectionId);
      if (!current) throw new BrokerError('NOT_FOUND');
      // Ciphertext is dropped; the row (and its history) remains for audit.
      const ok = await tx.compareAndSwap(organizationId, connectionId, current.credentialVersion, {
        credentialVersion: current.credentialVersion + 1,
        encrypted: null,
        expiresAt: null,
        status: 'disconnected',
        // A clean disconnect records no error; an upstream failure or
        // skip does (see the method comment) — the audit log keeps the
        // rest of the history either way.
        lastErrorCode: recordedErrorCode,
      });
      if (!ok) throw new BrokerError('PERSIST_FAILED');
    });
    return { upstreamRevocation: upstream, recordedErrorCode };
  }

  /** Bounded in-call attempts; any throw is retried, any resolution is final. */
  private async attemptUpstreamRevocation(provider: string, tokenSet: TokenSet): Promise<RevokeUpstreamOutcome> {
    const revoker = this.opts.revoker;
    if (!revoker) return 'not_attempted';
    const attempts = Math.max(1, Math.floor(this.opts.upstreamRevokeAttempts ?? 3));
    for (let i = 0; i < attempts; i += 1) {
      try {
        return await revoker(provider, { refreshToken: tokenSet.refresh_token, accessToken: tokenSet.access_token });
      } catch {
        // Retry; the outcome after the final attempt is 'failed'.
      }
    }
    return 'failed';
  }

  private async markStatus(
    tx: Parameters<Parameters<CredentialStore['withConnectionLock']>[2]>[0],
    row: StoredCredential,
    status: ConnectionStatus,
    lastErrorCode?: string | null,
  ): Promise<void> {
    // Status changes keep the ciphertext (the user may re-authorize and we replace it then).
    await tx
      .compareAndSwap(row.organizationId, row.connectionId, row.credentialVersion, {
        credentialVersion: row.credentialVersion,
        encrypted: row.encrypted,
        expiresAt: row.expiresAt,
        status,
        lastErrorCode,
      })
      .catch(() => false);
  }
}
