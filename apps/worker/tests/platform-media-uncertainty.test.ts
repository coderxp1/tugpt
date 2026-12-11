/**
 * Uncertain-submission mitigation (migration 20261129000017, paul
 * 2026-12-10 §2) and cancellation durability (§3), against a stateful
 * fake world shared across executor runs — each run is a fresh
 * executor invocation over the same persisted row, which is exactly
 * what a worker restart / queue redelivery looks like.
 *
 * The §2 HARDENING pass (same directive, pre-landing conditions)
 * adds: adoption requires the correlation identifier embedded in the
 * submission (title text alone NEVER adopts — another customer's
 * video can share a title); history reads page, bounded and
 * recorded; a resubmit authorization is single-use under
 * concurrency, with its audit preserved (migration 20261129000018).
 *
 * The properties under test:
 *   1. The ack-lost window (provider accepted, record never landed)
 *      puts the job in submission_uncertain; NO later run — recovery,
 *      retry, restart replay — ever submits again for it.
 *   2. Reconciliation through provider history (list_videos) adopts
 *      the uniquely CORRELATED video and completes the job with the
 *      discovered id; title-only matches, another job's token, zero
 *      or several correlated matches leave it uncertain.
 *   3. The wedged-crash shape (attempt recorded, no id, job still
 *      'processing') is detected and routed to uncertain, not submit.
 *   4. An explicit resubmit authorization permits exactly one new
 *      submission — under concurrent resolutions, concurrent
 *      executor runs and replays alike; without it, no resolution is
 *      ever attempted by the executor itself.
 *   5. A cancelled job is terminal at every resume path: a restart
 *      replay makes no provider call of any kind.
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
const ATTEMPT_AT = '2026-12-10T12:00:00.000Z';

/** Deterministic nonce injected through the deps seam, so tokens are assertable. */
const NONCE = '0123456789abcdef';

/** The correlation token the first attempt of JOB embeds (mirrors correlationIdFor with the injected nonce). */
const TOKEN_1 = `tugpt:${JOB}:1:${NONCE}`;

/** The HeyGen-shaped binding: session submit, session poll, get_video result, list_videos history. */
const HEYGEN_CFG = {
  submitArgs: { prompt: '{{brief}}', mode: 'generate', orientation: '{{orientation}}' },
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

/** The paginated variant: list_videos answers with a next-page token until the last page. */
const PAGED_CFG = {
  ...HEYGEN_CFG,
  reconcilePageArgs: { page_token: '{{pageToken}}' },
  reconcileNextPagePath: 'next_page_token',
  reconcileMaxPages: 5,
};

interface World {
  status: string;
  promptId: string | null;
  attempt: MediaSubmissionAttempt | null;
  reconciliation: MediaReconciliationRecord | null;
  submits: number;
  begins: number;
  sessionPolls: number;
  getVideoCalls: string[];
  listCalls: number;
  resolveCalls: number;
  completed: boolean;
  stored: number;
  recordFailuresLeft: number;
  /** list_videos payload items for the next discovery calls (single-page shape). */
  history: Record<string, unknown>[];
  /** Paginated history: pages[i] answers page_token '' (first) / `p${i}`; `next` is the token it returns. */
  pages: { items: Record<string, unknown>[]; next?: string }[] | null;
  /** The args of the most recent create_video_agent call (proves what was actually submitted). */
  lastSubmitArgs: Record<string, unknown> | null;
  /** Successful resolutions, in order (the audit trail the RPC would persist). */
  resolutionLog: string[];
  /** get_video payload by video id. */
  videos: Record<string, Record<string, unknown>>;
  /** When set, getJob flips the row to cancelled after this many reads. */
  cancelAfterReads: number;
  jobReads: number;
  /** Session poll statuses, consumed in order (the last one repeats). */
  sessionStatuses: string[];
}

const DEFAULT_SESSION_STATUSES = ['completed'];

function makeWorld(overrides: Partial<World> = {}): World {
  return {
    status: 'processing', promptId: null, attempt: null, reconciliation: null,
    submits: 0, begins: 0, sessionPolls: 0, getVideoCalls: [], listCalls: 0,
    resolveCalls: 0, completed: false, stored: 0,
    recordFailuresLeft: 0, history: [], pages: null, lastSubmitArgs: null,
    resolutionLog: [], videos: {}, cancelAfterReads: 0, jobReads: 0,
    sessionStatuses: DEFAULT_SESSION_STATUSES,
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

function depsOf(w: World, cfg: Record<string, unknown> = HEYGEN_CFG): PlatformMediaExecutorDeps {
  const jobs: PlatformMediaJobsPort = {
    getJob: async () => {
      w.jobReads += 1;
      if (w.cancelAfterReads > 0 && w.jobReads > w.cancelAfterReads) w.status = 'cancelled';
      return rowOf(w);
    },
    hasClaimablePlatformJob: async () => true,
    beginSubmission: async (_j, attempt) => {
      // Mirrors begin_media_submission: refuse over an unrecorded,
      // unauthorized attempt; refuse over a recorded submission.
      // Consuming an authorization stamps it onto the new attempt
      // (migration 20261129000018) and flips it off — single-use.
      if (w.promptId !== null) throw new Error('P3M08');
      if (w.attempt && w.attempt.authorizedResubmit !== true) throw new Error('P3M11');
      w.begins += 1;
      w.attempt = {
        ...attempt, attemptedAt: ATTEMPT_AT,
        attemptNo: w.attempt ? (w.attempt.attemptNo ?? 1) + 1 : 1,
        authorizedResubmit: false,
        ...(w.attempt?.authorization ? { consumedAuthorization: w.attempt.authorization } : {}),
        ...(w.attempt ? { history: [...(w.attempt.history ?? []), w.attempt] } : {}),
      };
    },
    recordSubmission: async (_j, externalId) => {
      if (w.recordFailuresLeft > 0) { w.recordFailuresLeft -= 1; throw new Error('db down'); }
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
      // Mirrors resolve_media_submission_uncertain: the status gate
      // is checked and the state flipped with no await in between —
      // the same serialization the RPC's FOR UPDATE row lock gives
      // it — so a concurrent or replayed resolution is refused.
      w.resolveCalls += 1;
      if (w.status !== 'submission_uncertain') throw new Error('P3M11');
      if (resolution.resolution === 'reconciled') {
        w.promptId = resolution.discoveredPromptId; w.status = 'processing';
        w.resolutionLog.push(`reconciled:${resolution.actor}`);
      } else if (resolution.resolution === 'resubmit_authorized') {
        if (!resolution.note) throw new Error('P3M12');
        if (w.attempt) {
          w.attempt = {
            ...w.attempt, authorizedResubmit: true,
            authorization: { by: resolution.actor, at: ATTEMPT_AT, note: resolution.note },
          };
        }
        w.status = 'processing';
        w.resolutionLog.push(`resubmit_authorized:${resolution.actor}`);
      } else {
        w.status = 'cancelled';
        w.resolutionLog.push(`abandoned:${resolution.actor}`);
      }
    },
    listUncertainJobs: async () => (w.status === 'submission_uncertain' ? [rowOf(w)] : []),
    listResolvedJobs: async () => [],
    recordProgress: async () => undefined,
    recordResultMetadata: async () => undefined,
    complete: async () => { w.completed = true; w.status = 'completed'; },
    archiveFailed: async () => { w.status = 'dead_lettered'; },
  };
  const repo = {
    getBinding: async () => ({
      capabilityKey: 'video.generate', endpointId: EP, toolName: 'create_video_agent',
      enabled: true, config: cfg,
    }),
  } as unknown as PlatformMediaRepository;
  const json = (payload: unknown) => ({ ok: true, data: { content: JSON.stringify(payload) } }) as never;
  return {
    repo,
    jobs,
    caller: {
      callTool: async (_ep: string, tool: string, args: Record<string, unknown>) => {
        if (tool === 'create_video_agent') {
          w.submits += 1;
          w.lastSubmitArgs = args;
          return json({ session_id: 'sess-1', video_id: 'vid-1', status: 'processing' });
        }
        if (tool === 'get_video_agent_session') {
          const status = w.sessionStatuses[Math.min(w.sessionPolls, w.sessionStatuses.length - 1)];
          w.sessionPolls += 1;
          return json({ status, video_id: 'vid-1' });
        }
        if (tool === 'get_video') {
          const id = String(args.video_id ?? '');
          w.getVideoCalls.push(id);
          return json(w.videos[id] ?? { status: 'completed', video_url: 'https://cdn.example.test/v.mp4' });
        }
        if (tool === 'list_videos') {
          w.listCalls += 1;
          if (w.pages) {
            const token = String(args.page_token ?? '');
            const idx = token === '' ? 0 : Number(token.replace(/^p/, ''));
            const page = w.pages[idx] ?? { items: [] };
            return json({
              videos: page.items,
              ...(page.next ? { next_page_token: page.next } : {}),
            });
          }
          return json({ videos: w.history });
        }
        throw new Error(`unexpected tool ${tool}`);
      },
    },
    fetchBinary: async () => ({ bytes: new Uint8Array([1, 2, 3]), contentType: 'video/mp4' }),
    probe: async () => ({
      format: 'mov,mp4', durationSeconds: 30, width: 1080, height: 1920,
      videoCodec: 'h264', audioCodec: 'aac', hasAudio: true,
    }),
    store: async () => { w.stored += 1; },
    sleep: async () => undefined,
    correlationNonce: () => NONCE,
  };
}

/** The video the lost submission produced: its title carries the attempt's correlation token. */
const matchingVideo = {
  video_id: 'vid-found', created_at: '2026-12-10T12:01:00.000Z',
  title: `a bakery at dawn [${TOKEN_1}]`,
};

describe('uncertain submissions — no path resubmits', () => {
  it('ack-lost window: record never lands → uncertain; restart replays reconcile and never resubmit', async () => {
    const w = makeWorld({ recordFailuresLeft: 99, history: [] });
    const res1 = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res1).toEqual({ outcome: 'uncertain', messageSettled: true });
    expect(w.submits).toBe(1);
    expect(w.begins).toBe(1);
    expect(w.status).toBe('submission_uncertain');
    expect(w.reconciliation?.lastOutcome).toBe('not_found');

    // Two restart replays: reconciliation passes only.
    for (let i = 0; i < 2; i += 1) {
      const res = await runPlatformVideoJob(depsOf(w), rowOf(w));
      expect(res.outcome).toBe('uncertain');
    }
    expect(w.submits).toBe(1); // still exactly one billable submission, ever
    expect(w.begins).toBe(1); // no new attempt was ever begun
    expect(w.sessionPolls).toBe(0);
    expect(w.resolveCalls).toBe(0); // the executor never resolves on its own authority
    expect(w.listCalls).toBe(3); // one discovery pass per run
  });

  it('reconciliation found: the discovered video is adopted and the job completes — still one submission', async () => {
    const w = makeWorld({
      recordFailuresLeft: 99,
      history: [matchingVideo],
      videos: { 'vid-found': { status: 'completed', video_url: 'https://cdn.example.test/found.mp4' } },
    });
    const res = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res).toEqual({ outcome: 'completed', resultPath: `${ORG}/${JOB}.mp4` });
    expect(w.submits).toBe(1);
    // The submission itself carried the correlation token in its title.
    expect(w.lastSubmitArgs?.title).toBe(`a bakery at dawn [${TOKEN_1}]`);
    expect(w.attempt?.correlationId).toBe(TOKEN_1);
    expect(w.reconciliation?.lastOutcome).toBe('found');
    expect(w.reconciliation?.attempts.at(-1)?.matchBasis).toBe('correlation');
    expect(w.promptId).toBe('video:vid-found'); // adopted with the video scope, polled via get_video
    expect(w.getVideoCalls).toEqual(['vid-found']);
    expect(w.completed).toBe(true);
    expect(w.stored).toBe(1);
  });

  it('delayed visibility: absent on the first pass (not_found), adopted when a later pass can see it', async () => {
    const w = makeWorld({ recordFailuresLeft: 99, history: [] });
    const res1 = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res1.outcome).toBe('uncertain');
    expect(w.reconciliation?.attempts).toHaveLength(1);
    expect(w.reconciliation?.attempts[0]?.outcome).toBe('not_found'); // not yet visible ≠ absent forever
    // The provider catalogue catches up.
    w.history = [matchingVideo];
    w.videos = { 'vid-found': { status: 'completed', video_url: 'https://cdn.example.test/found.mp4' } };
    const res2 = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res2.outcome).toBe('completed');
    expect(w.reconciliation?.attempts.at(-1)?.matchBasis).toBe('correlation');
    expect(w.submits).toBe(1);
  });

  it('paginated history: the correlated match on page 2 is adopted within one pass, pages recorded', async () => {
    const w = makeWorld({
      recordFailuresLeft: 99,
      pages: [
        { items: [{ video_id: 'vid-noise', created_at: '2026-12-10T12:00:30.000Z', title: 'unrelated render' }], next: 'p1' },
        { items: [matchingVideo] },
      ],
      videos: { 'vid-found': { status: 'completed', video_url: 'https://cdn.example.test/found.mp4' } },
    });
    const res = await runPlatformVideoJob(depsOf(w, PAGED_CFG), rowOf(w));
    expect(res.outcome).toBe('completed');
    expect(w.listCalls).toBe(2); // both pages were read in the single pass
    expect(w.reconciliation?.attempts.at(-1)?.pagesScanned).toBe(2);
    expect(w.reconciliation?.attempts.at(-1)?.matchBasis).toBe('correlation');
    expect(w.submits).toBe(1);
  });

  it("another customer's video with the same title is never adopted — title is not ownership", async () => {
    const otherCustomer = {
      video_id: 'vid-other-customer', created_at: '2026-12-10T12:01:00.000Z',
      // Same prompt text, a DIFFERENT job's correlation token.
      title: 'a bakery at dawn [tugpt:20000000-0000-4000-8000-000000000099:1]',
    };
    const bareTitle = {
      video_id: 'vid-bare', created_at: '2026-12-10T12:02:00.000Z', title: 'a bakery at dawn',
    };
    const w = makeWorld({ recordFailuresLeft: 99, history: [otherCustomer, bareTitle] });
    const res = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res.outcome).toBe('uncertain');
    expect(w.reconciliation?.lastOutcome).toBe('not_found');
    expect(w.reconciliation?.attempts.at(-1)?.detail).toContain('title alone never adopts');
    expect(w.promptId).toBeNull(); // nothing was associated with this job
    expect(w.resolveCalls).toBe(0);
    expect(w.getVideoCalls).toEqual([]);
    expect(w.submits).toBe(1);
  });

  it('several correlation-less candidates plus one exact title match still stay uncertain', async () => {
    const w = makeWorld({
      recordFailuresLeft: 99,
      history: [
        { video_id: 'vid-a', created_at: '2026-12-10T12:00:30.000Z', title: 'something else entirely' },
        { video_id: 'vid-b', created_at: '2026-12-10T12:01:00.000Z', title: 'a bakery at dawn' }, // exact title, no token
        { video_id: 'vid-c', created_at: '2026-12-10T12:03:00.000Z', title: 'a bakery at dawn [tugpt:20000000-0000-4000-8000-000000000099:2]' },
      ],
    });
    const res = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res.outcome).toBe('uncertain');
    expect(w.reconciliation?.lastOutcome).toBe('not_found'); // NOT resolved by the title match
    expect(w.promptId).toBeNull();
    expect(w.resolveCalls).toBe(0);
    expect(w.submits).toBe(1);
  });

  it('ambiguous history (two videos carrying the same correlation token) leaves the job uncertain and adopts nothing', async () => {
    const w = makeWorld({
      recordFailuresLeft: 99,
      history: [matchingVideo, { ...matchingVideo, video_id: 'vid-other' }],
    });
    const res = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res.outcome).toBe('uncertain');
    expect(w.reconciliation?.lastOutcome).toBe('ambiguous');
    expect(w.promptId).toBeNull();
    expect(w.resolveCalls).toBe(0);
    expect(w.submits).toBe(1);
  });

  it('a history entry outside the attempt window does not match', async () => {
    const w = makeWorld({
      recordFailuresLeft: 99,
      history: [{ ...matchingVideo, created_at: '2026-12-09T08:00:00.000Z' }],
    });
    const res = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res.outcome).toBe('uncertain');
    expect(w.reconciliation?.lastOutcome).toBe('not_found');
    expect(w.submits).toBe(1);
  });

  it('wedged crash (attempt recorded, no id, still processing): detected, marked uncertain, never submitted', async () => {
    const w = makeWorld({
      submits: 1, // the crashed run's submission, billed in a previous process
      attempt: {
        endpointId: EP, toolName: 'create_video_agent', capability: 'video.generate',
        args: { prompt: '…' }, attemptedAt: ATTEMPT_AT, attemptNo: 1, authorizedResubmit: false,
      },
      history: [],
    });
    const res = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res).toEqual({ outcome: 'uncertain', messageSettled: true });
    expect(w.submits).toBe(1); // no new submission in this run
    expect(w.begins).toBe(0);
    expect(w.status).toBe('submission_uncertain');
    expect(w.listCalls).toBe(1); // reconciliation was attempted immediately
  });

  it('explicit resubmit authorization permits exactly one new submission', async () => {
    const w = makeWorld({
      status: 'submission_uncertain',
      attempt: {
        endpointId: EP, toolName: 'create_video_agent', capability: 'video.generate',
        args: { prompt: '…' }, attemptedAt: ATTEMPT_AT, attemptNo: 1, authorizedResubmit: false,
      },
      history: [],
    });
    // No executor run may submit while the job is uncertain…
    const blocked = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(blocked.outcome).toBe('uncertain');
    expect(w.submits).toBe(0);

    // …until a human resolves it with an auditable authorization.
    const deps = depsOf(w);
    await deps.jobs.resolveSubmissionUncertain(JOB, {
      resolution: 'resubmit_authorized', actor: 'operator-1',
      note: 'provider history empty; customer approved a second submission',
    });
    expect(w.status).toBe('processing');

    const res = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res.outcome).toBe('completed');
    expect(w.submits).toBe(1); // exactly one new billable submission under the authorization
    expect(w.attempt?.attemptNo).toBe(2);
    expect(w.attempt?.history).toHaveLength(1); // the first attempt is preserved
    // The spent authorization is stamped onto the attempt that used it.
    expect(w.attempt?.consumedAuthorization?.by).toBe('operator-1');
    expect(w.attempt?.authorizedResubmit).toBe(false); // consumed — nothing left to spend
    expect(w.attempt?.correlationId).toBe(`tugpt:${JOB}:2:${NONCE}`); // the new attempt carries its OWN token
  });

  it('a resubmit authorization is single-use: concurrent resolutions race to exactly one winner, replays are refused', async () => {
    const w = makeWorld({
      status: 'submission_uncertain',
      attempt: {
        endpointId: EP, toolName: 'create_video_agent', capability: 'video.generate',
        args: { prompt: '…' }, attemptedAt: ATTEMPT_AT, attemptNo: 1, authorizedResubmit: false,
      },
      history: [],
    });
    const deps = depsOf(w);
    const authorize = () => deps.jobs.resolveSubmissionUncertain(JOB, {
      resolution: 'resubmit_authorized', actor: 'operator-1',
      note: 'provider history empty; customer approved a second submission',
    });
    // Two resolutions race: the state gate admits exactly one.
    const settled = await Promise.allSettled([authorize(), authorize()]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter((s) => s.status === 'rejected')).toHaveLength(1);
    expect(w.resolutionLog).toEqual(['resubmit_authorized:operator-1']); // one audit record, not two
    // A replayed authorization after the fact is refused outright.
    await expect(authorize()).rejects.toThrow('P3M11');
    expect(w.resolutionLog).toHaveLength(1);

    // And the one authorization yields exactly one new submission.
    const res = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res.outcome).toBe('completed');
    expect(w.submits).toBe(1);
    expect(w.begins).toBe(1);
  });

  it('concurrent executor runs under one authorization submit exactly once between them', async () => {
    const w = makeWorld({
      status: 'submission_uncertain',
      attempt: {
        endpointId: EP, toolName: 'create_video_agent', capability: 'video.generate',
        args: { prompt: '…' }, attemptedAt: ATTEMPT_AT, attemptNo: 1, authorizedResubmit: false,
      },
      history: [],
    });
    await depsOf(w).jobs.resolveSubmissionUncertain(JOB, {
      resolution: 'resubmit_authorized', actor: 'operator-1',
      note: 'provider history empty; customer approved a second submission',
    });
    // Two workers pick the job up at once (each with its own snapshot
    // of the authorized row): begin_media_submission serializes them
    // and the loser is refused BEFORE any provider call.
    const snapshot = rowOf(w);
    const settled = await Promise.allSettled([
      runPlatformVideoJob(depsOf(w), snapshot),
      runPlatformVideoJob(depsOf(w), snapshot),
    ]);
    expect(w.submits).toBe(1); // exactly one billable submission across both runs
    expect(w.begins).toBe(1);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter((s) => s.status === 'rejected')).toHaveLength(1);
    expect(w.completed).toBe(true);
  });

  it('abandoned resolution closes the job: later runs see a cancelled job and do nothing', async () => {
    const w = makeWorld({
      status: 'submission_uncertain',
      attempt: {
        endpointId: EP, toolName: 'create_video_agent', capability: 'video.generate',
        args: {}, attemptedAt: ATTEMPT_AT, attemptNo: 1,
      },
    });
    const deps = depsOf(w);
    await deps.jobs.resolveSubmissionUncertain(JOB, {
      resolution: 'abandoned', actor: 'operator-1', note: 'customer withdrew the request',
    });
    const res = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res).toEqual({ outcome: 'cancelled' });
    expect(w.submits).toBe(0);
    expect(w.listCalls).toBe(0);
  });
});

describe('cancellation durability across restarts (paul §3)', () => {
  it('a job cancelled before the run starts is never reactivated: zero provider calls', async () => {
    const w = makeWorld({ status: 'cancelled', promptId: 'sess-1' });
    const res = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res).toEqual({ outcome: 'cancelled' });
    expect(w.submits).toBe(0);
    expect(w.sessionPolls).toBe(0);
    expect(w.getVideoCalls).toEqual([]);
    expect(w.listCalls).toBe(0);
    expect(w.completed).toBe(false);
  });

  it('cancel lands mid-poll, then a restart replay makes no further calls', async () => {
    const w = makeWorld({ promptId: 'sess-1', cancelAfterReads: 1, sessionStatuses: ['processing', 'completed'] });
    const res1 = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res1).toEqual({ outcome: 'cancelled' });
    const pollsAfterCancel = w.sessionPolls;

    // Restart: the persisted cancelled row is authoritative.
    const res2 = await runPlatformVideoJob(depsOf(w), rowOf(w));
    expect(res2).toEqual({ outcome: 'cancelled' });
    expect(w.sessionPolls).toBe(pollsAfterCancel); // no polling after restart
    expect(w.submits).toBe(0);
    expect(w.completed).toBe(false);
    expect(w.stored).toBe(0); // nothing is delivered for a cancelled job
  });
});
