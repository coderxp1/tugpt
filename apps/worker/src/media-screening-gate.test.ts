import { describe, it, expect, vi } from 'vitest';
import {
  MediaScreeningService,
  ScreeningUnavailableError,
  MEDIA_IMAGE_SCREENING_FLAG,
  MEDIA_VIDEO_SCREENING_FLAG,
} from './media-screening';
import {
  MediaScreeningGate,
  createSupabaseScreeningSink,
  screeningArtifactKey,
  deliverableArtifactKey,
  type ScreeningArtifactSink,
  type ScreeningGateJob,
  type ScreeningRecordInput,
} from './media-screening-gate';

/**
 * The common screening gate: the disposition policy both media delivery
 * paths (ComfyUI lane, platform/HeyGen lane) now share. The service
 * under test is the real one (flag gating is the production gating);
 * the classifier and the sink are stubs — no model, no database.
 *
 * The load-bearing cases mirror the ComfyUI lane's established
 * semantics: flag off → deliver with the sink untouched; pass → record
 * and deliver (a recording failure is logged, never blocking); review /
 * unavailable → preserve at the screening key, record, settled;
 * quarantine → record only, bytes discarded, settled; a sink failure on
 * a settled path throws so the caller fails the job rather than
 * delivering an artifact screening condemned or could not clear.
 */

const JOB: ScreeningGateJob = {
  id: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  kind: 'image',
  pgmqMsgId: 42,
};
const BYTES = new Uint8Array([1, 2, 3]);

function makeService(opts: {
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

function makeSink(opts: { recordThrows?: boolean; preserveThrows?: boolean } = {}) {
  const calls: string[] = [];
  const records: ScreeningRecordInput[] = [];
  const sink: ScreeningArtifactSink = {
    preserveScreeningArtifact: vi.fn(async (job: ScreeningGateJob) => {
      calls.push('preserve');
      if (opts.preserveThrows) throw new Error('Storage upload failed: boom');
      return screeningArtifactKey(job.organizationId, job.id, job.kind);
    }),
    recordScreening: vi.fn(async (input: ScreeningRecordInput) => {
      calls.push('record');
      records.push(input);
      if (opts.recordThrows) throw new Error('Screening record failed: boom');
    }),
  };
  return { sink, calls, records };
}

describe('MediaScreeningGate', () => {
  it('flag off: deliver, sink untouched, classifier never invoked', async () => {
    const { service, classifier } = makeService({ flags: {} });
    const { sink, calls } = makeSink();
    const gate = new MediaScreeningGate(service, sink, { log: () => undefined });

    await expect(gate.screenBeforeDelivery(JOB, BYTES)).resolves.toEqual({ action: 'deliver' });
    expect(classifier.classifyImage).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('pass: outcome recorded with no artifact path, then deliver', async () => {
    const { service } = makeService({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
      classify: async () => 0.001,
    });
    const { sink, calls, records } = makeSink();
    const gate = new MediaScreeningGate(service, sink, { log: () => undefined });

    await expect(gate.screenBeforeDelivery(JOB, BYTES)).resolves.toEqual({ action: 'deliver' });
    expect(calls).toEqual(['record']);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      jobId: JOB.id,
      msgId: 42,
      artifactPath: null,
      decision: { outcome: 'MEDIA_SCREENING_PASSED', band: 'pass', score: 0.001 },
    });
  });

  it('pass with a failing record: still deliver, failure logged as record-error', async () => {
    const { service } = makeService({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
      classify: async () => 0.001,
    });
    const { sink } = makeSink({ recordThrows: true });
    const events: Record<string, unknown>[] = [];
    const gate = new MediaScreeningGate(service, sink, { log: (e) => events.push(e) });

    await expect(gate.screenBeforeDelivery(JOB, BYTES)).resolves.toEqual({ action: 'deliver' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'record-error', jobId: JOB.id });
  });

  it('review band: bytes preserved at the screening key BEFORE recording, settled as held', async () => {
    const { service } = makeService({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
      classify: async () => 0.5,
    });
    const { sink, calls, records } = makeSink();
    const gate = new MediaScreeningGate(service, sink, { log: () => undefined });

    await expect(gate.screenBeforeDelivery(JOB, BYTES)).resolves.toEqual({
      action: 'settled',
      outcome: 'MEDIA_SCREENING_HELD',
    });
    expect(calls).toEqual(['preserve', 'record']);
    expect(records[0]?.artifactPath).toBe(
      `${JOB.organizationId}/${JOB.id}.screening.png`
    );
    expect(records[0]?.decision).toMatchObject({ band: 'review', score: 0.5 });
  });

  it('quarantine band: record only — bytes never preserved anywhere — settled', async () => {
    const { service } = makeService({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
      classify: async () => 0.999,
    });
    const { sink, calls, records } = makeSink();
    const gate = new MediaScreeningGate(service, sink, { log: () => undefined });

    await expect(gate.screenBeforeDelivery(JOB, BYTES)).resolves.toEqual({
      action: 'settled',
      outcome: 'MEDIA_SCREENING_QUARANTINED',
    });
    expect(calls).toEqual(['record']);
    expect(records[0]?.artifactPath).toBeNull();
  });

  it('classifier unavailable: preserved and recorded with no band and no score, settled as held', async () => {
    const { service } = makeService({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
      classify: async () => {
        throw new ScreeningUnavailableError('runner not configured');
      },
    });
    const { sink, calls, records } = makeSink();
    const gate = new MediaScreeningGate(service, sink, { log: () => undefined });

    await expect(gate.screenBeforeDelivery(JOB, BYTES)).resolves.toEqual({
      action: 'settled',
      outcome: 'MEDIA_SCREENING_UNAVAILABLE',
    });
    expect(calls).toEqual(['preserve', 'record']);
    expect(records[0]?.decision).toMatchObject({ band: null, score: null });
    expect(records[0]?.artifactPath).toBe(
      `${JOB.organizationId}/${JOB.id}.screening.png`
    );
  });

  it('held path with a failing record: throws — the caller must fail the job, never deliver', async () => {
    const { service } = makeService({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
      classify: async () => 0.5,
    });
    const { sink, calls } = makeSink({ recordThrows: true });
    const gate = new MediaScreeningGate(service, sink, { log: () => undefined });

    await expect(gate.screenBeforeDelivery(JOB, BYTES)).rejects.toThrow('Screening record failed');
    expect(calls).toEqual(['preserve', 'record']);
  });

  it('held path with a failing preserve: throws before any record attempt', async () => {
    const { service } = makeService({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
      classify: async () => 0.5,
    });
    const { sink, calls } = makeSink({ preserveThrows: true });
    const gate = new MediaScreeningGate(service, sink, { log: () => undefined });

    await expect(gate.screenBeforeDelivery(JOB, BYTES)).rejects.toThrow('Storage upload failed');
    expect(calls).toEqual(['preserve']);
  });

  it('video job: the video path runs (frame extraction + video flag), key carries .mp4', async () => {
    const { service, frameExtractor } = makeService({
      flags: { [MEDIA_VIDEO_SCREENING_FLAG]: true },
      classify: async () => 0.5,
    });
    const { sink, records } = makeSink();
    const gate = new MediaScreeningGate(service, sink, { log: () => undefined });
    const videoJob: ScreeningGateJob = { ...JOB, kind: 'video' };

    await expect(gate.screenBeforeDelivery(videoJob, BYTES)).resolves.toEqual({
      action: 'settled',
      outcome: 'MEDIA_SCREENING_HELD',
    });
    expect(frameExtractor.extractFrames).toHaveBeenCalled();
    expect(records[0]?.artifactPath).toBe(
      `${JOB.organizationId}/${JOB.id}.screening.mp4`
    );
  });

  it('video job with only the image flag on: not screened, deliver', async () => {
    const { service, classifier, frameExtractor } = makeService({
      flags: { [MEDIA_IMAGE_SCREENING_FLAG]: true },
    });
    const { sink, calls } = makeSink();
    const gate = new MediaScreeningGate(service, sink, { log: () => undefined });

    await expect(
      gate.screenBeforeDelivery({ ...JOB, kind: 'video' }, BYTES)
    ).resolves.toEqual({ action: 'deliver' });
    expect(frameExtractor.extractFrames).not.toHaveBeenCalled();
    expect(classifier.classifyImage).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});

describe('createSupabaseScreeningSink', () => {
  function makeClient(opts: { rpcError?: string; uploadError?: string } = {}) {
    const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const uploads: Array<{ path: string; contentType?: string }> = [];
    const client = {
      rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
        rpcCalls.push({ name, args });
        return opts.rpcError
          ? { data: null, error: { message: opts.rpcError } }
          : { data: 'held', error: null };
      }),
      storage: {
        from: vi.fn(() => ({
          upload: vi.fn(
            async (path: string, _bytes: Uint8Array, o?: { contentType?: string }) => {
              uploads.push({ path, contentType: o?.contentType });
              return opts.uploadError
                ? { error: { message: opts.uploadError } }
                : { error: null };
            }
          ),
        })),
      },
    };
    return { client, rpcCalls, uploads };
  }

  it('preserve uploads to the screening key with the kind content type and returns the key', async () => {
    const { client, uploads } = makeClient();
    const sink = createSupabaseScreeningSink(client as never);
    const key = await sink.preserveScreeningArtifact(JOB, BYTES);
    expect(key).toBe(`${JOB.organizationId}/${JOB.id}.screening.png`);
    expect(uploads).toEqual([{ path: key, contentType: 'image/png' }]);
  });

  it('preserve failure throws with the load-bearing Storage upload failed prefix', async () => {
    const { client } = makeClient({ uploadError: 'bucket gone' });
    const sink = createSupabaseScreeningSink(client as never);
    await expect(sink.preserveScreeningArtifact(JOB, BYTES)).rejects.toThrow(
      'Storage upload failed: bucket gone'
    );
  });

  it('record maps the decision onto record_media_screening arguments', async () => {
    const { client, rpcCalls } = makeClient();
    const sink = createSupabaseScreeningSink(client as never);
    await sink.recordScreening({
      jobId: JOB.id,
      msgId: 42,
      decision: {
        outcome: 'MEDIA_SCREENING_HELD',
        band: 'review',
        score: 0.5,
        model: 'model-x',
      },
      artifactPath: `${JOB.organizationId}/${JOB.id}.screening.png`,
    });
    expect(rpcCalls).toEqual([
      {
        name: 'record_media_screening',
        args: {
          p_job_id: JOB.id,
          p_msg_id: 42,
          p_outcome: 'MEDIA_SCREENING_HELD',
          p_band: 'review',
          p_score: 0.5,
          p_model: 'model-x',
          p_artifact_path: `${JOB.organizationId}/${JOB.id}.screening.png`,
        },
      },
    ]);
  });

  it('record failure throws Screening record failed', async () => {
    const { client } = makeClient({ rpcError: 'P3M11' });
    const sink = createSupabaseScreeningSink(client as never);
    await expect(
      sink.recordScreening({
        jobId: JOB.id,
        msgId: null,
        decision: { outcome: 'MEDIA_SCREENING_PASSED', band: 'pass', score: 0.1, model: 'm' },
        artifactPath: null,
      })
    ).rejects.toThrow('Screening record failed: P3M11');
  });
});

describe('artifact keys', () => {
  it('screening and deliverable keys differ only by the .screening infix', () => {
    expect(screeningArtifactKey('org', 'job', 'image')).toBe('org/job.screening.png');
    expect(screeningArtifactKey('org', 'job', 'video')).toBe('org/job.screening.mp4');
    expect(deliverableArtifactKey('org', 'job', 'image')).toBe('org/job.png');
    expect(deliverableArtifactKey('org', 'job', 'video')).toBe('org/job.mp4');
  });
});
