import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MediaWorker } from './media-worker';
import {
  MediaScreeningService,
  ScreeningUnavailableError,
  MEDIA_IMAGE_SCREENING_FLAG,
  MEDIA_VIDEO_SCREENING_FLAG,
} from './media-screening';

/**
 * The screening stage inside MediaWorker.processJob: the completion
 * boundary is where a generated artifact is either delivered, held or
 * quarantined. Fixture scores only — the classifier is a stub; the
 * service under test is the real one, so the flag gating proven here is
 * the production gating.
 *
 * The load-bearing cases are the first two: with no screening service,
 * and with the organization's flag off, delivery must be byte-for-byte
 * the pre-stage behaviour (deliverable upload + complete_media_job +
 * queue delete, no screening RPC, classifier never invoked).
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
    params: { lane: 'lightning' },
    prompt_id: null,
    attempts: 1,
    result_path: null,
    pgmq_msg_id: 42,
    ...overrides,
  };
}

interface MockClient {
  rpc: ReturnType<typeof vi.fn>;
  from: ReturnType<typeof vi.fn>;
  storage: { from: ReturnType<typeof vi.fn> };
  rpcCalls: Array<{ name: string; args: Record<string, unknown> }>;
  uploads: Array<{ path: string; bytes: unknown; contentType?: string }>;
}

function createMockClient(jobRow: Record<string, unknown>): MockClient {
  const rpcCalls: MockClient['rpcCalls'] = [];
  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    rpcCalls.push({ name, args });
    // F4: the arm persists on the row, like begin_media_submission.
    if (name === 'begin_media_submission') {
      jobRow.submission_attempt = (args as { p_attempt?: unknown }).p_attempt ?? null;
    }
    return { data: null, error: null };
  });

  const queryBuilder: Record<string, ReturnType<typeof vi.fn>> = {};
  queryBuilder.select = vi.fn().mockReturnThis();
  queryBuilder.eq = vi.fn().mockReturnThis();
  queryBuilder.not = vi.fn().mockReturnThis();
  queryBuilder.maybeSingle = vi.fn(async () => ({ data: jobRow, error: null }));
  const from = vi.fn(() => queryBuilder);

  const uploads: MockClient['uploads'] = [];
  const upload = vi.fn(
    async (path: string, bytes: unknown, opts?: { contentType?: string }) => {
      uploads.push({ path, bytes, contentType: opts?.contentType });
      return { error: null };
    }
  );
  const storage = { from: vi.fn(() => ({ upload })) };

  return { rpc, from, storage, rpcCalls, uploads };
}

function createMockAdapter() {
  return {
    submitPrompt: vi.fn(async () => ({ promptId: 'prompt-1' })),
    pollHistory: vi.fn(async () => ({
      status: 'completed',
      output: { filename: 'out.png' },
      latencyMs: 1000,
    })),
    fetchOutputBytes: vi.fn(async () => Buffer.from('artifact-bytes')),
    interrupt: vi.fn(async () => undefined),
    checkQueue: vi.fn(async () => ({ isPending: false, isRunning: false })),
    peekHistory: vi.fn(async () => ({ found: false })),
  };
}

function makeScreening(opts: {
  flags: Record<string, boolean>;
  classify?: (bytes: Uint8Array) => Promise<number>;
  extract?: (bytes: Uint8Array, interval: number) => Promise<Uint8Array[]>;
}) {
  const classifier = { classifyImage: vi.fn(opts.classify ?? (async () => 0.001)) };
  const frameExtractor = {
    extractFrames: vi.fn(opts.extract ?? (async () => [new Uint8Array([7])])),
  };
  const service = new MediaScreeningService({
    classifier,
    frameExtractor,
    flagReader: {
      isEnabled: async (_org: string, key: string) => opts.flags[key] ?? false,
    },
    log: () => undefined,
  });
  return { service, classifier, frameExtractor };
}

function makeWorker(
  client: MockClient,
  adapter: ReturnType<typeof createMockAdapter>,
  screening?: MediaScreeningService
) {
  return new MediaWorker(client as never, () => adapter as never, {
    pollIntervalMs: 10,
    statusCheckIntervalMs: 60_000,
    ...(screening ? { screening } : {}),
  });
}

const MESSAGE = {
  msgId: MSG_ID,
  readCt: 1,
  payload: { mediaJobId: JOB_ID },
  enqueuedAt: '2026-01-01T00:00:00Z',
  vt: '2026-01-01T00:10:00Z',
};

function rpcCallsNamed(client: MockClient, name: string) {
  return client.rpcCalls.filter((c) => c.name === name);
}

describe('media-worker screening stage', () => {
  let adapter: ReturnType<typeof createMockAdapter>;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = createMockAdapter();
  });

  it('no screening service configured: delivery is exactly the pre-stage flow', async () => {
    const client = createMockClient(makeJobRow());
    const worker = makeWorker(client, adapter);
    await worker.processJob(MESSAGE as never, new AbortController().signal);

    expect(client.uploads.map((u) => u.path)).toEqual([`${ORG_ID}/${JOB_ID}.png`]);
    expect(rpcCallsNamed(client, 'complete_media_job')).toHaveLength(1);
    expect(rpcCallsNamed(client, 'record_media_screening')).toHaveLength(0);
    expect(rpcCallsNamed(client, 'delete_media_job')).toHaveLength(1);
  });

  it('flag off: classifier never invoked, delivery unchanged, nothing recorded', async () => {
    const client = createMockClient(makeJobRow());
    const { service, classifier } = makeScreening({ flags: {} });
    const worker = makeWorker(client, adapter, service);
    await worker.processJob(MESSAGE as never, new AbortController().signal);

    expect(classifier.classifyImage).not.toHaveBeenCalled();
    expect(client.uploads.map((u) => u.path)).toEqual([`${ORG_ID}/${JOB_ID}.png`]);
    expect(rpcCallsNamed(client, 'complete_media_job')).toHaveLength(1);
    expect(rpcCallsNamed(client, 'record_media_screening')).toHaveLength(0);
    expect(rpcCallsNamed(client, 'delete_media_job')).toHaveLength(1);
  });

  it('pass: outcome recorded, artifact delivered to the deliverable key', async () => {
    const client = createMockClient(makeJobRow());
    const { service } = makeScreening({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
      classify: async () => 0.001,
    });
    const worker = makeWorker(client, adapter, service);
    await worker.processJob(MESSAGE as never, new AbortController().signal);

    const records = rpcCallsNamed(client, 'record_media_screening');
    expect(records).toHaveLength(1);
    expect(records[0]?.args).toMatchObject({
      p_outcome: 'MEDIA_SCREENING_PASSED',
      p_band: 'pass',
      p_score: 0.001,
      p_artifact_path: null,
    });
    expect(client.uploads.map((u) => u.path)).toEqual([`${ORG_ID}/${JOB_ID}.png`]);
    expect(rpcCallsNamed(client, 'complete_media_job')).toHaveLength(1);
    expect(rpcCallsNamed(client, 'delete_media_job')).toHaveLength(1);
  });

  it('review band: artifact preserved at the screening key only, job held, never completed', async () => {
    const client = createMockClient(makeJobRow());
    const { service } = makeScreening({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
      classify: async () => 0.954,
    });
    const worker = makeWorker(client, adapter, service);
    await worker.processJob(MESSAGE as never, new AbortController().signal);

    expect(client.uploads.map((u) => u.path)).toEqual([
      `${ORG_ID}/${JOB_ID}.screening.png`,
    ]);
    const records = rpcCallsNamed(client, 'record_media_screening');
    expect(records).toHaveLength(1);
    expect(records[0]?.args).toMatchObject({
      p_outcome: 'MEDIA_SCREENING_HELD',
      p_band: 'review',
      p_score: 0.954,
      p_artifact_path: `${ORG_ID}/${JOB_ID}.screening.png`,
    });
    expect(rpcCallsNamed(client, 'complete_media_job')).toHaveLength(0);
    // The record RPC settled the queue message inside the database.
    expect(rpcCallsNamed(client, 'delete_media_job')).toHaveLength(0);
    expect(rpcCallsNamed(client, 'archive_media_failed_job')).toHaveLength(0);
  });

  it('quarantine band: bytes discarded, no upload anywhere, job never completed', async () => {
    const client = createMockClient(makeJobRow());
    const { service } = makeScreening({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
      classify: async () => 0.999,
    });
    const worker = makeWorker(client, adapter, service);
    await worker.processJob(MESSAGE as never, new AbortController().signal);

    expect(client.uploads).toHaveLength(0);
    const records = rpcCallsNamed(client, 'record_media_screening');
    expect(records).toHaveLength(1);
    expect(records[0]?.args).toMatchObject({
      p_outcome: 'MEDIA_SCREENING_QUARANTINED',
      p_band: 'quarantine',
      p_score: 0.999,
      p_artifact_path: null,
    });
    expect(rpcCallsNamed(client, 'complete_media_job')).toHaveLength(0);
    expect(rpcCallsNamed(client, 'delete_media_job')).toHaveLength(0);
  });

  it('classifier unavailable: artifact held at the screening key with no band and no score', async () => {
    const client = createMockClient(makeJobRow());
    const { service } = makeScreening({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
      classify: async () => {
        throw new ScreeningUnavailableError('runner not configured');
      },
    });
    const worker = makeWorker(client, adapter, service);
    await worker.processJob(MESSAGE as never, new AbortController().signal);

    expect(client.uploads.map((u) => u.path)).toEqual([
      `${ORG_ID}/${JOB_ID}.screening.png`,
    ]);
    const records = rpcCallsNamed(client, 'record_media_screening');
    expect(records).toHaveLength(1);
    expect(records[0]?.args).toMatchObject({
      p_outcome: 'MEDIA_SCREENING_UNAVAILABLE',
      p_band: null,
      p_score: null,
      p_artifact_path: `${ORG_ID}/${JOB_ID}.screening.png`,
    });
    expect(rpcCallsNamed(client, 'complete_media_job')).toHaveLength(0);
  });

  it('video job: sampled-frame max in the quarantine band quarantines the video', async () => {
    const client = createMockClient(makeJobRow({ kind: 'video' }));
    const scores = [0.2, 0.995];
    let i = 0;
    const { service, frameExtractor } = makeScreening({
      flags: { [MEDIA_VIDEO_SCREENING_FLAG]: true },
      extract: async () => [new Uint8Array([1]), new Uint8Array([2])],
      classify: async () => scores[i++] ?? 0,
    });
    const worker = makeWorker(client, adapter, service);
    await worker.processJob(MESSAGE as never, new AbortController().signal);

    expect(frameExtractor.extractFrames).toHaveBeenCalledWith(expect.anything(), 2);
    expect(client.uploads).toHaveLength(0);
    const records = rpcCallsNamed(client, 'record_media_screening');
    expect(records).toHaveLength(1);
    expect(records[0]?.args).toMatchObject({
      p_outcome: 'MEDIA_SCREENING_QUARANTINED',
      p_score: 0.995,
    });
    expect(rpcCallsNamed(client, 'complete_media_job')).toHaveLength(0);
  });

  it('video job with only the image flag on: not screened, delivered as today', async () => {
    const client = createMockClient(makeJobRow({ kind: 'video' }));
    const { service, classifier, frameExtractor } = makeScreening({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
    });
    const worker = makeWorker(client, adapter, service);
    await worker.processJob(MESSAGE as never, new AbortController().signal);

    expect(frameExtractor.extractFrames).not.toHaveBeenCalled();
    expect(classifier.classifyImage).not.toHaveBeenCalled();
    expect(client.uploads.map((u) => u.path)).toEqual([`${ORG_ID}/${JOB_ID}.mp4`]);
    expect(rpcCallsNamed(client, 'complete_media_job')).toHaveLength(1);
    expect(rpcCallsNamed(client, 'record_media_screening')).toHaveLength(0);
  });
});
