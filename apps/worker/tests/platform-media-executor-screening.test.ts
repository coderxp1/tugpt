/**
 * Platform media executor × the common screening gate
 * (media-screening-gate.ts): the platform (HeyGen) lane's delivery
 * boundary now passes through the same screening contract as the
 * ComfyUI lane. The gate is stubbed at its port — these tests prove the
 * executor's side of the contract:
 *
 *   gate 'deliver'  -> the lifecycle completes exactly as before;
 *   gate 'settled'  -> outcome 'held', the artifact is NOT stored at
 *                      the deliverable key, the job is NOT completed
 *                      and NOT archived (record_media_screening settled
 *                      it, and its queue message, inside the database);
 *   gate throws     -> the job fails typed (MEDIA_INTERNAL_ERROR) and
 *                      is archived — never delivered.
 *
 * The gate's own disposition policy (flags, bands, recording) is
 * covered by media-screening-gate.test.ts and media-screening.test.ts.
 */
import { describe, expect, it } from 'vitest';
import {
  runPlatformVideoJob,
  type PlatformMediaExecutorDeps,
} from '../src/platform-media-executor';
import type { MediaJobRow, MediaSubmissionAttempt } from '../src/platform-media-jobs';
import type { PlatformMediaRepository } from '../src/platform-media-repo';
import type {
  MediaScreeningGatePort,
  ScreeningGateResult,
} from '../src/media-screening-gate';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const JOB = '10000000-0000-4000-8000-000000000001';
const EP = 'e0000000-0000-4000-8000-000000000001';

const jobRow: MediaJobRow = {
  id: JOB, organizationId: ORG, createdBy: 'u-1', status: 'processing',
  prompt: 'a bakery at dawn',
  params: { capability: 'video.generate', source: 'platform', aspectRatio: '9:16', durationSeconds: 8 },
  promptId: null, pgmqMsgId: 42, progressPercent: null, progressStage: null,
  submissionAttempt: null, reconciliation: null,
};

const VALID_METADATA = {
  format: 'mov,mp4,m4a,3gp,3g2,mj2', durationSeconds: 8.04, width: 1080, height: 1920,
  videoCodec: 'h264', audioCodec: 'aac', hasAudio: true,
};

function makeDeps(screening?: MediaScreeningGatePort) {
  let persistedAttempt: MediaSubmissionAttempt | null = null;
  const order: string[] = [];
  const archived: { code: string }[] = [];
  const stored: { path: string }[] = [];
  const metadataWrites: Record<string, unknown>[] = [];
  const gateCalls: { jobId: string; organizationId: string; kind: string; pgmqMsgId: unknown; bytes: number }[] = [];

  const repo = {
    getBinding: async () => ({
      capabilityKey: 'video.generate', endpointId: EP, toolName: 'generate_video', enabled: true,
      config: {
        statusTool: 'get_video',
        submitArgs: { prompt: '{{prompt}}' },
        statusArgs: { video_id: '{{externalId}}' },
      },
    }),
  } as unknown as PlatformMediaRepository;

  const gate: MediaScreeningGatePort | undefined = screening
    ? {
      screenBeforeDelivery: async (job, bytes) => {
        order.push('screen');
        gateCalls.push({
          jobId: job.id, organizationId: job.organizationId, kind: job.kind,
          pgmqMsgId: job.pgmqMsgId, bytes: bytes.length,
        });
        return screening.screenBeforeDelivery(job, bytes);
      },
    }
    : undefined;

  const deps: PlatformMediaExecutorDeps = {
    repo,
    caller: {
      callTool: async (_ep: string, tool: string) => {
        if (tool === 'generate_video') {
          order.push('submit');
          return { ok: true, data: { content: JSON.stringify({ video_id: 'vid-9', status: 'processing' }) } } as never;
        }
        order.push('poll');
        return { ok: true, data: { content: JSON.stringify({ status: 'completed', video_url: 'https://cdn.example.test/vid-9.mp4' }) } } as never;
      },
    },
    jobs: {
      getJob: async () => ({ ...jobRow, submissionAttempt: persistedAttempt }),
      hasClaimablePlatformJob: async () => true,
      beginSubmission: async (_j: string, attempt: MediaSubmissionAttempt) => { order.push('begin'); persistedAttempt = { ...attempt, attemptNo: 1 }; },
      markSubmissionUncertain: async () => { order.push('uncertain'); },
      recordReconciliation: async () => { order.push('reconcile'); },
      resolveSubmissionUncertain: async () => { order.push('resolve'); },
      listUncertainJobs: async () => [],
      listResolvedJobs: async () => [],
      recordSubmission: async () => { order.push('record'); },
      recordProgress: async () => undefined,
      recordResultMetadata: async (_j: string, metadata: Record<string, unknown>) => {
        metadataWrites.push(metadata); order.push('metadata');
      },
      recordScreening: async () => { order.push('record-screening'); },
      complete: async () => { order.push('complete'); },
      archiveFailed: async (_m: number, _j: string, code: string) => { archived.push({ code }); order.push('archive'); },
    },
    probe: async () => VALID_METADATA,
    fetchBinary: async () => {
      order.push('download');
      return { bytes: new Uint8Array([1, 2, 3]), contentType: 'video/mp4' };
    },
    ...(gate ? { screening: gate } : {}),
    store: async (path: string) => { stored.push({ path }); order.push('store'); },
    sleep: async () => undefined,
    audit: async () => { order.push('audit'); },
  };
  return { deps, order, archived, stored, metadataWrites, gateCalls };
}

const gateReturning = (result: ScreeningGateResult): MediaScreeningGatePort => ({
  screenBeforeDelivery: async () => result,
});

describe('platform media executor screening gate', () => {
  it('gate deliver (flag off or passed): lifecycle completes exactly as before, gate saw the verified bytes', async () => {
    const { deps, order, stored, gateCalls } = makeDeps(gateReturning({ action: 'deliver' }));
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'completed', resultPath: `${ORG}/${JOB}.mp4` });
    expect(gateCalls).toEqual([{
      jobId: JOB, organizationId: ORG, kind: 'video', pgmqMsgId: 42, bytes: 3,
    }]);
    // The gate runs after download + probe, before metadata/store/complete.
    expect(order).toEqual([
      'audit', 'begin', 'submit', 'record', 'poll', 'download', 'screen', 'metadata', 'store', 'complete', 'audit',
    ]);
    expect(stored).toEqual([{ path: `${ORG}/${JOB}.mp4` }]);
  });

  it('gate settled (held for review): outcome held, nothing stored, completed or archived', async () => {
    const { deps, order, stored, archived, metadataWrites } = makeDeps(
      gateReturning({ action: 'settled', outcome: 'MEDIA_SCREENING_HELD' }),
    );
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'held', screeningOutcome: 'MEDIA_SCREENING_HELD' });
    expect(stored).toEqual([]);
    expect(archived).toEqual([]);
    expect(metadataWrites).toEqual([]);
    expect(order).not.toContain('store');
    expect(order).not.toContain('complete');
    expect(order).not.toContain('archive');
  });

  it('gate settled (quarantined): outcome held with the quarantine code, nothing delivered', async () => {
    const { deps, order, stored, archived } = makeDeps(
      gateReturning({ action: 'settled', outcome: 'MEDIA_SCREENING_QUARANTINED' }),
    );
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'held', screeningOutcome: 'MEDIA_SCREENING_QUARANTINED' });
    expect(stored).toEqual([]);
    expect(archived).toEqual([]);
    expect(order).not.toContain('complete');
  });

  it('gate settled (stage unavailable): outcome held with MEDIA_SCREENING_UNAVAILABLE', async () => {
    const { deps } = makeDeps(
      gateReturning({ action: 'settled', outcome: 'MEDIA_SCREENING_UNAVAILABLE' }),
    );
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'held', screeningOutcome: 'MEDIA_SCREENING_UNAVAILABLE' });
  });

  it('gate throws (screening record could not persist): job fails typed and is archived, never delivered', async () => {
    const { deps, order, stored, archived } = makeDeps({
      screenBeforeDelivery: async () => {
        throw new Error('Screening record failed: P3M11');
      },
    });
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'failed', errorCode: 'MEDIA_INTERNAL_ERROR' });
    expect(archived).toEqual([{ code: 'MEDIA_INTERNAL_ERROR' }]);
    expect(stored).toEqual([]);
    expect(order).not.toContain('complete');
  });

  it('no gate wired: the pre-stage lifecycle is untouched', async () => {
    const { deps, order, stored } = makeDeps(undefined);
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'completed', resultPath: `${ORG}/${JOB}.mp4` });
    expect(order).not.toContain('screen');
    expect(stored).toEqual([{ path: `${ORG}/${JOB}.mp4` }]);
  });
});
