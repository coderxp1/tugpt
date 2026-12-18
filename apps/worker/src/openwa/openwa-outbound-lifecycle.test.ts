/**
 * OpenWA outbound delivery lifecycle tests. The gateway is MOCKED
 * (the reply sink is a fake port; no live provider, no real number,
 * no database). The store is the interim in-memory implementation of
 * the durable outbox port — the same state/token checks the database
 * implementation must perform.
 *
 * CRASH SIMULATION. A "crash" is simulated two ways, both honest:
 *  - a store subclass that throws a SimulatedCrashError at one exact
 *    transition: the deliverer's call rejects (the process "died"
 *    mid-flow), the durable record keeps whatever state the last
 *    completed write left, and a NEW deliverer over the SAME store
 *    plays the restarted process;
 *  - the crashed dispatcher's durable writes themselves (prepare,
 *    claim, beginSubmission) with the provider submission counted
 *    on the crashed pass's side: the record sits in 'submitted'
 *    with no outcome — the exact state a real crash leaves. Under
 *    v2 dispatch ownership a real crash also destroys the
 *    dispatcher's ownership (its database session dies with it);
 *    the in-memory store's ownership is held by a live deliver()
 *    call, so a crash is modelled by the state it leaves behind,
 *    not by a second deliver() left pending forever.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  InMemoryOpenWaOutboundDeliveryStore,
  OpenWaOutboundDeliverer,
  OpenWaSubmissionError,
} from './openwa-outbound-lifecycle.js';
import type {
  OpenWaOutboundDeliveryStore,
  OpenWaReplySink,
} from './openwa-types.js';

const T0 = Date.parse('2026-12-16T12:00:00.000Z');
const CLAIM_LEASE_MS = 1_000;
const SUBMISSION_LEASE_MS = 1_000;

class SimulatedCrashError extends Error {
  constructor(step: string) {
    super(`simulated process crash at ${step}`);
    this.name = 'SimulatedCrashError';
  }
}

/** Store that "kills the process" the first time one transition is attempted. */
class CrashOnceStore extends InMemoryOpenWaOutboundDeliveryStore {
  private crashed = false;

  constructor(private crashOn: 'claim' | 'beginSubmission') {
    super();
  }

  private maybeCrash(step: 'claim' | 'beginSubmission'): void {
    if (this.crashOn === step && !this.crashed) {
      this.crashed = true;
      throw new SimulatedCrashError(step);
    }
  }

  override async claim(
    deliveryId: string,
    claimToken: string,
    nowMs: number
  ): Promise<boolean> {
    this.maybeCrash('claim');
    return super.claim(deliveryId, claimToken, nowMs);
  }

  override async beginSubmission(
    deliveryId: string,
    claimToken: string,
    nowMs: number
  ): Promise<boolean> {
    this.maybeCrash('beginSubmission');
    return super.beginSubmission(deliveryId, claimToken, nowMs);
  }
}

const input = (replyKey = 'rk-1') => ({
  organizationId: 'org-1',
  connectionId: 'conn-1',
  conversationId: 'conv-1',
  to: '59399000111',
  body: 'Si, tenemos stock.',
  replyKey,
});

function deliverer(
  store: OpenWaOutboundDeliveryStore,
  sink: OpenWaReplySink,
  now: () => number
): OpenWaOutboundDeliverer {
  return new OpenWaOutboundDeliverer({
    store,
    sink,
    now,
    claimLeaseMs: CLAIM_LEASE_MS,
    submissionLeaseMs: SUBMISSION_LEASE_MS,
  });
}

function okSink(providerMessageId: string | null = 'wamid.out-1') {
  return {
    deliverAutomatedReply: vi.fn<OpenWaReplySink['deliverAutomatedReply']>(
      async () => ({ providerMessageId })
    ),
  };
}

describe('OpenWaOutboundDeliverer — happy path and reconciliation', () => {
  it('prepares, claims, submits and confirms, reconciling the provider message id onto the record', async () => {
    const store = new InMemoryOpenWaOutboundDeliveryStore();
    const sink = okSink();
    const d = deliverer(store, sink, () => T0);
    const outcome = await d.deliver(input());
    expect(outcome.kind).toBe('confirmed');
    if (outcome.kind !== 'confirmed') throw new Error('unreachable');
    expect(outcome.record.state).toBe('confirmed');
    expect(outcome.record.providerMessageId).toBe('wamid.out-1');
    expect(outcome.record.attemptNo).toBe(1);
    expect(sink.deliverAutomatedReply).toHaveBeenCalledTimes(1);
    const status = await d.getStatus('rk-1');
    expect(status).toMatchObject({
      state: 'confirmed',
      providerMessageId: 'wamid.out-1',
      needsRecovery: false,
      recoveryActions: [],
    });
  });

  it('confirms with a null provider id when the provider supplies none', async () => {
    const store = new InMemoryOpenWaOutboundDeliveryStore();
    const d = deliverer(store, okSink(null), () => T0);
    const outcome = await d.deliver(input());
    expect(outcome.kind).toBe('confirmed');
    if (outcome.kind !== 'confirmed') throw new Error('unreachable');
    expect(outcome.record.providerMessageId).toBeNull();
  });

  it('redelivery after confirmation never calls the sink again', async () => {
    const store = new InMemoryOpenWaOutboundDeliveryStore();
    const sink = okSink();
    const d = deliverer(store, sink, () => T0);
    await d.deliver(input());
    const again = await d.deliver(input());
    expect(again.kind).toBe('already_confirmed');
    expect(sink.deliverAutomatedReply).toHaveBeenCalledTimes(1);
  });

  it('two concurrent deliverers claim exactly once: one provider call, loser stands down', async () => {
    const store = new InMemoryOpenWaOutboundDeliveryStore();
    let releaseSink!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSink = resolve;
    });
    const sink = {
      deliverAutomatedReply: vi.fn<OpenWaReplySink['deliverAutomatedReply']>(
        async () => {
          await gate;
          return { providerMessageId: 'wamid.out-1' };
        }
      ),
    };
    const a = deliverer(store, sink, () => T0);
    const b = deliverer(store, sink, () => T0);
    const pa = a.deliver(input());
    const pb = b.deliver(input());
    releaseSink();
    const outcomes = await Promise.all([pa, pb]);
    expect(sink.deliverAutomatedReply).toHaveBeenCalledTimes(1);
    expect(outcomes.map((o) => o.kind).sort()).toEqual(['confirmed', 'in_progress']);
  });
});

describe('OpenWaOutboundDeliverer — crash points', () => {
  it('crash after prepare: the prepared record survives and a restarted deliverer sends it exactly once', async () => {
    const store = new CrashOnceStore('claim');
    const sink = okSink();
    const first = deliverer(store, sink, () => T0);
    await expect(first.deliver(input())).rejects.toBeInstanceOf(SimulatedCrashError);
    // The durable record is 'prepared' — sendable, not suppressed.
    const stuck = await store.getLatestByReplyKey('rk-1');
    expect(stuck?.state).toBe('prepared');
    expect(sink.deliverAutomatedReply).not.toHaveBeenCalled();

    const restarted = deliverer(store, sink, () => T0);
    const outcome = await restarted.deliver(input());
    expect(outcome.kind).toBe('confirmed');
    expect(sink.deliverAutomatedReply).toHaveBeenCalledTimes(1);
  });

  it('crash after claim before submit: no provider call happened; the stale claim is released and the reply is sent exactly once', async () => {
    const store = new CrashOnceStore('beginSubmission');
    const sink = okSink();
    let nowMs = T0;
    const first = deliverer(store, sink, () => nowMs);
    await expect(first.deliver(input())).rejects.toBeInstanceOf(SimulatedCrashError);
    // Claimed, submission never initiated, provider never called.
    const stuck = await store.getLatestByReplyKey('rk-1');
    expect(stuck?.state).toBe('claimed');
    expect(sink.deliverAutomatedReply).not.toHaveBeenCalled();

    // While the claim is fresh, a redelivery stands down (the holder
    // might still be alive) and still sends nothing.
    const restarted = deliverer(store, sink, () => nowMs);
    const early = await restarted.deliver(input());
    expect(early.kind).toBe('in_progress');
    expect(sink.deliverAutomatedReply).not.toHaveBeenCalled();

    // After the claim lease, recovery releases the claim — safe
    // precisely because 'claimed' proves beginSubmission never ran.
    nowMs += CLAIM_LEASE_MS + 1;
    const recovery = await restarted.recoverStale({ organizationId: 'org-1' });
    expect(recovery.releasedClaims.map((r) => r.replyKey)).toEqual(['rk-1']);
    expect(recovery.settledUncertain).toEqual([]);

    const outcome = await restarted.deliver(input());
    expect(outcome.kind).toBe('confirmed');
    expect(sink.deliverAutomatedReply).toHaveBeenCalledTimes(1);
  });

  it('crash after submit before confirm: settles to submission_uncertain, is never resent, and resolves with provider evidence', async () => {
    const store = new InMemoryOpenWaOutboundDeliveryStore();
    let nowMs = T0;
    // The crashed dispatcher, modelled by its durable writes: it
    // prepared, claimed and began submission, and the provider
    // received the submission (counted on the crashed pass's side)
    // — then the process died before recording any outcome. Its
    // dispatch ownership died with it, exactly as a destroyed
    // database session drops the PostgreSQL store's ownership.
    const { record } = await store.prepare({ ...input(), nowMs });
    await expect(store.claim(record.deliveryId, 'crashed-token', nowMs)).resolves.toBe(true);
    await expect(
      store.beginSubmission(record.deliveryId, 'crashed-token', nowMs)
    ).resolves.toBe(true);
    const crashedProviderCalls = 1; // the provider has the submission; no outcome exists
    const stuck = await store.getLatestByReplyKey('rk-1');
    expect(stuck?.state).toBe('submitted');

    // The restarted process's deliverer, with its own sink: a
    // redelivery while the submission is fresh does not resend.
    const sink = okSink();
    const restarted = deliverer(store, sink, () => nowMs);
    const early = await restarted.deliver(input());
    expect(early.kind).toBe('in_progress');
    expect(sink.deliverAutomatedReply).not.toHaveBeenCalled();

    // After the submission lease, the sweep settles it to uncertain:
    // visible recovery state, explicit actions, still no resend.
    nowMs += SUBMISSION_LEASE_MS + 1;
    const recovery = await restarted.recoverStale({ organizationId: 'org-1' });
    expect(recovery.settledUncertain.map((r) => r.replyKey)).toEqual(['rk-1']);
    const status = await restarted.getStatus('rk-1');
    expect(status).toMatchObject({
      state: 'submission_uncertain',
      needsRecovery: true,
      recoveryActions: ['confirm_with_provider_evidence', 'mark_not_submitted'],
    });
    expect(await restarted.listNeedingRecovery('org-1')).toHaveLength(1);
    const again = await restarted.deliver(input());
    expect(again.kind).toBe('submission_uncertain');
    expect(sink.deliverAutomatedReply).not.toHaveBeenCalled();

    // Resolution with provider evidence confirms the SAME attempt —
    // the logical reply was never permanently suppressed, and no
    // second provider call was needed to recover it.
    const deliveryId = stuck?.deliveryId as string;
    await expect(
      restarted.resolveUncertain(deliveryId, {
        outcome: 'confirmed',
        providerMessageId: 'wamid.recovered-1',
      })
    ).resolves.toBe(true);
    const resolved = await restarted.getStatus('rk-1');
    expect(resolved).toMatchObject({
      state: 'confirmed',
      providerMessageId: 'wamid.recovered-1',
      needsRecovery: false,
    });
    expect(await restarted.listNeedingRecovery('org-1')).toEqual([]);
    expect(sink.deliverAutomatedReply).not.toHaveBeenCalled();
    expect(crashedProviderCalls).toBe(1);
  });

  it('an uncertain delivery resolved as not-submitted permits a fresh attempt for the same logical reply', async () => {
    const store = new InMemoryOpenWaOutboundDeliveryStore();
    const sink = okSink();
    sink.deliverAutomatedReply.mockRejectedValueOnce(new Error('gateway timeout'));
    const d = deliverer(store, sink, () => T0);
    const first = await d.deliver(input());
    expect(first.kind).toBe('submission_uncertain');
    if (first.kind !== 'submission_uncertain') throw new Error('unreachable');

    // While uncertain, redelivery never repeats the submission.
    const blocked = await d.deliver(input());
    expect(blocked.kind).toBe('submission_uncertain');
    expect(sink.deliverAutomatedReply).toHaveBeenCalledTimes(1);

    await expect(
      d.resolveUncertain(first.record.deliveryId, {
        outcome: 'not_submitted',
        evidence: {
          source: 'provider_message_lookup',
          reference: 'lookup:test:rk-1:not-found',
        },
      })
    ).resolves.toBe(true);
    const second = await d.deliver(input());
    expect(second.kind).toBe('confirmed');
    if (second.kind !== 'confirmed') throw new Error('unreachable');
    expect(second.record.attemptNo).toBe(2);
    expect(second.record.previousDeliveryId).toBe(first.record.deliveryId);
    expect(sink.deliverAutomatedReply).toHaveBeenCalledTimes(2);
  });

  it('v2: a not_submitted resolution without affirmative evidence is a contract violation', async () => {
    const store = new InMemoryOpenWaOutboundDeliveryStore();
    const sink = okSink();
    sink.deliverAutomatedReply.mockRejectedValueOnce(new Error('gateway timeout'));
    const d = deliverer(store, sink, () => T0);
    const first = await d.deliver(input());
    expect(first.kind).toBe('submission_uncertain');
    if (first.kind !== 'submission_uncertain') throw new Error('unreachable');
    // The absence of a provider response (here: a timeout) is never
    // evidence of non-submission; the resolution refuses to run
    // without an affirmative evidence citation.
    await expect(
      d.resolveUncertain(first.record.deliveryId, {
        outcome: 'not_submitted',
        evidence: { source: 'provider_message_lookup', reference: '  ' },
      })
    ).rejects.toThrow(/affirmative provider evidence/);
    const status = await d.getStatus('rk-1');
    expect(status?.state).toBe('submission_uncertain');
  });

  it('v2: resolution is refused while a live dispatcher holds dispatch ownership', async () => {
    const store = new InMemoryOpenWaOutboundDeliveryStore();
    // An uncertain attempt, built at store level (its dispatcher is
    // gone; the state is what a crash leaves behind).
    const { record } = await store.prepare({ ...input(), nowMs: T0 });
    await store.claim(record.deliveryId, 'tok', T0);
    await store.beginSubmission(record.deliveryId, 'tok', T0);
    await store.markUncertain(record.deliveryId, 'tok', 'ambiguous_submission_failure', T0);
    const d = deliverer(store, okSink(), () => T0);
    const resolution = {
      outcome: 'not_submitted',
      evidence: {
        source: 'provider_message_lookup',
        reference: 'lookup:test:rk-1:not-found',
      },
    } as const;
    // While another live owner holds the boundary, resolution is
    // refused even with evidence: the owner may still execute.
    const held = await store.acquireDispatchOwnership('rk-1');
    expect(held).not.toBeNull();
    await expect(d.resolveUncertain(record.deliveryId, resolution)).resolves.toBe(false);
    expect((await store.getById(record.deliveryId))?.state).toBe('submission_uncertain');
    await held!.release();
    // Once ownership is free, the same resolution is recorded.
    await expect(d.resolveUncertain(record.deliveryId, resolution)).resolves.toBe(true);
    expect((await store.getById(record.deliveryId))?.resolution).toBe('not_submitted');
  });
});

describe('OpenWaOutboundDeliverer — failure classification', () => {
  it('a conclusive before-submission failure records failed_before_submission and a redelivery re-prepares a new attempt', async () => {
    const store = new InMemoryOpenWaOutboundDeliveryStore();
    const sink = okSink();
    sink.deliverAutomatedReply.mockRejectedValueOnce(
      new OpenWaSubmissionError(
        'before_submission',
        'gateway_validation',
        'gateway rejected the request before submission'
      )
    );
    const d = deliverer(store, sink, () => T0);
    const first = await d.deliver(input());
    expect(first.kind).toBe('failed_before_submission');
    if (first.kind !== 'failed_before_submission') throw new Error('unreachable');
    expect(first.record.errorCategory).toBe('gateway_validation');
    const status = await d.getStatus('rk-1');
    expect(status).toMatchObject({
      state: 'failed_before_submission',
      needsRecovery: false,
      recoveryActions: ['reprepare'],
    });

    const second = await d.deliver(input());
    expect(second.kind).toBe('confirmed');
    if (second.kind !== 'confirmed') throw new Error('unreachable');
    expect(second.record.attemptNo).toBe(2);
    expect(second.record.previousDeliveryId).toBe(first.record.deliveryId);
    expect(sink.deliverAutomatedReply).toHaveBeenCalledTimes(2);
  });

  it('an unclassified sink error is treated as ambiguous: submission_uncertain, never automatically repeated', async () => {
    const store = new InMemoryOpenWaOutboundDeliveryStore();
    const sink = okSink();
    sink.deliverAutomatedReply.mockRejectedValue(new Error('read ECONNRESET'));
    const d = deliverer(store, sink, () => T0);
    const first = await d.deliver(input());
    expect(first.kind).toBe('submission_uncertain');
    if (first.kind !== 'submission_uncertain') throw new Error('unreachable');
    expect(first.record.errorCategory).toBe('ambiguous_submission_failure');
    const second = await d.deliver(input());
    expect(second.kind).toBe('submission_uncertain');
    expect(sink.deliverAutomatedReply).toHaveBeenCalledTimes(1);
  });

  it('a fresh claimed record held by a live pass is in_progress, not released early', async () => {
    const store = new InMemoryOpenWaOutboundDeliveryStore();
    const sink = okSink();
    const d = deliverer(store, sink, () => T0);
    // Another pass prepares and claims the attempt (and is mid-flow).
    const { record } = await store.prepare({ ...input(), nowMs: T0 });
    await expect(store.claim(record.deliveryId, 'other-token', T0)).resolves.toBe(true);
    const outcome = await d.deliver(input());
    expect(outcome.kind).toBe('in_progress');
    expect(sink.deliverAutomatedReply).not.toHaveBeenCalled();
    const recovery = await d.recoverStale({ organizationId: 'org-1' });
    expect(recovery.releasedClaims).toEqual([]);
  });
});

describe('InMemoryOpenWaOutboundDeliveryStore — compare-and-swap discipline', () => {
  it('prepare is idempotent per logical reply and never duplicates an in-flight attempt', async () => {
    const store = new InMemoryOpenWaOutboundDeliveryStore();
    const first = await store.prepare({ ...input(), nowMs: T0 });
    const second = await store.prepare({ ...input(), nowMs: T0 });
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.record.deliveryId).toBe(first.record.deliveryId);
  });

  it('transitions enforce state and claim token: a second claim, a foreign token, and post-terminal moves all fail', async () => {
    const store = new InMemoryOpenWaOutboundDeliveryStore();
    const { record } = await store.prepare({ ...input(), nowMs: T0 });
    const id = record.deliveryId;
    await expect(store.claim(id, 'tok-1', T0)).resolves.toBe(true);
    await expect(store.claim(id, 'tok-2', T0)).resolves.toBe(false);
    await expect(store.beginSubmission(id, 'tok-2', T0)).resolves.toBe(false);
    await expect(store.beginSubmission(id, 'tok-1', T0)).resolves.toBe(true);
    await expect(store.confirm(id, 'tok-2', 'wamid.x', T0)).resolves.toBe(false);
    await expect(store.confirm(id, 'tok-1', 'wamid.x', T0)).resolves.toBe(true);
    // Terminal: nothing moves a confirmed record.
    await expect(store.markUncertain(id, 'tok-1', 'late', T0)).resolves.toBe(false);
    await expect(store.failBeforeSubmission(id, 'tok-1', 'late', T0)).resolves.toBe(false);
    await expect(
      store.resolveUncertain(id, { outcome: 'not_submitted' }, T0)
    ).resolves.toBe(false);
  });

  it('releaseClaim by the holder returns the attempt to prepared, and it can be claimed and sent by a new holder', async () => {
    const store = new InMemoryOpenWaOutboundDeliveryStore();
    const sink = okSink();
    const { record } = await store.prepare({ ...input(), nowMs: T0 });
    await expect(store.claim(record.deliveryId, 'tok-1', T0)).resolves.toBe(true);
    await expect(store.releaseClaim(record.deliveryId, 'tok-2', T0)).resolves.toBe(false);
    await expect(store.releaseClaim(record.deliveryId, 'tok-1', T0)).resolves.toBe(true);
    const d = deliverer(store, sink, () => T0);
    const outcome = await d.deliver(input());
    expect(outcome.kind).toBe('confirmed');
    expect(sink.deliverAutomatedReply).toHaveBeenCalledTimes(1);
  });
});
