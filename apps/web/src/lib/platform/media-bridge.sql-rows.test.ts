/**
 * Regression suite for the independent review's casing findings on
 * the WEB side (SUBMISSION-PROTECTION-REVIEW.md, candidate 91778a2):
 * both web jobs ports cast the persisted JSONB onto camelCase
 * interfaces while migrations 20261129000017/18 write the SQL-owned
 * keys in snake_case, so against real rows authorizedResubmit /
 * attemptedAt read back undefined — an authorized resubmit never
 * submitted (probe A) and the reconcile window admitted everything
 * (probe B).
 *
 * This suite drives the REAL bridge executor over BOTH real web
 * ports (media-jobs-port.ts and media-bridge.ts's own port) against
 * a fake database whose rows are the exact persisted shape and
 * whose fake RPCs reproduce the migrations' semantics in that
 * shape. The committed bridge-parity suite's camelCase fakes remain
 * as state-machine evidence; this suite pins the wire shape.
 */
import { describe, expect, it } from 'vitest';
import {
  createMediaJobsPort as createBridgeJobsPort,
  resumeResolvedPlatformJobs,
  runPlatformVideoJob,
  type MediaBridgeDeps,
  type MediaJobsPort,
} from './media-bridge';
import { createMediaJobsPort } from './media-jobs-port';
import type { PlatformRepository } from './platform-repo';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const JOB = '10000000-0000-4000-8000-000000000001';
const EP = 'e0000000-0000-4000-8000-000000000001';
const NONCE = '0123456789abcdef';
const T0 = '2026-12-10T12:00:00.000Z';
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

interface SqlRow {
  id: string; organization_id: string; created_by: string; status: string;
  prompt: string; params: Record<string, unknown>;
  prompt_id: string | null; pgmq_msg_id: number | null;
  progress_percent: number | null; progress_stage: string | null;
  submission_attempt: Record<string, unknown> | null;
  reconciliation: Record<string, unknown> | null;
  uncertainty_resolution: Record<string, unknown> | null;
  submission_uncertain_at: string | null;
  updated_at: string;
}

const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

interface World {
  row: SqlRow;
  submits: number;
  lastSubmitArgs: Record<string, unknown> | null;
  history: Record<string, unknown>[];
}

function uncertainRow(): SqlRow {
  return {
    id: JOB, organization_id: ORG, created_by: 'u-1', status: 'submission_uncertain',
    prompt: 'a bakery at dawn',
    params: { capability: 'video.generate', source: 'platform', aspectRatio: '9:16' },
    prompt_id: null, pgmq_msg_id: 42,
    progress_percent: null, progress_stage: null,
    submission_attempt: {
      endpointId: EP, toolName: 'create_video_agent', capability: 'video.generate',
      args: { prompt: 'a bakery at dawn', title: `a bakery at dawn [${TOKEN_1}]` },
      correlationId: TOKEN_1,
      attempted_at: T0, attempt_no: 1, authorized_resubmit: false, history: [],
    },
    reconciliation: null, uncertainty_resolution: null,
    submission_uncertain_at: '2026-12-10T12:04:00.000Z', updated_at: T0,
  };
}

function sqlError(code: string, message: string) {
  return { data: null, error: { code, message } };
}

/** Fake database: rows in the persisted shape; RPCs reproduce migrations 17/18's semantics in that shape. */
function makeDb(w: World) {
  const rpc = async (name: string, args: Record<string, unknown>) => {
    const row = w.row;
    switch (name) {
      case 'begin_media_submission': {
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
          attempted_at: T0, attempt_no: attemptNo, authorized_resubmit: false, history,
        };
        if (prev?.authorization) next.consumed_authorization = clone(prev.authorization);
        row.submission_attempt = next;
        return { data: null, error: null };
      }
      case 'record_media_submission': {
        const externalId = args.p_prompt_id as string;
        if (row.prompt_id !== null && row.prompt_id !== externalId) {
          return sqlError('P3M08', 'MEDIA_SUBMISSION_ALREADY_RECORDED');
        }
        row.prompt_id = externalId;
        return { data: null, error: null };
      }
      case 'mark_media_submission_uncertain': {
        if (row.status === 'submission_uncertain') return { data: null, error: null };
        if (row.status !== 'processing' || row.prompt_id !== null) {
          return sqlError('P3M11', 'INVALID_MEDIA_JOB_STATE');
        }
        row.status = 'submission_uncertain';
        row.submission_uncertain_at = T0;
        return { data: null, error: null };
      }
      case 'record_media_reconciliation': {
        if (row.status !== 'submission_uncertain') return sqlError('P3M11', 'INVALID_MEDIA_JOB_STATE');
        const attempt: Record<string, unknown> = { ...clone(args.p_attempt as Record<string, unknown>), at: T0 };
        const record = row.reconciliation ?? { attempts: [] };
        const next: Record<string, unknown> = {
          attempts: [...(record.attempts as unknown[]), attempt],
          last_outcome: attempt.outcome, last_attempt_at: T0,
        };
        if (typeof attempt.discovered_prompt_id === 'string') {
          next.discovered_prompt_id = attempt.discovered_prompt_id;
        }
        row.reconciliation = next;
        return { data: null, error: null };
      }
      case 'resolve_media_submission_uncertain': {
        if (row.status !== 'submission_uncertain') return sqlError('P3M11', 'INVALID_MEDIA_JOB_STATE');
        const resolution = args.p_resolution as string;
        const record = { resolution, by: args.p_actor, at: T0, note: args.p_note ?? null, history: [] };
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
              authorization: { by: args.p_actor, at: T0, note: args.p_note },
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
      case 'complete_media_job':
        row.status = 'completed';
        return { data: null, error: null };
      case 'archive_media_failed_job':
        row.status = 'dead_lettered';
        return { data: null, error: null };
      default:
        return { data: null, error: null };
    }
  };

  const from = (_table: string) => {
    const filters: { col: string; val: unknown }[] = [];
    let notNullCol: string | null = null;
    const runQuery = (): SqlRow[] => {
      let rows = [w.row];
      for (const f of filters) rows = rows.filter((r) => (r as unknown as Record<string, unknown>)[f.col] === f.val);
      if (notNullCol) {
        const col = notNullCol;
        rows = rows.filter((r) => (r as unknown as Record<string, unknown>)[col] !== null);
      }
      return clone(rows);
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const chain: any = {
      select: () => chain,
      eq: (col: string, val: unknown) => { filters.push({ col, val }); return chain; },
      not: (col: string) => { notNullCol = col; return chain; },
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

function depsOf(w: World, jobs: MediaJobsPort): MediaBridgeDeps {
  const repo = {
    getBinding: async () => ({
      capabilityKey: 'video.generate', endpointId: EP, toolName: 'create_video_agent',
      enabled: true, config: HEYGEN_CFG,
    }),
  } as unknown as PlatformRepository;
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
        if (tool === 'get_video_agent_session') return json({ status: 'completed', video_id: 'vid-2' });
        if (tool === 'get_video') return json({ status: 'completed', video_url: 'https://cdn.example.test/v.mp4' });
        if (tool === 'list_videos') return json({ videos: w.history });
        throw new Error(`unexpected tool ${tool}`);
      },
    },
    fetchBinary: async () => ({ bytes: new Uint8Array([1]), contentType: 'video/mp4' }),
    store: async () => undefined,
    sleep: async () => undefined,
    correlationNonce: () => NONCE,
  };
}

const PORTS: [string, (db: ReturnType<typeof makeDb>) => MediaJobsPort][] = [
  ['media-jobs-port', (db) => createMediaJobsPort(db as never)],
  ['media-bridge port', (db) => createBridgeJobsPort(db as never)],
];

describe.each(PORTS)('SQL-shaped rows through the real web port: %s', (_name, makePort) => {
  it('A: resolve → resume scan re-drives the job → exactly one submission → completed', async () => {
    const w: World = { row: uncertainRow(), submits: 0, lastSubmitArgs: null, history: [] };
    const db = makeDb(w);
    const port = makePort(db);

    // The mapping seam: SQL-written fields survive the port.
    const before = await port.getJob(JOB);
    expect(before?.submissionAttempt?.attemptedAt).toBe(T0);
    expect(before?.submissionAttempt?.attemptNo).toBe(1);
    expect(before?.submissionAttempt?.authorizedResubmit).toBe(false);

    await port.resolveSubmissionUncertain(JOB, {
      resolution: 'resubmit_authorized', actor: 'operator-1',
      note: 'provider history empty; customer approved a second submission',
    });
    expect(w.row.status).toBe('processing');
    expect(w.row.submission_attempt?.authorized_resubmit).toBe(true); // the store still speaks snake_case

    // No queue message exists; the resume scan is the only driver.
    const outcomes = await resumeResolvedPlatformJobs(depsOf(w, port));
    expect(outcomes).toEqual([{ outcome: 'completed', resultPath: `${ORG}/${JOB}.mp4` }]);
    expect(w.submits).toBe(1);
    expect(w.lastSubmitArgs?.title).toBe(`a bakery at dawn [tugpt:${JOB}:2:${NONCE}]`);
    expect(w.row.status).toBe('completed');
    expect(w.row.submission_attempt?.attempt_no).toBe(2);
    expect((w.row.submission_attempt?.consumed_authorization as { by: string }).by).toBe('operator-1');
  });

  it('B: a token-carrying video created outside the −5m/+30m window is NOT adopted; one inside it is', async () => {
    const w: World = { row: uncertainRow(), submits: 0, lastSubmitArgs: null, history: [] };
    const db = makeDb(w);
    const port = makePort(db);
    const deps = depsOf(w, port);

    w.history = [{
      video_id: 'vid-late', created_at: '2026-12-10T14:00:00.000Z',
      title: `a bakery at dawn [${TOKEN_1}]`,
    }];
    const res1 = await runPlatformVideoJob(deps, (await port.getJob(JOB))!);
    expect(res1.outcome).toBe('uncertain');
    expect(w.row.prompt_id).toBeNull();
    expect(w.row.reconciliation?.last_outcome).toBe('not_found');
    expect(w.submits).toBe(0);

    w.history = [{
      video_id: 'vid-intime', created_at: '2026-12-10T12:01:00.000Z',
      title: `a bakery at dawn [${TOKEN_1}]`,
    }];
    const res2 = await runPlatformVideoJob(deps, (await port.getJob(JOB))!);
    expect(res2.outcome).toBe('completed');
    expect(w.row.prompt_id).toBe('video:vid-intime');
    expect(w.submits).toBe(0);
  });
});
