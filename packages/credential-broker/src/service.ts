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

export type TokenRefresher = (provider: string, refreshToken: string) => Promise<RefreshResult>;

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

export interface BrokerServiceOptions {
  readonly store: CredentialStore;
  readonly keyRing: KeyRing;
  readonly writeKeyId: string;
  readonly refresher: TokenRefresher;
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
    return parseTokenSet(decryptCredential(row.encrypted, identityOf(row, row.credentialVersion), this.opts.keyRing));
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
    const current = this.decrypt(row);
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
      const latest = this.decrypt(locked);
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

  /** The static secret of a connected MCP connection. Never refreshes; any decrypt/shape failure is NOT_CONNECTED. */
  async getStaticSecret(organizationId: string, connectionId: string): Promise<StaticSecretGrant> {
    const row = await this.opts.store.load(organizationId, connectionId);
    if (!row) throw new BrokerError('NOT_FOUND');
    if (row.kind !== STATIC_BEARER_KIND) throw new BrokerError('BAD_REQUEST');
    if (row.status !== 'connected' || !row.encrypted) throw new BrokerError('NOT_CONNECTED', row.status);
    let secret: unknown;
    try {
      secret = (JSON.parse(decryptCredential(row.encrypted, identityOf(row, row.credentialVersion), this.opts.keyRing)) as { secret?: unknown }).secret;
    } catch {
      throw new BrokerError('NOT_CONNECTED', 'error');
    }
    if (typeof secret !== 'string' || !STATIC_SECRET_RE.test(secret)) throw new BrokerError('NOT_CONNECTED', 'error');
    return { secret, credentialVersion: row.credentialVersion };
  }

  async revoke(organizationId: string, connectionId: string): Promise<void> {
    await this.opts.store.withConnectionLock(organizationId, connectionId, async (tx) => {
      const row = await tx.load(organizationId, connectionId);
      if (!row) throw new BrokerError('NOT_FOUND');
      // Ciphertext is dropped; the row (and its history) remains for audit.
      const ok = await tx.compareAndSwap(organizationId, connectionId, row.credentialVersion, {
        credentialVersion: row.credentialVersion + 1,
        encrypted: null,
        expiresAt: null,
        status: 'disconnected',
        // A disconnected connection is not degraded; the audit log keeps the history.
        lastErrorCode: null,
      });
      if (!ok) throw new BrokerError('PERSIST_FAILED');
    });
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
