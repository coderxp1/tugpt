/**
 * Regression suite for the independent review's three findings
 * (SUBMISSION-PROTECTION-REVIEW.md, candidate 91778a2): the
 * TypeScript ports cast the persisted JSONB onto camelCase
 * interfaces, but migrations 20261129000017/18 write the SQL-owned
 * keys in snake_case — so against REAL rows the executors read
 * authorizedResubmit / attemptedAt / lastAttemptAt back as
 * undefined. The committed suites could not see it: their fakes
 * simulated the RPCs in camelCase end-to-end.
 *
 * This suite therefore drives the REAL port
 * (createPlatformMediaJobsPort) and the REAL executor / worker over
 * a fake Supabase client whose store holds rows in the EXACT
 * persisted shape — snake_case JSONB exactly as the migrations
 * write it — and whose fake RPCs reproduce the migrations'
 * semantics (begin's refusal rules, the authorization consumption
 * stamp, the resolve state gate) against that shape.
 *
 *   A. A legitimately authorized resubmit executes exactly one
 *      submission — end to end through the worker's resume scan
 *      (the re-drive: resolution sends no queue message).
 *   B. A token-carrying video created OUTSIDE the −5m/+30m window
 *      is NOT adopted; one inside the window is.
 *   D. The sweep's 120 s interval gate and 12-attempt budget are
 *      honoured with real timestamps read back through the port.
 *   T. Correlation tokens are unguessable (CSPRNG nonce) and
 *      extraction is anchored to the bracketed suffix: a token
 *      quoted inside another job's prompt never adopts.
 */
import { describe, expect, it } from 'vitest';
import {
  extractCorrelationId, runPlatformVideoJob, type PlatformMediaExecutorDeps,
} from '../src/platform-media-executor';
import {
  createPlatformMediaJobsPort, type PlatformMediaJobsPort,
} from '../src/platform-media-jobs';
import { PlatformMediaWorker } from '../src/platform-media-worker';
import type { PlatformMediaRepository } from '../src/platform-media-repo';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const JOB = '10000000-0000-4000-8000-000000000001';
const JOB_RECENT = '10000000-0000-4000-8000-0000000000a1';
const JOB_SPENT = '10000000-0000-4000-8000-0000000000a2';
const JOB_DUE = '10000000-0000-4000-8000-0000000000a3';
const EP = 'e0000000-0000-4000-8000-000000000001';
const NONCE = '0123456789abcdef';
const T0 = '2026-12-10T12:00:00.000Z';
/** The first attempt's token, as the submit path recorded it (nonce form). */
const TOKEN_1 = `tugpt:${JOB}:1:aaaaaaaaaaaaaaaa`;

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

/** A persisted job row, exactly the shape PostgREST returns for the migrations' writes. */
interface SqlRow {
  id: string;
  organization_id: string;
  created_by: string;
  status: string;
  prompt: string;
  params: Record<string, unknown>;
  prompt_id: string | null;
  pgmq_msg_id: number | null;
  progress_percent: number | null;
  progress_stage: string | null;
  submission_attempt: Record<string, unknown> | null;
  reconciliation: Record<string, unknown> | null;
  uncertainty_resolution: Record<string, unknown> | null;
  submission_uncertain_at: string | null;
  updated_at: string;
}

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

interface World {
  rows: Map<string, SqlRow>;
  nowIso: string;
  submits: number;
  lastSubmitArgs: Record<string, unknown> | null;
  history: Record<string, unknown>[];
  rpcCalls: { name: string; args: Record<string, unknown> }[];
}

function makeWorld(): World {
  return {
    rows: new Map(), nowIso: T0, submits: 0, lastSubmitArgs: null,
    history: [], rpcCalls: [],
  };
}

function baseRow(overrides: Partial<SqlRow> = {}): SqlRow {
  return {
    id: JOB, organization_id: ORG, created_by: 'u-1', status: 'processing',
    prompt: 'a bakery at dawn',
    params: { capability: 'video.generate', source: 'platform', aspectRatio: '9:16' },
    prompt_id: null, pgmq_msg_id: 42,
    progress_percent: null, progress_stage: null,
    submission_attempt: null, reconciliation: null, uncertainty_resolution: null,
    submission_uncertain_at: null, updated_at: T0,
    ...overrides,
  };
}

/** The first attempt's JSONB exactly as begin_media_submission (migration 18) persists it. */
function sqlAttempt(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    endpointId: EP, toolName: 'create_video_agent', capability: 'video.generate',
    args: { prompt: 'a bakery at dawn', title: `a bakery at dawn [${TOKEN_1}]` },
    correlationId: TOKEN_1,
    attempted_at: T0, attempt_no: 1, authorized_resubmit: false, history: [],
    ...overrides,
  };
}

function sqlError(code: string, message: string) {
  return { data: null, error: { code, message } };
}

/**
 * The fake Supabase client: table reads return the stored rows
 * verbatim (deep-copied, as a JSONB round-trip would); the RPCs
 * reproduce migrations 17/18's semantics against the snake_case
 * shape — including begin's refusal over an unauthorized attempt
 * (P3M11) and the consumed_authorization stamp.
 */
function makeClient(w: World) {
  const rpc = async (name: string, args: Record<string, unknown>) => {
    w.rpcCalls.push({ name, args });
    const jobId = typeof args.p_job_id === 'string' ? args.p_job_id : null;
    const row = jobId ? w.rows.get(jobId) : undefined;
    switch (name) {
      case 'is_feature_enabled':
        return { data: true, error: null };
      case 'read_media_jobs':
        return { data: [], error: null };
      case 'set_media_visibility':
      case 'delete_media_job':
        return { data: true, error: null };
      case 'begin_media_submission': {
        if (!row) return sqlError('P3M01', 'MEDIA_JOB_NOT_FOUND');
        if (row.status !== 'processing') return sqlError('P3M11', 'INVALID_MEDIA_JOB_STATE');
        if (row.prompt_id !== null) return sqlError('P3M08', 'MEDIA_SUBMISSION_ALREADY_RECORDED');
        const prev = row.submission_attempt;
        let history: unknown[] = [];
        let attemptNo = 1;
        if (prev) {
          if (prev.authorized_resubmit !== true) return sqlError('P3M11', 'INVALID_MEDIA_JOB_STATE');
          const { history: prevHistory, ...prevRest } = prev as Record<string, unknown> & { history?: unknown[] };
          history = [...(Array.isArray(prevHistory) ? prevHistory : []), prevRest];
          attemptNo = (typeof prev.attempt_no === 'number' ? prev.attempt_no : 1) + 1;
        }
        const next: Record<string, unknown> = {
          ...clone(args.p_attempt as Record<string, unknown>),
          attempted_at: w.nowIso, attempt_no: attemptNo, authorized_resubmit: false, history,
        };
        if (prev?.authorization) next.consumed_authorization = clone(prev.authorization);
        row.submission_attempt = next;
        return { data: null, error: null };
      }
      case 'record_media_submission': {
        if (!row) return sqlError('P3M01', 'MEDIA_JOB_NOT_FOUND');
        const externalId = args.p_prompt_id as string;
        if (row.prompt_id !== null && row.prompt_id !== externalId) {
          return sqlError('P3M08', 'MEDIA_SUBMISSION_ALREADY_RECORDED');
        }
        row.prompt_id = externalId;
        return { data: null, error: null };
      }
      case 'mark_media_submission_uncertain': {
        if (!row) return sqlError('P3M01', 'MEDIA_JOB_NOT_FOUND');
        if (row.status === 'submission_uncertain') return { data: null, error: null };
        if (row.status !== 'processing' || row.prompt_id !== null) {
          return sqlError('P3M11', 'INVALID_MEDIA_JOB_STATE');
        }
        row.status = 'submission_uncertain';
        row.submission_uncertain_at = w.nowIso;
        return { data: null, error: null };
      }
      case 'record_media_reconciliation': {
        if (!row) return sqlError('P3M01', 'MEDIA_JOB_NOT_FOUND');
        if (row.status !== 'submission_uncertain') return sqlError('P3M11', 'INVALID_MEDIA_JOB_STATE');
        const attempt = { ...clone(args.p_attempt as Record<string, unknown>), at: w.nowIso };
        const record = row.reconciliation ?? { attempts: [] };
        const attempts = [...(record.attempts as unknown[]), attempt];
        const next: Record<string, unknown> = {
          attempts, last_outcome: attempt.outcome, last_attempt_at: w.nowIso,
        };
        if (typeof attempt.discovered_prompt_id === 'string') {
          next.discovered_prompt_id = attempt.discovered_prompt_id;
        }
        row.reconciliation = next;
        return { data: null, error: null };
      }
      case 'resolve_media_submission_uncertain': {
        if (!row) return sqlError('P3M01', 'MEDIA_JOB_NOT_FOUND');
        if (row.status !== 'submission_uncertain') return sqlError('P3M11', 'INVALID_MEDIA_JOB_STATE');
        const resolution = args.p_resolution as string;
        const record = {
          resolution, by: args.p_actor, at: w.nowIso, note: args.p_note ?? null, history: [],
        };
        if (resolution === 'reconciled') {
          row.prompt_id = args.p_discovered_prompt_id as string;
          row.status = 'processing';
          row.uncertainty_resolution = { ...record, discovered_prompt_id: args.p_discovered_prompt_id };
        } else if (resolution === 'resubmit_authorized') {
          if (typeof args.p_note !== 'string' || (args.p_note as string).trim() === '') {
            return sqlError('P3M12', 'INVALID_MEDIA_PARAMS');
          }
          if (row.submission_attempt) {
            row.submission_attempt = {
              ...row.submission_attempt,
              authorized_resubmit: true,
              authorization: { by: args.p_actor, at: w.nowIso, note: args.p_note },
            };
          }
          row.status = 'processing';
          row.uncertainty_resolution = record;
        } else {
          row.status = 'cancelled';
          row.uncertainty_resolution = record;
        }
        return { data: null, error: null };
      }
      case 'record_media_progress': {
        if (row) {
          row.progress_percent = (args.p_progress_percent as number | null) ?? row.progress_percent;
          row.progress_stage = (args.p_progress_stage as string | null) ?? row.progress_stage;
        }
        return { data: null, error: null };
      }
      case 'record_media_result_metadata':
        return { data: null, error: null };
      case 'complete_media_job': {
        if (row) row.status = 'completed';
        return { data: null, error: null };
      }
      case 'archive_media_failed_job': {
        if (row) row.status = 'dead_lettered';
        return { data: null, error: null };
      }
      default:
        return { data: null, error: null };
    }
  };

  const from = (_table: string) => {
    const filters: { col: string; val: unknown }[] = [];
    let notNullCol: string | null = null;
    let inFilter: { col: string; vals: unknown[] } | null = null;
    const runQuery = (): SqlRow[] => {
      let rows = [...w.rows.values()];
      for (const f of filters) rows = rows.filter((r) => (r as unknown as Record<string, unknown>)[f.col] === f.val);
      if (notNullCol) rows = rows.filter((r) => (r as unknown as Record<string, unknown>)[notNullCol] !== null);
      if (inFilter) rows = rows.filter((r) => inFilter!.vals.includes((r as unknown as Record<string, unknown>)[inFilter!.col]));
      return clone(rows);
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const chain: any = {
      select: () => chain,
      eq: (col: string, val: unknown) => { filters.push({ col, val }); return chain; },
      not: (col: string) => { notNullCol = col; return chain; },
      in: (col: string, vals: unknown[]) => { inFilter = { col, vals }; return chain; },
      order: () => chain,
      limit: () => chain,
      maybeSingle: async () => {
        const rows = runQuery();
        return { data: rows[0] ?? null, error: null };
      },
      then: (resolve: (v: unknown) => void) => resolve({ data: runQuery(), error: null }),
    };
    return chain;
  };

  return { rpc, from };
}

function depsOf(w: World, client: ReturnType<typeof makeClient>): PlatformMediaExecutorDeps {
  const jobs: PlatformMediaJobsPort = createPlatformMediaJobsPort(client as never);
  const repo = {
    getBinding: async () => ({
      capabilityKey: 'video.generate', endpointId: EP, toolName: 'create_video_agent',
      enabled: true, config: HEYGEN_CFG,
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
          return json({ session_id: 'sess-2', video_id: 'vid-2', status: 'processing' });
        }
        if (tool === 'get_video_agent_session') {
          return json({ status: 'completed', video_id: 'vid-2' });
        }
        if (tool === 'get_video') {
          return json({ status: 'completed', video_url: 'https://cdn.example.test/v.mp4' });
        }
        if (tool === 'list_videos') {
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
    store: async () => undefined,
    sleep: async () => undefined,
    correlationNonce: () => NONCE,
  };
}

function makeWorker(w: World, client: ReturnType<typeof makeClient>): PlatformMediaWorker {
  return new PlatformMediaWorker(client as never, async () => depsOf(w, client), {
    pollIntervalMs: 5000, visibilityTimeoutSeconds: 600,
    heartbeatIntervalMs: 600_000, transientBackoffSeconds: 30,
  });
}

describe('SQL-shaped rows through the real port (review findings F-casing / F-re-drive)', () => {
  it('A: an authorized resubmit is re-driven by the resume scan and executes exactly one submission', async () => {
    const w = makeWorld();
    w.rows.set(JOB, baseRow({
      status: 'submission_uncertain',
      submission_attempt: sqlAttempt(),
      reconciliation: {
        attempts: [{
          tool: 'list_videos', outcome: 'not_found', candidate_count: 0,
          pages_scanned: 1, at: '2026-12-10T12:05:00.000Z',
        }],
        last_outcome: 'not_found', last_attempt_at: '2026-12-10T12:05:00.000Z',
      },
      submission_uncertain_at: '2026-12-10T12:04:00.000Z',
    }));
    const client = makeClient(w);
    const port = createPlatformMediaJobsPort(client as never);

    // The mapping seam itself: SQL-written fields survive the port.
    const uncertainRow = await port.getJob(JOB);
    expect(uncertainRow?.submissionAttempt?.attemptedAt).toBe(T0);
    expect(uncertainRow?.submissionAttempt?.attemptNo).toBe(1);
    expect(uncertainRow?.submissionAttempt?.authorizedResubmit).toBe(false);
    expect(uncertainRow?.reconciliation?.lastAttemptAt).toBe('2026-12-10T12:05:00.000Z');
    expect(uncertainRow?.reconciliation?.attempts[0]?.candidateCount).toBe(0);

    // The human resolution, through the real port + fake RPC.
    await port.resolveSubmissionUncertain(JOB, {
      resolution: 'resubmit_authorized', actor: 'operator-1',
      note: 'provider history empty; customer approved a second submission',
    });
    const stored = w.rows.get(JOB)!;
    expect(stored.status).toBe('processing');
    // The store still speaks snake_case — the fix is in the reading, not the writing.
    expect(stored.submission_attempt?.authorized_resubmit).toBe(true);

    // No queue message exists for this job (it was archived at
    // mark-uncertain; read_media_jobs returns []). The worker's
    // resume scan is the only driver — and it must drive it.
    const worker = makeWorker(w, client);
    await worker.pollOnce();

    expect(w.submits).toBe(1); // exactly one new billable submission
    expect(stored.status).toBe('completed');
    expect(stored.prompt_id).toBe('sess-2');
    // The resubmission carried its OWN unguessable token (attempt 2 + nonce).
    expect(w.lastSubmitArgs?.title).toBe(`a bakery at dawn [tugpt:${JOB}:2:${NONCE}]`);
    // The spent authorization is stamped, in SQL's shape, on the attempt that used it.
    expect(stored.submission_attempt?.attempt_no).toBe(2);
    expect(stored.submission_attempt?.authorized_resubmit).toBe(false);
    expect((stored.submission_attempt?.consumed_authorization as { by: string }).by).toBe('operator-1');
    expect((stored.submission_attempt?.history as unknown[])).toHaveLength(1);
    // …and the port reads the spent attempt back whole.
    const finalRow = await port.getJob(JOB);
    expect(finalRow?.submissionAttempt?.attemptNo).toBe(2);
    expect(finalRow?.submissionAttempt?.consumedAuthorization?.by).toBe('operator-1');
    expect(finalRow?.submissionAttempt?.history?.[0]?.attemptNo).toBe(1);
  });

  it('B: a token-carrying video created outside the −5m/+30m window is NOT adopted; one inside it is', async () => {
    const w = makeWorld();
    w.rows.set(JOB, baseRow({
      status: 'submission_uncertain',
      submission_attempt: sqlAttempt(),
      submission_uncertain_at: '2026-12-10T12:04:00.000Z',
    }));
    const client = makeClient(w);
    const port = createPlatformMediaJobsPort(client as never);
    const deps = depsOf(w, client);

    // The video exists and carries the exact token — but it was
    // created two hours after the attempt, far outside the window.
    // With the casing defect, attemptedAt read back undefined → NaN
    // → the window admitted everything and this was adopted.
    w.history = [{
      video_id: 'vid-late', created_at: '2026-12-10T14:00:00.000Z',
      title: `a bakery at dawn [${TOKEN_1}]`,
    }];
    const res1 = await runPlatformVideoJob(deps, (await port.getJob(JOB))!);
    expect(res1.outcome).toBe('uncertain');
    expect(w.rows.get(JOB)?.prompt_id).toBeNull();
    expect(w.rows.get(JOB)?.reconciliation?.last_outcome).toBe('not_found');
    expect(w.submits).toBe(0);

    // The same token inside the window adopts and completes.
    w.history = [{
      video_id: 'vid-intime', created_at: '2026-12-10T12:01:00.000Z',
      title: `a bakery at dawn [${TOKEN_1}]`,
    }];
    const res2 = await runPlatformVideoJob(deps, (await port.getJob(JOB))!);
    expect(res2.outcome).toBe('completed');
    expect(w.rows.get(JOB)?.prompt_id).toBe('video:vid-intime');
    expect(w.rows.get(JOB)?.reconciliation?.last_outcome).toBe('found');
    expect(w.submits).toBe(0); // adoption never submits
  });

  it('D: the sweep honours the 120s interval and the 12-attempt budget with real timestamps', async () => {
    const w = makeWorld();
    const now = Date.now();
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
    const mkUncertain = (id: string, prompt: string, attempts: number, lastAttemptAt: string) => baseRow({
      id, prompt, status: 'submission_uncertain',
      submission_attempt: sqlAttempt(),
      reconciliation: {
        attempts: Array.from({ length: attempts }, () => ({
          tool: 'list_videos', outcome: 'not_found', candidate_count: 0, at: lastAttemptAt,
        })),
        last_outcome: 'not_found', last_attempt_at: lastAttemptAt,
      },
      submission_uncertain_at: iso(3_600_000),
    });
    // Too recent: last pass 30 s ago — the interval gate must skip it.
    w.rows.set(JOB_RECENT, mkUncertain(JOB_RECENT, 'prompt-recent', 1, iso(30_000)));
    // Budget spent: 12 recorded attempts — must skip despite an old last pass.
    w.rows.set(JOB_SPENT, mkUncertain(JOB_SPENT, 'prompt-spent', 12, iso(3_600_000)));
    // Due: 2 attempts, last pass 10 minutes ago — the pass must run.
    w.rows.set(JOB_DUE, mkUncertain(JOB_DUE, 'prompt-due', 2, iso(600_000)));

    const client = makeClient(w);
    const deps = depsOf(w, client);
    // Attribute list_videos calls per job: the binding's
    // reconcileArgs render the job's prompt into arg q.
    const attributed: string[] = [];
    deps.caller.callTool = async (_ep: string, tool: string, args: Record<string, unknown>) => {
      if (tool === 'list_videos') {
        attributed.push(String(args.q ?? ''));
        return { ok: true, data: { content: JSON.stringify({ videos: [] }) } } as never;
      }
      throw new Error(`unexpected tool ${tool}`);
    };
    (deps.repo as unknown as { getBinding: () => Promise<unknown> }).getBinding = async () => ({
      capabilityKey: 'video.generate', endpointId: EP, toolName: 'create_video_agent',
      enabled: true, config: { ...HEYGEN_CFG, reconcileArgs: { q: '{{prompt}}' } },
    });

    const worker = new PlatformMediaWorker(client as never, async () => deps, {
      pollIntervalMs: 5000, visibilityTimeoutSeconds: 600,
      heartbeatIntervalMs: 600_000, transientBackoffSeconds: 30,
    });
    await worker.pollOnce();

    // Only the due job got a discovery pass.
    expect(attributed).toEqual(['prompt-due']);
    // The due job's record grew by one attempt, written in SQL's shape…
    const dueStored = w.rows.get(JOB_DUE)!;
    expect((dueStored.reconciliation?.attempts as unknown[])).toHaveLength(3);
    const lastEntry = (dueStored.reconciliation?.attempts as Record<string, unknown>[])[2]!;
    expect(lastEntry.candidate_count).toBe(0);
    expect(dueStored.reconciliation?.last_attempt_at).toBeDefined();
    // …and the skipped jobs' records are untouched.
    expect((w.rows.get(JOB_RECENT)?.reconciliation?.attempts as unknown[])).toHaveLength(1);
    expect((w.rows.get(JOB_SPENT)?.reconciliation?.attempts as unknown[])).toHaveLength(12);
    // The port maps the due job's record back with the gate inputs intact.
    const port = createPlatformMediaJobsPort(client as never);
    const dueRow = await port.getJob(JOB_DUE);
    expect(dueRow?.reconciliation?.attempts).toHaveLength(3);
    expect(typeof dueRow?.reconciliation?.lastAttemptAt).toBe('string');
  });
});

describe('correlation tokens — unguessable and anchored (finding F-token)', () => {
  it('extraction returns only the anchored suffix token, never a token quoted mid-prompt', () => {
    const victim = `tugpt:${JOB}:1:aaaaaaaaaaaaaaaa`;
    const attacker = 'tugpt:20000000-0000-4000-8000-000000000099:1:bbbbbbbbbbbbbbbb';
    // Review probe C's shape: the victim's token quoted inside the
    // prompt text, the submitter's own token as the suffix.
    expect(extractCorrelationId(`please render ${victim} on screen [${attacker}]`)).toBe(attacker);
    // A token standing alone in the middle of a title extracts nothing.
    expect(extractCorrelationId(`a title with ${victim} in the middle`)).toBeNull();
    // The bracketed suffix and the whole-field (metadata) forms extract.
    expect(extractCorrelationId(`a bakery at dawn [${victim}]`)).toBe(victim);
    expect(extractCorrelationId(victim)).toBe(victim);
    // No token, no extraction.
    expect(extractCorrelationId('a bakery at dawn')).toBeNull();
    expect(extractCorrelationId(42)).toBeNull();
    expect(extractCorrelationId(null)).toBeNull();
  });

  it("a video whose prompt quotes the victim's token is not adopted; the victim's own video is", async () => {
    const w = makeWorld();
    w.rows.set(JOB, baseRow({
      status: 'submission_uncertain',
      submission_attempt: sqlAttempt(),
      submission_uncertain_at: '2026-12-10T12:04:00.000Z',
    }));
    const client = makeClient(w);
    const port = createPlatformMediaJobsPort(client as never);
    const deps = depsOf(w, client);
    const attackerToken = 'tugpt:20000000-0000-4000-8000-000000000099:1:bbbbbbbbbbbbbbbb';
    w.history = [
      {
        // Another customer's video: their prompt quoted this job's
        // token; their own token is the anchored suffix.
        video_id: 'vid-attacker', created_at: '2026-12-10T12:01:00.000Z',
        title: `please render ${TOKEN_1} on screen [${attackerToken}]`,
      },
      {
        video_id: 'vid-own', created_at: '2026-12-10T12:02:00.000Z',
        title: `a bakery at dawn [${TOKEN_1}]`,
      },
    ];
    const res = await runPlatformVideoJob(deps, (await port.getJob(JOB))!);
    expect(res.outcome).toBe('completed');
    // Exactly the job's OWN video was adopted — not the quoting one.
    expect(w.rows.get(JOB)?.prompt_id).toBe('video:vid-own');
    expect(w.rows.get(JOB)?.reconciliation?.last_outcome).toBe('found');
    expect(w.submits).toBe(0);
  });
});
