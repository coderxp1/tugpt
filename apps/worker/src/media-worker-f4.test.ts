import { describe, it, expect, vi } from 'vitest';
import { MediaWorker } from '../src/media-worker';

/**
 * F4 enforcement in the ComfyUI lane (ChatGPT review ruling).
 *
 * This lane previously submitted FIRST and recorded afterwards: a
 * crash between the ComfyUI submit and the prompt_id record left a
 * render the redelivery resubmitted — a duplicate, double-counted
 * generation. The mandated sequence now applies: arm (intent +
 * idempotency identity + reconciliation-pending stamp in one
 * durable write, verified by re-read) → single-use submit → record.
 *
 * Crash points under test:
 *   1. BEFORE the transition (begin RPC fails): ComfyUI is never
 *      called and the queue message is left unsettled — the job was
 *      never armed, so a redelivery may arm it fresh.
 *   2. Arm write that never persists: the verification re-read
 *      refuses — ComfyUI is never called.
 *   3. AFTER the transition, BEFORE the submission (armed attempt,
 *      no prompt_id): the next delivery submits NOTHING — the job
 *      enters submission_uncertain.
 *   4. Ambiguous submit (submitPrompt throws after the prompt may
 *      have been queued): exactly one submit, uncertain, and a
 *      later delivery still submits nothing.
 *   5. Happy path ordering: begin_media_submission precedes the
 *      ComfyUI submit, which precedes the prompt_id record.
 *   6. Startup recovery: an armed-unrecorded job found by the
 *      recovery scan is routed to submission_uncertain.
 */

const JOB_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const MSG_ID = 42n;

function makeJobRow(overrides: Record<string, unknown> = {}) {
  return {
    id: JOB_ID,
    organization_id: ORG_ID,
    kind: 'image',
    status: 'processing',
    prompt: 'a test image',
    params: { lane: 'lightning', width: 1024, height: 1024, seed: 1234 },
    prompt_id: null,
    attempts: 1,
    result_path: null,
    pgmq_msg_id: 42,
    submission_attempt: null,
    ...overrides,
  };
}

function makeQueueMessage() {
  return {
    msgId: MSG_ID,
    readCt: 1,
    payload: { mediaJobId: JOB_ID },
    enqueuedAt: '2026-01-01T00:00:00Z',
    vt: '2026-01-01T00:10:00Z',
  };
}

const ARMED_ATTEMPT = {
  endpointId: 'comfyui', toolName: 'submitPrompt', capability: 'comfyui.image',
  args: { prompt: 'a test image' },
  submissionState: 'reconciliation_pending', reconciliationPending: true,
  idempotencyIdentity: `media-job:${JOB_ID}:1`,
  attempted_at: '2026-01-01T00:01:00Z', attempt_no: 1, authorized_resubmit: false,
};

interface ClientOpts {
  row?: Record<string, unknown>;
  failBegin?: boolean;
  persistBegin?: boolean;
  failRecordTimes?: number;
  events?: string[];
  /** Rows the recovery scans return, in scan order (prompt_id scan, then armed scan). */
  scanRows?: Array<Array<Record<string, unknown>>>;
}

function createStatefulClient(opts: ClientOpts = {}) {
  const row = opts.row ?? makeJobRow();
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let recordFailuresLeft = opts.failRecordTimes ?? 0;
  let scanIndex = 0;

  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    rpcCalls.push({ name, args });
    opts.events?.push(`rpc:${name}`);
    if (name === 'begin_media_submission') {
      if (opts.failBegin) return { data: null, error: { code: 'XX000', message: 'database unavailable' } };
      // Mirror the real RPC's refusal over an unrecorded attempt.
      if (row.submission_attempt) return { data: null, error: { code: 'P3M11', message: 'INVALID_MEDIA_JOB_STATE' } };
      if (opts.persistBegin !== false) {
        row.submission_attempt = {
          ...(args.p_attempt as Record<string, unknown>),
          attempted_at: '2026-01-01T00:01:00Z', attempt_no: 1, authorized_resubmit: false,
        };
      }
      return { data: null, error: null };
    }
    if (name === 'record_media_submission') {
      if (recordFailuresLeft > 0) {
        recordFailuresLeft -= 1;
        return { data: null, error: { code: 'XX000', message: 'record exploded' } };
      }
      row.prompt_id = args.p_prompt_id as string;
      return { data: null, error: null };
    }
    if (name === 'mark_media_submission_uncertain') {
      row.status = 'submission_uncertain';
      return { data: null, error: null };
    }
    return { data: null, error: null };
  });

  const queryBuilder: Record<string, ReturnType<typeof vi.fn>> = {};
  queryBuilder.select = vi.fn().mockReturnThis();
  queryBuilder.eq = vi.fn().mockReturnThis();
  queryBuilder.not = vi.fn().mockReturnThis();
  queryBuilder.is = vi.fn().mockReturnThis();
  queryBuilder.maybeSingle = vi.fn(async () => ({ data: row, error: null }));
  queryBuilder.then = vi.fn((resolve: (v: unknown) => void) => {
    const rows = opts.scanRows?.[scanIndex] ?? [];
    scanIndex += 1;
    resolve({ data: rows, error: null });
  }) as never;

  return {
    rpc,
    rpcCalls,
    row,
    from: vi.fn(() => queryBuilder),
    storage: { from: vi.fn(() => ({ upload: vi.fn(async () => ({ error: null })) })) },
  };
}

function createAdapter(opts: { events?: string[]; submitThrows?: boolean } = {}) {
  return {
    submitPrompt: vi.fn(async () => {
      opts.events?.push('submit');
      if (opts.submitThrows) throw new Error('socket reset after the prompt was sent');
      return { promptId: 'prompt-xyz' };
    }),
    pollHistory: vi.fn(async () => ({
      status: 'completed', output: { filename: 'out.png' }, latencyMs: 1000,
    })),
    fetchOutputBytes: vi.fn(async () => Buffer.from('fake-bytes')),
    checkQueue: vi.fn(async () => ({ isPending: false, isRunning: false })),
    peekHistory: vi.fn(async () => ({ found: false })),
    interrupt: vi.fn(async () => undefined),
  };
}

const callsNamed = (client: ReturnType<typeof createStatefulClient>, name: string) =>
  client.rpcCalls.filter((c) => c.name === name);

describe('media-worker F4 — flag before submit in the ComfyUI lane', () => {
  it('1. crash BEFORE the transition (begin fails): ComfyUI never called, message left unsettled', async () => {
    const client = createStatefulClient({ failBegin: true });
    const adapter = createAdapter();
    const worker = new MediaWorker(client as never, () => adapter as never);

    await worker.processJob(makeQueueMessage(), new AbortController().signal);

    expect(adapter.submitPrompt).not.toHaveBeenCalled();
    expect(callsNamed(client, 'mark_media_submission_uncertain')).toHaveLength(0);
    expect(callsNamed(client, 'archive_media_failed_job')).toHaveLength(0);
    expect(callsNamed(client, 'delete_media_job')).toHaveLength(0);
  });

  it('2. arm write that never persists: verification refuses — ComfyUI never called', async () => {
    const client = createStatefulClient({ persistBegin: false });
    const adapter = createAdapter();
    const worker = new MediaWorker(client as never, () => adapter as never);

    await worker.processJob(makeQueueMessage(), new AbortController().signal);

    expect(callsNamed(client, 'begin_media_submission')).toHaveLength(1);
    expect(adapter.submitPrompt).not.toHaveBeenCalled();
    expect(callsNamed(client, 'archive_media_failed_job')).toHaveLength(0);
  });

  it('3. crash AFTER the transition, BEFORE the submission: redelivery submits nothing, job goes uncertain', async () => {
    const client = createStatefulClient({
      row: makeJobRow({ submission_attempt: ARMED_ATTEMPT }),
    });
    const adapter = createAdapter();
    const worker = new MediaWorker(client as never, () => adapter as never);

    await worker.processJob(makeQueueMessage(), new AbortController().signal);

    expect(adapter.submitPrompt).not.toHaveBeenCalled();
    expect(callsNamed(client, 'begin_media_submission')).toHaveLength(0);
    expect(callsNamed(client, 'mark_media_submission_uncertain')).toHaveLength(1);
    expect(client.row.status).toBe('submission_uncertain');
  });

  it('4. ambiguous submit outcome: exactly one submit, uncertain, and a later delivery still submits nothing', async () => {
    const client = createStatefulClient();
    const adapter = createAdapter({ submitThrows: true });
    const worker = new MediaWorker(client as never, () => adapter as never);
    const signal = new AbortController().signal;

    await worker.processJob(makeQueueMessage(), signal);
    expect(adapter.submitPrompt).toHaveBeenCalledTimes(1);
    expect(callsNamed(client, 'mark_media_submission_uncertain')).toHaveLength(1);
    expect(callsNamed(client, 'archive_media_failed_job')).toHaveLength(0);

    // A later delivery (row readable as processing again, attempt
    // preserved — the mark raced or the message was replayed): the
    // wedged branch routes it to uncertain, never to a second submit.
    client.row.status = 'processing';
    await worker.processJob(makeQueueMessage(), signal);
    expect(adapter.submitPrompt).toHaveBeenCalledTimes(1);
    expect(callsNamed(client, 'mark_media_submission_uncertain')).toHaveLength(2);
  });

  it('5. happy path ordering: arm → submit → record → complete, exactly one submit', async () => {
    const events: string[] = [];
    const client = createStatefulClient({ events });
    const adapter = createAdapter({ events });
    const worker = new MediaWorker(client as never, () => adapter as never);

    await worker.processJob(makeQueueMessage(), new AbortController().signal);

    const beginAt = events.indexOf('rpc:begin_media_submission');
    const submitAt = events.indexOf('submit');
    const recordAt = events.indexOf('rpc:record_media_submission');
    expect(beginAt).toBeGreaterThanOrEqual(0);
    expect(submitAt).toBeGreaterThan(beginAt);
    expect(recordAt).toBeGreaterThan(submitAt);
    expect(adapter.submitPrompt).toHaveBeenCalledTimes(1);
    expect(callsNamed(client, 'complete_media_job')).toHaveLength(1);
    // The persisted attempt carries the F4 stamp and identity.
    expect(client.row.submission_attempt).toMatchObject({
      submissionState: 'reconciliation_pending',
      reconciliationPending: true,
      idempotencyIdentity: `media-job:${JOB_ID}:1`,
    });
  });

  it('6. startup recovery: an armed-unrecorded job is routed to submission_uncertain, never resubmitted', async () => {
    const armedRow = makeJobRow({ submission_attempt: ARMED_ATTEMPT });
    const client = createStatefulClient({ scanRows: [[], [armedRow]] });
    const adapter = createAdapter();
    const worker = new MediaWorker(client as never, () => adapter as never);

    await (worker as unknown as { recoverInterruptedJobs: (s: AbortSignal) => Promise<void> })
      .recoverInterruptedJobs(new AbortController().signal);

    expect(adapter.submitPrompt).not.toHaveBeenCalled();
    expect(callsNamed(client, 'mark_media_submission_uncertain')).toHaveLength(1);
    expect(callsNamed(client, 'mark_media_submission_uncertain')[0].args)
      .toMatchObject({ p_job_id: JOB_ID });
  });
});
