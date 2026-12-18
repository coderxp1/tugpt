/**
 * @file openwa-outbound-store-postgres.test.ts
 * @description Integration tests for PostgresOpenWaOutboundDeliveryStore
 * against a REAL local PostgreSQL (migration 20261129000050 applied on
 * the current chain). These tests are the persistence proof the
 * in-memory store could never give:
 *
 *   - state survives a genuine process restart: a child process is
 *     spawned, walks a delivery into 'claimed' / 'submitted', and is
 *     SIGKILLed mid-lifecycle; a new process recovers from the
 *     persisted rows alone;
 *   - simultaneous claims from multiple database connections yield
 *     exactly one owner;
 *   - claim fencing lives in the database: a stale worker holding an
 *     old claim token cannot transition a delivery after re-claim;
 *   - duplicate webhook ingestion is deduplicated by the persisted
 *     ingest path, and duplicate delivery drives never double-send;
 *   - concurrent reconciliation resolves an uncertain delivery
 *     exactly once.
 *
 * The suite is skipped unless OPENWA_OUTBOX_TEST_DATABASE_URL points
 * at a database with the full migration chain applied. The provider
 * sink is a counting fake — no live sends, outbound stays disabled.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  OpenWaOutboundDeliverer,
  computeOpenWaDeliveryId,
} from './openwa-outbound-lifecycle.js';
import { PostgresOpenWaOutboundDeliveryStore } from './openwa-outbound-store-postgres.js';
import type { OpenWaReplySink } from './openwa-types.js';

const DATABASE_URL = process.env.OPENWA_OUTBOX_TEST_DATABASE_URL;

const ORG = 'aaaaaaaa-7d50-0000-0000-000000000001';
const PROFILE = 'bbbbbbbb-7d50-0000-0000-000000000001';
const CONNECTION = 'cccccccc-7d50-0000-0000-000000000001';
const CONVERSATION = 'eeeeeeee-7d50-0000-0000-000000000001';
const USER = 'b0000000-7d50-0000-0000-000000000001';

function replyKey(label: string): string {
  return `test-${label}-${randomUUID()}`;
}

class CountingSink implements OpenWaReplySink {
  calls = 0;
  private readonly instance = randomUUID();
  async deliverAutomatedReply(): Promise<{ providerMessageId: string | null }> {
    this.calls += 1;
    // Unique per sink instance: provider message ids are unique per
    // organization in the persisted store, exactly as a real
    // provider's ids would be.
    return { providerMessageId: `wamid.test.${this.instance}.${this.calls}` };
  }
}

describe.skipIf(!DATABASE_URL)(
  'PostgresOpenWaOutboundDeliveryStore (real PostgreSQL)',
  { timeout: 60_000 },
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

  function prepareInput(key: string) {
    return {
      organizationId: ORG,
      connectionId: CONNECTION,
      conversationId: CONVERSATION,
      to: '+34611220099',
      body: 'Hola, gracias por tu mensaje.',
      replyKey: key,
      nowMs: Date.now(),
    };
  }

  it('runs the full lifecycle and writes an immutable audit history', async () => {
    const key = replyKey('lifecycle');
    const now = Date.now();
    const { record, created } = await store.prepare(prepareInput(key));
    expect(created).toBe(true);
    expect(record.state).toBe('prepared');
    expect(record.deliveryId).toBe(computeOpenWaDeliveryId(key, 1));

    expect(await store.claim(record.deliveryId, 'token-a', now + 1)).toBe(true);
    expect(await store.beginSubmission(record.deliveryId, 'token-a', now + 2)).toBe(true);
    expect(
      await store.confirm(record.deliveryId, 'token-a', `wamid.lifecycle.${randomUUID()}`, now + 3)
    ).toBe(true);

    const final = await store.getById(record.deliveryId);
    expect(final?.state).toBe('confirmed');
    expect(final?.providerMessageId).toMatch(/^wamid\.lifecycle\./);
    expect(final?.claimToken).toBeNull();

    const { rows } = await pool.query(
      `SELECT from_state, to_state FROM public.whatsapp_outbound_delivery_transitions
        WHERE delivery_id = $1 ORDER BY id`,
      [record.deliveryId]
    );
    expect(rows.map((r) => `${r.from_state}->${r.to_state}`)).toEqual([
      'null->prepared',
      'prepared->claimed',
      'claimed->submitted',
      'submitted->confirmed',
    ]);

    // The history is immutable: UPDATE and DELETE are refused.
    await expect(
      pool.query(
        `UPDATE public.whatsapp_outbound_delivery_transitions SET to_state = 'prepared'
          WHERE delivery_id = $1`,
        [record.deliveryId]
      )
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query(
        `DELETE FROM public.whatsapp_outbound_delivery_transitions WHERE delivery_id = $1`,
        [record.deliveryId]
      )
    ).rejects.toThrow(/append-only/);
  });

  it('prepare is idempotent and a failed attempt yields a linked successor', async () => {
    const key = replyKey('reprepare');
    const now = Date.now();
    const first = await store.prepare(prepareInput(key));
    const again = await store.prepare(prepareInput(key));
    expect(again.created).toBe(false);
    expect(again.record.deliveryId).toBe(first.record.deliveryId);

    await store.claim(first.record.deliveryId, 'tok', now + 1);
    await store.beginSubmission(first.record.deliveryId, 'tok', now + 2);
    await store.failBeforeSubmission(first.record.deliveryId, 'tok', 'validation', now + 3);

    const successor = await store.prepare(prepareInput(key));
    expect(successor.created).toBe(true);
    expect(successor.record.attemptNo).toBe(2);
    expect(successor.record.previousDeliveryId).toBe(first.record.deliveryId);
    expect(successor.record.deliveryId).toBe(computeOpenWaDeliveryId(key, 2));

    const attempts = await store.listAttemptsByReplyKey(key);
    expect(attempts.map((a) => a.attemptNo)).toEqual([1, 2]);
  });

  it('simultaneous claims from multiple connections yield exactly one owner', async () => {
    const key = replyKey('claim-race');
    const { record } = await store.prepare(prepareInput(key));
    const clients: PoolClient[] = await Promise.all(
      Array.from({ length: 8 }, () => pool.connect())
    );
    try {
      const results = await Promise.all(
        clients.map((client, i) =>
          new PostgresOpenWaOutboundDeliveryStore(client).claim(
            record.deliveryId,
            `racer-${i}`,
            Date.now()
          )
        )
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      const winner = await store.getById(record.deliveryId);
      expect(winner?.state).toBe('claimed');
      expect(winner?.claimToken).toBe(`racer-${results.indexOf(true)}`);
    } finally {
      clients.forEach((c) => c.release());
    }
  });

  it('simultaneous prepares create exactly one attempt', async () => {
    const key = replyKey('prepare-race');
    const clients: PoolClient[] = await Promise.all(
      Array.from({ length: 8 }, () => pool.connect())
    );
    try {
      const results = await Promise.all(
        clients.map((client) =>
          new PostgresOpenWaOutboundDeliveryStore(client).prepare(prepareInput(key))
        )
      );
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect(new Set(results.map((r) => r.record.deliveryId)).size).toBe(1);
      const attempts = await store.listAttemptsByReplyKey(key);
      expect(attempts).toHaveLength(1);
    } finally {
      clients.forEach((c) => c.release());
    }
  });

  it('fences a stale worker: an old claim token cannot transition after re-claim', async () => {
    const key = replyKey('fencing');
    const now = Date.now();
    const { record } = await store.prepare(prepareInput(key));
    // Worker A claims, then goes silent past its lease.
    expect(await store.claim(record.deliveryId, 'token-A', now)).toBe(true);
    // Recovery releases the stale claim; worker B re-claims.
    expect(await store.releaseStaleClaim(record.deliveryId, now, now + 1_000)).toBe(true);
    expect(await store.claim(record.deliveryId, 'token-B', now + 2_000)).toBe(true);
    expect(await store.beginSubmission(record.deliveryId, 'token-B', now + 3_000)).toBe(true);
    // Worker A wakes up with its old token: every transition is refused.
    expect(await store.beginSubmission(record.deliveryId, 'token-A', now + 4_000)).toBe(false);
    expect(await store.confirm(record.deliveryId, 'token-A', 'wamid.stale', now + 4_000)).toBe(false);
    expect(
      await store.failBeforeSubmission(record.deliveryId, 'token-A', 'late', now + 4_000)
    ).toBe(false);
    expect(await store.markUncertain(record.deliveryId, 'token-A', 'late', now + 4_000)).toBe(false);
    expect(await store.releaseClaim(record.deliveryId, 'token-A', now + 4_000)).toBe(false);
    // The provider id of the stale worker was never reconciled.
    const mid = await store.getById(record.deliveryId);
    expect(mid?.state).toBe('submitted');
    expect(mid?.providerMessageId).toBeNull();
    // Worker B, the legitimate owner, confirms.
    expect(await store.confirm(record.deliveryId, 'token-B', `wamid.owner.${randomUUID()}`, now + 5_000)).toBe(true);
  });

  it('provider message ids reconcile onto at most one delivery per organization', async () => {
    const now = Date.now();
    const a = await store.prepare(prepareInput(replyKey('recon-a')));
    const b = await store.prepare(prepareInput(replyKey('recon-b')));
    for (const attempt of [a.record, b.record]) {
      await store.claim(attempt.deliveryId, `tok-${attempt.attemptNo}`, now + 1);
      await store.beginSubmission(attempt.deliveryId, `tok-${attempt.attemptNo}`, now + 2);
    }
    const sharedId = `wamid.shared.${randomUUID()}`;
    expect(await store.confirm(a.record.deliveryId, 'tok-1', sharedId, now + 3)).toBe(true);
    await expect(
      store.confirm(b.record.deliveryId, 'tok-1', sharedId, now + 4)
    ).rejects.toThrow(/whatsapp_outbound_deliveries_provider_message_unique/);
  });

  it('concurrent reconciliation resolves an uncertain delivery exactly once', async () => {
    const key = replyKey('recon-race');
    const now = Date.now();
    const { record } = await store.prepare(prepareInput(key));
    await store.claim(record.deliveryId, 'tok', now + 1);
    await store.beginSubmission(record.deliveryId, 'tok', now + 2);
    await store.markUncertain(record.deliveryId, 'tok', 'ambiguous', now + 3);

    const raceTag = randomUUID();
    const clients: PoolClient[] = await Promise.all(
      Array.from({ length: 6 }, () => pool.connect())
    );
    try {
      const outcomes = await Promise.all(
        clients.map((client, i) =>
          new PostgresOpenWaOutboundDeliveryStore(client).resolveUncertain(
            record.deliveryId,
            i % 2 === 0
              ? { outcome: 'confirmed', providerMessageId: `wamid.race.${raceTag}.${i}` }
              : { outcome: 'not_submitted' },
            now + 4
          )
        )
      );
      expect(outcomes.filter(Boolean)).toHaveLength(1);
      const final = await store.getById(record.deliveryId);
      const winnerIndex = outcomes.indexOf(true);
      if (winnerIndex % 2 === 0) {
        expect(final?.state).toBe('confirmed');
        expect(final?.providerMessageId).toBe(`wamid.race.${raceTag}.${winnerIndex}`);
        expect(final?.resolution).toBe('confirmed_with_provider_evidence');
      } else {
        expect(final?.state).toBe('failed_before_submission');
        expect(final?.resolution).toBe('not_submitted');
      }
    } finally {
      clients.forEach((c) => c.release());
    }
  });

  it('duplicate webhook ingestion is deduplicated by the persisted ingest path', async () => {
    const eventKey = `evt-${randomUUID()}`;
    const hash =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const ingest = (payloadHash: string) =>
      pool.query(
        `SELECT is_new FROM public.ingest_whatsapp_message_event(
           'conn-outbox-test', 'openwa', $1, 'message', $2, $3,
           '+34611220099', 'text', 'Hola', now(), NULL)`,
        [eventKey, payloadHash, eventKey]
      );
    const first = await ingest(hash);
    expect(first.rows[0].is_new).toBe(true);
    const duplicate = await ingest(hash);
    expect(duplicate.rows[0].is_new).toBe(false);
    // Same key, different content: a mismatch, never a silent overwrite.
    await expect(
      ingest('fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210')
    ).rejects.toThrow(/EVENT_KEY_PAYLOAD_MISMATCH/);
  });

  it('duplicate delivery drives against the persisted store never double-send', async () => {
    const sink = new CountingSink();
    const deliverer = new OpenWaOutboundDeliverer({ store, sink });
    const input = {
      organizationId: ORG,
      connectionId: CONNECTION,
      conversationId: CONVERSATION,
      to: '+34611220099',
      body: 'Hola de nuevo.',
      replyKey: replyKey('dup-drive'),
    };
    const first = await deliverer.deliver(input);
    expect(first.kind).toBe('confirmed');
    const second = await deliverer.deliver(input);
    expect(second.kind).toBe('already_confirmed');
    expect(sink.calls).toBe(1);
  });

  // -- Genuine process restart -------------------------------------------

  function spawnChild(
    mode: 'claim-and-hold' | 'submit-and-hold',
    key: string,
    token: string
  ): Promise<{ child: ChildProcess; deliveryId: string }> {
    const childPath = path.join(__dirname, 'openwa-outbound-store-postgres.child.ts');
    const workerDir = path.resolve(__dirname, '..', '..');
    const child = spawn(path.join(workerDir, 'node_modules', '.bin', 'tsx'), [childPath, mode], {
      cwd: workerDir,
      env: {
        ...process.env,
        OPENWA_OUTBOX_TEST_DATABASE_URL: DATABASE_URL,
        CHILD_REPLY_KEY: key,
        CHILD_CLAIM_TOKEN: token,
        CHILD_ORGANIZATION_ID: ORG,
        CHILD_CONNECTION_ID: CONNECTION,
        CHILD_CONVERSATION_ID: CONVERSATION,
        CHILD_RECIPIENT: '+34611220099',
        CHILD_BODY: 'Mensaje de prueba.',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(
        () => reject(new Error(`child ${mode} did not become ready; out=${out}`)),
        60_000
      );
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString();
        const match = out.match(/READY (\S+)/);
        if (match) {
          clearTimeout(timer);
          resolve({ child, deliveryId: match[1] as string });
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`child ${mode} exited early with code ${code}; out=${out}`));
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  it(
    'recovers a claimed delivery after the claiming process is killed',
    async () => {
      const key = replyKey('restart-claimed');
      const { child, deliveryId } = await spawnChild('claim-and-hold', key, 'child-token');
      child.kill('SIGKILL');
      await new Promise((r) => child.on('exit', r));

      // A brand-new store (new pool, new process state) sees only the
      // persisted row: claimed, submission never initiated.
      const freshPool = new Pool({ connectionString: DATABASE_URL });
      try {
        const freshStore = new PostgresOpenWaOutboundDeliveryStore(freshPool);
        const persisted = await freshStore.getById(deliveryId);
        expect(persisted?.state).toBe('claimed');
        expect(persisted?.claimToken).toBe('child-token');

        const sink = new CountingSink();
        const deliverer = new OpenWaOutboundDeliverer({
          store: freshStore,
          sink,
          now: () => Date.now() + 10 * 60_000,
          claimLeaseMs: 60_000,
          submissionLeaseMs: 60_000,
        });
        const outcome = await deliverer.deliver({
          organizationId: ORG,
          connectionId: CONNECTION,
          conversationId: CONVERSATION,
          to: '+34611220099',
          body: 'Mensaje de prueba.',
          replyKey: key,
        });
        expect(outcome.kind).toBe('confirmed');
        expect(sink.calls).toBe(1);
      } finally {
        await freshPool.end();
      }
    },
    90_000
  );

  it(
    'settles a submitted delivery to uncertain after the submitting process is killed, and never resends',
    async () => {
      const key = replyKey('restart-submitted');
      const { child, deliveryId } = await spawnChild('submit-and-hold', key, 'child-token');
      child.kill('SIGKILL');
      await new Promise((r) => child.on('exit', r));

      const freshPool = new Pool({ connectionString: DATABASE_URL });
      try {
        const freshStore = new PostgresOpenWaOutboundDeliveryStore(freshPool);
        const persisted = await freshStore.getById(deliveryId);
        expect(persisted?.state).toBe('submitted');

        const sink = new CountingSink();
        const deliverer = new OpenWaOutboundDeliverer({
          store: freshStore,
          sink,
          now: () => Date.now() + 10 * 60_000,
          claimLeaseMs: 60_000,
          submissionLeaseMs: 60_000,
        });
        const sweep = await deliverer.recoverStale({ organizationId: ORG });
        expect(sweep.settledUncertain.map((r) => r.deliveryId)).toContain(deliveryId);

        // A redelivery drive must NOT call the provider again: the
        // absence of a provider response is not proof of non-delivery.
        const outcome = await deliverer.deliver({
          organizationId: ORG,
          connectionId: CONNECTION,
          conversationId: CONVERSATION,
          to: '+34611220099',
          body: 'Mensaje de prueba.',
          replyKey: key,
        });
        expect(outcome.kind).toBe('submission_uncertain');
        expect(sink.calls).toBe(0);

        // Explicit resolution with provider evidence confirms the
        // SAME attempt.
        expect(
          await deliverer.resolveUncertain(deliveryId, {
            outcome: 'confirmed',
            providerMessageId: `wamid.recovered.${randomUUID()}`,
          })
        ).toBe(true);
        const final = await freshStore.getById(deliveryId);
        expect(final?.state).toBe('confirmed');
        expect(final?.providerMessageId).toMatch(/^wamid\.recovered\./);
      } finally {
        await freshPool.end();
      }
    },
    90_000
  );
});
