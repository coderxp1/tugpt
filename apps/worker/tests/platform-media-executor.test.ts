/**
 * Platform media executor (the worker host of the B7 bridge) against
 * labelled fakes. Proves the lifecycle order — audit before the billable
 * submit, external id persisted BEFORE the first poll, exact tenant
 * result key, completion — and the failure discipline: provider failure
 * archives the job with a typed code and nothing ever falls back to
 * another renderer.
 */
import { describe, expect, it } from 'vitest';
import {
  runPlatformVideoJob,
  type PlatformMediaExecutorDeps,
} from '../src/platform-media-executor';
import type { MediaJobRow, MediaSubmissionAttempt } from '../src/platform-media-jobs';
import type { PlatformMediaRepository } from '../src/platform-media-repo';
import { MediaProbeError } from '../src/platform-media-probe';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const JOB = '10000000-0000-4000-8000-000000000001';
const EP = 'e0000000-0000-4000-8000-000000000001';

const jobRow: MediaJobRow = {
  id: JOB, organizationId: ORG, createdBy: 'u-1', status: 'processing',
  prompt: 'a bakery at dawn',
  params: { capability: 'video.generate', source: 'platform', aspectRatio: '9:16', durationSeconds: 8, referenceImageUrl: 'https://img.example.test/p.png' },
  promptId: null, pgmqMsgId: 42, progressPercent: null, progressStage: null,
  submissionAttempt: null, reconciliation: null,
};

const VALID_METADATA = {
  format: 'mov,mp4,m4a,3gp,3g2,mj2', durationSeconds: 8.04, width: 1080, height: 1920,
  videoCodec: 'h264', audioCodec: 'aac', hasAudio: true,
};

function makeDeps(
  script: Record<string, unknown>[],
  opts: {
    auditThrows?: boolean; submitPayload?: Record<string, unknown>; fetchThrows?: boolean;
    probe?: PlatformMediaExecutorDeps['probe'];
  } = {},
) {
  const order: string[] = [];
  const archived: { code: string }[] = [];
  const stored: { path: string }[] = [];
  const submitArgs: Record<string, unknown>[] = [];
  const progressWrites: { percent: number | null; stage: string | null }[] = [];
  const metadataWrites: Record<string, unknown>[] = [];
  let polls = 0;
  // F4: the fake port persists the armed attempt like begin_media_submission does,
  // so the executor's arm verification re-read sees the stamp it wrote.
  let persistedAttempt: MediaSubmissionAttempt | null = null;
  const repo = {
    getBinding: async () => ({
      capabilityKey: 'video.generate', endpointId: EP, toolName: 'generate_video', enabled: true,
      config: {
        statusTool: 'get_video',
        submitArgs: { prompt: '{{prompt}}', ratio: '{{aspectRatio}}', seconds: '{{durationSeconds}}', ref: '{{referenceImageUrl}}' },
        statusArgs: { video_id: '{{externalId}}' },
      },
    }),
  } as unknown as PlatformMediaRepository;
  const deps: PlatformMediaExecutorDeps = {
    repo,
    caller: {
      callTool: async (_ep: string, tool: string, args: Record<string, unknown>) => {
        if (tool === 'generate_video') {
          order.push('submit');
          submitArgs.push(args);
          const payload = opts.submitPayload ?? { video_id: 'vid-9', status: 'processing' };
          return { ok: true, data: { content: JSON.stringify(payload) } } as never;
        }
        order.push('poll');
        const payload = script[Math.min(polls, script.length - 1)];
        polls += 1;
        return { ok: true, data: { content: JSON.stringify(payload) } } as never;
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
      recordProgress: async (_j: string, percent: number | null, stage: string | null) => {
        progressWrites.push({ percent, stage });
      },
      recordResultMetadata: async (_j: string, metadata: Record<string, unknown>) => {
        metadataWrites.push(metadata); order.push('metadata');
      },
      complete: async () => { order.push('complete'); },
      archiveFailed: async (_m: number, _j: string, code: string) => { archived.push({ code }); order.push('archive'); },
    },
    probe: opts.probe ?? (async () => VALID_METADATA),
    fetchBinary: async () => {
      order.push('download');
      if (opts.fetchThrows) throw new Error('download died');
      return { bytes: new Uint8Array([1, 2, 3]), contentType: 'video/mp4' };
    },
    store: async (path: string) => { stored.push({ path }); order.push('store'); },
    sleep: async () => undefined,
    audit: async () => { order.push('audit'); if (opts.auditThrows) throw new Error('sink down'); },
  };
  return { deps, order, archived, stored, submitArgs, progressWrites, metadataWrites };
}

describe('platform media executor', () => {
  it('runs the full lifecycle in order: audit, submit, persist id, poll, deliver, complete', async () => {
    const { deps, order, stored } = makeDeps([
      { status: 'processing' },
      { status: 'completed', video_url: 'https://cdn.example.test/vid-9.mp4' },
    ]);
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'completed', resultPath: `${ORG}/${JOB}.mp4` });
    expect(order).toEqual(['audit', 'begin', 'submit', 'record', 'poll', 'poll', 'download', 'metadata', 'store', 'complete', 'audit']);
    expect(stored).toEqual([{ path: `${ORG}/${JOB}.mp4` }]);
  });

  it('applies the binding template to the full job spec (prompt, aspect, duration, reference image)', async () => {
    const { deps, submitArgs } = makeDeps([{ status: 'completed', video_url: 'https://cdn.example.test/v.mp4' }]);
    await runPlatformVideoJob(deps, jobRow);
    expect(submitArgs).toEqual([{
      prompt: 'a bakery at dawn', ratio: '9:16', seconds: '8', ref: 'https://img.example.test/p.png',
    }]);
  });

  it('a provider failure status archives the job and never completes it', async () => {
    const { deps, order, archived } = makeDeps([{ status: 'failed' }]);
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'failed', errorCode: 'PLATFORM_GENERATION_FAILED' });
    expect(archived).toEqual([{ code: 'PLATFORM_GENERATION_FAILED' }]);
    expect(order).not.toContain('complete');
    expect(order).not.toContain('download');
  });

  it('when the audit sink rejects, the provider is never called (fail-closed for billable ops)', async () => {
    const { deps, order } = makeDeps([{ status: 'completed', video_url: 'https://x.test/v.mp4' }], { auditThrows: true });
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'failed', errorCode: 'AUDIT_UNAVAILABLE' });
    expect(order).not.toContain('submit');
  });

  it('a resumed job (external id already recorded) polls without resubmitting', async () => {
    const { deps, order } = makeDeps([{ status: 'completed', video_url: 'https://cdn.example.test/v.mp4' }]);
    const res = await runPlatformVideoJob(deps, { ...jobRow, promptId: 'vid-9' });
    expect(res.outcome).toBe('completed');
    expect(order).not.toContain('submit');
    expect(order).not.toContain('record');
  });

  it('a synchronous tool returning the finished URL directly skips polling', async () => {
    const { deps, order } = makeDeps([], { submitPayload: { video_url: 'https://cdn.example.test/direct.mp4' } });
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'completed', resultPath: `${ORG}/${JOB}.mp4` });
    expect(order).toEqual(['audit', 'begin', 'submit', 'record', 'download', 'metadata', 'store', 'complete', 'audit']);
  });

  it('a missing binding fails typed and never calls the provider', async () => {
    const { deps, archived } = makeDeps([]);
    (deps.repo as unknown as { getBinding: () => Promise<null> }).getBinding = async () => null;
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'failed', errorCode: 'CAPABILITY_UNAVAILABLE' });
    expect(archived).toEqual([{ code: 'CAPABILITY_UNAVAILABLE' }]);
  });

  it('poll exhaustion fails with PLATFORM_TIMEOUT and keeps the external id recorded', async () => {
    const { deps, archived } = makeDeps([{ status: 'processing' }]);
    (deps.repo as unknown as { getBinding: () => Promise<unknown> }).getBinding = async () => ({
      capabilityKey: 'video.generate', endpointId: EP, toolName: 'generate_video', enabled: true,
      config: { statusTool: 'get_video', maxPolls: 3, pollIntervalMs: 1 },
    });
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'failed', errorCode: 'PLATFORM_TIMEOUT' });
    expect(archived).toEqual([{ code: 'PLATFORM_TIMEOUT' }]);
  });

  it('forwards provider-reported credits and wall-clock duration to the completion audit (metering hook)', async () => {
    const { deps } = makeDeps([{ status: 'completed', video_url: 'https://cdn.example.test/v.mp4', credits_used: 20 }]);
    const events: Record<string, unknown>[] = [];
    deps.audit = async (event) => { events.push(event); };
    (deps.repo as unknown as { getBinding: () => Promise<unknown> }).getBinding = async () => ({
      capabilityKey: 'video.generate', endpointId: EP, toolName: 'generate_video', enabled: true,
      config: { statusTool: 'get_video', creditsPath: 'credits_used' },
    });
    let clock = 1_000;
    deps.now = () => { clock += 500; return clock; };
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res.outcome).toBe('completed');
    const completed = events.find((e) => e.phase === 'completed');
    expect(completed?.providerCredits).toBe(20);
    expect(typeof completed?.durationMs).toBe('number');
  });

  it('records no credit figure when the payload carries none (never estimated)', async () => {
    const { deps } = makeDeps([{ status: 'completed', video_url: 'https://cdn.example.test/v.mp4' }]);
    const events: Record<string, unknown>[] = [];
    deps.audit = async (event) => { events.push(event); };
    (deps.repo as unknown as { getBinding: () => Promise<unknown> }).getBinding = async () => ({
      capabilityKey: 'video.generate', endpointId: EP, toolName: 'generate_video', enabled: true,
      config: { statusTool: 'get_video', creditsPath: 'credits_used' },
    });
    await runPlatformVideoJob(deps, jobRow);
    const completed = events.find((e) => e.phase === 'completed');
    expect(completed).toBeDefined();
    expect('providerCredits' in (completed ?? {})).toBe(false);
  });

  it('the {{brief}} template var carries explicit narration/music opt-outs from the job spec', async () => {
    const { deps, submitArgs } = makeDeps([{ status: 'completed', video_url: 'https://cdn.example.test/v.mp4' }]);
    (deps.repo as unknown as { getBinding: () => Promise<unknown> }).getBinding = async () => ({
      capabilityKey: 'video.generate', endpointId: EP, toolName: 'generate_video', enabled: true,
      config: { statusTool: 'get_video', submitArgs: { prompt: '{{brief}}' } },
    });
    await runPlatformVideoJob(deps, { ...jobRow, params: { ...jobRow.params, narration: false, music: false, language: 'Spanish' } });
    const brief = String(submitArgs[0]?.prompt);
    expect(brief).toContain('Do not add narration or voiceover.');
    expect(brief).toContain('Do not add background music.');
  });

  it('a failed download archives as MEDIA_DELIVERY_FAILED and never completes', async () => {
    const { deps, order, archived } = makeDeps(
      [{ status: 'completed', video_url: 'https://cdn.example.test/v.mp4' }],
      { fetchThrows: true },
    );
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'failed', errorCode: 'MEDIA_DELIVERY_FAILED' });
    expect(archived).toEqual([{ code: 'MEDIA_DELIVERY_FAILED' }]);
    expect(order).not.toContain('complete');
  });
});

describe('platform media executor — ingest verification', () => {
  it('records the probe-measured metadata on the job before completion', async () => {
    const { deps, metadataWrites } = makeDeps([
      { status: 'completed', video_url: 'https://cdn.example.test/v.mp4' },
    ]);
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res.outcome).toBe('completed');
    expect(metadataWrites).toEqual([VALID_METADATA]);
  });

  it('a failed verification fails the job typed and never stores or completes', async () => {
    const { deps, order, archived } = makeDeps(
      [{ status: 'completed', video_url: 'https://cdn.example.test/v.mp4' }],
      {
        probe: async () => {
          throw new MediaProbeError('the artifact has no video stream');
        },
      },
    );
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'failed', errorCode: 'MEDIA_VERIFICATION_FAILED' });
    expect(archived).toEqual([{ code: 'MEDIA_VERIFICATION_FAILED' }]);
    expect(order).not.toContain('store');
    expect(order).not.toContain('complete');
  });

  it('expects an audio stream while narration or music is on, and not when both are off', async () => {
    const seen: boolean[] = [];
    const probe = async (_b: Uint8Array, opts: { expectAudio: boolean }) => {
      seen.push(opts.expectAudio);
      return VALID_METADATA;
    };
    const on = makeDeps([{ status: 'completed', video_url: 'https://cdn.example.test/v.mp4' }], { probe });
    await runPlatformVideoJob(on.deps, jobRow);
    const off = makeDeps([{ status: 'completed', video_url: 'https://cdn.example.test/v.mp4' }], { probe });
    await runPlatformVideoJob(off.deps, {
      ...jobRow, params: { ...jobRow.params, narration: false, music: false },
    });
    expect(seen).toEqual([true, false]);
  });
});

describe('platform media executor — progress persistence', () => {
  it('persists provider-reported progress from the binding progressPath, only on change', async () => {
    const { deps, progressWrites } = makeDeps([
      { status: 'processing', progress: 25 },
      { status: 'processing', progress: 25 },
      { status: 'processing', progress: 60 },
      { status: 'completed', video_url: 'https://cdn.example.test/v.mp4' },
    ]);
    (deps.repo as unknown as { getBinding: () => Promise<unknown> }).getBinding = async () => ({
      capabilityKey: 'video.generate', endpointId: EP, toolName: 'generate_video', enabled: true,
      config: { statusTool: 'get_video', progressPath: 'progress' },
    });
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res.outcome).toBe('completed');
    const percents = progressWrites.filter((w) => w.percent !== null).map((w) => w.percent);
    expect(percents).toEqual([25, 60]);
  });

  it('persists only the stage when the provider reports no progress figure (never fabricated)', async () => {
    const { deps, progressWrites } = makeDeps([
      { status: 'processing' },
      { status: 'completed', video_url: 'https://cdn.example.test/v.mp4' },
    ]);
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res.outcome).toBe('completed');
    expect(progressWrites.length).toBeGreaterThan(0);
    expect(progressWrites.every((w) => w.percent === null)).toBe(true);
    expect(progressWrites.map((w) => w.stage)).toContain('generating');
    expect(progressWrites.map((w) => w.stage)).toContain('delivering');
  });

  it('a failing progress write never fails the job', async () => {
    const { deps } = makeDeps([{ status: 'completed', video_url: 'https://cdn.example.test/v.mp4' }]);
    deps.jobs.recordProgress = async () => { throw new Error('db hiccup'); };
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res.outcome).toBe('completed');
  });
});

describe('platform media executor — local cancellation', () => {
  function cancellableDeps(cancelToolConfig: Record<string, unknown> = {}) {
    const made = makeDeps([
      { status: 'processing' },
      { status: 'processing' },
      { status: 'completed', video_url: 'https://cdn.example.test/v.mp4' },
    ]);
    let reads = 0;
    made.deps.jobs.getJob = async () => {
      reads += 1;
      return reads >= 2 ? { ...jobRow, status: 'cancelled' } : jobRow;
    };
    (made.deps.repo as unknown as { getBinding: () => Promise<unknown> }).getBinding = async () => ({
      capabilityKey: 'video.generate', endpointId: EP, toolName: 'generate_video', enabled: true,
      config: { statusTool: 'get_video', statusArgs: { video_id: '{{externalId}}' }, ...cancelToolConfig },
    });
    return made;
  }

  it('stops polling when the job is cancelled locally: no archive, no complete, no further polls', async () => {
    const { deps, order, archived } = cancellableDeps();
    const res = await runPlatformVideoJob(deps, { ...jobRow, promptId: 'vid-9' });
    expect(res).toEqual({ outcome: 'cancelled' });
    expect(archived).toEqual([]);
    expect(order.filter((o) => o === 'poll')).toHaveLength(1);
    expect(order).not.toContain('complete');
    expect(order).not.toContain('archive');
  });

  it('calls the binding cancel tool once when one is configured (best-effort)', async () => {
    const { deps } = cancellableDeps({ cancelTool: 'cancel_render', cancelArgs: { session_id: '{{externalId}}' } });
    const calls: string[] = [];
    const inner = deps.caller.callTool.bind(deps.caller);
    deps.caller.callTool = async (ep: string, tool: string, args: Record<string, unknown>) => {
      calls.push(tool);
      if (tool === 'cancel_render') {
        expect(args).toEqual({ session_id: 'vid-9' });
        return { ok: true, data: { content: '{}' } } as never;
      }
      return inner(ep, tool, args);
    };
    const res = await runPlatformVideoJob(deps, { ...jobRow, promptId: 'vid-9' });
    expect(res).toEqual({ outcome: 'cancelled' });
    expect(calls.filter((c) => c === 'cancel_render')).toHaveLength(1);
  });
});

describe('platform media executor — submission record discipline', () => {
  it('a transient record_media_submission failure is retried in-run: exactly one submit, job completes', async () => {
    const { deps, order } = makeDeps([{ status: 'completed', video_url: 'https://cdn.example.test/v.mp4' }]);
    let recordAttempts = 0;
    const inner = deps.jobs.recordSubmission.bind(deps.jobs);
    deps.jobs.recordSubmission = async (jobId: string, externalId: string) => {
      recordAttempts += 1;
      if (recordAttempts < 3) throw new Error('db blip');
      return inner(jobId, externalId);
    };
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res.outcome).toBe('completed');
    expect(recordAttempts).toBe(3);
    expect(order.filter((o) => o === 'submit')).toHaveLength(1);
  });

  it('a persistent record failure enters the uncertain state without polling (never a resubmission)', async () => {
    const { deps, order } = makeDeps([{ status: 'completed', video_url: 'https://cdn.example.test/v.mp4' }]);
    deps.jobs.recordSubmission = async () => { throw new Error('db down'); };
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'uncertain', messageSettled: true });
    expect(order.filter((o) => o === 'submit')).toHaveLength(1);
    expect(order).toContain('uncertain');
    expect(order).not.toContain('poll');
  });
});
