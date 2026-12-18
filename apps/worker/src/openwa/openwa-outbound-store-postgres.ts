/**
 * @file openwa-outbound-store-postgres.ts
 * @description PostgreSQL implementation of the OpenWA outbound
 * delivery store port — the durable outbox behind
 * OpenWaOutboundDeliveryStore, replacing the interim in-memory store
 * without changing the port (migration 20261129000050).
 *
 * FENCING LIVES IN THE DATABASE. Every transition is ONE call to an
 * openwa_outbox_* RPC, and each RPC is ONE conditional UPDATE whose
 * WHERE clause carries the expected state AND the claim token. A
 * stale worker holding an old claim token — after its claim was
 * released as stale and the delivery re-claimed under a new token —
 * matches zero rows on every subsequent transition: it cannot begin
 * submission, confirm, fail or settle a delivery it no longer owns.
 * Prepare is serialized per reply key by a transaction-scoped
 * advisory lock inside the RPC, with UNIQUE (reply_key, attempt_no)
 * as the backstop, so concurrent prepares cannot both create an
 * attempt.
 *
 * The store talks to PostgreSQL through a minimal query executor
 * (a pg Pool or PoolClient satisfies it), the same direct-database
 * pattern the worker's broker uses. It never calls a gateway and
 * never sends anything: the sink boundary is unchanged, and the
 * factory still wires only DisabledOpenWaReplySink.
 *
 * DISPATCH OWNERSHIP (correction v2). acquireDispatchOwnership
 * takes a session-level advisory lock on a dedicated connection:
 * the serialized dispatch boundary for one reply key, held across
 * the dispatcher's whole execution window. No schema change was
 * needed — advisory locks are session state, not data — so this
 * required no migration.
 */

import { createHash } from 'node:crypto';
import { computeOpenWaDeliveryId } from './openwa-outbound-lifecycle.js';
import type {
  OpenWaDeliveryState,
  OpenWaDispatchOwnership,
  OpenWaOutboundDeliveryRecord,
  OpenWaOutboundDeliveryStore,
} from './openwa-types.js';

/** Minimal pg-compatible query surface (pg.Pool / pg.PoolClient). */
export interface OpenWaPgExecutor {
  query(
    text: string,
    params?: unknown[]
  ): Promise<{ rows: Record<string, unknown>[] }>;
}

/** A pool-shaped executor additionally hands out dedicated sessions. */
interface OpenWaPgPoolLike extends OpenWaPgExecutor {
  connect(): Promise<OpenWaPgSession>;
}

/** One database session (a PoolClient satisfies this). */
interface OpenWaPgSession extends OpenWaPgExecutor {
  release?: () => void;
  on?: (event: string, listener: (error: Error) => void) => void;
  removeListener?: (event: string, listener: (error: Error) => void) => void;
}

/**
 * Dispatch-ownership advisory-lock keys. The lock is the two-int
 * form of pg_advisory_lock: key1 is a fixed namespace constant
 * ('OWDI'), key2 a per-reply-key hash. This key space is distinct
 * from prepare's transaction-scoped lock (a single bigint,
 * hashtextextended(reply_key, 0), taken inside the RPC): the two
 * never alias in practice, and prepare's lock is held only for the
 * duration of its own transaction in any case.
 */
const DISPATCH_LOCK_NAMESPACE = 0x4f574449; // 'OWDI'

function dispatchLockKeys(replyKey: string): { key1: number; key2: number } {
  const digest = createHash('sha256')
    .update(Buffer.from(`openwa-dispatch-v1:${replyKey}`, 'utf-8'))
    .digest();
  return { key1: DISPATCH_LOCK_NAMESPACE, key2: digest.readInt32BE(0) };
}

interface DeliveryRow {
  delivery_id: string;
  reply_key: string;
  attempt_no: number;
  previous_delivery_id: string | null;
  organization_id: string;
  whatsapp_connection_id: string;
  conversation_id: string;
  recipient: string;
  body: string;
  state: OpenWaDeliveryState;
  provider_message_id: string | null;
  claim_token: string | null;
  prepared_at: Date | string;
  claimed_at: Date | string | null;
  submitted_at: Date | string | null;
  resolved_at: Date | string | null;
  error_category: string | null;
  resolution: OpenWaOutboundDeliveryRecord['resolution'];
  updated_at: Date | string;
}

const DELIVERY_COLUMNS = `
  delivery_id, reply_key, attempt_no, previous_delivery_id,
  organization_id, whatsapp_connection_id, conversation_id, recipient,
  body, state, provider_message_id, claim_token, prepared_at,
  claimed_at, submitted_at, resolved_at, error_category, resolution,
  updated_at`;

function toMs(value: Date | string | null): number | null {
  if (value === null) return null;
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

function toRecord(row: DeliveryRow): OpenWaOutboundDeliveryRecord {
  return {
    deliveryId: row.delivery_id,
    replyKey: row.reply_key,
    attemptNo: row.attempt_no,
    previousDeliveryId: row.previous_delivery_id,
    organizationId: row.organization_id,
    connectionId: row.whatsapp_connection_id,
    conversationId: row.conversation_id,
    to: row.recipient,
    body: row.body,
    state: row.state,
    providerMessageId: row.provider_message_id,
    claimToken: row.claim_token,
    preparedAtMs: toMs(row.prepared_at) ?? 0,
    claimedAtMs: toMs(row.claimed_at),
    submittedAtMs: toMs(row.submitted_at),
    resolvedAtMs: toMs(row.resolved_at),
    errorCategory: row.error_category,
    resolution: row.resolution,
    updatedAtMs: toMs(row.updated_at) ?? 0,
  };
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export class PostgresOpenWaOutboundDeliveryStore implements OpenWaOutboundDeliveryStore {
  constructor(private db: OpenWaPgExecutor) {}

  private async callBoolean(text: string, params: unknown[]): Promise<boolean> {
    const { rows } = await this.db.query(text, params);
    const value = rows[0] ? Object.values(rows[0])[0] : false;
    return value === true;
  }

  async prepare(input: {
    organizationId: string;
    connectionId: string;
    conversationId: string;
    to: string;
    body: string;
    replyKey: string;
    nowMs: number;
  }): Promise<{ record: OpenWaOutboundDeliveryRecord; created: boolean }> {
    // The deterministic id of the would-be next attempt. The RPC
    // ignores it when an existing attempt is returned, and concurrent
    // prepares compute the SAME candidate id for the same attempt —
    // the advisory lock inside the RPC decides who creates it.
    const { rows: latestRows } = await this.db.query(
      `SELECT attempt_no FROM public.whatsapp_outbound_deliveries
        WHERE reply_key = $1 ORDER BY attempt_no DESC LIMIT 1`,
      [input.replyKey]
    );
    const nextAttemptNo = latestRows[0]
      ? Number(latestRows[0].attempt_no) + 1
      : 1;
    const candidateDeliveryId = computeOpenWaDeliveryId(input.replyKey, nextAttemptNo);
    const { rows } = await this.db.query(
      `SELECT ${DELIVERY_COLUMNS}, created
         FROM public.openwa_outbox_prepare($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        input.organizationId,
        input.connectionId,
        input.conversationId,
        input.to,
        input.body,
        input.replyKey,
        candidateDeliveryId,
        iso(input.nowMs),
      ]
    );
    const row = rows[0] as unknown as DeliveryRow & { created: boolean };
    return { record: toRecord(row), created: row.created === true };
  }

  async claim(deliveryId: string, claimToken: string, nowMs: number): Promise<boolean> {
    return this.callBoolean('SELECT public.openwa_outbox_claim($1, $2, $3) AS ok', [
      deliveryId,
      claimToken,
      iso(nowMs),
    ]);
  }

  async beginSubmission(
    deliveryId: string,
    claimToken: string,
    nowMs: number
  ): Promise<boolean> {
    return this.callBoolean(
      'SELECT public.openwa_outbox_begin_submission($1, $2, $3) AS ok',
      [deliveryId, claimToken, iso(nowMs)]
    );
  }

  async confirm(
    deliveryId: string,
    claimToken: string,
    providerMessageId: string | null,
    nowMs: number
  ): Promise<boolean> {
    return this.callBoolean('SELECT public.openwa_outbox_confirm($1, $2, $3, $4) AS ok', [
      deliveryId,
      claimToken,
      providerMessageId,
      iso(nowMs),
    ]);
  }

  async failBeforeSubmission(
    deliveryId: string,
    claimToken: string,
    errorCategory: string,
    nowMs: number
  ): Promise<boolean> {
    return this.callBoolean(
      'SELECT public.openwa_outbox_fail_before_submission($1, $2, $3, $4) AS ok',
      [deliveryId, claimToken, errorCategory, iso(nowMs)]
    );
  }

  async markUncertain(
    deliveryId: string,
    claimToken: string,
    errorCategory: string,
    nowMs: number
  ): Promise<boolean> {
    return this.callBoolean(
      'SELECT public.openwa_outbox_mark_uncertain($1, $2, $3, $4) AS ok',
      [deliveryId, claimToken, errorCategory, iso(nowMs)]
    );
  }

  async releaseClaim(
    deliveryId: string,
    claimToken: string,
    nowMs: number
  ): Promise<boolean> {
    return this.callBoolean(
      'SELECT public.openwa_outbox_release_claim($1, $2, $3) AS ok',
      [deliveryId, claimToken, iso(nowMs)]
    );
  }

  async releaseStaleClaim(
    deliveryId: string,
    claimedAtOrBeforeMs: number,
    nowMs: number
  ): Promise<boolean> {
    return this.callBoolean(
      'SELECT public.openwa_outbox_release_stale_claim($1, $2, $3) AS ok',
      [deliveryId, iso(claimedAtOrBeforeMs), iso(nowMs)]
    );
  }

  async settleStaleSubmission(
    deliveryId: string,
    submittedAtOrBeforeMs: number,
    errorCategory: string,
    nowMs: number
  ): Promise<boolean> {
    return this.callBoolean(
      'SELECT public.openwa_outbox_settle_stale_submission($1, $2, $3, $4) AS ok',
      [deliveryId, iso(submittedAtOrBeforeMs), errorCategory, iso(nowMs)]
    );
  }

  async resolveUncertain(
    deliveryId: string,
    resolution:
      | { outcome: 'confirmed'; providerMessageId: string | null }
      | { outcome: 'not_submitted' },
    nowMs: number
  ): Promise<boolean> {
    return this.callBoolean(
      'SELECT public.openwa_outbox_resolve_uncertain($1, $2, $3, $4) AS ok',
      [
        deliveryId,
        resolution.outcome,
        resolution.outcome === 'confirmed' ? resolution.providerMessageId : null,
        iso(nowMs),
      ]
    );
  }

  async getById(deliveryId: string): Promise<OpenWaOutboundDeliveryRecord | null> {
    const { rows } = await this.db.query(
      `SELECT ${DELIVERY_COLUMNS} FROM public.whatsapp_outbound_deliveries
        WHERE delivery_id = $1`,
      [deliveryId]
    );
    return rows[0] ? toRecord(rows[0] as unknown as DeliveryRow) : null;
  }

  async getLatestByReplyKey(
    replyKey: string
  ): Promise<OpenWaOutboundDeliveryRecord | null> {
    const { rows } = await this.db.query(
      `SELECT ${DELIVERY_COLUMNS} FROM public.whatsapp_outbound_deliveries
        WHERE reply_key = $1 ORDER BY attempt_no DESC LIMIT 1`,
      [replyKey]
    );
    return rows[0] ? toRecord(rows[0] as unknown as DeliveryRow) : null;
  }

  async listAttemptsByReplyKey(
    replyKey: string
  ): Promise<OpenWaOutboundDeliveryRecord[]> {
    const { rows } = await this.db.query(
      `SELECT ${DELIVERY_COLUMNS} FROM public.whatsapp_outbound_deliveries
        WHERE reply_key = $1 ORDER BY attempt_no ASC`,
      [replyKey]
    );
    return rows.map((r) => toRecord(r as unknown as DeliveryRow));
  }

  async listByStates(
    organizationId: string,
    states: readonly OpenWaDeliveryState[]
  ): Promise<OpenWaOutboundDeliveryRecord[]> {
    const { rows } = await this.db.query(
      `SELECT ${DELIVERY_COLUMNS} FROM public.whatsapp_outbound_deliveries
        WHERE organization_id = $1 AND state = ANY($2::text[])
        ORDER BY prepared_at ASC`,
      [organizationId, [...states]]
    );
    return rows.map((r) => toRecord(r as unknown as DeliveryRow));
  }

  /**
   * Dispatch ownership as a SESSION-level advisory lock.
   *
   * When the executor is a pool, a dedicated client is checked out
   * for the ownership's lifetime: the lock lives on that session,
   * so it is held for exactly as long as the owning process holds
   * the session — including while the process is suspended — and
   * the server drops it the moment the session ends (process
   * death, connection loss), which is the observable proof that
   * the previous owner can no longer execute. When the executor is
   * a single session (PoolClient), the lock is taken on that
   * session itself and release() unlocks without releasing the
   * caller's client.
   *
   * verify() asks pg_locks, on the ownership session itself,
   * whether THIS backend still holds the lock: if the session was
   * destroyed and transparently replaced, or the lock was lost,
   * the answer is no — and a dead session makes the query fail,
   * which verify() also reports as not-owned (never throws).
   */
  async acquireDispatchOwnership(
    replyKey: string
  ): Promise<OpenWaDispatchOwnership | null> {
    const { key1, key2 } = dispatchLockKeys(replyKey);
    const executor = this.db as OpenWaPgExecutor & {
      connect?: () => Promise<OpenWaPgSession>;
    };
    let session: OpenWaPgSession;
    let dedicated = false;
    // Pool detection must be exact: a pg Pool and a pg Client BOTH
    // expose connect(), and calling connect() on an already
    // connected Client throws — but only a Pool exposes the pool
    // counters (totalCount &c). A bare Client / PoolClient executor
    // is single-session by construction: the caller's own session
    // is the ownership session (the caller must not run concurrent
    // work on it, exactly as the single-session contract already
    // requires for transactional use).
    const maybePool = executor as OpenWaPgPoolLike & { totalCount?: unknown };
    if (
      typeof maybePool.connect === 'function' &&
      typeof maybePool.totalCount === 'number'
    ) {
      session = await maybePool.connect();
      dedicated = true;
    } else {
      session = this.db as OpenWaPgSession;
    }
    let acquired = false;
    try {
      const { rows } = await session.query(
        'SELECT pg_try_advisory_lock($1, $2) AS ok',
        [key1, key2]
      );
      acquired = rows[0]?.ok === true;
    } catch (err) {
      if (dedicated) session.release?.();
      throw err;
    }
    if (!acquired) {
      if (dedicated) session.release?.();
      return null;
    }
    // A dedicated ownership session can die while checked out
    // (backend termination, failover, network drop). pg surfaces
    // that as an 'error' event on the client itself; with no
    // listener Node raises it as an uncaught exception and would
    // crash a dispatcher for an event the ownership lifecycle is
    // explicitly designed to survive (verify() reports the loss,
    // release() tolerates it). While the store owns the session it
    // therefore carries a swallowing listener, removed before the
    // session returns to the pool.
    const swallowSessionError = (): void => undefined;
    if (dedicated) session.on?.('error', swallowSessionError);
    let released = false;
    return {
      replyKey,
      verify: async () => {
        if (released) return false;
        try {
          const { rows } = await session.query(
            `SELECT 1 AS held FROM pg_catalog.pg_locks
              WHERE pid = pg_catalog.pg_backend_pid()
                AND locktype = 'advisory'
                AND classid::bigint = $1
                AND objid::bigint = $2
                AND granted`,
            // pg_locks stores the two lock keys as unsigned 32-bit.
            [key1 >>> 0, key2 >>> 0]
          );
          return rows.length > 0;
        } catch {
          return false;
        }
      },
      release: async () => {
        if (released) return;
        released = true;
        try {
          await session.query('SELECT pg_advisory_unlock($1, $2)', [key1, key2]);
        } catch {
          // The session is gone; its lock is gone with it. Nothing
          // further to release.
        } finally {
          if (dedicated) {
            session.removeListener?.('error', swallowSessionError);
            session.release?.();
          }
        }
      },
    };
  }
}
