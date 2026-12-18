/**
 * @file openwa-outbound-dispatch-fencing.child.ts
 * @description Child-process fixture for the dispatch-boundary
 * fencing tests — NOT a test file and never imported by the suite.
 * The parent test spawns this process with tsx, lets it run the
 * REAL OpenWaOutboundDeliverer against the REAL PostgreSQL store,
 * and then suspends it (SIGSTOP) at adversarial points while the
 * parent manipulates the persisted state (stale-settlement,
 * resolution, successor attempts). What the child does after
 * SIGCONT — above all whether its sink is ever invoked — is decided
 * by the persisted rows and the deliverer's fencing, not by
 * anything in the child's memory.
 *
 * Modes (argv[2]):
 *   deliver-gated     The store wrapper pauses AFTER a successful
 *                     beginSubmission (the durable dispatch
 *                     authorization) and BEFORE returning to the
 *                     deliverer — the exact dispatch boundary. It
 *                     writes `gate-armed` into CHILD_WORK_DIR and
 *                     waits for `gate-release` to appear. This
 *                     models a worker suspended between acquiring
 *                     submission authorization and calling the sink.
 *   deliver-slow-sink The sink writes SINK-ENTER (with its provider
 *                     message id) to the sink log, then waits for
 *                     `sink-release` in CHILD_WORK_DIR before
 *                     returning — an in-flight provider call the
 *                     parent can freeze with SIGSTOP mid-flight.
 *   deliver-gated-presink (v2) The sink wrapper pauses BEFORE the
 *                     gateway invocation is effected (before
 *                     SINK-ENTER is appended): at that point the
 *                     deliverer has completed BOTH final
 *                     verifications (persisted-state re-read and
 *                     dispatch-ownership verify) and is suspended
 *                     immediately before the external send. It
 *                     writes `presink-armed` into CHILD_WORK_DIR
 *                     and waits for `presink-release`. The parent
 *                     additionally SIGSTOPs the process, so the
 *                     suspension is a genuine process suspension
 *                     at exactly the point ChatGPT's v2 adversarial
 *                     scenario specifies.
 *
 * The sink is a file-appending fake: every invocation appends one
 * line to CHILD_SINK_LOG, so the parent can count EXTERNAL sends
 * across processes. No live sends; the production sink stays
 * disabled.
 *
 * Env: OPENWA_OUTBOX_TEST_DATABASE_URL, CHILD_REPLY_KEY,
 * CHILD_CLAIM_TOKEN, CHILD_ORGANIZATION_ID, CHILD_CONNECTION_ID,
 * CHILD_CONVERSATION_ID, CHILD_RECIPIENT, CHILD_BODY,
 * CHILD_WORK_DIR, CHILD_SINK_LOG.
 */

import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { OpenWaOutboundDeliverer } from './openwa-outbound-lifecycle.js';
import { PostgresOpenWaOutboundDeliveryStore } from './openwa-outbound-store-postgres.js';
import type {
  OpenWaOutboundDeliveryStore,
  OpenWaReplySink,
} from './openwa-types.js';

const WORK_DIR = process.env.CHILD_WORK_DIR as string;
const SINK_LOG = process.env.CHILD_SINK_LOG as string;

async function waitForFile(file: string, label: string): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * Delegating store whose beginSubmission, once the real RPC has
 * succeeded, pauses at the dispatch boundary until released. The
 * pause happens AFTER the authorization exists in the database and
 * BEFORE the deliverer can reach the sink — precisely the window in
 * which a suspended worker could otherwise go on to send on a stale
 * in-memory authorization.
 */
class GatedBeginStore implements OpenWaOutboundDeliveryStore {
  constructor(private inner: PostgresOpenWaOutboundDeliveryStore) {}

  prepare(input: Parameters<OpenWaOutboundDeliveryStore['prepare']>[0]) {
    return this.inner.prepare(input);
  }
  claim(deliveryId: string, claimToken: string, nowMs: number) {
    return this.inner.claim(deliveryId, claimToken, nowMs);
  }
  async beginSubmission(deliveryId: string, claimToken: string, nowMs: number) {
    const begun = await this.inner.beginSubmission(deliveryId, claimToken, nowMs);
    if (begun) {
      writeFileSync(path.join(WORK_DIR, 'gate-armed'), deliveryId);
      await waitForFile(path.join(WORK_DIR, 'gate-release'), 'gate-release');
    }
    return begun;
  }
  confirm(deliveryId: string, claimToken: string, providerMessageId: string | null, nowMs: number) {
    return this.inner.confirm(deliveryId, claimToken, providerMessageId, nowMs);
  }
  failBeforeSubmission(deliveryId: string, claimToken: string, errorCategory: string, nowMs: number) {
    return this.inner.failBeforeSubmission(deliveryId, claimToken, errorCategory, nowMs);
  }
  markUncertain(deliveryId: string, claimToken: string, errorCategory: string, nowMs: number) {
    return this.inner.markUncertain(deliveryId, claimToken, errorCategory, nowMs);
  }
  releaseClaim(deliveryId: string, claimToken: string, nowMs: number) {
    return this.inner.releaseClaim(deliveryId, claimToken, nowMs);
  }
  releaseStaleClaim(deliveryId: string, claimedAtOrBeforeMs: number, nowMs: number) {
    return this.inner.releaseStaleClaim(deliveryId, claimedAtOrBeforeMs, nowMs);
  }
  settleStaleSubmission(deliveryId: string, submittedAtOrBeforeMs: number, errorCategory: string, nowMs: number) {
    return this.inner.settleStaleSubmission(deliveryId, submittedAtOrBeforeMs, errorCategory, nowMs);
  }
  resolveUncertain(
    deliveryId: string,
    resolution: Parameters<OpenWaOutboundDeliveryStore['resolveUncertain']>[1],
    nowMs: number
  ) {
    return this.inner.resolveUncertain(deliveryId, resolution, nowMs);
  }
  getById(deliveryId: string) {
    return this.inner.getById(deliveryId);
  }
  getLatestByReplyKey(replyKey: string) {
    return this.inner.getLatestByReplyKey(replyKey);
  }
  listAttemptsByReplyKey(replyKey: string) {
    return this.inner.listAttemptsByReplyKey(replyKey);
  }
  listByStates(organizationId: string, states: Parameters<OpenWaOutboundDeliveryStore['listByStates']>[1]) {
    return this.inner.listByStates(organizationId, states);
  }
  acquireDispatchOwnership(replyKey: string) {
    return this.inner.acquireDispatchOwnership(replyKey);
  }
}

class FileSink implements OpenWaReplySink {
  constructor(private slow: boolean) {}

  async deliverAutomatedReply(input: {
    replyKey: string;
  }): Promise<{ providerMessageId: string | null }> {
    const providerMessageId = `wamid.child.${input.replyKey}`;
    appendFileSync(SINK_LOG, `SINK-ENTER ${providerMessageId}\n`);
    if (this.slow) {
      await waitForFile(path.join(WORK_DIR, 'sink-release'), 'sink-release');
    }
    appendFileSync(SINK_LOG, `SINK-EXIT ${providerMessageId}\n`);
    return { providerMessageId };
  }
}

/**
 * The v2 pre-sink gate: the deliverer has completed its final
 * persisted-state verification AND its dispatch-ownership
 * verification and is suspended immediately before the gateway
 * invocation is effected (SINK-ENTER). Nothing about the send has
 * happened yet; whether it ever happens is decided by the
 * persisted state and the ownership the parent process can (or
 * cannot) acquire while this process is frozen.
 */
class PresinkGatedSink implements OpenWaReplySink {
  async deliverAutomatedReply(input: {
    replyKey: string;
  }): Promise<{ providerMessageId: string | null }> {
    const providerMessageId = `wamid.child.${input.replyKey}`;
    writeFileSync(path.join(WORK_DIR, 'presink-armed'), providerMessageId);
    await waitForFile(path.join(WORK_DIR, 'presink-release'), 'presink-release');
    appendFileSync(SINK_LOG, `SINK-ENTER ${providerMessageId}\n`);
    appendFileSync(SINK_LOG, `SINK-EXIT ${providerMessageId}\n`);
    return { providerMessageId };
  }
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  const url = process.env.OPENWA_OUTBOX_TEST_DATABASE_URL;
  if (!url) throw new Error('OPENWA_OUTBOX_TEST_DATABASE_URL is required');
  const pool = new Pool({ connectionString: url });
  const pgStore = new PostgresOpenWaOutboundDeliveryStore(pool);
  const token = process.env.CHILD_CLAIM_TOKEN as string;

  let store: OpenWaOutboundDeliveryStore = pgStore;
  let sink: OpenWaReplySink;
  if (mode === 'deliver-gated') {
    store = new GatedBeginStore(pgStore);
    sink = new FileSink(false);
  } else if (mode === 'deliver-slow-sink') {
    sink = new FileSink(true);
  } else if (mode === 'deliver-gated-presink') {
    sink = new PresinkGatedSink();
  } else {
    throw new Error(`unknown child mode: ${mode}`);
  }

  const deliverer = new OpenWaOutboundDeliverer({
    store,
    sink,
    newClaimToken: () => token,
  });
  const outcome = await deliverer.deliver({
    organizationId: process.env.CHILD_ORGANIZATION_ID as string,
    connectionId: process.env.CHILD_CONNECTION_ID as string,
    conversationId: process.env.CHILD_CONVERSATION_ID as string,
    to: process.env.CHILD_RECIPIENT as string,
    body: process.env.CHILD_BODY as string,
    replyKey: process.env.CHILD_REPLY_KEY as string,
  });
  process.stdout.write(`OUTCOME ${outcome.kind} ${outcome.record.deliveryId}\n`);
  await pool.end();
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(`child failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
