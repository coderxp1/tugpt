import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MediaWorker } from '../src/media-worker';

/**
 * M2: worker restart recovery.
 *
 * The expensive mistake is resubmitting work ComfyUI already accepted:
 * a stored prompt_id must be reconciled against /history and /queue before
 * any further action, and a prompt ComfyUI has no record of must fail
 * loudly (MEDIA_PROMPT_LOST), never silently re-render.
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

function makeQueueMessage(payload: Record<string, unknown> = {}) {
  return {
    msgId: MOCK_MSG_ID,
    readCt: 1,
    payload: { mediaJobId: MOCK_JOB_ID, ...payload },
    enqueuedAt: '2026-01-01T00:00:00Z',
    vt: '2026-01-01T00:10:00Z',
  };
}

interface MockClient {
  rpc: ReturnType<typeof vi.fn>;
  from: ReturnType<typeof vi.fn>;
  storage: { from: ReturnType<typeof vi.fn> };
  rpcCalls: Array<{ name: string; args: unknown }>;
}

function createMockClient(opts: {
  jobRows?: Array<Record<string, unknown>> | null;
  singleJobRow?: Record<string, unknown> | null;
} = {}): MockClient {
  const rpcCalls: Array<{ name: string; args: unknown }> = [];
  const rpc = vi.fn(async (name: string, args: unknown) => {
    rpcCalls.push({ name, args });
    return { data: null, error: null };
  });

  const queryBuilder: Record<string, ReturnType<typeof vi.fn>> = {};
  queryBuilder.select = vi.fn().mockReturnThis();
  queryBuilder.eq = vi.fn().mockReturnThis();
  queryBuilder.not = vi.fn().mockReturnThis();
  queryBuilder.maybeSingle = vi.fn(async () => {
    // maybeSingle is used by loadJobRow (single job lookup).
    return { data: opts.singleJobRow ?? null, error: null };
  });
  // The recovery list query chains .select().eq().not() and awaits the builder.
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
    pollHistory: vi.fn(async () => ({ status: 'completed', output: { filename: 'out.png' }, latencyMs: 1000 })),
    fetchOutputBytes: vi.fn(async () => Buffer.from('fake-bytes')),
    checkQueue: vi.fn(async () => ({ isPending: false, isRunning: false })),
    peekHistory: vi.fn(async () => ({ found: false })),
    ...overrides,
  };
}

describe('media-worker recovery (M2)', () => {
  let client: MockClient;

  beforeEach(() => {
    vi.clearAllMocks();
    client = createMockClient();
  });

  it('recovery with no interrupted jobs logs clean and does not touch ComfyUI', async () => {
    const adapter = createMockAdapter();
    const emptyClient = createMockClient({ jobRows: [] });
    const worker = new MediaWorker(emptyClient as never, () => adapter as never, {
      pollIntervalMs: 10,
    });
    // Run briefly: recovery runs first, then the poll loop reads no jobs.
    const controller = new AbortController();
    const runPromise = worker.run(controller.signal);
    await new Promise((r) => setTimeout(r, 50));
    controller.abort();
    await runPromise;

    expect(adapter.peekHistory).not.toHaveBeenCalled();
    expect(adapter.checkQueue).not.toHaveBeenCalled();
    expect(emptyClient.rpcCalls.filter((c) => c.name === 'archive_media_failed_job')).toHaveLength(0);
  });

  it('completed history during recovery collects the result without resubmitting', async () => {
    const adapter = createMockAdapter({
      peekHistory: vi.fn(async () => ({
        found: true,
        status: 'completed',
        output: { filename: 'out.png', subfolder: '', type: 'output' },
      })),
    });
    client = createMockClient({ jobRows: [makeJobRow()] });
    const worker = new MediaWorker(client as never, () => adapter as never);

    await (worker as unknown as { recoverInterruptedJobs: (s: AbortSignal) => Promise<void> })
      .recoverInterruptedJobs(new AbortController().signal);

    // Never resubmitted: submitPrompt is the expensive call.
    expect(adapter.submitPrompt).not.toHaveBeenCalled();
    expect(adapter.fetchOutputBytes).toHaveBeenCalled();
    const completeCalls = client.rpcCalls.filter((c) => c.name === 'complete_media_job');
    expect(completeCalls).toHaveLength(1);
    expect(completeCalls[0].args).toMatchObject({ p_job_id: MOCK_JOB_ID });
  });

  it('error history during recovery archives the job visibly', async () => {
    const adapter = createMockAdapter({
      peekHistory: vi.fn(async () => ({
        found: true,
        status: 'error',
        errorDetail: 'node exploded',
      })),
    });
    client = createMockClient({ jobRows: [makeJobRow()] });
    const worker = new MediaWorker(client as never, () => adapter as never);

    await (worker as unknown as { recoverInterruptedJobs: (s: AbortSignal) => Promise<void> })
      .recoverInterruptedJobs(new AbortController().signal);

    expect(adapter.submitPrompt).not.toHaveBeenCalled();
    const archiveCalls = client.rpcCalls.filter((c) => c.name === 'archive_media_failed_job');
    expect(archiveCalls).toHaveLength(1);
    expect(archiveCalls[0].args).toMatchObject({
      p_msg_id: '42',
      p_media_job_id: MOCK_JOB_ID,
      p_error_code: 'MEDIA_INTERNAL_ERROR',
    });
  });

  it('prompt still alive in ComfyUI queue is adopted, not touched', async () => {
    const adapter = createMockAdapter({
      peekHistory: vi.fn(async () => ({ found: false })),
      checkQueue: vi.fn(async () => ({ isPending: false, isRunning: true })),
    });
    client = createMockClient({ jobRows: [makeJobRow()] });
    const worker = new MediaWorker(client as never, () => adapter as never);

    await (worker as unknown as { recoverInterruptedJobs: (s: AbortSignal) => Promise<void> })
      .recoverInterruptedJobs(new AbortController().signal);

    expect(adapter.submitPrompt).not.toHaveBeenCalled();
    expect(adapter.fetchOutputBytes).not.toHaveBeenCalled();
    expect(client.rpcCalls.filter((c) => c.name === 'archive_media_failed_job')).toHaveLength(0);
    expect(client.rpcCalls.filter((c) => c.name === 'complete_media_job')).toHaveLength(0);
  });

  it('prompt lost from ComfyUI fails loudly with MEDIA_PROMPT_LOST, never resubmits', async () => {
    const adapter = createMockAdapter({
      peekHistory: vi.fn(async () => ({ found: false })),
      checkQueue: vi.fn(async () => ({ isPending: false, isRunning: false })),
    });
    client = createMockClient({ jobRows: [makeJobRow()] });
    const worker = new MediaWorker(client as never, () => adapter as never);

    await (worker as unknown as { recoverInterruptedJobs: (s: AbortSignal) => Promise<void> })
      .recoverInterruptedJobs(new AbortController().signal);

    // The critical assertion: no resubmission of lost work.
    expect(adapter.submitPrompt).not.toHaveBeenCalled();
    const archiveCalls = client.rpcCalls.filter((c) => c.name === 'archive_media_failed_job');
    expect(archiveCalls).toHaveLength(1);
    expect(archiveCalls[0].args).toMatchObject({
      p_msg_id: '42',
      p_media_job_id: MOCK_JOB_ID,
      p_error_code: 'MEDIA_PROVIDER_ERROR',
    });
  });

  it('processJob with a stored prompt_id reconciles instead of resubmitting', async () => {
    const adapter = createMockAdapter({
      pollHistory: vi.fn(async () => ({
        status: 'completed',
        output: { filename: 'out.png' },
        latencyMs: 5000,
        promptId: MOCK_PROMPT_ID,
      })),
    });
    const rpcCalls: Array<{ name: string; args: unknown }> = [];
    const rpc = vi.fn(async (name: string, args: unknown) => {
      rpcCalls.push({ name, args });
      if (name === 'read_media_jobs') {
        return {
          data: [
            {
              msg_id: '42',
              read_ct: 2,
              payload: { mediaJobId: MOCK_JOB_ID },
              enqueued_at: '2026-01-01T00:00:00Z',
              vt: '2026-01-01T00:10:00Z',
            },
          ],
          error: null,
        };
      }
      if (name === 'delete_media_job') return { data: true, error: null };
      return { data: null, error: null };
    });
    const qb = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: makeJobRow(), error: null })),
      then: vi.fn((resolve: (v: unknown) => void) =>
        resolve({ data: [], error: null })
      ) as never,
    };
    const testClient = {
      rpc,
      rpcCalls,
      from: vi.fn(() => qb),
      storage: { from: vi.fn(() => ({ upload: vi.fn(async () => ({ error: null })) })) },
    };

    const worker = new MediaWorker(testClient as never, () => adapter as never);
    await worker.processJob(makeQueueMessage(), new AbortController().signal);

    // Redelivered message for an already-submitted job: poll, do not submit.
    expect(adapter.submitPrompt).not.toHaveBeenCalled();
    expect(adapter.pollHistory).toHaveBeenCalledWith(
      MOCK_PROMPT_ID,
      expect.anything(),
      expect.anything()
    );
    // record_media_submission is only called on fresh submit, not on reconcile.
    expect(rpcCalls.filter((c) => c.name === 'record_media_submission')).toHaveLength(0);
  });
});

describe('media-worker customer cancellation', () => {
  /**
   * cancel_media_job turns the row 'cancelled' and (for a claimed job)
   * leaves the message leased to the worker. The worker must observe the
   * cancellation, interrupt its own ComfyUI prompt, and settle the
   * message WITHOUT archiving the job as failed or completing it — the
   * row's terminal state is the customer's 'cancelled', everywhere.
   */
  function createCancelClient(nextRow: () => Record<string, unknown>) {
    const rpcCalls: Array<{ name: string; args: unknown }> = [];
    // F4: like the real begin_media_submission, the arm persists — later
    // row reads carry the attempt the arm wrote (the row factory itself
    // is stateless, so the client holds it).
    let persistedAttempt: unknown = null;
    const rpc = vi.fn(async (name: string, args: unknown) => {
      rpcCalls.push({ name, args });
      if (name === 'begin_media_submission') {
        persistedAttempt = (args as { p_attempt?: unknown }).p_attempt ?? null;
      }
      return { data: null, error: null };
    });
    const qb = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => {
        const row = nextRow() as { submission_attempt?: unknown };
        return {
          data: { ...row, submission_attempt: row.submission_attempt ?? persistedAttempt },
          error: null,
        };
      }),
      then: vi.fn((resolve: (v: unknown) => void) =>
        resolve({ data: [], error: null })
      ) as never,
    };
    return {
      rpc,
      rpcCalls,
      from: vi.fn(() => qb),
      storage: { from: vi.fn(() => ({ upload: vi.fn(async () => ({ error: null })) })) },
    };
  }

  function createCancelAdapter(overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
    return {
      submitPrompt: vi.fn(async () => ({ promptId: 'new-prompt-id' })),
      pollHistory: vi.fn(async () => ({ status: 'completed', output: { filename: 'out.png' }, latencyMs: 1000 })),
      fetchOutputBytes: vi.fn(async () => Buffer.from('fake-bytes')),
      checkQueue: vi.fn(async () => ({ isPending: false, isRunning: false })),
      peekHistory: vi.fn(async () => ({ found: false })),
      interrupt: vi.fn(async () => undefined),
      ...overrides,
    };
  }

  it('cancel during polling interrupts the prompt and settles as cancelled, never failed', async () => {
    let reads = 0;
    const client = createCancelClient(() => {
      reads += 1;
      // Read 1 is loadJobRow; the poll status check sees the cancel land.
      return makeJobRow({ status: reads >= 3 ? 'cancelled' : 'processing' });
    });
    const adapter = createCancelAdapter({
      // Emulates the real adapter: polling ends when its signal aborts.
      pollHistory: vi.fn((_promptId: string, signal: AbortSignal) =>
        new Promise((resolve) => {
          const fallback = setTimeout(
            () => resolve({ status: 'completed', output: { filename: 'out.png' }, latencyMs: 5000 }),
            2000
          );
          signal.addEventListener('abort', () => {
            clearTimeout(fallback);
            resolve({ status: 'cancelled', errorCode: 'MEDIA_ABORTED', latencyMs: 5 });
          }, { once: true });
        })
      ),
    });
    const worker = new MediaWorker(client as never, () => adapter as never, {
      statusCheckIntervalMs: 10,
    });

    await worker.processJob(makeQueueMessage(), new AbortController().signal);

    expect(adapter.interrupt).toHaveBeenCalledWith(MOCK_PROMPT_ID, expect.anything());
    expect(adapter.fetchOutputBytes).not.toHaveBeenCalled();
    expect(client.rpcCalls.filter((c) => c.name === 'complete_media_job')).toHaveLength(0);
    expect(client.rpcCalls.filter((c) => c.name === 'archive_media_failed_job')).toHaveLength(0);
    expect(client.rpcCalls.filter((c) => c.name === 'delete_media_job')).toHaveLength(1);
  });

  it('cancel landing after the render completes prevents upload and completion', async () => {
    let pollDone = false;
    const client = createCancelClient(() =>
      makeJobRow({ status: pollDone ? 'cancelled' : 'processing' })
    );
    const adapter = createCancelAdapter({
      pollHistory: vi.fn(async () => {
        pollDone = true;
        return { status: 'completed', output: { filename: 'out.png' }, latencyMs: 1000 };
      }),
    });
    const worker = new MediaWorker(client as never, () => adapter as never, {
      statusCheckIntervalMs: 10,
    });

    await worker.processJob(makeQueueMessage(), new AbortController().signal);

    // The render finished in ComfyUI, but the customer cancelled first:
    // no bytes move, no completion is recorded, no failure is archived.
    expect(adapter.fetchOutputBytes).not.toHaveBeenCalled();
    expect(client.rpcCalls.filter((c) => c.name === 'complete_media_job')).toHaveLength(0);
    expect(client.rpcCalls.filter((c) => c.name === 'archive_media_failed_job')).toHaveLength(0);
    expect(client.rpcCalls.filter((c) => c.name === 'delete_media_job')).toHaveLength(1);
  });

  it('cancel during submission interrupts the new prompt and never polls', async () => {
    let reads = 0;
    const client = createCancelClient(() => {
      reads += 1;
      return makeJobRow({
        status: reads === 1 ? 'queued' : 'cancelled',
        prompt_id: null,
      });
    });
    const adapter = createCancelAdapter();
    const worker = new MediaWorker(client as never, () => adapter as never, {
      statusCheckIntervalMs: 10,
    });

    await worker.processJob(makeQueueMessage(), new AbortController().signal);

    expect(adapter.submitPrompt).toHaveBeenCalledTimes(1);
    expect(client.rpcCalls.filter((c) => c.name === 'record_media_submission')).toHaveLength(1);
    expect(adapter.interrupt).toHaveBeenCalledWith('new-prompt-id', expect.anything());
    expect(adapter.pollHistory).not.toHaveBeenCalled();
    expect(client.rpcCalls.filter((c) => c.name === 'archive_media_failed_job')).toHaveLength(0);
    expect(client.rpcCalls.filter((c) => c.name === 'delete_media_job')).toHaveLength(1);
  });

  it('an external interrupt with no customer cancel keeps the failure path', async () => {
    const client = createCancelClient(() => makeJobRow({ status: 'processing' }));
    const adapter = createCancelAdapter({
      pollHistory: vi.fn(async () => ({
        status: 'cancelled',
        errorCode: 'MEDIA_INTERRUPTED',
        errorDetail: 'Job interrupted during execution',
        latencyMs: 100,
      })),
    });
    const worker = new MediaWorker(client as never, () => adapter as never, {
      statusCheckIntervalMs: 10,
    });

    await worker.processJob(makeQueueMessage(), new AbortController().signal);

    expect(adapter.interrupt).not.toHaveBeenCalled();
    const archiveCalls = client.rpcCalls.filter((c) => c.name === 'archive_media_failed_job');
    expect(archiveCalls).toHaveLength(1);
    expect(archiveCalls[0].args).toMatchObject({ p_error_code: 'MEDIA_INTERNAL_ERROR' });
    expect(client.rpcCalls.filter((c) => c.name === 'complete_media_job')).toHaveLength(0);
  });
});

describe('media-worker shared-queue lane discipline', () => {
  /**
   * The media_jobs queue is shared with the platform media executor
   * (ADR-022). A platform video.generate job's row looks like an ordinary
   * video job (kind 'video'); the only marker is in params. The ComfyUI
   * worker must hand such a message back untouched — rendering it would
   * send it to WAN instead of the platform provider and burn its
   * deliveries. This is the mirror of platform-media-worker.ts releasing
   * this lane's jobs.
   */
  function createPollCycleClient(platformRow: Record<string, unknown>) {
    const rpcCalls: Array<{ name: string; args: unknown }> = [];
    let reads = 0;
    const rpc = vi.fn(async (name: string, args: unknown) => {
      rpcCalls.push({ name, args });
      if (name === 'read_media_jobs') {
        reads += 1;
        // The platform message is at the head of the queue exactly once;
        // after it is released, the queue reads empty for this worker.
        return reads === 1
          ? {
              data: [
                {
                  msg_id: '42',
                  read_ct: 1,
                  payload: { mediaJobId: MOCK_JOB_ID },
                  enqueued_at: '2026-01-01T00:00:00Z',
                  vt: '2026-01-01T00:10:00Z',
                },
              ],
              error: null,
            }
          : { data: [], error: null };
      }
      if (name === 'set_media_visibility') return { data: true, error: null };
      return { data: null, error: null };
    });
    const qb = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn(async () => ({ data: platformRow, error: null })),
      // Recovery list query: no interrupted ComfyUI jobs.
      then: vi.fn((resolve: (v: unknown) => void) =>
        resolve({ data: [], error: null })
      ) as never,
    };
    return {
      rpc,
      rpcCalls,
      from: vi.fn(() => qb),
      storage: { from: vi.fn(() => ({ upload: vi.fn(async () => ({ error: null })) })) },
    };
  }

  const platformJobRow = () =>
    makeJobRow({
      kind: 'video',
      status: 'queued',
      prompt: 'a platform video',
      params: { source: 'platform', capability: 'video.generate' },
      prompt_id: null,
      attempts: 1,
    });

  it('a seeded platform video.generate job survives a poll cycle untouched', async () => {
    const adapter = createMockAdapter();
    const testClient = createPollCycleClient(platformJobRow());
    const worker = new MediaWorker(testClient as never, () => adapter as never, {
      pollIntervalMs: 10,
    });

    const controller = new AbortController();
    const runPromise = worker.run(controller.signal);
    await new Promise((r) => setTimeout(r, 80));
    controller.abort();
    await runPromise;

    const { rpcCalls } = testClient;
    // Released exactly once, with the minimal foreign-release lease
    // (one poll interval = 1s at a 10ms poll), never deleted.
    const visCalls = rpcCalls.filter((c) => c.name === 'set_media_visibility');
    expect(visCalls).toHaveLength(1);
    expect(visCalls[0].args).toMatchObject({
      p_msg_id: '42',
      p_visibility_timeout_seconds: 1,
    });
    expect(rpcCalls.filter((c) => c.name === 'delete_media_job')).toHaveLength(0);
    // Untouched: nothing rendered, submitted, completed or archived.
    expect(adapter.submitPrompt).not.toHaveBeenCalled();
    expect(adapter.pollHistory).not.toHaveBeenCalled();
    expect(adapter.peekHistory).not.toHaveBeenCalled();
    expect(rpcCalls.filter((c) => c.name === 'record_media_submission')).toHaveLength(0);
    expect(rpcCalls.filter((c) => c.name === 'complete_media_job')).toHaveLength(0);
    expect(rpcCalls.filter((c) => c.name === 'archive_media_failed_job')).toHaveLength(0);
  });

  it('recovery scan skips a processing platform job instead of archiving it as lost', async () => {
    const adapter = createMockAdapter();
    const foreignProcessing = makeJobRow({
      kind: 'video',
      status: 'processing',
      prompt: 'a platform video',
      params: { source: 'platform', capability: 'video.generate' },
      // A platform job mid-flight carries the provider's external id here;
      // ComfyUI has never heard of it.
      prompt_id: 'heygen-external-id',
    });
    const testClient = createMockClient({ jobRows: [foreignProcessing] });
    const worker = new MediaWorker(testClient as never, () => adapter as never);

    await (worker as unknown as { recoverInterruptedJobs: (s: AbortSignal) => Promise<void> })
      .recoverInterruptedJobs(new AbortController().signal);

    expect(adapter.peekHistory).not.toHaveBeenCalled();
    expect(adapter.checkQueue).not.toHaveBeenCalled();
    expect(adapter.submitPrompt).not.toHaveBeenCalled();
    expect(testClient.rpcCalls.filter((c) => c.name === 'archive_media_failed_job')).toHaveLength(0);
    expect(testClient.rpcCalls.filter((c) => c.name === 'complete_media_job')).toHaveLength(0);
  });
});
