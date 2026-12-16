/**
 * F4 enforcement on the platform video path (ChatGPT review ruling):
 * the flag-before-submit sequence at the executor's crash points.
 *
 *   1. Crash BEFORE the transition (the arm write fails): the
 *      provider is never called and nothing is marked — the job was
 *      never armed, so a redelivery may arm it fresh.
 *   2. Arm write that does not verify (the persisted attempt lacks
 *      the reconciliation-pending stamp): the executor refuses —
 *      provider never called.
 *   3. Crash AFTER the transition, BEFORE the submission (armed
 *      attempt persisted, no external id, job still 'processing'):
 *      the next run submits NOTHING — it marks uncertain and
 *      reconciles.
 *   4. Provider accepted BEFORE the local acknowledgement (success
 *      response unreadable): exactly one submission; the job enters
 *      uncertain; a later reconciliation pass adopts the provider's
 *      video by correlation and completes the job — reconcile from
 *      the pending state, exactly once.
 *   5. Duplicate submission attempts (two executor runs racing one
 *      job): exactly one provider submission in total.
 *   6. The classification boundary: a tool ERROR result is a
 *      definitive rejection (typed failure, no uncertain state);
 *      only ambiguous outcomes reconcile.
 */
import { describe, expect, it } from 'vitest';
import {
  runPlatformVideoJob, type PlatformMediaExecutorDeps,
} from '../src/platform-media-executor';
import type {
  MediaJobRow, MediaReconciliationRecord, MediaSubmissionAttempt, PlatformMediaJobsPort,
} from '../src/platform-media-jobs';
import type { PlatformMediaRepository } from '../src/platform-media-repo';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const JOB = '10000000-0000-4000-8000-000000000001';
const EP = 'e0000000-0000-4000-8000-000000000001';
const NONCE = '0123456789abcdef';
const TOKEN_1 = `tugpt:${JOB}:1:${NONCE}`;

const CFG = {
  submitArgs: { prompt: '{{brief}}' },
  correlationArg: 'title',
  correlationTemplate: '{{prompt}} [{{correlationId}}]',
  idPath: 'session_id',
  statusTool: 'get_video_agent_session',
  statusArgs: { session_id: '{{externalId}}' },
  statusPath: 'status',
  doneValues: ['completed'],
  failedValues: ['failed', 'error', 'cancelled'],
  resultTool: 'get_video',
  resultArgs: { video_id: '{{statusVideoId}}' },
  resultIdPath: 'video_id',
  resultUrlPath: 'video_url',
  reconcileTool: 'list_videos',
  reconcileArgs: {},
  reconcileListPath: 'videos',
  reconcileIdPath: 'video_id',
  reconcileCreatedPath: 'created_at',
  reconcileCorrelationPath: 'title',
  reconcileTitlePath: 'title',
};

interface World {
  status: string;
  promptId: string | null;
  attempt: MediaSubmissionAttempt | null;
  reconciliation: MediaReconciliationRecord | null;
  submits: number;
  begins: number;
  archived: string[];
  completed: boolean;
  history: Record<string, unknown>[];
  beginThrows: boolean;
  beginPersists: boolean;
  submitMode: 'ok' | 'throw' | 'garbage' | 'tool-error';
}

function makeWorld(overrides: Partial<World> = {}): World {
  return {
    status: 'processing', promptId: null, attempt: null, reconciliation: null,
    submits: 0, begins: 0, archived: [], completed: false, history: [],
    beginThrows: false, beginPersists: true, submitMode: 'ok',
    ...overrides,
  };
}

function rowOf(w: World): MediaJobRow {
  return {
    id: JOB, organizationId: ORG, createdBy: 'u-1', status: w.status,
    prompt: 'a bakery at dawn',
    params: { capability: 'video.generate', source: 'platform', aspectRatio: '9:16' },
    promptId: w.promptId, pgmqMsgId: 42,
    progressPercent: null, progressStage: null,
    submissionAttempt: w.attempt, reconciliation: w.reconciliation,
  };
}

function depsOf(w: World): PlatformMediaExecutorDeps {
  const jobs: PlatformMediaJobsPort = {
    getJob: async () => rowOf(w),
    hasClaimablePlatformJob: async () => true,
    beginSubmission: async (_j, attempt) => {
      // Mirrors begin_media_submission: refuse over a recorded id or
      // an unrecorded, unauthorized attempt (the row lock serializes
      // concurrent begins in the real RPC; the fake's body runs
      // synchronously, which gives the same serialization here).
      if (w.beginThrows) throw new Error('database unavailable');
      if (w.promptId !== null) throw new Error('P3M08');
      if (w.attempt && w.attempt.authorizedResubmit !== true) throw new Error('P3M11');
      w.begins += 1;
      if (w.beginPersists) {
        w.attempt = {
          ...attempt, attemptedAt: '2026-12-15T00:00:00.000Z',
          attemptNo: w.attempt ? (w.attempt.attemptNo ?? 1) + 1 : 1,
          authorizedResubmit: false,
        };
      }
    },
    recordSubmission: async (_j, externalId) => {
      if (w.promptId !== null && w.promptId !== externalId) throw new Error('P3M08');
      w.promptId = externalId;
    },
    markSubmissionUncertain: async () => { w.status = 'submission_uncertain'; },
    recordReconciliation: async (_j, rec) => {
      const prev = w.reconciliation ?? { attempts: [] };
      w.reconciliation = {
        attempts: [...prev.attempts, rec], lastOutcome: rec.outcome,
        ...(rec.discoveredPromptId ? { discoveredPromptId: rec.discoveredPromptId } : {}),
      };
    },
    resolveSubmissionUncertain: async (_j, resolution) => {
      if (w.status !== 'submission_uncertain') throw new Error('P3M11');
      if (resolution.resolution === 'reconciled') {
        w.promptId = resolution.discoveredPromptId; w.status = 'processing';
      }
    },
    listUncertainJobs: async () => (w.status === 'submission_uncertain' ? [rowOf(w)] : []),
    listResolvedJobs: async () => [],
    recordProgress: async () => undefined,
    recordResultMetadata: async () => undefined,
    recordScreening: async () => undefined,
    complete: async () => { w.completed = true; w.status = 'completed'; },
    archiveFailed: async (_m, _j, code) => { w.archived.push(code); w.status = 'dead_lettered'; },
  };
  const repo = {
    getBinding: async () => ({
      capabilityKey: 'video.generate', endpointId: EP, toolName: 'create_video_agent',
      enabled: true, config: CFG,
    }),
  } as unknown as PlatformMediaRepository;
  const json = (payload: unknown) => ({ ok: true, data: { content: JSON.stringify(payload) } }) as never;
  return {
    repo,
    jobs,
    caller: {
      callTool: async (_ep: string, tool: string) => {
        if (tool === 'create_video_agent') {
          w.submits += 1;
          if (w.submitMode === 'throw') throw new Error('socket reset after the request was sent');
          if (w.submitMode === 'garbage') {
            return { ok: true, data: { content: 'not json at all' } } as never;
          }
          if (w.submitMode === 'tool-error') {
            return { ok: false, code: 'TOOL_REJECTED' } as never;
          }
          return json({ session_id: 'sess-1', status: 'processing' });
        }
        if (tool === 'get_video_agent_session') return json({ status: 'completed', video_id: 'vid-1' });
        if (tool === 'get_video') return json({ status: 'completed', video_url: 'https://cdn.example.test/v.mp4' });
        if (tool === 'list_videos') return json({ videos: w.history });
        throw new Error(`unexpected tool ${tool}`);
      },
    },
    fetchBinary: async () => ({ bytes: new Uint8Array([1, 2, 3]), contentType: 'video/mp4' }),
    probe: async () => ({
      format: 'mov,mp4', durationSeconds: 30, width: 1080, height: 1920,
      videoCodec: 'h264', audioCodec: 'aac', hasAudio: true,
    }),
    store: async () => undefined,
    sleep: async () => undefined,
    correlationNonce: () => NONCE,
  };
}

describe('F4 — flag before submit, at the crash points', () => {
  it('1. crash BEFORE the transition: arm write fails → provider never called, nothing marked', async () => {
    const w = makeWorld({ beginThrows: true });
    await expect(runPlatformVideoJob(depsOf(w), rowOf(w))).rejects.toThrow('database unavailable');
    expect(w.submits).toBe(0);
    expect(w.status).toBe('processing'); // not uncertain: no attempt was ever armed
    expect(w.archived).toEqual([]);
  });

  it('2. arm write does not verify (stamp never persisted): executor refuses → provider never called', async () => {
    const w = makeWorld({ beginPersists: false });
    await expect(runPlatformVideoJob(depsOf(w), rowOf(w)))
      .rejects.toMatchObject({ code: 'SUBMISSION_ARM_UNVERIFIED' });
    expect(w.submits).toBe(0);
    expect(w.begins).toBe(1);
  });

  it('3. crash AFTER the transition, BEFORE the submission: next run submits nothing, marks uncertain, reconciles', async () => {
    const armedAttempt: MediaSubmissionAttempt = {
      endpointId: EP, toolName: 'create_video_agent', capability: 'video.generate',
      args: { title: `a bakery at dawn [${TOKEN_1}]` },
      correlationId: TOKEN_1,
      submissionState: 'reconciliation_pending', reconciliationPending: true,
      idempotencyIdentity: TOKEN_1,
      attemptedAt: '2026-12-15T00:00:00.000Z', attemptNo: 1, authorizedResubmit: false,
    };
    const w = makeWorld({ attempt: armedAttempt });
    const res = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res).toEqual({ outcome: 'uncertain', messageSettled: true });
    expect(w.submits).toBe(0); // the armed attempt is never treated as fresh work
    expect(w.begins).toBe(0);
    expect(w.status).toBe('submission_uncertain');
    expect(w.reconciliation?.lastOutcome).toBe('not_found');
  });

  it('4. provider accepted BEFORE the local ack (unreadable success): one submission, uncertain, then reconciled exactly once', async () => {
    const w = makeWorld({ submitMode: 'garbage' });
    const res1 = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res1).toEqual({ outcome: 'uncertain', messageSettled: true });
    expect(w.submits).toBe(1);
    expect(w.attempt?.submissionState).toBe('reconciliation_pending');
    expect(w.attempt?.idempotencyIdentity).toBe(TOKEN_1);
    expect(w.archived).toEqual([]);

    // The provider's catalogue now shows the video the lost ack hid,
    // carrying the armed attempt's correlation token.
    w.history = [{
      video_id: 'vid-found', created_at: '2026-12-15T00:01:00.000Z',
      title: `a bakery at dawn [${TOKEN_1}]`,
    }];
    const res2 = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res2.outcome).toBe('completed');
    expect(w.submits).toBe(1); // reconciled from the pending state — never resubmitted
    expect(w.promptId).toBe('video:vid-found');
    expect(w.reconciliation?.lastOutcome).toBe('found');
    expect(w.completed).toBe(true);
  });

  it('5. duplicate submission attempts: two racing executor runs produce exactly ONE provider submission', async () => {
    const w = makeWorld();
    const results = await Promise.allSettled([
      runPlatformVideoJob(depsOf(w), rowOf(w)),
      runPlatformVideoJob(depsOf(w), rowOf(w)),
    ]);
    expect(w.submits).toBe(1);
    expect(w.begins).toBe(1); // the second begin was refused over the armed attempt (P3M11)
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
  });

  it('6. classification boundary: a tool ERROR result is a definitive rejection — typed failure, no uncertain state', async () => {
    const w = makeWorld({ submitMode: 'tool-error' });
    const res = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res).toEqual({ outcome: 'failed', errorCode: 'PLATFORM_CALL_FAILED' });
    expect(w.submits).toBe(1);
    expect(w.status).toBe('dead_lettered'); // archived as failed by the fail path
    expect(w.reconciliation).toBeNull();
  });
});
