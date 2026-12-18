/**
 * @file openwa-outbound-store-postgres.child.ts
 * @description Child-process fixture for the PostgreSQL outbox
 * integration tests — NOT a test file and never imported by the
 * suite. The parent test spawns this process with tsx, lets it walk
 * a delivery part-way through the lifecycle against the real
 * database, then KILLS it mid-lifecycle (SIGKILL). Recovery is then
 * exercised from a brand-new process/store, proving the persisted
 * state — not anything in the dead process's memory — decides what
 * may happen next.
 *
 * Modes (argv[2]):
 *   claim-and-hold   prepare + claim, print READY, then wait forever.
 *   submit-and-hold  prepare + claim + beginSubmission, print READY,
 *                    then wait forever (the provider call is never
 *                    answered: the record sits in 'submitted').
 *
 * Env: OPENWA_OUTBOX_TEST_DATABASE_URL, plus CHILD_REPLY_KEY,
 * CHILD_CLAIM_TOKEN, CHILD_ORGANIZATION_ID, CHILD_CONNECTION_ID,
 * CHILD_CONVERSATION_ID, CHILD_RECIPIENT, CHILD_BODY.
 */

import { Pool } from 'pg';
import { PostgresOpenWaOutboundDeliveryStore } from './openwa-outbound-store-postgres.js';

async function main(): Promise<void> {
  const mode = process.argv[2];
  const url = process.env.OPENWA_OUTBOX_TEST_DATABASE_URL;
  if (!url) throw new Error('OPENWA_OUTBOX_TEST_DATABASE_URL is required');
  const pool = new Pool({ connectionString: url });
  const store = new PostgresOpenWaOutboundDeliveryStore(pool);
  const nowMs = Date.now();
  const { record } = await store.prepare({
    organizationId: process.env.CHILD_ORGANIZATION_ID as string,
    connectionId: process.env.CHILD_CONNECTION_ID as string,
    conversationId: process.env.CHILD_CONVERSATION_ID as string,
    to: process.env.CHILD_RECIPIENT as string,
    body: process.env.CHILD_BODY as string,
    replyKey: process.env.CHILD_REPLY_KEY as string,
    nowMs,
  });
  const token = process.env.CHILD_CLAIM_TOKEN as string;
  const claimed = await store.claim(record.deliveryId, token, nowMs + 1);
  if (!claimed) throw new Error('child could not claim its prepared delivery');
  if (mode === 'submit-and-hold') {
    const begun = await store.beginSubmission(record.deliveryId, token, nowMs + 2);
    if (!begun) throw new Error('child could not begin submission');
  } else if (mode !== 'claim-and-hold') {
    throw new Error(`unknown child mode: ${mode}`);
  }
  process.stdout.write(`READY ${record.deliveryId}\n`);
  // Hold the lifecycle open until the parent kills this process.
  setInterval(() => undefined, 60_000);
}

main().catch((err) => {
  process.stderr.write(`child failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
