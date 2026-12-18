/**
 * @file openwa-outbound-dispatch-fencing.test.ts
 * @description Dispatch-boundary fencing verification for the
 * PostgreSQL-backed OpenWA outbox (ChatGPT ninth-update additional
 * requirement, before any live outbound activation): database
 * fencing must extend to the ACTUAL dispatch boundary, not only to
 * the state machine's bookkeeping transitions.
 *
 * CORRECTION V2 (ChatGPT tenth-update ruling). The v1 suite proved
 * the pre-dispatch re-read and the TOCTOU window it leaves: a
 * worker suspended AFTER its final successful read and BEFORE the
 * gateway call could still send after another process superseded
 * its attempt (old scenario 4e demonstrated the safe outcome only
 * because the resumed worker re-read state — the supersession
 * itself was always permitted). V2 adds the serialized dispatch
 * boundary (dispatch ownership, a session-level advisory lock):
 * while a dispatcher holds ownership, no competitor can settle,
 * resolve or dispatch for the same reply. Scenarios 1, 4b and 4e
 * were rewritten to the v2 semantics; 4e is now ChatGPT's
 * specified adversarial test (suspension immediately before
 * gateway invocation, after the final persisted-state
 * verification). New: 4g (dispatcher KILLED mid-sink — ownership
 * dies with its session, and only then may recovery settle and
 * evidence reconcile), 4h (suspension between beginSubmission and
 * revalidation under v2), and 5 (the ownership lifecycle itself).
 * Store-level claim-token fencing after re-claim is covered by the
 * persistence suite and unchanged.
 *
 * Scenarios, all against real local PostgreSQL:
 *   1. A worker paused after claiming, holding dispatch ownership,
 *      cannot be displaced by a recovery-minded drive — however
 *      far past the claim lease the second worker's clock is: the
 *      claim is not released, nothing is sent by the second
 *      worker, and the resumed owner completes exactly one send.
 *   2. A submitted attempt cannot be reassigned for automatic
 *      sending: repeated delivery drives report the in-flight /
 *      uncertain attempt and never create or send a successor.
 *   3. Recovery cannot create two active submissions for one reply
 *      key: concurrent delivery drives from separate connections
 *      produce exactly one attempt and exactly one sink call;
 *      concurrent re-prepares after a conclusive failure produce
 *      exactly one successor attempt.
 *   4. Adversarial timing:
 *      - a delayed (in-flight) worker: a second drive while the
 *        sink call is in flight sends nothing;
 *      - lease expiration mid-flight under a LIVE dispatcher (v2):
 *        the sweep leaves the ownership-held attempt untouched —
 *        lease expiry alone settles nothing and authorizes
 *        nothing — and the in-flight dispatch confirms normally;
 *      - network interruption at the sink: a conclusive
 *        before-submission failure permits exactly one successor
 *        attempt; an accept-then-drop failure (the provider may
 *        have the message, the response was lost) settles to
 *        submission_uncertain and is NEVER retried automatically;
 *      - reconciliation races against an in-flight dispatch:
 *        resolveUncertain cannot preempt a submitted attempt, and
 *        after worker confirmation it cannot rewrite history;
 *      - genuine process suspension (SIGSTOP/SIGCONT) immediately
 *        before gateway invocation, after the final verification
 *        (v2, ChatGPT's specified test): a competitor attempts
 *        reconciliation, supersession and replacement while the
 *        worker is frozen; every attempt is refused, no second
 *        dispatch can be authorized, and the resumed worker
 *        performs exactly one send;
 *      - genuine process suspension (SIGSTOP/SIGCONT) mid-sink:
 *        reconciliation cannot preempt the in-flight dispatch, the
 *        late confirmation is refused after stale settlement, and
 *        exactly one external send ever occurs;
 *      - dispatcher killed mid-sink (v2): ownership dies with its
 *        session; the sweep may then settle the attempt to
 *        submission_uncertain, provider-evidence resolution
 *        reconciles the SAME attempt, and nothing is resent;
 *      - genuine process suspension between beginSubmission and
 *        revalidation (v2): the competitor is blocked exactly as in
 *        the pre-sink case, and the resumed worker sends once.
 *   5. Dispatch ownership lifecycle: exclusive across connections,
 *      verifiable by its holder, freed by release, and freed by
 *      the destruction of the holder's session (backend
 *      termination), after which the dead owner's verify() reports
 *      not-owned.
 *
 * The suite is skipped unless OPENWA_OUTBOX_TEST_DATABASE_URL
 * points at a database with the full migration chain applied. All
 * sinks are fakes — no live sends, outbound stays disabled.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  OpenWaOutboundDeliverer,
  OpenWaSubmissionError,
} from './openwa-outbound-lifecycle.js';
import { PostgresOpenWaOutboundDeliveryStore } from './openwa-outbound-store-postgres.js';
import type {
  OpenWaOutboundDeliveryStore,
  OpenWaReplySink,
} from './openwa-types.js';

const DATABASE_URL = process.env.OPENWA_OUTBOX_TEST_DATABASE_URL;

const ORG = 'aaaaaaaa-7d50-0000-0000-000000000001';
const PROFILE = 'bbbbbbbb-7d50-0000-0000-000000000001';
const CONNECTION = 'cccccccc-7d50-0000-0000-000000000001';
const CONVERSATION = 'eeeeeeee-7d50-0000-0000-000000000001';
const USER = 'b0000000-7d50-0000-0000-000000000001';

function replyKey(label: string): string {
  return `test-fencing-${label}-${randomUUID()}`;
}

function deliverInput(key: string) {
  return {
    organizationId: ORG,
    connectionId: CONNECTION,
    conversationId: CONVERSATION,
    to: '+34611220099',
    body: 'Hola, gracias por tu mensaje.',
    replyKey: key,
  };
}

class CountingSink implements OpenWaReplySink {
  calls = 0;
  private readonly instance = randomUUID();
  async deliverAutomatedReply(): Promise<{ providerMessageId: string | null }> {
    this.calls += 1;
    return { providerMessageId: `wamid.test.${this.instance}.${this.calls}` };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(25);
  }
}

async function waitForAsync(
  predicate: () => Promise<boolean>,
  label: string,
  timeoutMs = 60_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(25);
  }
}

describe.skipIf(!DATABASE_URL)(
  'OpenWA outbox dispatch-boundary fencing (real PostgreSQL)',
  { timeout: 120_000 },
  () => {
    let pool: Pool;
    let store: PostgresOpenWaOutboundDeliveryStore;

    beforeAll(async () => {
      pool = new Pool({ connectionString: DATABASE_URL });
      store = new PostgresOpenWaOutboundDeliveryStore(pool);
      await pool.query(
        `INSERT INTO auth.users (id, email) VALUES ($1, 'owner@outbox.test')
           ON CONFLICT (id) DO NOTHING`,
        [USER]
      );
      await pool.query(
        `INSERT INTO public.organizations (id, name, slug) VALUES ($1, 'Outbox Test', 'outbox-test')
           ON CONFLICT (id) DO NOTHING`,
        [ORG]
      );
      await pool.query(
        `INSERT INTO public.organization_members (organization_id, user_id, role)
           VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING`,
        [ORG, USER]
      );
      await pool.query(
        `INSERT INTO public.business_profiles (id, organization_id, display_name)
           VALUES ($1, $2, 'Recepción') ON CONFLICT (id) DO NOTHING`,
        [PROFILE, ORG]
      );
      await pool.query(
        `INSERT INTO public.whatsapp_connections
           (id, organization_id, business_profile_id, phone_number, provider_phone_number_id, status)
           VALUES ($1, $2, $3, '+34600000099', 'conn-outbox-test', 'active')
           ON CONFLICT (id) DO NOTHING`,
        [CONNECTION, ORG, PROFILE]
      );
      await pool.query(
        `INSERT INTO public.conversations (id, organization_id, whatsapp_connection_id, contact_phone, status)
           VALUES ($1, $2, $3, '+34611220099', 'open') ON CONFLICT (id) DO NOTHING`,
        [CONVERSATION, ORG, CONNECTION]
      );
    });

    afterAll(async () => {
      await pool.end();
    });

    it('1. a worker holding dispatch ownership cannot be displaced between claim and dispatch, however stale its claim lease looks', async () => {
      const key = replyKey('claim-loss');
      // Worker A runs the real deliverer but is paused by a gated
      // store immediately AFTER its claim succeeds — it now holds
      // an in-memory claim, has not yet begun submission, and (v2)
      // holds the reply key's dispatch ownership.
      let releaseGate!: () => void;
      const gate = new Promise<void>((r) => (releaseGate = r));
      let claimSeen!: () => void;
      const claimed = new Promise<void>((r) => (claimSeen = r));
      const gatedStore: OpenWaOutboundDeliveryStore = {
        ...store,
        prepare: (i) => store.prepare(i),
        claim: async (id, token, now) => {
          const ok = await store.claim(id, token, now);
          if (ok) {
            claimSeen();
            await gate;
          }
          return ok;
        },
        beginSubmission: (id, token, now) => store.beginSubmission(id, token, now),
        confirm: (id, token, pid, now) => store.confirm(id, token, pid, now),
        failBeforeSubmission: (id, token, cat, now) =>
          store.failBeforeSubmission(id, token, cat, now),
        markUncertain: (id, token, cat, now) => store.markUncertain(id, token, cat, now),
        releaseClaim: (id, token, now) => store.releaseClaim(id, token, now),
        releaseStaleClaim: (id, at, now) => store.releaseStaleClaim(id, at, now),
        settleStaleSubmission: (id, at, cat, now) =>
          store.settleStaleSubmission(id, at, cat, now),
        resolveUncertain: (id, res, now) => store.resolveUncertain(id, res, now),
        getById: (id) => store.getById(id),
        getLatestByReplyKey: (k) => store.getLatestByReplyKey(k),
        listAttemptsByReplyKey: (k) => store.listAttemptsByReplyKey(k),
        listByStates: (o, s) => store.listByStates(o, s),
        acquireDispatchOwnership: (k) => store.acquireDispatchOwnership(k),
      };
      const sinkA = new CountingSink();
      const workerA = new OpenWaOutboundDeliverer({
        store: gatedStore,
        sink: sinkA,
        newClaimToken: () => 'token-A',
      });
      const outcomeAPromise = workerA.deliver(deliverInput(key));
      await claimed;

      // Worker B is a recovery-minded drive whose clock is ten
      // minutes past every lease. Under v1 it released A's claim
      // and took the delivery over. Under v2 it cannot acquire
      // dispatch ownership while A holds it, so it changes NOTHING:
      // lease expiry is a clock reading, not proof that A cannot
      // still execute, and it authorizes no takeover.
      const sinkB = new CountingSink();
      const workerB = new OpenWaOutboundDeliverer({
        store,
        sink: sinkB,
        now: () => Date.now() + 10 * 60_000,
        claimLeaseMs: 60_000,
        submissionLeaseMs: 60_000,
      });
      const outcomeB = await workerB.deliver(deliverInput(key));
      expect(outcomeB.kind).toBe('in_progress');
      expect(sinkB.calls).toBe(0);
      const duringA = await store.listAttemptsByReplyKey(key);
      expect(duringA).toHaveLength(1);
      expect(duringA[0]?.state).toBe('claimed');
      expect(duringA[0]?.claimToken).toBe('token-A');

      // Worker A resumes and completes its one authorized dispatch:
      // its claim was never released, so beginSubmission succeeds
      // under its own token and exactly one send happens in total.
      releaseGate();
      const outcomeA = await outcomeAPromise;
      expect(outcomeA.kind).toBe('confirmed');
      expect(sinkA.calls).toBe(1);
      const outcomeB2 = await workerB.deliver(deliverInput(key));
      expect(outcomeB2.kind).toBe('already_confirmed');
      expect(sinkB.calls).toBe(0);
      const attempts = await store.listAttemptsByReplyKey(key);
      expect(attempts).toHaveLength(1);
    });

    it('2. a submitted attempt cannot be reassigned for automatic sending', async () => {
      const key = replyKey('no-reassign');
      const now = Date.now();
      const { record } = await store.prepare({ ...deliverInput(key), nowMs: now });
      expect(await store.claim(record.deliveryId, 'tok', now + 1)).toBe(true);
      expect(await store.beginSubmission(record.deliveryId, 'tok', now + 2)).toBe(true);

      const sink = new CountingSink();
      for (let i = 0; i < 3; i += 1) {
        const deliverer = new OpenWaOutboundDeliverer({ store, sink });
        const outcome = await deliverer.deliver(deliverInput(key));
        expect(outcome.kind).toBe('in_progress');
      }
      expect(sink.calls).toBe(0);
      expect(await store.listAttemptsByReplyKey(key)).toHaveLength(1);

      // After stale settlement the attempt is uncertain — still not
      // reassignable, still never resent.
      expect(
        await store.settleStaleSubmission(
          record.deliveryId,
          now + 2,
          'submission_outcome_unrecorded',
          now + 3
        )
      ).toBe(true);
      const deliverer = new OpenWaOutboundDeliverer({ store, sink });
      const outcome = await deliverer.deliver(deliverInput(key));
      expect(outcome.kind).toBe('submission_uncertain');
      expect(sink.calls).toBe(0);
      expect(await store.listAttemptsByReplyKey(key)).toHaveLength(1);
    });

    it('3a. concurrent delivery drives create exactly one active submission and one sink call', async () => {
      const key = replyKey('concurrent-deliver');
      const sink = new CountingSink();
      const clients: PoolClient[] = await Promise.all(
        Array.from({ length: 8 }, () => pool.connect())
      );
      try {
        const outcomes = await Promise.all(
          clients.map((client) =>
            new OpenWaOutboundDeliverer({
              store: new PostgresOpenWaOutboundDeliveryStore(client),
              sink,
            }).deliver(deliverInput(key))
          )
        );
        expect(sink.calls).toBe(1);
        expect(outcomes.filter((o) => o.kind === 'confirmed')).toHaveLength(1);
        const attempts = await store.listAttemptsByReplyKey(key);
        expect(attempts).toHaveLength(1);
        expect(attempts[0]?.state).toBe('confirmed');
      } finally {
        clients.forEach((c) => c.release());
      }
    });

    it('3b. concurrent re-prepares after a conclusive failure create exactly one successor', async () => {
      const key = replyKey('concurrent-reprepare');
      const now = Date.now();
      const { record } = await store.prepare({ ...deliverInput(key), nowMs: now });
      await store.claim(record.deliveryId, 'tok', now + 1);
      await store.beginSubmission(record.deliveryId, 'tok', now + 2);
      await store.failBeforeSubmission(record.deliveryId, 'tok', 'validation', now + 3);

      const clients: PoolClient[] = await Promise.all(
        Array.from({ length: 8 }, () => pool.connect())
      );
      try {
        const results = await Promise.all(
          clients.map((client) =>
            new PostgresOpenWaOutboundDeliveryStore(client).prepare({
              ...deliverInput(key),
              nowMs: Date.now(),
            })
          )
        );
        expect(results.filter((r) => r.created)).toHaveLength(1);
        const attempts = await store.listAttemptsByReplyKey(key);
        expect(attempts.map((a) => a.attemptNo)).toEqual([1, 2]);
      } finally {
        clients.forEach((c) => c.release());
      }
    });

    it('4a. a second drive while a delayed worker is in flight sends nothing', async () => {
      const key = replyKey('delayed-worker');
      let releaseSink!: () => void;
      const sinkGate = new Promise<void>((r) => (releaseSink = r));
      let sinkEntered!: () => void;
      const entered = new Promise<void>((r) => (sinkEntered = r));
      let calls = 0;
      const slowSink: OpenWaReplySink = {
        async deliverAutomatedReply() {
          calls += 1;
          sinkEntered();
          await sinkGate;
          return { providerMessageId: `wamid.slow.${randomUUID()}` };
        },
      };

      const workerA = new OpenWaOutboundDeliverer({ store, sink: slowSink });
      const outcomeAPromise = workerA.deliver(deliverInput(key));
      await entered;

      const workerB = new OpenWaOutboundDeliverer({ store, sink: slowSink });
      const outcomeB = await workerB.deliver(deliverInput(key));
      expect(outcomeB.kind).toBe('in_progress');
      expect(calls).toBe(1);

      releaseSink();
      const outcomeA = await outcomeAPromise;
      expect(outcomeA.kind).toBe('confirmed');
      expect(calls).toBe(1);
    });

    it('4b. lease expiration mid-flight under a LIVE dispatcher settles nothing; the in-flight dispatch confirms normally', async () => {
      const key = replyKey('lease-mid-flight');
      const providerId = `wamid.late.${randomUUID()}`;
      let sinkEntered!: () => void;
      const entered = new Promise<void>((r) => (sinkEntered = r));
      const sink: OpenWaReplySink & { calls: number } = {
        calls: 0,
        async deliverAutomatedReply() {
          this.calls += 1;
          sinkEntered();
          await sleep(500);
          return { providerMessageId: providerId };
        },
      };
      const deliverer = new OpenWaOutboundDeliverer({
        store,
        sink,
        claimLeaseMs: 100,
        submissionLeaseMs: 100,
      });
      const outcomePromise = deliverer.deliver(deliverInput(key));
      await entered;
      await sleep(200);

      // The submission lease has expired while the sink call is
      // still running — but the dispatcher is LIVE and holds
      // dispatch ownership. Under v1 the sweep settled the attempt
      // to uncertain here and the worker's late confirmation was
      // refused. Under v2 the sweep cannot acquire ownership, so
      // it leaves the attempt exactly as it found it: lease expiry
      // alone settles nothing and authorizes nothing against a
      // dispatcher that may still execute.
      const sweep = await deliverer.recoverStale({ organizationId: ORG });
      expect(sweep.settledUncertain.filter((r) => r.replyKey === key)).toEqual([]);
      expect(sweep.releasedClaims.filter((r) => r.replyKey === key)).toEqual([]);
      const attemptsMid = await store.listAttemptsByReplyKey(key);
      expect(attemptsMid).toHaveLength(1);
      expect(attemptsMid[0]?.state).toBe('submitted');

      // The sink succeeds and — the attempt never having been
      // settled out from under it — the worker's confirmation is
      // recorded normally, on the same single attempt.
      const outcome = await outcomePromise;
      expect(outcome.kind).toBe('confirmed');
      expect(sink.calls).toBe(1);
      const attempts = await store.listAttemptsByReplyKey(key);
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.state).toBe('confirmed');
      expect(attempts[0]?.providerMessageId).toBe(providerId);

      // And a redelivery reports the confirmation without resending.
      const again = await deliverer.deliver(deliverInput(key));
      expect(again.kind).toBe('already_confirmed');
      expect(sink.calls).toBe(1);
    });

    it('4c. network interruption at the sink: conclusive refusal permits one successor; accept-then-drop never retries', async () => {
      // (i) Connection refused before any write: conclusively
      // before submission. The logical reply may be re-prepared —
      // exactly one successor attempt, exactly one acceptance.
      const keyA = replyKey('net-refused');
      const refusingSink: OpenWaReplySink & { calls: number } = {
        calls: 0,
        async deliverAutomatedReply() {
          this.calls += 1;
          if (this.calls === 1) {
            throw new OpenWaSubmissionError(
              'before_submission',
              'connection_refused',
              'connection refused before any write'
            );
          }
          return { providerMessageId: `wamid.after-refusal.${randomUUID()}` };
        },
      };
      const delivererA = new OpenWaOutboundDeliverer({ store, sink: refusingSink });
      const first = await delivererA.deliver(deliverInput(keyA));
      expect(first.kind).toBe('failed_before_submission');
      const second = await delivererA.deliver(deliverInput(keyA));
      expect(second.kind).toBe('confirmed');
      expect(refusingSink.calls).toBe(2);
      const attemptsA = await store.listAttemptsByReplyKey(keyA);
      expect(attemptsA.map((a) => a.attemptNo)).toEqual([1, 2]);
      expect(attemptsA[1]?.previousDeliveryId).toBe(attemptsA[0]?.deliveryId);

      // (ii) The provider accepted the message but the response was
      // lost (network drop mid-response): ambiguous. The attempt
      // settles uncertain and NO drive ever calls the sink again.
      const keyB = replyKey('net-drop');
      const droppingSink: OpenWaReplySink & { calls: number; accepted: number } = {
        calls: 0,
        accepted: 0,
        async deliverAutomatedReply() {
          this.calls += 1;
          this.accepted += 1; // the provider has it…
          throw new Error('socket hang up'); // …but we never saw the response
        },
      };
      const delivererB = new OpenWaOutboundDeliverer({ store, sink: droppingSink });
      const dropped = await delivererB.deliver(deliverInput(keyB));
      expect(dropped.kind).toBe('submission_uncertain');
      for (let i = 0; i < 3; i += 1) {
        const retry = await delivererB.deliver(deliverInput(keyB));
        expect(retry.kind).toBe('submission_uncertain');
      }
      expect(droppingSink.calls).toBe(1);
      expect(await store.listAttemptsByReplyKey(keyB)).toHaveLength(1);
    });

    it('4d. reconciliation cannot preempt an in-flight dispatch, nor rewrite a confirmed one', async () => {
      const key = replyKey('recon-vs-dispatch');
      let releaseSink!: () => void;
      const sinkGate = new Promise<void>((r) => (releaseSink = r));
      let sinkEntered!: () => void;
      const entered = new Promise<void>((r) => (sinkEntered = r));
      const sink: OpenWaReplySink = {
        async deliverAutomatedReply() {
          sinkEntered();
          await sinkGate;
          return { providerMessageId: `wamid.inflight.${randomUUID()}` };
        },
      };
      const deliverer = new OpenWaOutboundDeliverer({ store, sink });
      const outcomePromise = deliverer.deliver(deliverInput(key));
      await entered;

      const attempts = await store.listAttemptsByReplyKey(key);
      const deliveryId = attempts[0]!.deliveryId;
      // While the attempt is 'submitted' (dispatch in flight),
      // reconciliation resolves nothing.
      const preemptive = await Promise.all(
        Array.from({ length: 4 }, (_, i) =>
          store.resolveUncertain(
            deliveryId,
            i % 2 === 0
              ? { outcome: 'confirmed', providerMessageId: `wamid.preempt.${i}` }
              : { outcome: 'not_submitted' },
            Date.now()
          )
        )
      );
      expect(preemptive).toEqual([false, false, false, false]);

      releaseSink();
      const outcome = await outcomePromise;
      expect(outcome.kind).toBe('confirmed');

      // After worker confirmation, reconciliation cannot rewrite it.
      expect(
        await store.resolveUncertain(
          deliveryId,
          { outcome: 'not_submitted' },
          Date.now()
        )
      ).toBe(false);
      const final = await store.getById(deliveryId);
      expect(final?.state).toBe('confirmed');
      expect(final?.providerMessageId).toMatch(/^wamid\.inflight\./);
    });

    // -- Genuine process suspension -------------------------------------

    function spawnFencingChild(
      mode: 'deliver-gated' | 'deliver-slow-sink' | 'deliver-gated-presink',
      key: string,
      workDir: string,
      sinkLog: string
    ): { child: ChildProcess; outcome: Promise<{ kind: string; deliveryId: string }> } {
      const childPath = path.join(__dirname, 'openwa-outbound-dispatch-fencing.child.ts');
      const workerDir = path.resolve(__dirname, '..', '..');
      const child = spawn(
        path.join(workerDir, 'node_modules', '.bin', 'tsx'),
        [childPath, mode],
        {
          cwd: workerDir,
          // Detached: the tsx CLI shim spawns the real worker as its
          // own child, so signalling the shim's pid alone never
          // reaches the worker (a SIGKILL would orphan it, session
          // and all). Tests signal the whole process GROUP via
          // signalChild() so SIGSTOP genuinely freezes the worker
          // and SIGKILL genuinely destroys its database session.
          detached: true,
          env: {
            ...process.env,
            OPENWA_OUTBOX_TEST_DATABASE_URL: DATABASE_URL,
            CHILD_REPLY_KEY: key,
            CHILD_CLAIM_TOKEN: 'child-token',
            CHILD_ORGANIZATION_ID: ORG,
            CHILD_CONNECTION_ID: CONNECTION,
            CHILD_CONVERSATION_ID: CONVERSATION,
            CHILD_RECIPIENT: '+34611220099',
            CHILD_BODY: 'Mensaje de prueba.',
            CHILD_WORK_DIR: workDir,
            CHILD_SINK_LOG: sinkLog,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      const outcome = new Promise<{ kind: string; deliveryId: string }>((resolve, reject) => {
        let out = '';
        let err = '';
        const timer = setTimeout(
          () => reject(new Error(`child ${mode} timed out; out=${out}; err=${err}`)),
          110_000
        );
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString();
          const match = out.match(/OUTCOME (\S+) (\S+)/);
          if (match) {
            clearTimeout(timer);
            resolve({ kind: match[1] as string, deliveryId: match[2] as string });
          }
        });
        child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
        child.on('exit', (code) => {
          if (code !== 0) {
            clearTimeout(timer);
            reject(new Error(`child ${mode} exited ${code}; out=${out}; err=${err}`));
          }
        });
        child.on('error', (err2) => {
          clearTimeout(timer);
          reject(err2);
        });
      });
      return { child, outcome };
    }

    // Signal the child's whole process GROUP (the child is spawned
    // detached; the tsx shim's worker grandchild shares the group).
    // Falls back to the shim pid alone if the group is already gone.
    function signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
      let delivered = false;
      if (child.pid) {
        try {
          process.kill(-child.pid, signal);
          delivered = true;
        } catch {
          delivered = false;
        }
      }
      if (!delivered) {
        try {
          child.kill(signal);
        } catch {
          // Already dead; nothing to signal.
        }
      }
    }

    function sinkEnterCount(sinkLog: string): number {
      if (!existsSync(sinkLog)) return 0;
      return readFileSync(sinkLog, 'utf8')
        .split('\n')
        .filter((line) => line.startsWith('SINK-ENTER')).length;
    }

    it(
      '4e. v2 specified: worker suspended after its final verification, immediately before gateway invocation — no second dispatch can be authorized for the same unresolved delivery',
      async () => {
        const key = replyKey('v2-presink');
        const workDir = mkdtempSync(path.join(tmpdir(), 'fencing-v2-presink-'));
        const sinkLog = path.join(workDir, 'sink.log');
        const { child, outcome } = spawnFencingChild(
          'deliver-gated-presink',
          key,
          workDir,
          sinkLog
        );
        try {
          // Worker A has claimed, begun submission, completed BOTH
          // final verifications (persisted-state re-read and
          // dispatch-ownership verify) and is suspended immediately
          // before the gateway invocation is effected. Freeze the
          // process for real.
          await waitFor(
            () => existsSync(path.join(workDir, 'presink-armed')),
            'presink-armed'
          );
          signalChild(child, 'SIGSTOP');

          const attemptsBefore = await store.listAttemptsByReplyKey(key);
          expect(attemptsBefore).toHaveLength(1);
          const attempt1 = attemptsBefore[0]!;
          expect(attempt1.state).toBe('submitted');
          expect(sinkEnterCount(sinkLog)).toBe(0);

          // A competing process now attempts the full supersession
          // sequence — with every lease set to 1 ms, so nothing but
          // dispatch ownership can protect worker A's window:
          const competitorSink = new CountingSink();
          const competitor = new OpenWaOutboundDeliverer({
            store,
            sink: competitorSink,
            claimLeaseMs: 1,
            submissionLeaseMs: 1,
          });

          // (a) RECONCILIATION via the recovery sweep: the
          // ownership-held attempt is skipped, not settled — the
          // delivery's uncertainty is preserved exactly, and the
          // attempt is NOT moved toward replacement.
          const sweep = await competitor.recoverStale({ organizationId: ORG });
          expect(sweep.settledUncertain.filter((r) => r.replyKey === key)).toEqual([]);
          expect(sweep.releasedClaims.filter((r) => r.replyKey === key)).toEqual([]);
          expect((await store.getById(attempt1.deliveryId))?.state).toBe('submitted');

          // (b) RECONCILIATION via explicit resolution — both
          // outcomes: refused while worker A holds ownership. The
          // not_submitted attempt even carries affirmative
          // non-submission evidence; evidence without the ownership
          // proof is not enough to free a replacement.
          expect(
            await competitor.resolveUncertain(attempt1.deliveryId, {
              outcome: 'confirmed',
              providerMessageId: 'wamid.competitor.forged',
            })
          ).toBe(false);
          expect(
            await competitor.resolveUncertain(attempt1.deliveryId, {
              outcome: 'not_submitted',
              evidence: {
                source: 'provider_message_lookup',
                reference: 'lookup:competitor:no-such-message',
              },
            })
          ).toBe(false);
          expect((await store.getById(attempt1.deliveryId))?.state).toBe('submitted');

          // (c) SUPERSESSION / REPLACEMENT drive: reports the
          // in-flight attempt, sends nothing, creates nothing.
          const drive = await competitor.deliver(deliverInput(key));
          expect(drive.kind).toBe('in_progress');
          expect(competitorSink.calls).toBe(0);
          expect(await store.listAttemptsByReplyKey(key)).toHaveLength(1);
          expect(sinkEnterCount(sinkLog)).toBe(0);

          // Worker A resumes. Its ownership was never lost (its
          // session lived through the suspension), so its ONE
          // authorized dispatch now takes place — and it is the
          // only external send for this delivery, ever.
          writeFileSync(path.join(workDir, 'presink-release'), 'go');
          signalChild(child, 'SIGCONT');
          const childOutcome = await outcome;
          expect(childOutcome.kind).toBe('confirmed');
          expect(sinkEnterCount(sinkLog)).toBe(1);
          const attempts = await store.listAttemptsByReplyKey(key);
          expect(attempts).toHaveLength(1);
          expect(attempts[0]?.state).toBe('confirmed');
          expect(attempts[0]?.providerMessageId).toBe(`wamid.child.${key}`);
        } finally {
          signalChild(child, 'SIGKILL');
        }
      },
      120_000
    );

    it(
      '4g. v2: dispatcher KILLED mid-sink — ownership dies with its session; only then may recovery settle and evidence reconcile the same attempt',
      async () => {
        const key = replyKey('v2-killed-mid-sink');
        const workDir = mkdtempSync(path.join(tmpdir(), 'fencing-v2-killed-'));
        const sinkLog = path.join(workDir, 'sink.log');
        const { child, outcome } = spawnFencingChild(
          'deliver-slow-sink',
          key,
          workDir,
          sinkLog
        );
        void outcome.catch(() => undefined); // the child is killed on purpose
        try {
          // The child's provider call is in flight; it holds
          // dispatch ownership on its own database session.
          await waitFor(() => sinkEnterCount(sinkLog) === 1, 'sink entry');
          const attemptsBefore = await store.listAttemptsByReplyKey(key);
          const attempt = attemptsBefore[0]!;
          expect(attempt.state).toBe('submitted');

          // While the child lives, the boundary is held.
          expect(await store.acquireDispatchOwnership(key)).toBeNull();

          // Kill the dispatcher. Its session dies with it, and the
          // server drops the ownership lock: THAT — not a lease
          // reading — is the proof the previous dispatcher can no
          // longer execute.
          signalChild(child, 'SIGKILL');
          await waitForAsync(async () => {
            const probe = await store.acquireDispatchOwnership(key);
            if (!probe) return false;
            await probe.release();
            return true;
          }, 'ownership freed by session death');

          // Now, and only now, the sweep may settle the orphaned
          // submission — to submission_uncertain, preserving the
          // uncertainty (the sink may have delivered).
          const parent = new OpenWaOutboundDeliverer({
            store,
            sink: new CountingSink(),
            submissionLeaseMs: 1,
          });
          const sweep = await parent.recoverStale({ organizationId: ORG });
          expect(
            sweep.settledUncertain.filter((r) => r.replyKey === key)
          ).toHaveLength(1);
          expect((await store.getById(attempt.deliveryId))?.state).toBe(
            'submission_uncertain'
          );

          // No drive resends it.
          const drive = await parent.deliver(deliverInput(key));
          expect(drive.kind).toBe('submission_uncertain');
          expect(sinkEnterCount(sinkLog)).toBe(1);

          // Provider-evidence resolution reconciles the provider id
          // the sink actually returned onto the SAME attempt. No
          // replacement attempt was ever created or needed.
          expect(
            await parent.resolveUncertain(attempt.deliveryId, {
              outcome: 'confirmed',
              providerMessageId: `wamid.child.${key}`,
            })
          ).toBe(true);
          const attempts = await store.listAttemptsByReplyKey(key);
          expect(attempts).toHaveLength(1);
          expect(attempts[0]?.state).toBe('confirmed');
          expect(attempts[0]?.providerMessageId).toBe(`wamid.child.${key}`);
          expect(sinkEnterCount(sinkLog)).toBe(1);
        } finally {
          signalChild(child, 'SIGKILL');
        }
      },
      120_000
    );

    it(
      '4h. v2: SIGSTOP between beginSubmission and revalidation — the competitor is blocked and the resumed worker sends exactly once',
      async () => {
        const key = replyKey('v2-gated-begin');
        const workDir = mkdtempSync(path.join(tmpdir(), 'fencing-v2-gated-'));
        const sinkLog = path.join(workDir, 'sink.log');
        const { child, outcome } = spawnFencingChild('deliver-gated', key, workDir, sinkLog);
        try {
          // The child has claimed and begun submission and is
          // paused before its revalidation; freeze it for real.
          await waitFor(() => existsSync(path.join(workDir, 'gate-armed')), 'gate-armed');
          signalChild(child, 'SIGSTOP');

          const attemptsBefore = await store.listAttemptsByReplyKey(key);
          expect(attemptsBefore).toHaveLength(1);
          const attempt1 = attemptsBefore[0]!;
          expect(attempt1.state).toBe('submitted');

          // The competitor's whole sequence is refused, exactly as
          // at the later suspension point (scenario 4e).
          const competitorSink = new CountingSink();
          const competitor = new OpenWaOutboundDeliverer({
            store,
            sink: competitorSink,
            claimLeaseMs: 1,
            submissionLeaseMs: 1,
          });
          const sweep = await competitor.recoverStale({ organizationId: ORG });
          expect(sweep.settledUncertain.filter((r) => r.replyKey === key)).toEqual([]);
          expect(
            await competitor.resolveUncertain(attempt1.deliveryId, {
              outcome: 'not_submitted',
              evidence: {
                source: 'gateway_session_history',
                reference: 'gateway-history:competitor:absent',
              },
            })
          ).toBe(false);
          const drive = await competitor.deliver(deliverInput(key));
          expect(drive.kind).toBe('in_progress');
          expect(competitorSink.calls).toBe(0);
          expect(await store.listAttemptsByReplyKey(key)).toHaveLength(1);
          expect(sinkEnterCount(sinkLog)).toBe(0);

          // Resume: revalidation finds the attempt untouched, and
          // the child performs the delivery's only send.
          writeFileSync(path.join(workDir, 'gate-release'), 'go');
          signalChild(child, 'SIGCONT');
          const childOutcome = await outcome;
          expect(childOutcome.kind).toBe('confirmed');
          expect(sinkEnterCount(sinkLog)).toBe(1);
          const attempts = await store.listAttemptsByReplyKey(key);
          expect(attempts).toHaveLength(1);
          expect(attempts[0]?.state).toBe('confirmed');
          expect(attempts[0]?.providerMessageId).toBe(`wamid.child.${key}`);
        } finally {
          signalChild(child, 'SIGKILL');
        }
      },
      120_000
    );

    it(
      '5. dispatch ownership lifecycle: exclusive across connections, verifiable, freed by release and by session destruction',
      async () => {
        const key = replyKey('ownership-lifecycle');
        const first = await store.acquireDispatchOwnership(key);
        expect(first).not.toBeNull();
        expect(await first!.verify()).toBe(true);

        // Exclusive: no other store/connection can acquire while held.
        const rival = new PostgresOpenWaOutboundDeliveryStore(pool);
        expect(await rival.acquireDispatchOwnership(key)).toBeNull();

        // Release frees it, and the released handle no longer verifies.
        await first!.release();
        expect(await first!.verify()).toBe(false);
        const second = await rival.acquireDispatchOwnership(key);
        expect(second).not.toBeNull();
        expect(await second!.verify()).toBe(true);
        expect(await store.acquireDispatchOwnership(key)).toBeNull();

        // Session destruction frees it: terminate the backend that
        // holds the lock (identified via its dedicated pool's
        // application name), and ownership becomes acquirable while
        // the dead handle's verify() reports not-owned.
        const dedicatedPool = new Pool({
          connectionString: DATABASE_URL,
          application_name: 'fencing-v2-ownership-victim',
        });
        // Terminating the victim backend surfaces an idle-client
        // error on the pool; without a listener Node raises it as
        // an uncaught exception even though it is expected here.
        dedicatedPool.on('error', () => undefined);
        try {
          const dedicatedStore = new PostgresOpenWaOutboundDeliveryStore(dedicatedPool);
          await second!.release();
          const victim = await dedicatedStore.acquireDispatchOwnership(key);
          expect(victim).not.toBeNull();
          expect(await victim!.verify()).toBe(true);
          const { rows } = await pool.query(
            `SELECT l.pid AS pid FROM pg_catalog.pg_locks l
               JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
              WHERE l.locktype = 'advisory' AND l.granted
                AND a.application_name = 'fencing-v2-ownership-victim'`
          );
          expect(rows.length).toBeGreaterThan(0);
          for (const row of rows) {
            await pool.query('SELECT pg_terminate_backend($1)', [row.pid]);
          }
          await waitForAsync(async () => {
            const probe = await store.acquireDispatchOwnership(key);
            if (!probe) return false;
            await probe.release();
            return true;
          }, 'ownership freed by backend termination');
          expect(await victim!.verify()).toBe(false);
          // Releasing a dead handle is a no-op, never an error.
          await victim!.release();
        } finally {
          await dedicatedPool.end();
        }
      },
      120_000
    );

    it(
      '4f. SIGSTOP mid-sink: reconciliation cannot preempt, late confirmation is refused, exactly one send',
      async () => {
        const key = replyKey('sigstop-mid-sink');
        const workDir = mkdtempSync(path.join(tmpdir(), 'fencing-sink-'));
        const sinkLog = path.join(workDir, 'sink.log');
        const { child, outcome } = spawnFencingChild('deliver-slow-sink', key, workDir, sinkLog);
        try {
          // The child's provider call is in flight. Freeze the
          // process mid-call.
          await waitFor(() => sinkEnterCount(sinkLog) === 1, 'sink entry');
          signalChild(child, 'SIGSTOP');

          const attemptsBefore = await store.listAttemptsByReplyKey(key);
          const attempt = attemptsBefore[0]!;
          expect(attempt.state).toBe('submitted');

          // Reconciliation cannot preempt an in-flight dispatch.
          const preemptive = await Promise.all(
            Array.from({ length: 3 }, (_, i) =>
              store.resolveUncertain(
                attempt.deliveryId,
                i % 2 === 0
                  ? { outcome: 'confirmed', providerMessageId: `wamid.preempt.${i}` }
                  : { outcome: 'not_submitted' },
                Date.now()
              )
            )
          );
          expect(preemptive).toEqual([false, false, false]);

          // Recovery settles the stale submission to uncertain while
          // the worker is frozen.
          expect(
            await store.settleStaleSubmission(
              attempt.deliveryId,
              attempt.submittedAtMs as number,
              'submission_outcome_unrecorded',
              Date.now()
            )
          ).toBe(true);

          // Resume: the sink returns success, but the worker's
          // confirmation is refused (the attempt is uncertain now),
          // and the honest outcome is submission_uncertain.
          writeFileSync(path.join(workDir, 'sink-release'), 'go');
          signalChild(child, 'SIGCONT');
          const childOutcome = await outcome;
          expect(childOutcome.kind).toBe('submission_uncertain');
          expect(sinkEnterCount(sinkLog)).toBe(1);

          // Explicit resolution with the provider id the sink
          // actually returned confirms the SAME attempt; no second
          // attempt was ever created and nothing was resent.
          expect(
            await store.resolveUncertain(
              attempt.deliveryId,
              { outcome: 'confirmed', providerMessageId: `wamid.child.${key}` },
              Date.now()
            )
          ).toBe(true);
          const attempts = await store.listAttemptsByReplyKey(key);
          expect(attempts).toHaveLength(1);
          expect(attempts[0]?.state).toBe('confirmed');
          expect(attempts[0]?.providerMessageId).toBe(`wamid.child.${key}`);
        } finally {
          signalChild(child, 'SIGKILL');
        }
      },
      120_000
    );
  }
);
