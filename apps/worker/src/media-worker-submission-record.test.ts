import { describe, it, expect, vi } from 'vitest';
import { MediaWorker } from '../src/media-worker';

/**
 * Persistence-boundary enforcement in the ComfyUI lane.
 *
 * Two RPC results the worker used to ignore:
 *
 *  - record_media_submission: the prompt_id record is the handle that
 *    makes a render resumable instead of re-rendered (the migration's
 *    own header: a worker that loses it "has no recovery except
 *    re-rendering"). An unchecked failure left the job silently
 *    resubmittable — a crash after a successful ComfyUI submit would
 *    double-render. The record now gets bounded retries; under the
 *    F4 lifecycle a persistent failure moves the job to
 *    submission_uncertain (ComfyUI may hold the render; it is never
 *    stranded by a terminal archive and never resubmitted), and
 *    polling never starts with an unrecorded prompt_id. The
 *    submission itself is armed (intent + reconciliation-pending
 *    stamp) before ComfyUI is called — see
 *    media-worker-f4.test.ts for the crash-window suite.
 *
 *  - complete_media_job: an unchecked failure was reported to the
 *    caller as "delivered", which deleted the queue message and
 *    stranded the job in 'processing' with an uploaded artifact. It
 *    now throws, so the live path archives the job visibly and the
 *    recovery path logs and leaves it for the next pass.
 */

const MOCK_JOB_ID = '11111111-1111-4111-8111-111111111111';
const MOCK_ORG_ID = '22222222-2222-4222-8222-222222222222';
const MOCK_PROMPT_ID = 'prompt-abc-123';
const MOCK_MSG_ID = 42n;

function makeJobRow(overrides: Record<string, unknown> = {}) {
  return {
    id: MOCK_JOB_ID,
    organization_id: MOCK_ORG_ID,
    kind: 'image',
    status: 'processing',
    prompt: 'a test image',
    params: { lane: 'lightning' },
    prompt_id: MOCK_PROMPT_ID,
    attempts: 1,
    result_path: null,
    pgmq_msg_id: 42,
    ...overrides,
  };
}

function makeQueueMessage() {
  return {
    msgId: MOCK_MSG_ID,
    readCt: 1,
    payload: { mediaJobId: MOCK_JOB_ID },
    enqueuedAt: '2026-01-01T00:00:00Z',
    vt: '2026-01-01T00:10:00Z',
  };
}

interface RpcErrorSpec {
  /** Number of initial calls to this RPC that fail before it succeeds (Infinity = always). */
  failTimes?: number;
  message?: string;
}

function createMockClient(opts: {
  jobRows?: Array<Record<string, unknown>>;
  singleJobRow?: Record<string, unknown> | null;
  rpcErrors?: Record<string, RpcErrorSpec>;
} = {}) {
  const rpcCalls: Array<{ name: string; args: unknown }> = [];
  const failuresSeen = new Map<string, number>();
  const rpc = vi.fn(async (name: string, args: unknown) => {
    rpcCalls.push({ name, args });
    // F4: the arm persists on the row, like begin_media_submission.
    if (name === 'begin_media_submission' && opts.singleJobRow) {
      opts.singleJobRow.submission_attempt = (args as { p_attempt?: unknown }).p_attempt ?? null;
    }
    const spec = opts.rpcErrors?.[name];
    if (spec) {
      const seen = (failuresSeen.get(name) ?? 0) + 1;
      failuresSeen.set(name, seen);
      if (seen <= (spec.failTimes ?? Infinity)) {
        return {
          data: null,
          error: { code: 'P3MXX', message: spec.message ?? `${name} exploded` },
        };
      }
    }
    if (name === 'delete_media_job') return { data: true, error: null };
    return { data: null, error: null };
  });

  const queryBuilder: Record<string, ReturnType<typeof vi.fn>> = {};
  queryBuilder.select = vi.fn().mockReturnThis();
  queryBuilder.eq = vi.fn().mockReturnThis();
  queryBuilder.not = vi.fn().mockReturnThis();
  queryBuilder.maybeSingle = vi.fn(async () => ({
    data: opts.singleJobRow ?? null,
    error: null,
  }));
  const listThen = async () => ({ data: opts.jobRows ?? [], error: null });
  queryBuilder.then = vi.fn((resolve: (v: unknown) => void) => resolve(listThen())) as never;

  const from = vi.fn(() => queryBuilder);
  const upload = vi.fn(async () => ({ error: null }));
  const storage = { from: vi.fn(() => ({ upload })) };

  return { rpc, from, storage, rpcCalls };
}

function createMockAdapter(overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  return {
    submitPrompt: vi.fn(async () => ({ promptId: 'new-prompt-id' })),
    pollHistory: vi.fn(async () => ({
      status: 'completed',
      output: { filename: 'out.png' },
      latencyMs: 1000,
    })),
    fetchOutputBytes: vi.fn(async () => Buffer.from('fake-bytes')),
    checkQueue: vi.fn(async () => ({ isPending: false, isRunning: false })),
    peekHistory: vi.fn(async () => ({ found: false })),
    interrupt: vi.fn(async () => undefined),
    ...overrides,
  };
}

const callsNamed = (
  client: { rpcCalls: Array<{ name: string; args: unknown }> },
  name: string
) => client.rpcCalls.filter((c) => c.name === name);

describe('media-worker persistence boundaries', () => {
  it('record_media_submission failing on every attempt: job enters submission_uncertain (F4), polling never starts', async () => {
    const adapter = createMockAdapter();
    const client = createMockClient({
      singleJobRow: makeJobRow({ status: 'queued', prompt_id: null }),
      rpcErrors: { record_media_submission: { failTimes: Infinity } },
    });
    const worker = new MediaWorker(client as never, () => adapter as never);

    await worker.processJob(makeQueueMessage(), new AbortController().signal);

    // One armed ComfyUI submission, three record attempts, no
    // polling: the render may exist in ComfyUI but is never
    // delivered, never terminally archived (which would strand the
    // possible charge), and never silently resubmittable — the job
    // waits in submission_uncertain for explicit resolution.
    expect(callsNamed(client, 'begin_media_submission')).toHaveLength(1);
    expect(adapter.submitPrompt).toHaveBeenCalledTimes(1);
    expect(callsNamed(client, 'record_media_submission')).toHaveLength(3);
    expect(adapter.pollHistory).not.toHaveBeenCalled();
    const uncertainCalls = callsNamed(client, 'mark_media_submission_uncertain');
    expect(uncertainCalls).toHaveLength(1);
    expect(uncertainCalls[0].args).toMatchObject({ p_job_id: MOCK_JOB_ID });
    expect(callsNamed(client, 'archive_media_failed_job')).toHaveLength(0);
    expect(callsNamed(client, 'complete_media_job')).toHaveLength(0);
  });

  it('record_media_submission failing once then succeeding: the job completes normally', async () => {
    const adapter = createMockAdapter();
    const client = createMockClient({
      singleJobRow: makeJobRow({ status: 'queued', prompt_id: null }),
      rpcErrors: { record_media_submission: { failTimes: 1 } },
    });
    const worker = new MediaWorker(client as never, () => adapter as never);

    await worker.processJob(makeQueueMessage(), new AbortController().signal);

    expect(callsNamed(client, 'record_media_submission')).toHaveLength(2);
    expect(adapter.pollHistory).toHaveBeenCalledTimes(1);
    expect(callsNamed(client, 'complete_media_job')).toHaveLength(1);
    expect(callsNamed(client, 'archive_media_failed_job')).toHaveLength(0);
    expect(callsNamed(client, 'delete_media_job')).toHaveLength(1);
  });

  it('complete_media_job failing on the live path: the job is archived visibly, not stranded as delivered', async () => {
    const adapter = createMockAdapter();
    const client = createMockClient({
      singleJobRow: makeJobRow(),
      rpcErrors: { complete_media_job: { failTimes: Infinity } },
    });
    const worker = new MediaWorker(client as never, () => adapter as never);

    await worker.processJob(makeQueueMessage(), new AbortController().signal);

    expect(adapter.submitPrompt).not.toHaveBeenCalled();
    expect(callsNamed(client, 'complete_media_job')).toHaveLength(1);
    const archiveCalls = callsNamed(client, 'archive_media_failed_job');
    expect(archiveCalls).toHaveLength(1);
    expect(archiveCalls[0].args).toMatchObject({
      p_media_job_id: MOCK_JOB_ID,
      p_error_code: 'MEDIA_INTERNAL_ERROR',
    });
  });

  it('complete_media_job failing during recovery: logged and left for the next pass, never archived as a render failure', async () => {
    const adapter = createMockAdapter({
      peekHistory: vi.fn(async () => ({
        found: true,
        status: 'completed',
        output: { filename: 'out.png', subfolder: '', type: 'output' },
      })),
    });
    const client = createMockClient({
      jobRows: [makeJobRow()],
      rpcErrors: { complete_media_job: { failTimes: Infinity } },
    });
    const worker = new MediaWorker(client as never, () => adapter as never);

    await (worker as unknown as { recoverInterruptedJobs: (s: AbortSignal) => Promise<void> })
      .recoverInterruptedJobs(new AbortController().signal);

    expect(adapter.submitPrompt).not.toHaveBeenCalled();
    expect(adapter.fetchOutputBytes).toHaveBeenCalledTimes(1);
    expect(callsNamed(client, 'complete_media_job')).toHaveLength(1);
    // The completion failure is not a render failure: no archive, the
    // job stays 'processing' for the next recovery pass.
    expect(callsNamed(client, 'archive_media_failed_job')).toHaveLength(0);
  });
});
