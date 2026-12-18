/**
 * @file openwa-outbound-lifecycle.ts
 * @description The durable outbound delivery lifecycle for OpenWA
 * automated replies — the G1 draft-execution discipline adapted to
 * delivery, replacing the previous "record the reply key before the
 * sink call" suppression scheme.
 *
 * THE FLAW THIS FIXES. The old scheme recorded the deterministic
 * reply key in the conversation ledger BEFORE calling the sink, so a
 * queue redelivery after a sink failure was suppressed instead of
 * doubled. But a crash between recording the key and the sink call
 * (or a sink failure indistinguishable from one) suppressed the
 * reply PERMANENTLY: the key said "sent" about a message that may
 * never have left, and no state anywhere recorded the difference.
 *
 * THE LIFECYCLE. Every automated reply now gets a durable outbox
 * record at prepare time, one record per ATTEMPT, with explicit
 * states (see OpenWaDeliveryState in openwa-types.ts):
 *
 *   1. PREPARE — the outbox record is created (state 'prepared')
 *      before any delivery step. Preparing again is idempotent: an
 *      in-flight, confirmed or uncertain attempt is returned, never
 *      duplicated; a failed_before_submission attempt yields a NEW
 *      attempt linked to the same logical reply.
 *   2. CLAIM — prepared → claimed, exactly once. Only the claimant
 *      (claim token) may move the record further.
 *   3. BEGIN SUBMISSION — claimed → submitted, the durable
 *      submission-initiated write, immediately BEFORE the provider
 *      call. This write is what makes crash recovery decidable: a
 *      record recovered in 'claimed' provably never began
 *      submission; a record recovered in 'submitted' may have
 *      reached the provider.
 *   4. DISPATCH-BOUNDARY REVALIDATION — the record is re-read and
 *      must still be 'submitted' under the same claim token
 *      immediately before the sink is invoked. A worker suspended
 *      between steps 3 and 5 while its attempt was settled,
 *      resolved as not submitted and superseded by a sent successor
 *      therefore never calls the sink on a stale in-memory
 *      authorization (see the deliverer's comment and
 *      OPENWA-DISPATCH-FENCING.md for the residual window that no
 *      client-side check can close without provider idempotency).
 *   5. PROVIDER CALL — the reply sink, exactly once per attempt.
 *   6. OUTCOME, recorded durably:
 *      - sink success → 'confirmed', with the provider message id
 *        reconciled onto the record where the provider supplies one;
 *      - sink failure classified CONCLUSIVELY before submission →
 *        'failed_before_submission' (the logical reply may be
 *        re-prepared as a new attempt);
 *      - any other failure → 'submission_uncertain'. An ambiguous
 *        submission is NEVER automatically repeated, at any delay,
 *        on any redelivery — the same rule G1 applies to drafts.
 *
 * DISPATCH OWNERSHIP (correction v2, OPENWA-DISPATCH-FENCING-V2.md).
 * The v1 revalidation at step 4 narrowed the time-of-check /
 * time-of-use race but could not close it: a worker suspended
 * AFTER its final successful read and BEFORE step 5 could still
 * send after another process superseded its attempt. The whole
 * lifecycle now runs inside a serialized dispatch boundary per
 * logical reply (OpenWaDispatchOwnership in openwa-types.ts):
 * ownership is acquired before step 2 and held until the outcome
 * at step 6 is recorded. While a dispatcher holds ownership, no
 * other process can settle-for-replacement, resolve or dispatch
 * for the same reply — so a submitted attempt cannot be superseded
 * for another send while its dispatcher may still execute, and
 * lease expiry alone never authorizes another submission.
 * Immediately before step 5 the dispatcher ALSO verifies its
 * ownership is still its own: ownership is bound to a resource
 * whose destruction is observable (a database session in the
 * PostgreSQL store), so a dispatcher whose session died while it
 * was suspended fails verification and never calls the sink.
 * A replacement attempt requires BOTH affirmative provider
 * evidence that the earlier submission did not occur (a
 * 'not_submitted' resolution, which itself is recorded only under
 * ownership) AND the ownership proof that the previous dispatcher
 * can no longer execute. The residual risk that remains without
 * provider-native idempotency is stated in the v2 record, §4.
 *
 * RECOVERY. A stale 'claimed' record (submission never initiated) is
 * released back to 'prepared' and remains sendable. A stale
 * 'submitted' record (submission initiated, no outcome recorded)
 * settles to 'submission_uncertain'. An uncertain delivery is NOT a
 * permanently suppressed reply: it carries a visible recovery state
 * (OpenWaDeliveryStatusView) and an explicit resolution path —
 * resolve with provider evidence to 'confirmed', or resolve as
 * not-submitted, which permits a fresh attempt. Resolution is an
 * operator/reconciliation act; nothing in this module performs it
 * automatically.
 *
 * THE STORE. OpenWaOutboundDeliveryStore is the durable contract:
 * every transition is a compare-and-swap on (state, claimToken).
 * The in-memory implementation in this file is correct for tests
 * and a single-process dev runtime only; it resets on restart and
 * is not shared across processes. The production store is
 * PostgresOpenWaOutboundDeliveryStore
 * (openwa-outbound-store-postgres.ts) on migration
 * 20261129000050, where every transition is one conditional UPDATE
 * fenced on (state, claim_token) in the database itself.
 *
 * OUTBOUND STAYS HARD-DISABLED. The deliverer calls the injected
 * OpenWaReplySink port and nothing else; the factory still wires
 * only DisabledOpenWaReplySink, whose refusal is classified as a
 * conclusive before-submission failure (nothing was submitted),
 * so automated replies terminate in a recorded
 * failed_before_submission state instead of an exception loop.
 */

import { createHash, randomUUID } from 'node:crypto';
import type {
  OpenWaDeliveryState,
  OpenWaDeliveryStatusView,
  OpenWaDispatchOwnership,
  OpenWaOutboundDeliveryRecord,
  OpenWaOutboundDeliveryStore,
  OpenWaReplySink,
} from './openwa-types.js';

/**
 * A sink-side submission failure with an explicit phase. Sinks throw
 * this when they KNOW which side of the submission boundary the
 * failure happened on: 'before_submission' means the provider
 * conclusively never accepted anything (validation rejection,
 * connection refused before any write, outbound disabled);
 * 'ambiguous' means the call may have been accepted. Any error that
 * is not an OpenWaSubmissionError is treated as ambiguous — the safe
 * direction is always "may have been submitted".
 */
export class OpenWaSubmissionError extends Error {
  constructor(
    readonly phase: 'before_submission' | 'ambiguous',
    readonly category: string,
    message: string
  ) {
    super(message);
    this.name = 'OpenWaSubmissionError';
  }
}

export function classifyOpenWaSubmissionFailure(err: unknown): {
  phase: 'before_submission' | 'ambiguous';
  category: string;
} {
  if (err instanceof OpenWaSubmissionError) {
    return { phase: err.phase, category: err.category };
  }
  return { phase: 'ambiguous', category: 'ambiguous_submission_failure' };
}

/** Deterministic delivery id for one attempt of one logical reply. */
export function computeOpenWaDeliveryId(replyKey: string, attemptNo: number): string {
  const canonical = JSON.stringify(['openwa-delivery-v1', replyKey, attemptNo]);
  return createHash('sha256').update(Buffer.from(canonical, 'utf-8')).digest('hex');
}

// ---------------------------------------------------------------------------
// Interim in-memory store (port shape is the durable contract)
// ---------------------------------------------------------------------------

/**
 * Process-local implementation of the outbox contract. Every method
 * performs the port's state/token checks synchronously, so within
 * one process the compare-and-swap semantics are exact. NOT a
 * production store: records reset on restart and are not shared
 * across processes — the database implementation specified in
 * OPENWA-AI-RUNTIME.md replaces it without changing the port.
 */
export class InMemoryOpenWaOutboundDeliveryStore implements OpenWaOutboundDeliveryStore {
  private records = new Map<string, OpenWaOutboundDeliveryRecord>();
  private attemptsByReplyKey = new Map<string, string[]>();
  /** Live dispatch owners, by reply key (see acquireDispatchOwnership). */
  private dispatchOwners = new Map<string, object>();

  private copy(record: OpenWaOutboundDeliveryRecord): OpenWaOutboundDeliveryRecord {
    return { ...record };
  }

  private latest(replyKey: string): OpenWaOutboundDeliveryRecord | null {
    const ids = this.attemptsByReplyKey.get(replyKey);
    if (!ids || ids.length === 0) return null;
    return this.records.get(ids[ids.length - 1] as string) ?? null;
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
    const latest = this.latest(input.replyKey);
    if (latest && latest.state !== 'failed_before_submission') {
      return { record: this.copy(latest), created: false };
    }
    const attemptNo = latest ? latest.attemptNo + 1 : 1;
    const record: OpenWaOutboundDeliveryRecord = {
      deliveryId: computeOpenWaDeliveryId(input.replyKey, attemptNo),
      replyKey: input.replyKey,
      attemptNo,
      previousDeliveryId: latest ? latest.deliveryId : null,
      organizationId: input.organizationId,
      connectionId: input.connectionId,
      conversationId: input.conversationId,
      to: input.to,
      body: input.body,
      state: 'prepared',
      providerMessageId: null,
      claimToken: null,
      preparedAtMs: input.nowMs,
      claimedAtMs: null,
      submittedAtMs: null,
      resolvedAtMs: null,
      errorCategory: null,
      resolution: null,
      updatedAtMs: input.nowMs,
    };
    this.records.set(record.deliveryId, record);
    const ids = this.attemptsByReplyKey.get(input.replyKey) ?? [];
    ids.push(record.deliveryId);
    this.attemptsByReplyKey.set(input.replyKey, ids);
    return { record: this.copy(record), created: true };
  }

  async claim(deliveryId: string, claimToken: string, nowMs: number): Promise<boolean> {
    const record = this.records.get(deliveryId);
    if (!record || record.state !== 'prepared') return false;
    record.state = 'claimed';
    record.claimToken = claimToken;
    record.claimedAtMs = nowMs;
    record.updatedAtMs = nowMs;
    return true;
  }

  async beginSubmission(
    deliveryId: string,
    claimToken: string,
    nowMs: number
  ): Promise<boolean> {
    const record = this.records.get(deliveryId);
    if (!record || record.state !== 'claimed' || record.claimToken !== claimToken) {
      return false;
    }
    record.state = 'submitted';
    record.submittedAtMs = nowMs;
    record.updatedAtMs = nowMs;
    return true;
  }

  async confirm(
    deliveryId: string,
    claimToken: string,
    providerMessageId: string | null,
    nowMs: number
  ): Promise<boolean> {
    const record = this.records.get(deliveryId);
    if (!record || record.state !== 'submitted' || record.claimToken !== claimToken) {
      return false;
    }
    record.state = 'confirmed';
    record.providerMessageId = providerMessageId;
    record.claimToken = null;
    record.resolvedAtMs = nowMs;
    record.updatedAtMs = nowMs;
    return true;
  }

  async failBeforeSubmission(
    deliveryId: string,
    claimToken: string,
    errorCategory: string,
    nowMs: number
  ): Promise<boolean> {
    const record = this.records.get(deliveryId);
    if (!record || record.state !== 'submitted' || record.claimToken !== claimToken) {
      return false;
    }
    record.state = 'failed_before_submission';
    record.errorCategory = errorCategory;
    record.claimToken = null;
    record.resolvedAtMs = nowMs;
    record.updatedAtMs = nowMs;
    return true;
  }

  async markUncertain(
    deliveryId: string,
    claimToken: string,
    errorCategory: string,
    nowMs: number
  ): Promise<boolean> {
    const record = this.records.get(deliveryId);
    if (!record || record.state !== 'submitted' || record.claimToken !== claimToken) {
      return false;
    }
    record.state = 'submission_uncertain';
    record.errorCategory = errorCategory;
    record.claimToken = null;
    record.updatedAtMs = nowMs;
    return true;
  }

  async releaseClaim(
    deliveryId: string,
    claimToken: string,
    nowMs: number
  ): Promise<boolean> {
    const record = this.records.get(deliveryId);
    if (!record || record.state !== 'claimed' || record.claimToken !== claimToken) {
      return false;
    }
    record.state = 'prepared';
    record.claimToken = null;
    record.claimedAtMs = null;
    record.updatedAtMs = nowMs;
    return true;
  }

  async releaseStaleClaim(
    deliveryId: string,
    claimedAtOrBeforeMs: number,
    nowMs: number
  ): Promise<boolean> {
    const record = this.records.get(deliveryId);
    if (
      !record ||
      record.state !== 'claimed' ||
      record.claimedAtMs === null ||
      record.claimedAtMs > claimedAtOrBeforeMs
    ) {
      return false;
    }
    record.state = 'prepared';
    record.claimToken = null;
    record.claimedAtMs = null;
    record.updatedAtMs = nowMs;
    return true;
  }

  async settleStaleSubmission(
    deliveryId: string,
    submittedAtOrBeforeMs: number,
    errorCategory: string,
    nowMs: number
  ): Promise<boolean> {
    const record = this.records.get(deliveryId);
    if (
      !record ||
      record.state !== 'submitted' ||
      record.submittedAtMs === null ||
      record.submittedAtMs > submittedAtOrBeforeMs
    ) {
      return false;
    }
    record.state = 'submission_uncertain';
    record.errorCategory = errorCategory;
    record.claimToken = null;
    record.updatedAtMs = nowMs;
    return true;
  }

  async resolveUncertain(
    deliveryId: string,
    resolution:
      | { outcome: 'confirmed'; providerMessageId: string | null }
      | { outcome: 'not_submitted' },
    nowMs: number
  ): Promise<boolean> {
    const record = this.records.get(deliveryId);
    if (!record || record.state !== 'submission_uncertain') return false;
    if (resolution.outcome === 'confirmed') {
      record.state = 'confirmed';
      record.providerMessageId = resolution.providerMessageId;
      record.resolution = 'confirmed_with_provider_evidence';
    } else {
      record.state = 'failed_before_submission';
      record.resolution = 'not_submitted';
    }
    record.resolvedAtMs = nowMs;
    record.updatedAtMs = nowMs;
    return true;
  }

  async getById(deliveryId: string): Promise<OpenWaOutboundDeliveryRecord | null> {
    const record = this.records.get(deliveryId);
    return record ? this.copy(record) : null;
  }

  async getLatestByReplyKey(
    replyKey: string
  ): Promise<OpenWaOutboundDeliveryRecord | null> {
    const record = this.latest(replyKey);
    return record ? this.copy(record) : null;
  }

  async listAttemptsByReplyKey(
    replyKey: string
  ): Promise<OpenWaOutboundDeliveryRecord[]> {
    const ids = this.attemptsByReplyKey.get(replyKey) ?? [];
    return ids
      .map((id) => this.records.get(id))
      .filter((r): r is OpenWaOutboundDeliveryRecord => r !== undefined)
      .map((r) => this.copy(r));
  }

  async listByStates(
    organizationId: string,
    states: readonly OpenWaDeliveryState[]
  ): Promise<OpenWaOutboundDeliveryRecord[]> {
    return [...this.records.values()]
      .filter((r) => r.organizationId === organizationId && states.includes(r.state))
      .map((r) => this.copy(r));
  }

  /**
   * Process-local dispatch ownership: a token in a map, held until
   * released. Mirrors the PostgreSQL store's session semantics
   * within this store's own limits — ownership is never stolen and
   * never expires here; a "crashed" dispatcher in tests is modelled
   * by its durable writes (the state a real crash leaves once its
   * session, and with it its ownership, is gone), not by a second
   * live deliver() left pending.
   */
  async acquireDispatchOwnership(replyKey: string): Promise<OpenWaDispatchOwnership | null> {
    if (this.dispatchOwners.has(replyKey)) return null;
    const token: object = {};
    this.dispatchOwners.set(replyKey, token);
    const owners = this.dispatchOwners;
    return {
      replyKey,
      async verify() {
        return owners.get(replyKey) === token;
      },
      async release() {
        if (owners.get(replyKey) === token) owners.delete(replyKey);
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Deliverer
// ---------------------------------------------------------------------------

/**
 * Affirmative provider-side evidence that a submission did NOT
 * occur — the first of the two proofs a replacement attempt
 * requires (the second is dispatch-ownership acquisition, which
 * proves the previous dispatcher can no longer execute; see
 * OpenWaDispatchOwnership). A 'not_submitted' resolution must cite
 * one of these sources: an affirmative check against the provider
 * (a message lookup, the gateway session history, a provider
 * delivery report) that found no such message. The ABSENCE of a
 * provider response — a timed-out send call, a lost connection —
 * is never such evidence and never justifies this resolution; it
 * leaves the attempt submission_uncertain.
 */
export interface OpenWaNotSubmittedEvidence {
  source: 'provider_message_lookup' | 'gateway_session_history' | 'provider_delivery_report';
  /** Locator of the evidence (lookup id, report id, history reference). */
  reference: string;
}

/** The deliverer-level resolution contract (see resolveUncertain). */
export type OpenWaResolutionInput =
  | { outcome: 'confirmed'; providerMessageId: string | null }
  | { outcome: 'not_submitted'; evidence: OpenWaNotSubmittedEvidence };

export type OpenWaDeliveryAttemptOutcome =
  | { kind: 'confirmed'; record: OpenWaOutboundDeliveryRecord }
  | { kind: 'already_confirmed'; record: OpenWaOutboundDeliveryRecord }
  | { kind: 'in_progress'; record: OpenWaOutboundDeliveryRecord }
  | { kind: 'failed_before_submission'; record: OpenWaOutboundDeliveryRecord }
  | { kind: 'submission_uncertain'; record: OpenWaOutboundDeliveryRecord };

export interface OpenWaOutboundDelivererDeps {
  store: OpenWaOutboundDeliveryStore;
  sink: OpenWaReplySink;
  now?: () => number;
  newClaimToken?: () => string;
  /** A claim older than this is treated as abandoned (its holder
   *  crashed before initiating submission) and may be released. */
  claimLeaseMs?: number;
  /** A submission older than this with no recorded outcome is
   *  treated as unconfirmable and settles to submission_uncertain. */
  submissionLeaseMs?: number;
}

const DEFAULT_CLAIM_LEASE_MS = 60_000;
const DEFAULT_SUBMISSION_LEASE_MS = 60_000;
export const OPENWA_UNRECORDED_SUBMISSION_CATEGORY = 'submission_outcome_unrecorded';

export class OpenWaOutboundDeliverer {
  private readonly now: () => number;
  private readonly newClaimToken: () => string;
  private readonly claimLeaseMs: number;
  private readonly submissionLeaseMs: number;

  constructor(private deps: OpenWaOutboundDelivererDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.newClaimToken = deps.newClaimToken ?? (() => randomUUID());
    this.claimLeaseMs = deps.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS;
    this.submissionLeaseMs = deps.submissionLeaseMs ?? DEFAULT_SUBMISSION_LEASE_MS;
  }

  /**
   * Settles a record whose previous holder may have crashed, using
   * only what the state proves: a stale 'claimed' record never began
   * submission and is released to 'prepared'; a stale 'submitted'
   * record may have reached the provider and becomes
   * submission_uncertain. Fresh records are returned unchanged.
   *
   * Callers hold dispatch ownership for the record's reply key
   * (deliver() and recoverStale() both acquire it first), so a
   * settlement can never land underneath a live dispatcher: if the
   * record looks stale AND its dispatcher is still executing, that
   * dispatcher holds ownership and this method is never reached
   * for its record. Settlement itself never authorizes a send —
   * it preserves submission uncertainty exactly as it found it.
   */
  private async settleIfStale(
    record: OpenWaOutboundDeliveryRecord
  ): Promise<OpenWaOutboundDeliveryRecord> {
    const nowMs = this.now();
    if (
      record.state === 'claimed' &&
      record.claimedAtMs !== null &&
      nowMs - record.claimedAtMs >= this.claimLeaseMs
    ) {
      await this.deps.store.releaseStaleClaim(record.deliveryId, record.claimedAtMs, nowMs);
      return (await this.deps.store.getById(record.deliveryId)) ?? record;
    }
    if (
      record.state === 'submitted' &&
      record.submittedAtMs !== null &&
      nowMs - record.submittedAtMs >= this.submissionLeaseMs
    ) {
      await this.deps.store.settleStaleSubmission(
        record.deliveryId,
        record.submittedAtMs,
        OPENWA_UNRECORDED_SUBMISSION_CATEGORY,
        nowMs
      );
      return (await this.deps.store.getById(record.deliveryId)) ?? record;
    }
    return record;
  }

  private outcomeFor(
    record: OpenWaOutboundDeliveryRecord
  ): OpenWaDeliveryAttemptOutcome {
    switch (record.state) {
      case 'confirmed':
        return { kind: 'already_confirmed', record };
      case 'submission_uncertain':
        return { kind: 'submission_uncertain', record };
      default:
        return { kind: 'in_progress', record };
    }
  }

  /**
   * Delivers one logical reply through the lifecycle, or reports the
   * existing attempt's state without touching the provider. Safe to
   * call on every redelivery: the provider is called at most once
   * per attempt, and an attempt is only created for a logical reply
   * whose previous attempt conclusively failed before submission
   * (or was explicitly resolved as not submitted).
   *
   * DISPATCH OWNERSHIP (correction v2). The whole delivery runs
   * inside the serialized dispatch boundary for this reply key:
   * ownership is acquired before any claim, settlement or
   * submission step and held across the provider call until the
   * outcome is recorded. A drive that finds a live owner reports
   * the current state and changes nothing — in particular it does
   * NOT settle, resolve or supersede the owner's attempt, however
   * stale the leases look: lease expiry is a clock reading, not
   * proof that a dispatcher cannot still execute, and it never by
   * itself authorizes another submission.
   *
   * Store errors propagate (infrastructure failure — the queue layer
   * owns redelivery, and the outbox state makes that redelivery
   * safe). Sink errors never propagate: they are classified and
   * recorded as the attempt's outcome.
   */
  async deliver(input: {
    organizationId: string;
    connectionId: string;
    conversationId: string;
    to: string;
    body: string;
    replyKey: string;
  }): Promise<OpenWaDeliveryAttemptOutcome> {
    const { record: prepared } = await this.deps.store.prepare({
      ...input,
      nowMs: this.now(),
    });
    const ownership = await this.deps.store.acquireDispatchOwnership(input.replyKey);
    if (!ownership) {
      // A live dispatcher owns this delivery's dispatch boundary.
      // Report the persisted state; mutate nothing, send nothing.
      const latest =
        (await this.deps.store.getLatestByReplyKey(input.replyKey)) ?? prepared;
      return this.outcomeFor(latest);
    }
    try {
      return await this.deliverUnderOwnership(input, prepared, ownership);
    } finally {
      await ownership.release();
    }
  }

  /** The delivery flow proper; the caller holds dispatch ownership. */
  private async deliverUnderOwnership(
    input: {
      organizationId: string;
      connectionId: string;
      conversationId: string;
      to: string;
      body: string;
      replyKey: string;
    },
    prepared: OpenWaOutboundDeliveryRecord,
    ownership: OpenWaDispatchOwnership
  ): Promise<OpenWaDeliveryAttemptOutcome> {
    const record = await this.settleIfStale(prepared);
    if (record.state !== 'prepared') {
      return this.outcomeFor(record);
    }

    const claimToken = this.newClaimToken();
    const claimed = await this.deps.store.claim(record.deliveryId, claimToken, this.now());
    if (!claimed) {
      const current = await this.deps.store.getById(record.deliveryId);
      return this.outcomeFor(current ? await this.settleIfStale(current) : record);
    }
    const begun = await this.deps.store.beginSubmission(
      record.deliveryId,
      claimToken,
      this.now()
    );
    if (!begun) {
      const current = await this.deps.store.getById(record.deliveryId);
      return this.outcomeFor(current ?? record);
    }

    // DISPATCH-BOUNDARY REVALIDATION (fencing at the actual send).
    // beginSubmission is the durable submission authorization, but
    // it is acquired in a separate step from the sink call: a worker
    // can be suspended (SIGSTOP, scheduling, a long pause) between
    // the two while recovery settles its attempt to
    // submission_uncertain and an operator resolves it as not
    // submitted, which frees a successor attempt that another
    // worker may already have sent. Without a fresh check, the
    // resumed worker would call the sink on the strength of its
    // retained in-memory authorization and deliver the same logical
    // reply twice — proven by the SIGSTOP dispatch-boundary test in
    // openwa-outbound-dispatch-fencing.test.ts, which failed
    // against the pre-fix deliverer with two sink invocations.
    // So: re-read the record immediately before dispatch and
    // require that THIS attempt is still 'submitted' under THIS
    // claim token. If the authorization is gone, the sink is NOT
    // called and the record's own current state is the outcome. A
    // store error here propagates (fail closed): no send is ever
    // made without a fresh authorization check.
    const authorization = await this.deps.store.getById(record.deliveryId);
    if (
      !authorization ||
      authorization.state !== 'submitted' ||
      authorization.claimToken !== claimToken
    ) {
      const current = authorization ?? record;
      if (current.state === 'failed_before_submission') {
        return { kind: 'failed_before_submission', record: current };
      }
      return this.outcomeFor(current);
    }

    // OWNERSHIP REVALIDATION (correction v2). The persisted-state
    // check above cannot see the one interleaving that matters
    // most: this dispatcher suspended AFTER its final verification
    // and BEFORE the sink invocation, for long enough that another
    // process settles, resolves and supersedes its attempt. Under
    // dispatch ownership that interleaving is closed structurally —
    // no competitor can settle-for-replacement, resolve or dispatch
    // while this dispatcher holds ownership — and this verify() is
    // the other half of the proof: if the dispatcher's ownership
    // was destroyed underneath it (its database session died while
    // it was suspended), verify() fails and the sink is NOT called,
    // whatever the record still says. The attempt's own persisted
    // state is the outcome; recovery will settle it to
    // submission_uncertain, from which only evidence-backed
    // resolution moves it. The residual window that remains after
    // this check is stated in OPENWA-DISPATCH-FENCING-V2.md §4.
    if (!(await ownership.verify())) {
      const current = (await this.deps.store.getById(record.deliveryId)) ?? authorization;
      return this.outcomeFor(current);
    }

    let providerMessageId: string | null;
    try {
      const delivered = await this.deps.sink.deliverAutomatedReply({
        organizationId: input.organizationId,
        connectionId: input.connectionId,
        conversationId: input.conversationId,
        to: input.to,
        body: input.body,
        replyKey: input.replyKey,
      });
      providerMessageId = delivered.providerMessageId;
    } catch (err) {
      const failure = classifyOpenWaSubmissionFailure(err);
      if (failure.phase === 'before_submission') {
        await this.deps.store.failBeforeSubmission(
          record.deliveryId,
          claimToken,
          failure.category,
          this.now()
        );
        const current = await this.deps.store.getById(record.deliveryId);
        return { kind: 'failed_before_submission', record: current ?? record };
      }
      await this.deps.store.markUncertain(
        record.deliveryId,
        claimToken,
        failure.category,
        this.now()
      );
      const current = await this.deps.store.getById(record.deliveryId);
      return { kind: 'submission_uncertain', record: current ?? record };
    }

    const confirmed = await this.deps.store.confirm(
      record.deliveryId,
      claimToken,
      providerMessageId,
      this.now()
    );
    const current = (await this.deps.store.getById(record.deliveryId)) ?? record;
    if (confirmed || current.state === 'confirmed') {
      return { kind: 'confirmed', record: current };
    }
    // The provider call succeeded but the confirmation could not be
    // recorded as confirmed (a recovery sweep settled the attempt
    // first). The honest visible state is the record's own — never a
    // claim of confirmation we could not persist.
    return this.outcomeFor(current);
  }

  /**
   * The recovery sweep: releases stale claims (sendable again) and
   * settles stale submissions to submission_uncertain (visible,
   * resolvable, never resent). Called by the composition root at
   * startup / on a schedule; safe to run at any time.
   *
   * Each candidate is settled under its reply key's dispatch
   * ownership. A candidate whose boundary is held by a live
   * dispatcher is skipped untouched — its dispatcher may still
   * execute, and neither its claim nor its submission may be
   * settled out from under it on lease expiry alone. Only when
   * ownership is acquirable (the previous dispatcher's session is
   * gone, or it never held ownership) does the sweep settle, and
   * settlement preserves uncertainty: a submitted attempt becomes
   * submission_uncertain, never a silent release.
   */
  async recoverStale(input: { organizationId: string }): Promise<{
    releasedClaims: OpenWaOutboundDeliveryRecord[];
    settledUncertain: OpenWaOutboundDeliveryRecord[];
  }> {
    const candidates = await this.deps.store.listByStates(input.organizationId, [
      'claimed',
      'submitted',
    ]);
    const releasedClaims: OpenWaOutboundDeliveryRecord[] = [];
    const settledUncertain: OpenWaOutboundDeliveryRecord[] = [];
    for (const candidate of candidates) {
      const ownership = await this.deps.store.acquireDispatchOwnership(candidate.replyKey);
      if (!ownership) continue; // a live dispatcher owns it; leave it alone
      try {
        const fresh = (await this.deps.store.getById(candidate.deliveryId)) ?? candidate;
        const settled = await this.settleIfStale(fresh);
        if (settled.deliveryId !== candidate.deliveryId) continue;
        if (fresh.state === 'claimed' && settled.state === 'prepared') {
          releasedClaims.push(settled);
        }
        if (fresh.state === 'submitted' && settled.state === 'submission_uncertain') {
          settledUncertain.push(settled);
        }
      } finally {
        await ownership.release();
      }
    }
    return { releasedClaims, settledUncertain };
  }

  /** The visible delivery state for one logical reply (UI read model). */
  async getStatus(replyKey: string): Promise<OpenWaDeliveryStatusView | null> {
    const attempts = await this.deps.store.listAttemptsByReplyKey(replyKey);
    const latest = attempts[attempts.length - 1];
    if (!latest) return null;
    return toOpenWaDeliveryStatusView(latest, attempts.length);
  }

  /** All logical replies in this organization whose latest attempt
   *  needs recovery (submission_uncertain, or a submitted attempt
   *  with no recorded outcome). */
  async listNeedingRecovery(
    organizationId: string
  ): Promise<OpenWaDeliveryStatusView[]> {
    const records = await this.deps.store.listByStates(organizationId, [
      'submission_uncertain',
      'submitted',
    ]);
    const views: OpenWaDeliveryStatusView[] = [];
    const seen = new Set<string>();
    for (const record of records) {
      if (seen.has(record.replyKey)) continue;
      seen.add(record.replyKey);
      const view = await this.getStatus(record.replyKey);
      if (view && view.needsRecovery) views.push(view);
    }
    return views;
  }

  /**
   * The explicit resolution of an uncertain delivery — the recovery
   * path that replaces the old scheme's permanent suppression. An
   * operator/reconciliation act backed by provider evidence; never
   * invoked automatically by this module.
   *
   * Correction v2 gates BOTH outcomes on dispatch ownership: the
   * resolution is recorded only while the resolver holds the reply
   * key's dispatch boundary, which proves no dispatcher is inside
   * its execution window for this delivery. If a live dispatcher
   * holds ownership, resolution is refused (false) — retry when
   * its window closes. A 'confirmed' resolution only reconciles
   * the attempt with provider evidence; it never initiates a send.
   * A 'not_submitted' resolution additionally requires affirmative
   * non-submission evidence (OpenWaNotSubmittedEvidence): it is
   * the act that frees a replacement attempt, and a replacement
   * requires BOTH that evidence AND the ownership proof this
   * method acquires. Calling it without evidence is a contract
   * violation and throws — the absence of a provider response is
   * never evidence of non-submission.
   */
  async resolveUncertain(
    deliveryId: string,
    resolution: OpenWaResolutionInput
  ): Promise<boolean> {
    if (resolution.outcome === 'not_submitted') {
      const evidence = resolution.evidence;
      if (
        !evidence ||
        typeof evidence.reference !== 'string' ||
        evidence.reference.trim() === ''
      ) {
        throw new Error(
          'resolveUncertain: a not_submitted resolution requires affirmative ' +
            'provider evidence of non-submission (OpenWaNotSubmittedEvidence); ' +
            'the absence of a provider response is not evidence'
        );
      }
    }
    const record = await this.deps.store.getById(deliveryId);
    if (!record) return false;
    const ownership = await this.deps.store.acquireDispatchOwnership(record.replyKey);
    if (!ownership) return false; // a live dispatcher owns this delivery
    try {
      return await this.deps.store.resolveUncertain(
        deliveryId,
        resolution.outcome === 'confirmed'
          ? { outcome: 'confirmed', providerMessageId: resolution.providerMessageId }
          : { outcome: 'not_submitted' },
        this.now()
      );
    } finally {
      await ownership.release();
    }
  }
}

export function toOpenWaDeliveryStatusView(
  latest: OpenWaOutboundDeliveryRecord,
  attempts: number
): OpenWaDeliveryStatusView {
  const base = {
    replyKey: latest.replyKey,
    deliveryId: latest.deliveryId,
    attemptNo: latest.attemptNo,
    attempts,
    state: latest.state,
    providerMessageId: latest.providerMessageId,
    errorCategory: latest.errorCategory,
    resolution: latest.resolution,
    updatedAtMs: latest.updatedAtMs,
  };
  switch (latest.state) {
    case 'submission_uncertain':
      return {
        ...base,
        needsRecovery: true,
        recoveryActions: ['confirm_with_provider_evidence', 'mark_not_submitted'],
      };
    case 'submitted':
      return { ...base, needsRecovery: true, recoveryActions: [] };
    case 'failed_before_submission':
      return { ...base, needsRecovery: false, recoveryActions: ['reprepare'] };
    default:
      return { ...base, needsRecovery: false, recoveryActions: [] };
  }
}
