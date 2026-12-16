/**
 * Recovery discipline for platform video jobs (ADR-022): a billable
 * submission must happen EXACTLY ONCE per job across crashes and
 * redeliveries. These tests share one stateful fake job row across two
 * executor runs — run 1 crashes at a chosen point, run 2 is the
 * redelivery — and count provider submit calls across both.
 *
 * The discipline: the submission intent is recorded BEFORE the
 * billable call and the external id is persisted
 * (record_media_submission, which itself refuses to overwrite a
 * different id) BEFORE the first poll; a run that finds a recorded id
 * never submits. The window that used to be pinned here as accepted
 * residual risk — provider acknowledged, record never landed — is
 * closed by the uncertain-submission state (migration
 * 20261129000017, paul 2026-12-10 §2): the last test proves the job
 * enters submission_uncertain and a redelivery reconciles instead of
 * resubmitting. The full mitigation matrix (reconciliation found /
 * ambiguous, authorized resubmit, cancellation durability) lives in
 * platform-media-uncertainty.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { runPlatformVideoJob, type PlatformMediaExecutorDeps } from '../src/platform-media-executor';
import type { MediaJobRow, PlatformMediaJobsPort } from '../src/platform-media-jobs';
import type { PlatformMediaRepository } from '../src/platform-media-repo';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const JOB = '10000000-0000-4000-8000-000000000001';
const EP = 'e0000000-0000-4000-8000-000000000001';

interface World {
  promptId: string | null;
  progressPercent: number | null;
  progressStage: string | null;
  status: string;
  submits: number;
  polls: number;
  archived: string[];
  completed: boolean;
  /** Poll payloads by poll index across ALL runs. */
  pollScript: (Record<string, unknown> | 'crash')[];
  recordFailuresLeft: number;
  crashOnSleepCall: number; // 1-based sleep call (across runs) that throws; 0 = never
  sleepCalls: number;
  attempt: MediaJobRow['submissionAttempt'];
  reconciliation: MediaJobRow['reconciliation'];
}

function makeWorld(overrides: Partial<World> = {}): World {
  return {
    promptId: null, progressPercent: null, progressStage: null, status: 'processing',
    submits: 0, polls: 0, archived: [], completed: false,
    pollScript: [{ status: 'completed', video_url: 'https://cdn.example.test/v.mp4' }],
    recordFailuresLeft: 0, crashOnSleepCall: 0, sleepCalls: 0,
    attempt: null, reconciliation: null,
    ...overrides,
  };
}

function rowOf(w: World): MediaJobRow {
  return {
    id: JOB, organizationId: ORG, createdBy: 'u-1', status: w.status,
    prompt: 'a bakery at dawn',
    params: { capability: 'video.generate', source: 'platform', aspectRatio: '9:16' },
    promptId: w.promptId, pgmqMsgId: 42,
    progressPercent: w.progressPercent, progressStage: w.progressStage,
    submissionAttempt: w.attempt, reconciliation: w.reconciliation,
  };
}

function depsOf(w: World, config: Record<string, unknown> = {}): PlatformMediaExecutorDeps {
  const jobs: PlatformMediaJobsPort = {
    getJob: async () => rowOf(w),
    hasClaimablePlatformJob: async () => true,
    beginSubmission: async (_j, attempt) => {
      if (w.promptId !== null) throw new Error('P3M08 conflict');
      if (w.attempt && w.attempt.authorizedResubmit !== true) throw new Error('P3M11 unresolved attempt');
      w.attempt = { ...attempt, attemptNo: (w.attempt?.attemptNo ?? 0) + 1, authorizedResubmit: false };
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
      if (w.status !== 'submission_uncertain') throw new Error('P3M11 not uncertain');
      if (resolution.resolution === 'reconciled') {
        w.promptId = resolution.discoveredPromptId; w.status = 'processing';
      } else if (resolution.resolution === 'resubmit_authorized') {
        if (w.attempt) w.attempt = { ...w.attempt, authorizedResubmit: true };
        w.status = 'processing';
      } else {
        w.status = 'cancelled';
      }
    },
    listUncertainJobs: async () => (w.status === 'submission_uncertain' ? [rowOf(w)] : []),
    listResolvedJobs: async () => [],
    recordSubmission: async (_j, externalId) => {
      if (w.recordFailuresLeft > 0) { w.recordFailuresLeft -= 1; throw new Error('db blip'); }
      if (w.promptId !== null && w.promptId !== externalId) throw new Error('P3M08 conflict');
      w.promptId = externalId;
    },
    recordProgress: async (_j, percent, stage) => {
      if (percent !== null) w.progressPercent = percent;
      if (stage !== null) w.progressStage = stage;
    },
    recordResultMetadata: async () => undefined,
    complete: async () => { w.completed = true; w.status = 'completed'; },
    archiveFailed: async (_m, _j, code) => { w.archived.push(code); w.status = 'failed'; },
  };
  const repo = {
    getBinding: async () => ({
      capabilityKey: 'video.generate', endpointId: EP, toolName: 'generate_video', enabled: true,
      config: { statusTool: 'get_video', ...config },
    }),
  } as unknown as PlatformMediaRepository;
  return {
    repo,
    jobs,
    caller: {
      callTool: async (_ep: string, tool: string) => {
        if (tool === 'generate_video') {
          w.submits += 1;
          return { ok: true, data: { content: JSON.stringify({ video_id: 'vid-9', status: 'processing' }) } } as never;
        }
        const step = w.pollScript[Math.min(w.polls, w.pollScript.length - 1)];
        w.polls += 1;
        if (step === 'crash') throw new Error('socket reset mid-poll');
        return { ok: true, data: { content: JSON.stringify(step) } } as never;
      },
    },
    fetchBinary: async () => ({ bytes: new Uint8Array([1, 2, 3]), contentType: 'video/mp4' }),
    store: async () => undefined,
    sleep: async () => {
      w.sleepCalls += 1;
      if (w.crashOnSleepCall === w.sleepCalls) throw new Error('worker process killed');
    },
  };
}

describe('platform media recovery — exactly one billable submission', () => {
  it('crash mid-poll (after the ack was recorded): resume polls the recorded id and never resubmits', async () => {
    const w = makeWorld({
      pollScript: [
        { status: 'processing' },
        { status: 'processing' },
        { status: 'completed', video_url: 'https://cdn.example.test/v.mp4' },
      ],
      crashOnSleepCall: 1, // killed while waiting between poll 1 and poll 2
    });
    await expect(runPlatformVideoJob(depsOf(w), rowOf(w))).rejects.toThrow('worker process killed');
    expect(w.submits).toBe(1);
    expect(w.promptId).toBe('vid-9');

    // Redelivery: the claimed row now carries the recorded id.
    const res = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res.outcome).toBe('completed');
    expect(w.submits).toBe(1); // exactly one submission across crash + recovery
    expect(w.completed).toBe(true);
  });

  it('crash before the submission is acknowledged (submit call never returns): AMBIGUOUS under F4 — uncertain, never terminally failed, never resubmitted', async () => {
    // F4 supersedes the previous expectation (terminal
    // PLATFORM_SUBMIT_FAILED): a submit call that throws may have
    // reached the provider, so the charge — if any — must stay
    // attributable. The job enters submission_uncertain (message
    // settled by the mark RPC, not archived as a failure) and every
    // later run reconciles instead of submitting.
    const w = makeWorld();
    const deps = depsOf(w);
    deps.caller.callTool = async () => { w.submits += 1; throw new Error('connection refused'); };
    const res = await runPlatformVideoJob(deps, rowOf(w));
    expect(res).toEqual({ outcome: 'uncertain', messageSettled: true });
    expect(w.submits).toBe(1);
    expect(w.promptId).toBeNull();
    expect(w.archived).toEqual([]); // NOT archived as failed: the submission may exist
    expect(w.status).toBe('submission_uncertain');
    // The armed attempt carries the F4 stamp and identity.
    expect(w.attempt?.submissionState).toBe('reconciliation_pending');
    expect(w.attempt?.reconciliationPending).toBe(true);
    expect(w.attempt?.idempotencyIdentity).toBeTruthy();

    // Restart replay: reconciliation only, still exactly one submit.
    const res2 = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res2.outcome).toBe('uncertain');
    expect(w.submits).toBe(1);
  });

  it('progress recorded before the crash survives into the resumed run (monotonic surface state)', async () => {
    const w = makeWorld({
      pollScript: [
        { status: 'processing', progress: 40 },
        { status: 'processing', progress: 40 },
        { status: 'completed', video_url: 'https://cdn.example.test/v.mp4' },
      ],
      crashOnSleepCall: 2,
    });
    const cfg = { progressPath: 'progress' };
    await expect(runPlatformVideoJob(depsOf(w, cfg), rowOf(w))).rejects.toThrow('worker process killed');
    expect(w.progressPercent).toBe(40);
    const res = await runPlatformVideoJob(depsOf(w, cfg), rowOf(w));
    expect(res.outcome).toBe('completed');
    expect(w.submits).toBe(1);
    expect(w.progressPercent).toBe(40); // never rewound, never fabricated upward
  });

  it('the former residual window, mitigated: ack received but the record never lands — the job goes uncertain and a redelivery reconciles instead of resubmitting', async () => {
    const w = makeWorld({ recordFailuresLeft: 99 });
    const res1 = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res1).toEqual({ outcome: 'uncertain', messageSettled: true });
    expect(w.submits).toBe(1); // the provider was billed exactly once
    expect(w.promptId).toBeNull(); // …and the id never landed
    expect(w.status).toBe('submission_uncertain'); // …so the job waits in the distinct state
    expect(w.polls).toBe(0);
    expect(w.reconciliation?.lastOutcome).toBe('not_found'); // no discovery tool configured on this binding

    // Redelivery / worker restart: the persisted state routes the run
    // to reconciliation only. Submitting again is impossible from here.
    const res2 = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res2.outcome).toBe('uncertain');
    expect(w.submits).toBe(1);
    expect(w.polls).toBe(0);
  });
});
