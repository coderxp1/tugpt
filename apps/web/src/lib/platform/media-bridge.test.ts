/**
 * Platform media bridge (B7) against labelled fakes. Proves the lifecycle
 * order — audit before the billable submit, external id persisted BEFORE
 * the first poll, exact tenant result key, completion — and the failure
 * discipline: provider failure archives the job with a typed code and
 * nothing ever falls back to another renderer.
 */
import { describe, expect, it } from 'vitest';
import {
  runPlatformVideoJob, submitPlatformAvatarRequest, submitPlatformVideoRequest, MediaBridgeError,
  type MediaBridgeDeps, type MediaJobRow, type MediaSubmissionAttempt,
} from './media-bridge';
import type { PlatformRepository } from './platform-repo';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const JOB = '10000000-0000-4000-8000-000000000001';
const EP = 'e0000000-0000-4000-8000-000000000001';

const jobRow: MediaJobRow = {
  id: JOB, organizationId: ORG, createdBy: 'u-1', status: 'processing',
  prompt: 'a bakery at dawn', params: { capability: 'video.generate', aspectRatio: '9:16' },
  promptId: null, pgmqMsgId: 42, progressPercent: null, progressStage: null,
  submissionAttempt: null, reconciliation: null,
};

function makeDeps(script: Record<string, unknown>[], opts: { auditThrows?: boolean } = {}) {
  // F4: the fake port persists the armed attempt like begin_media_submission
  // does, so the bridge's arm verification re-read sees the stamp it wrote.
  let persistedAttempt: MediaSubmissionAttempt | null = null;
  const order: string[] = [];
  const archived: { code: string }[] = [];
  const stored: { path: string }[] = [];
  let polls = 0;
  const repo = {
    getBinding: async () => ({
      capabilityKey: 'video.generate', endpointId: EP, toolName: 'generate_video', enabled: true,
      config: { statusTool: 'get_video', submitArgs: { prompt: '{{prompt}}', ratio: '{{aspectRatio}}' }, statusArgs: { video_id: '{{externalId}}' } },
    }),
  } as unknown as PlatformRepository;
  const deps: MediaBridgeDeps = {
    repo,
    caller: {
      callTool: async (_ep: string, tool: string) => {
        if (tool === 'generate_video') { order.push('submit'); return { ok: true, data: { content: JSON.stringify({ video_id: 'vid-9', status: 'processing' }) } } as never; }
        order.push('poll');
        const payload = script[Math.min(polls, script.length - 1)];
        polls += 1;
        return { ok: true, data: { content: JSON.stringify(payload) } } as never;
      },
    },
    jobs: {
      enqueue: async () => ({ jobId: JOB, alreadyExists: false, pgmqMsgId: 42 }),
      getJob: async () => ({ ...jobRow, submissionAttempt: persistedAttempt }),
      beginSubmission: async (_j: string, attempt: MediaSubmissionAttempt) => { order.push('begin'); persistedAttempt = { ...attempt, attemptNo: 1 }; },
      markSubmissionUncertain: async () => { order.push('uncertain'); },
      recordReconciliation: async () => { order.push('reconcile'); },
      resolveSubmissionUncertain: async () => { order.push('resolve'); },
      listUncertainJobs: async () => [],
      listResolvedJobs: async () => [],
      recordSubmission: async () => { order.push('record'); },
      recordProgress: async () => undefined,
      recordResultMetadata: async () => { order.push('metadata'); },
      complete: async () => { order.push('complete'); },
      archiveFailed: async (_m: number, _j: string, code: string) => { archived.push({ code }); order.push('archive'); },
    },
    fetchBinary: async () => { order.push('download'); return { bytes: new Uint8Array([1, 2, 3]), contentType: 'video/mp4' }; },
    store: async (path: string) => { stored.push({ path }); order.push('store'); },
    sleep: async () => undefined,
    audit: async () => { order.push('audit'); if (opts.auditThrows) throw new Error('sink down'); },
  };
  return { deps, order, archived, stored };
}

describe('platform media bridge (B7)', () => {
  it('runs the full lifecycle in order: audit, submit, persist id, poll, deliver, complete', async () => {
    const { deps, order, stored } = makeDeps([
      { status: 'processing' },
      { status: 'completed', video_url: 'https://cdn.example.test/vid-9.mp4' },
    ]);
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'completed', resultPath: `${ORG}/${JOB}.mp4` });
    expect(order).toEqual(['audit', 'begin', 'submit', 'record', 'poll', 'poll', 'download', 'store', 'complete', 'audit']);
    expect(stored).toEqual([{ path: `${ORG}/${JOB}.mp4` }]);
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

  it('two-phase flow: a terminal status without a URL fetches it from the result tool', async () => {
    let persistedAttempt2: MediaSubmissionAttempt | null = null;
    const order: string[] = [];
    const repo = {
      getBinding: async () => ({
        capabilityKey: 'video.generate', endpointId: EP, toolName: 'create_session', enabled: true,
        config: {
          idPath: 'session_id',
          statusTool: 'get_session', statusArgs: { session_id: '{{externalId}}' },
          resultTool: 'get_video', resultArgs: { video_id: '{{statusVideoId}}' }, resultIdPath: 'video_id',
        },
      }),
    } as unknown as PlatformRepository;
    const deps: MediaBridgeDeps = {
      repo,
      caller: {
        callTool: async (_ep: string, tool: string) => {
          if (tool === 'create_session') { order.push('submit'); return { ok: true, data: { content: JSON.stringify({ session_id: 'sess-1', video_id: 'vid-1' }) } } as never; }
          if (tool === 'get_session') { order.push('poll'); return { ok: true, data: { content: JSON.stringify({ status: 'completed', video_id: 'vid-1' }) } } as never; }
          order.push('result');
          return { ok: true, data: { content: JSON.stringify({ video_url: 'https://cdn.example.test/vid-1.mp4' }) } } as never;
        },
      },
      jobs: {
        enqueue: async () => ({ jobId: JOB, alreadyExists: false, pgmqMsgId: 42 }),
        getJob: async () => ({ ...jobRow, submissionAttempt: persistedAttempt2 }),
        beginSubmission: async (_j: string, attempt: MediaSubmissionAttempt) => { order.push('begin'); persistedAttempt2 = { ...attempt, attemptNo: 1 }; },
      markSubmissionUncertain: async () => { order.push('uncertain'); },
      recordReconciliation: async () => { order.push('reconcile'); },
      resolveSubmissionUncertain: async () => { order.push('resolve'); },
      listUncertainJobs: async () => [],
      listResolvedJobs: async () => [],
      recordSubmission: async () => { order.push('record'); },
        recordProgress: async () => undefined,
        recordResultMetadata: async () => undefined,
        complete: async () => { order.push('complete'); },
        archiveFailed: async () => { order.push('archive'); },
      },
      fetchBinary: async () => { order.push('download'); return { bytes: new Uint8Array([1]), contentType: 'video/mp4' }; },
      store: async () => { order.push('store'); },
      sleep: async () => undefined,
      audit: async () => { order.push('audit'); },
    };
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'completed', resultPath: `${ORG}/${JOB}.mp4` });
    expect(order).toEqual(['audit', 'begin', 'submit', 'record', 'poll', 'result', 'download', 'store', 'complete', 'audit']);
  });

  it('submit stores the production spec (duration, narration, music, language) in the job params', async () => {
    const { deps } = makeDeps([]);
    let captured: Record<string, unknown> | undefined;
    deps.jobs.enqueue = async (input) => { captured = input.params; return { jobId: JOB, alreadyExists: false, pgmqMsgId: 42 }; };
    await submitPlatformVideoRequest(deps, {
      organizationId: ORG, userId: 'u-1', prompt: 'x', aspectRatio: '9:16',
      durationSeconds: 30, narration: true, music: false, language: 'Spanish',
    });
    expect(captured).toEqual({
      capability: 'video.generate', aspectRatio: '9:16', source: 'platform',
      durationSeconds: 30, narration: true, music: false, language: 'Spanish',
    });
  });

  it('submit refuses when the capability binding is disabled', async () => {
    const { deps } = makeDeps([]);
    (deps.repo as unknown as { getBinding: () => Promise<null> }).getBinding = async () => null;
    await expect(submitPlatformVideoRequest(deps, { organizationId: ORG, userId: 'u-1', prompt: 'x' }))
      .rejects.toBeInstanceOf(MediaBridgeError);
  });
});

describe('platform media bridge — parity with the worker executor', () => {
  it('stops polling on local cancellation: no archive, no complete', async () => {
    const { deps, order, archived } = makeDeps([
      { status: 'processing' },
      { status: 'completed', video_url: 'https://cdn.example.test/vid-9.mp4' },
    ]);
    let reads = 0;
    deps.jobs.getJob = async () => {
      reads += 1;
      return reads >= 2 ? { ...jobRow, status: 'cancelled' } : jobRow;
    };
    const res = await runPlatformVideoJob(deps, { ...jobRow, promptId: 'vid-9' });
    expect(res).toEqual({ outcome: 'cancelled' });
    expect(archived).toEqual([]);
    expect(order.filter((o) => o === 'poll')).toHaveLength(1);
    expect(order).not.toContain('complete');
  });

  it('verifies the artifact and records metadata before storing when the seam is wired', async () => {
    const { deps, order } = makeDeps([
      { status: 'completed', video_url: 'https://cdn.example.test/vid-9.mp4' },
    ]);
    deps.verifyIngest = async () => ({ durationSeconds: 8.1, width: 1080, height: 1920, hasAudio: true });
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res.outcome).toBe('completed');
    expect(order).toEqual(['audit', 'begin', 'submit', 'record', 'poll', 'download', 'metadata', 'store', 'complete', 'audit']);
  });

  it('a failed verification fails typed and never stores', async () => {
    const { deps, order, archived } = makeDeps([
      { status: 'completed', video_url: 'https://cdn.example.test/vid-9.mp4' },
    ]);
    deps.verifyIngest = async () => { throw new MediaBridgeError('MEDIA_VERIFICATION_FAILED', 'no audio stream'); };
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'failed', errorCode: 'MEDIA_VERIFICATION_FAILED' });
    expect(archived).toEqual([{ code: 'MEDIA_VERIFICATION_FAILED' }]);
    expect(order).not.toContain('store');
    expect(order).not.toContain('complete');
  });

  it('avatar submit refuses when no avatar binding is registered (not-available by default)', async () => {
    const { deps } = makeDeps([]);
    (deps.repo as unknown as { getBinding: () => Promise<null> }).getBinding = async () => null;
    await expect(submitPlatformAvatarRequest(deps, {
      organizationId: ORG, userId: 'u-1', prompt: 'hola', avatarId: 'avatar-42',
    })).rejects.toBeInstanceOf(MediaBridgeError);
  });

  it('avatar submit enqueues with the avatar capability key once a binding exists', async () => {
    const { deps } = makeDeps([]);
    (deps.repo as unknown as { getBinding: (k: string) => Promise<unknown> }).getBinding = async (key: string) => ({
      capabilityKey: key, endpointId: EP, toolName: 'create_video_from_avatar', enabled: true, config: {},
    });
    let captured: Record<string, unknown> | undefined;
    deps.jobs.enqueue = async (input) => { captured = input.params; return { jobId: JOB, alreadyExists: false, pgmqMsgId: 42 }; };
    const res = await submitPlatformAvatarRequest(deps, {
      organizationId: ORG, userId: 'u-1', prompt: 'hola', avatarId: 'avatar-42', language: 'Spanish',
    });
    expect(res).toEqual({ jobId: JOB, alreadyExists: false });
    expect(captured).toEqual({
      capability: 'video.generate_from_avatar', avatarId: 'avatar-42', source: 'platform', language: 'Spanish',
    });
  });

  it('persists provider progress when the binding declares a progressPath', async () => {
    const { deps } = makeDeps([
      { status: 'processing', progress: 40 },
      { status: 'completed', video_url: 'https://cdn.example.test/vid-9.mp4' },
    ]);
    (deps.repo as unknown as { getBinding: () => Promise<unknown> }).getBinding = async () => ({
      capabilityKey: 'video.generate', endpointId: EP, toolName: 'generate_video', enabled: true,
      config: { statusTool: 'get_video', progressPath: 'progress' },
    });
    const writes: { percent: number | null; stage: string | null }[] = [];
    deps.jobs.recordProgress = async (_j: string, percent: number | null, stage: string | null) => {
      writes.push({ percent, stage });
    };
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res.outcome).toBe('completed');
    expect(writes.some((w) => w.percent === 40)).toBe(true);
  });
});

describe('platform media bridge — uncertain submissions (parity with the worker executor)', () => {
  const HEYGEN_CFG = {
    submitArgs: { prompt: '{{brief}}' },
    correlationArg: 'title', correlationTemplate: '{{prompt}} [{{correlationId}}]',
    idPath: 'session_id',
    statusTool: 'get_video_agent_session', statusArgs: { session_id: '{{externalId}}' },
    statusPath: 'status', doneValues: ['completed'], failedValues: ['failed', 'error', 'cancelled'],
    resultTool: 'get_video', resultArgs: { video_id: '{{statusVideoId}}' }, resultIdPath: 'video_id',
    resultUrlPath: 'video_url',
    reconcileTool: 'list_videos', reconcileArgs: {}, reconcileListPath: 'videos',
    reconcileIdPath: 'video_id', reconcileCreatedPath: 'created_at',
    reconcileCorrelationPath: 'title', reconcileTitlePath: 'title',
  };

  function worldDeps(w: {
    status: string; promptId: string | null; recordFailures: number;
    history: Record<string, unknown>[]; submits: number; listCalls: number; resolveCalls: number;
    attemptBegun?: boolean;
    attempt?: MediaSubmissionAttempt | null;
  }) {
    const baseRow = { ...jobRow, prompt: 'a bakery at dawn' };
    const attempt = {
      endpointId: EP, toolName: 'create_video_agent', capability: 'video.generate',
      args: {}, attemptedAt: '2026-12-10T12:00:00.000Z', attemptNo: 1, authorizedResubmit: false,
    };
    const row = (): MediaJobRow => ({
      ...baseRow, status: w.status, promptId: w.promptId,
      submissionAttempt: w.attempt ?? (w.attemptBegun ? attempt : null), reconciliation: null,
    });
    const repo = {
      getBinding: async () => ({
        capabilityKey: 'video.generate', endpointId: EP, toolName: 'create_video_agent',
        enabled: true, config: HEYGEN_CFG,
      }),
    } as unknown as PlatformRepository;
    const json = (payload: unknown) => ({ ok: true, data: { content: JSON.stringify(payload) } }) as never;
    const deps: MediaBridgeDeps = {
      repo,
      caller: {
        callTool: async (_ep: string, tool: string) => {
          if (tool === 'create_video_agent') { w.submits += 1; return json({ session_id: 'sess-1' }); }
          if (tool === 'get_video_agent_session') return json({ status: 'completed', video_id: 'vid-1' });
          if (tool === 'get_video') return json({ status: 'completed', video_url: 'https://cdn.example.test/f.mp4' });
          if (tool === 'list_videos') { w.listCalls += 1; return json({ videos: w.history }); }
          throw new Error(`unexpected tool ${tool}`);
        },
      },
      jobs: {
        enqueue: async () => ({ jobId: JOB, alreadyExists: false, pgmqMsgId: 42 }),
        getJob: async () => row(),
        beginSubmission: async (_j: string, att: MediaSubmissionAttempt) => {
          // Persist the armed attempt (with its F4 stamp) like the
          // real RPC, so the bridge's arm verification re-read sees it.
          w.attemptBegun = true;
          w.attempt = { ...att, attemptNo: 1, attemptedAt: '2026-12-10T12:00:00.000Z', authorizedResubmit: false };
        },
        recordSubmission: async () => {
          if (w.recordFailures > 0) { w.recordFailures -= 1; throw new Error('db down'); }
        },
        markSubmissionUncertain: async () => { w.status = 'submission_uncertain'; },
        recordReconciliation: async () => undefined,
        resolveSubmissionUncertain: async (_j: string, resolution: { resolution: string; discoveredPromptId?: string }) => {
          w.resolveCalls += 1;
          if (resolution.resolution === 'reconciled') {
            w.promptId = resolution.discoveredPromptId ?? null; w.status = 'processing';
          }
        },
        listUncertainJobs: async () => [],
        listResolvedJobs: async () => [],
        recordProgress: async () => undefined,
        recordResultMetadata: async () => undefined,
        complete: async () => { w.status = 'completed'; },
        archiveFailed: async () => { w.status = 'dead_lettered'; },
      },
      fetchBinary: async () => ({ bytes: new Uint8Array([1]), contentType: 'video/mp4' }),
      store: async () => undefined,
      sleep: async () => undefined,
      // Deterministic nonce (mirrors the worker uncertainty suite), so
      // the correlation token the arm records is assertable in history.
      correlationNonce: () => '0123456789abcdef',
    };
    return { deps, row };
  }

  it('ack-lost: the job goes uncertain and a replay reconciles instead of resubmitting', async () => {
    const w = { status: 'processing', promptId: null as string | null, recordFailures: 99, history: [] as Record<string, unknown>[], submits: 0, listCalls: 0, resolveCalls: 0 };
    const { deps, row } = worldDeps(w);
    const res1 = await runPlatformVideoJob(deps, row());
    expect(res1).toEqual({ outcome: 'uncertain', messageSettled: true });
    const res2 = await runPlatformVideoJob(deps, row());
    expect(res2.outcome).toBe('uncertain');
    expect(w.submits).toBe(1);
    expect(w.resolveCalls).toBe(0);
  });

  it('reconciliation found: the discovered video completes the job, still one submission', async () => {
    const w = {
      status: 'processing', promptId: null as string | null, recordFailures: 99,
      history: [{ video_id: 'vid-found', created_at: '2026-12-10T12:01:00.000Z', title: `a bakery at dawn [tugpt:${JOB}:1:0123456789abcdef]` }],
      submits: 0, listCalls: 0, resolveCalls: 0,
    };
    const { deps, row } = worldDeps(w);
    const res = await runPlatformVideoJob(deps, row());
    expect(res.outcome).toBe('completed');
    expect(w.submits).toBe(1);
    expect(w.promptId).toBe('video:vid-found');
  });

  it("another customer's same-title video is never adopted (parity): title alone does not resolve", async () => {
    const w = {
      status: 'processing', promptId: null as string | null, recordFailures: 99,
      history: [
        { video_id: 'vid-other', created_at: '2026-12-10T12:01:00.000Z', title: 'a bakery at dawn [tugpt:20000000-0000-4000-8000-000000000099:1]' },
        { video_id: 'vid-bare', created_at: '2026-12-10T12:02:00.000Z', title: 'a bakery at dawn' },
      ],
      submits: 0, listCalls: 0, resolveCalls: 0,
    };
    const { deps, row } = worldDeps(w);
    const res1 = await runPlatformVideoJob(deps, row());
    expect(res1.outcome).toBe('uncertain');
    const res2 = await runPlatformVideoJob(deps, row());
    expect(res2.outcome).toBe('uncertain');
    expect(w.submits).toBe(1);
    expect(w.promptId).toBeNull();
    expect(w.resolveCalls).toBe(0);
  });

  it('a cancelled row returns before any provider call (restart durability)', async () => {
    const w = { status: 'cancelled', promptId: 'sess-1' as string | null, recordFailures: 0, history: [] as Record<string, unknown>[], submits: 0, listCalls: 0, resolveCalls: 0 };
    const { deps, row } = worldDeps(w);
    const res = await runPlatformVideoJob(deps, row());
    expect(res).toEqual({ outcome: 'cancelled' });
    expect(w.submits).toBe(0);
    expect(w.listCalls).toBe(0);
  });
});
