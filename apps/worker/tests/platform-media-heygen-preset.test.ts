/**
 * HeyGen registration preset (ADR-022 D5) driven through the platform
 * media executor against a fake caller whose payloads follow the
 * RECORDED HeyGen MCP flow (2026-11-23): create_video_agent returns a
 * session id and a video id at once; get_video_agent_session is polled
 * until 'completed' and its terminal payload carries the video id;
 * get_video then returns the playback URL. No live calls, no credits.
 */
import { describe, expect, it } from 'vitest';
import { runPlatformVideoJob, type PlatformMediaExecutorDeps } from '../src/platform-media-executor';
import {
  HEYGEN_AVATAR_BINDING, HEYGEN_AVATAR_TOOLS, HEYGEN_VIDEO_BINDING, HEYGEN_VIDEO_TOOLS,
} from '../src/platform-media-heygen-preset';
import type { MediaJobRow, MediaSubmissionAttempt } from '../src/platform-media-jobs';
import type { PlatformMediaRepository } from '../src/platform-media-repo';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const JOB = '10000000-0000-4000-8000-000000000001';
const EP = 'e0000000-0000-4000-8000-000000000001';

const jobRow: MediaJobRow = {
  id: JOB, organizationId: ORG, createdBy: 'u-1', status: 'processing',
  prompt: 'a 30-second vertical commercial for a neighbourhood bakery, warm morning light',
  params: { capability: 'video.generate', source: 'platform', aspectRatio: '9:16', durationSeconds: 30 },
  promptId: null, pgmqMsgId: 42, progressPercent: null, progressStage: null,
  submissionAttempt: null, reconciliation: null,
};

function makeDeps() {
  let persistedAttempt: MediaSubmissionAttempt | null = null;
  const order: string[] = [];
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const auditEvents: Record<string, unknown>[] = [];
  let sessionPolls = 0;
  const repo = {
    getBinding: async () => ({
      capabilityKey: 'video.generate', endpointId: EP,
      toolName: HEYGEN_VIDEO_BINDING.toolName, enabled: true,
      config: { ...HEYGEN_VIDEO_BINDING.config },
    }),
  } as unknown as PlatformMediaRepository;
  const deps: PlatformMediaExecutorDeps = {
    repo,
    caller: {
      callTool: async (_ep: string, tool: string, args: Record<string, unknown>) => {
        calls.push({ tool, args });
        if (tool === 'create_video_agent') {
          order.push('submit');
          return { ok: true, data: { content: JSON.stringify({ session_id: 'sess-1', video_id: 'vid-1', status: 'pending' }) } } as never;
        }
        if (tool === 'get_video_agent_session') {
          order.push('poll-session');
          sessionPolls += 1;
          const payload = sessionPolls < 2
            ? { session_id: 'sess-1', status: 'processing' }
            : { session_id: 'sess-1', status: 'completed', video_id: 'vid-1' };
          return { ok: true, data: { content: JSON.stringify(payload) } } as never;
        }
        if (tool === 'get_video') {
          order.push('get-video');
          return { ok: true, data: { content: JSON.stringify({ video_id: 'vid-1', status: 'completed', video_url: 'https://cdn.example.test/vid-1.mp4' }) } } as never;
        }
        throw new Error(`unexpected tool ${tool}`);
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
      recordResultMetadata: async () => undefined,
      complete: async () => { order.push('complete'); },
      archiveFailed: async () => { order.push('archive'); },
    },
    fetchBinary: async () => { order.push('download'); return { bytes: new Uint8Array([1, 2, 3]), contentType: 'video/mp4' }; },
    store: async () => { order.push('store'); },
    sleep: async () => undefined,
    audit: async (event) => { auditEvents.push(event); },
  };
  return { deps, order, calls, auditEvents };
}

describe('HeyGen preset through the executor', () => {
  it('declares exactly the three recorded tools the flow needs', () => {
    expect(HEYGEN_VIDEO_TOOLS).toEqual(['create_video_agent', 'get_video_agent_session', 'get_video']);
    expect(HEYGEN_VIDEO_BINDING.toolName).toBe('create_video_agent');
  });

  it('runs submit → record session id → poll session → get_video → deliver → complete', async () => {
    const { deps, order } = makeDeps();
    const res = await runPlatformVideoJob(deps, jobRow);
    expect(res).toEqual({ outcome: 'completed', resultPath: `${ORG}/${JOB}.mp4` });
    expect(order).toEqual(['begin', 'submit', 'record', 'poll-session', 'poll-session', 'get-video', 'download', 'store', 'complete']);
  });

  it('submits the bounded brief with generate mode and portrait orientation for a 9:16 job', async () => {
    const { deps, calls } = makeDeps();
    await runPlatformVideoJob(deps, jobRow);
    const submit = calls.find((c) => c.tool === 'create_video_agent');
    expect(submit?.args.mode).toBe('generate');
    expect(submit?.args.orientation).toBe('portrait');
    const brief = String(submit?.args.prompt);
    expect(brief).toContain('30-second');
    expect(brief).toContain('9:16 (portrait)');
    expect(brief).toContain('1080 × 1920');
    expect(brief).toContain('professional narration');
    expect(brief).toContain('background music');
    expect(brief).toContain(jobRow.prompt);
    const session = calls.find((c) => c.tool === 'get_video_agent_session');
    expect(session?.args).toEqual({ session_id: 'sess-1' });
    const getVideo = calls.find((c) => c.tool === 'get_video');
    expect(getVideo?.args).toEqual({ video_id: 'vid-1' });
  });

  it('a resumed job polls the recorded session without resubmitting', async () => {
    const { deps, order } = makeDeps();
    const res = await runPlatformVideoJob(deps, { ...jobRow, promptId: 'sess-1' });
    expect(res.outcome).toBe('completed');
    expect(order).not.toContain('submit');
    expect(order).not.toContain('record');
  });
});

describe('HeyGen avatar preset through the executor', () => {
  const avatarJob: MediaJobRow = {
    ...jobRow,
    prompt: 'Welcome to Brisa Verde — fresh flowers, delivered weekly.',
    params: { capability: 'video.generate_from_avatar', source: 'platform', avatarId: 'avatar-42', language: 'Spanish' },
  };

  function makeAvatarDeps() {
    const order: string[] = [];
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    let polls = 0;
    const repo = {
      getBinding: async (key: string) => (key === 'video.generate_from_avatar'
        ? {
          capabilityKey: key, endpointId: EP,
          toolName: HEYGEN_AVATAR_BINDING.toolName, enabled: true,
          config: { ...HEYGEN_AVATAR_BINDING.config },
        }
        : null),
    } as unknown as PlatformMediaRepository;
    let persistedAttempt: MediaSubmissionAttempt | null = null;
    const deps: PlatformMediaExecutorDeps = {
      repo,
      caller: {
        callTool: async (_ep: string, tool: string, args: Record<string, unknown>) => {
          calls.push({ tool, args });
          if (tool === 'create_video_from_avatar') {
            order.push('submit');
            return { ok: true, data: { content: JSON.stringify({ video_id: 'av-1', status: 'pending' }) } } as never;
          }
          if (tool === 'get_video') {
            order.push('poll');
            polls += 1;
            const payload = polls < 2
              ? { video_id: 'av-1', status: 'processing' }
              : { video_id: 'av-1', status: 'completed', video_url: 'https://cdn.example.test/av-1.mp4' };
            return { ok: true, data: { content: JSON.stringify(payload) } } as never;
          }
          throw new Error(`unexpected tool ${tool}`);
        },
      },
      jobs: {
        getJob: async () => ({ ...avatarJob, submissionAttempt: persistedAttempt }),
        hasClaimablePlatformJob: async () => true,
        beginSubmission: async (_j: string, attempt: MediaSubmissionAttempt) => { order.push('begin'); persistedAttempt = { ...attempt, attemptNo: 1 }; },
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
    };
    return { deps, order, calls };
  }

  it('declares the recorded avatar tools and no progress/cancel surface the provider does not document', () => {
    expect(HEYGEN_AVATAR_TOOLS).toEqual(['create_video_from_avatar', 'get_video']);
    expect(HEYGEN_AVATAR_BINDING.toolName).toBe('create_video_from_avatar');
    expect(HEYGEN_AVATAR_BINDING.config).not.toHaveProperty('progressPath');
    expect(HEYGEN_AVATAR_BINDING.config).not.toHaveProperty('cancelTool');
  });

  it('runs an avatar job end to end on its own binding: submit with avatar_id + raw prompt, poll get_video, deliver', async () => {
    const { deps, order, calls } = makeAvatarDeps();
    const res = await runPlatformVideoJob(deps, avatarJob);
    expect(res).toEqual({ outcome: 'completed', resultPath: `${ORG}/${JOB}.mp4` });
    expect(order).toEqual(['begin', 'submit', 'record', 'poll', 'poll', 'download', 'store', 'complete']);
    const submit = calls.find((c) => c.tool === 'create_video_from_avatar');
    // The raw script, not the video-agent brief: the avatar tool gets {{prompt}}.
    expect(submit?.args).toEqual({ avatar_id: 'avatar-42', prompt: avatarJob.prompt });
    const poll = calls.find((c) => c.tool === 'get_video');
    expect(poll?.args).toEqual({ video_id: 'av-1' });
  });

  it('an avatar job with no avatar binding registered fails closed without submitting', async () => {
    const { deps, order } = makeAvatarDeps();
    (deps.repo as unknown as { getBinding: () => Promise<null> }).getBinding = async () => null;
    const res = await runPlatformVideoJob(deps, avatarJob);
    expect(res).toEqual({ outcome: 'failed', errorCode: 'CAPABILITY_UNAVAILABLE' });
    expect(order).not.toContain('submit');
  });
});
