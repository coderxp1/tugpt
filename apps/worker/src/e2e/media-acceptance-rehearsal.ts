/**
 * @file media-acceptance-rehearsal.ts
 * @description MOCK-LANE REHEARSAL of the bounded Image Studio acceptance
 * test (IMAGE-STUDIO-ACCEPTANCE-PREP.md §4), development task D3.
 *
 * This is a rehearsal, NOT the acceptance test. No GPU host is
 * contacted, no real inference runs, and the "generated image" is the
 * mock ComfyUI server's fixed 1x1 test PNG. What is rehearsed is
 * everything around the GPU execution itself, using the REAL
 * production components wherever this environment allows:
 *
 *   REAL:  MediaWorker (the exact class the GPU-host worker runs),
 *          ComfyUIAdapter (including the lane-scoped boot check, M6),
 *          the mock ComfyUI HTTP server (apps/worker/src/e2e/mock-comfyui.ts),
 *          the F4 arm -> submit -> record -> complete ordering.
 *   SIMULATED (no local Supabase stack exists in this environment):
 *          the database / RPC / queue / storage layer, via an
 *          in-memory client that mirrors the contracts of
 *          submit_media_job, read_media_jobs, begin_media_submission,
 *          record_media_submission, complete_media_job and
 *          delete_media_job, and org-scoped reads that mirror the
 *          RLS-visible surface. The pgTAP suite remains the proof of
 *          the real RPCs; this rehearsal proves the sequence, the
 *          graph the Workspace path submits, and the close-out.
 *
 * The fixed test inputs are the acceptance test's own (§4.1 item 4):
 * one neutral prompt, 1024x1024, a fixed seed.
 *
 * Exit 0 when every assertion passes; non-zero with the failures.
 * Writes an evidence pack (evidence.json + result.png) to
 * REHEARSAL_OUT_DIR or ~/workspace/tugpt-handover/image-studio-rehearsal.
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { ComfyUIAdapter } from '@tugpt/ai-providers';
import { MediaWorker } from '../media-worker.js';
import { startMockComfyUI, type MockComfyUI } from './mock-comfyui.js';

// --- The acceptance test's fixed inputs (prep §4.1 item 4) ---------------
const TEST_PROMPT = 'TEST IMAGE: a red lighthouse on a rocky coast at dawn';
const TEST_WIDTH = 1024;
const TEST_HEIGHT = 1024;
const TEST_SEED = 123456789;
const EXPECTED_MODEL = 'flux1-schnell-fp8.safetensors';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const JOB_ID = '33333333-3333-4333-8333-333333333333';
const UNKNOWN_JOB_ID = '00000000-0000-4000-8000-000000000000';
const MSG_ID = 42n;

// --- Assertion plumbing ----------------------------------------------------
let failures = 0;
const results: Array<{ id: string; name: string; pass: boolean; detail?: string }> = [];
function assert(id: string, name: string, cond: boolean, detail?: string): void {
  results.push({ id, name, pass: cond, detail });
  if (cond) {
    console.log(`  PASS ${id} ${name}`);
  } else {
    failures += 1;
    console.error(`  FAIL ${id} ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// --- In-memory stand-in for the database / queue / storage layer ----------
interface JobRow {
  id: string;
  organization_id: string;
  kind: 'image' | 'video';
  status: string;
  prompt: string;
  params: Record<string, unknown>;
  prompt_id: string | null;
  attempts: number;
  result_path: string | null;
  gpu_seconds: number | null;
  pgmq_msg_id: number | null;
  submission_attempt: Record<string, unknown> | null;
}

class RehearsalStore {
  readonly jobs = new Map<string, JobRow>();
  readonly objects = new Map<string, Buffer>();
  readonly deletedMsgIds: string[] = [];
  readonly rpcLog: string[] = [];
  private messageClaimed = false;
  private messageDeleted = false;

  /** Mirror of submit_media_job's worker-visible effect: row + queue message. */
  submitJob(row: JobRow): void {
    this.jobs.set(row.id, row);
  }

  /** Mirror of read_media_jobs' claim: bind the message, mark processing. */
  claim(jobId: string): { msgId: bigint; payload: { mediaJobId: string } } | null {
    if (this.messageClaimed || this.messageDeleted) return null;
    const row = this.jobs.get(jobId);
    if (!row) return null;
    this.messageClaimed = true;
    row.status = 'processing';
    row.attempts = 1;
    row.pgmq_msg_id = Number(MSG_ID);
    return { msgId: MSG_ID, payload: { mediaJobId: jobId } };
  }

  /** Org-scoped read mirroring the RLS-visible surface: foreign == unknown == null. */
  readJobAs(orgId: string, jobId: string): JobRow | null {
    const row = this.jobs.get(jobId);
    if (!row || row.organization_id !== orgId) return null;
    return row;
  }

  listJobsAs(orgId: string): JobRow[] {
    return [...this.jobs.values()].filter((r) => r.organization_id === orgId);
  }

  /** The supabase-js-shaped client MediaWorker and MediaQueueAdapter consume. */
  client() {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the closures below are the client surface; they must all close over this one store
    const store = this;
    return {
      rpc: async (name: string, args: Record<string, unknown>) => {
        store.rpcLog.push(name);
        const row = store.jobs.get(args.p_job_id as string) ?? store.jobs.get(args.p_media_job_id as string);
        switch (name) {
          case 'begin_media_submission': {
            if (!row) return { data: null, error: { code: 'P3M04', message: 'JOB_NOT_FOUND' } };
            if (row.submission_attempt) {
              return { data: null, error: { code: 'P3M11', message: 'INVALID_MEDIA_JOB_STATE' } };
            }
            row.submission_attempt = {
              ...(args.p_attempt as Record<string, unknown>),
              attempted_at: new Date().toISOString(),
              attempt_no: 1,
              authorized_resubmit: false,
            };
            return { data: null, error: null };
          }
          case 'record_media_submission': {
            if (!row) return { data: null, error: { code: 'P3M04', message: 'JOB_NOT_FOUND' } };
            row.prompt_id = args.p_prompt_id as string;
            return { data: null, error: null };
          }
          case 'complete_media_job': {
            if (!row || row.status !== 'processing') {
              return { data: null, error: { code: 'P3M11', message: 'INVALID_MEDIA_JOB_STATE' } };
            }
            row.status = 'completed';
            row.result_path = args.p_result_path as string;
            row.gpu_seconds = args.p_gpu_seconds as number;
            return { data: null, error: null };
          }
          case 'mark_media_submission_uncertain': {
            if (row) row.status = 'submission_uncertain';
            return { data: null, error: null };
          }
          case 'archive_media_failed_job': {
            if (row) row.status = 'failed';
            return { data: null, error: null };
          }
          case 'delete_media_job': {
            store.deletedMsgIds.push(args.p_msg_id as string);
            store.messageDeleted = true;
            return { data: true, error: null };
          }
          case 'set_media_visibility':
            return { data: true, error: null };
          default:
            return { data: null, error: { code: 'XX000', message: `rehearsal store: unhandled rpc ${name}` } };
        }
      },
      from: (_table: string) => {
        const builder: Record<string, unknown> = {};
        let wantedId: string | null = null;
        builder.select = () => builder;
        builder.eq = (_col: string, value: string) => {
          wantedId = value;
          return builder;
        };
        builder.not = () => builder;
        builder.is = () => builder;
        builder.maybeSingle = async () => {
          const row = wantedId ? store.jobs.get(wantedId) ?? null : null;
          return { data: row ? { ...row } : null, error: null };
        };
        builder.then = (resolve: (v: unknown) => void) => resolve({ data: [], error: null });
        return builder;
      },
      storage: {
        from: (_bucket: string) => ({
          upload: async (key: string, bytes: Buffer) => {
            store.objects.set(key, Buffer.from(bytes));
            return { error: null };
          },
        }),
      },
    };
  }
}

async function main(): Promise<void> {
  console.log('media acceptance REHEARSAL: mocked ComfyUI lane, in-memory DB layer');
  console.log('NOT the acceptance test: no GPU, no real inference, mock image bytes.');

  const outDir =
    process.env.REHEARSAL_OUT_DIR ||
    path.join(homedir(), 'workspace/tugpt-handover/image-studio-rehearsal');
  await mkdir(outDir, { recursive: true });

  const mock: MockComfyUI = await startMockComfyUI();
  console.log(`mock ComfyUI at ${mock.url}`);
  const startedAt = new Date().toISOString();

  try {
    // --- R0: boot checks, exactly as media-index runs them ---------------
    console.log('R0: lane-scoped boot checks against the mock');
    const bootAdapter = new ComfyUIAdapter({ baseUrl: mock.url });
    assert('R0a', 'image-lane boot check passes against the mock backend',
      (await bootAdapter.validateObjectInfo(undefined, { domains: ['image'] })) === true);
    assert('R0b', 'default (both-lane) boot check passes against the mock backend',
      (await bootAdapter.validateObjectInfo()) === true);

    // The M6 scenario itself, rehearsed against the mock's own payload
    // shape with the video lane stripped out: an image-only backend.
    const fullInfo = (await (await fetch(`${mock.url}/object_info`)).json()) as Record<string, unknown>;
    const imageOnlyInfo = {
      CheckpointLoaderSimple: fullInfo.CheckpointLoaderSimple,
      CLIPTextEncode: fullInfo.CLIPTextEncode,
      VAEDecode: fullInfo.VAEDecode,
    };
    const imageOnlyAdapter = new ComfyUIAdapter({
      baseUrl: mock.url,
      fetchImpl: (async () =>
        new Response(JSON.stringify(imageOnlyInfo), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    assert('R0c', 'image-lane boot check passes on an image-only backend (M6 fixed)',
      (await imageOnlyAdapter.validateObjectInfo(undefined, { domains: ['image'] })) === true);
    let defaultRefused = false;
    try {
      await imageOnlyAdapter.validateObjectInfo();
    } catch {
      defaultRefused = true;
    }
    assert('R0d', 'default boot check still refuses the image-only backend (fail closed)', defaultRefused);

    // --- R1: submission through the Workspace path's worker-visible shape -
    console.log('R1: org A submits the fixed acceptance inputs');
    const store = new RehearsalStore();
    store.submitJob({
      id: JOB_ID,
      organization_id: ORG_A,
      kind: 'image',
      status: 'queued',
      prompt: TEST_PROMPT,
      params: { lane: 'lightning', width: TEST_WIDTH, height: TEST_HEIGHT, seed: TEST_SEED },
      prompt_id: null,
      attempts: 0,
      result_path: null,
      gpu_seconds: null,
      pgmq_msg_id: null,
      submission_attempt: null,
    });
    const claim = store.claim(JOB_ID);
    assert('R1a', 'job claimed exactly once with its identity payload',
      claim !== null && claim.payload.mediaJobId === JOB_ID);
    const submittedRow = store.jobs.get(JOB_ID);
    assert('R1b', 'job row carries the fixed prompt, size and seed',
      submittedRow?.prompt === TEST_PROMPT &&
        submittedRow?.params.width === TEST_WIDTH &&
        submittedRow?.params.height === TEST_HEIGHT &&
        submittedRow?.params.seed === TEST_SEED);

    // --- R2: the worker renders it through the real adapter + mock -------
    console.log('R2: media worker processes the job (real worker, real adapter, mock ComfyUI)');
    const worker = new MediaWorker(
      store.client() as never,
      () => new ComfyUIAdapter({ baseUrl: mock.url }) as never,
      { pollIntervalMs: 100, visibilityTimeoutSeconds: 60, statusCheckIntervalMs: 250 }
    );
    const submitStarted = Date.now();
    await worker.processJob(
      {
        msgId: claim!.msgId,
        readCt: 1,
        payload: claim!.payload,
        enqueuedAt: new Date().toISOString(),
        vt: new Date(Date.now() + 60_000).toISOString(),
      },
      new AbortController().signal
    );
    const wallClockMs = Date.now() - submitStarted;

    const row = store.jobs.get(JOB_ID)!;
    assert('R2a', 'job reached completed', row.status === 'completed', `status=${row.status}`);
    assert('R2b', 'result_path recorded and org-scoped',
      row.result_path === `${ORG_A}/${JOB_ID}.png`, row.result_path ?? undefined);
    assert('R2c', 'prompt_id recorded from the durable submission record',
      typeof row.prompt_id === 'string' && row.prompt_id === mock.receivedPrompts[0]?.promptId,
      row.prompt_id ?? undefined);
    assert('R2d', 'gpu_seconds recorded on the job',
      typeof row.gpu_seconds === 'number' && row.gpu_seconds >= 0,
      String(row.gpu_seconds));
    const beginAt = store.rpcLog.indexOf('begin_media_submission');
    const recordAt = store.rpcLog.indexOf('record_media_submission');
    const completeAt = store.rpcLog.indexOf('complete_media_job');
    assert('R2e', 'F4 ordering held: arm -> record -> complete',
      beginAt >= 0 && recordAt > beginAt && completeAt > recordAt,
      store.rpcLog.join(','));

    // --- R3: exactly one submission, and it is the acceptance graph -------
    console.log('R3: exactly one ComfyUI submission, pinned to the acceptance graph');
    assert('R3a', 'ComfyUI received exactly one prompt', mock.receivedPrompts.length === 1,
      `received=${mock.receivedPrompts.length}`);
    const graph = (mock.receivedPrompts[0]?.body as { prompt: Record<string, { class_type: string; inputs: Record<string, unknown> }> })?.prompt ?? {};
    assert('R3b', 'graph pins the FLUX.1-schnell fp8 checkpoint',
      graph['4']?.inputs.ckpt_name === EXPECTED_MODEL,
      String(graph['4']?.inputs.ckpt_name));
    assert('R3c', 'graph latent is the fixed 1024x1024',
      graph['5']?.inputs.width === TEST_WIDTH && graph['5']?.inputs.height === TEST_HEIGHT);
    assert('R3d', 'graph seed is the fixed seed', graph['3']?.inputs.seed === TEST_SEED,
      String(graph['3']?.inputs.seed));
    assert('R3e', 'graph sampler runs the pinned 4 steps',
      graph['3']?.inputs.steps === 4, String(graph['3']?.inputs.steps));
    assert('R3f', 'graph output prefix is org/job scoped',
      graph['9']?.inputs.filename_prefix === `${ORG_A}/${JOB_ID}`,
      String(graph['9']?.inputs.filename_prefix));

    // --- R4: the delivered bytes are the backend's bytes ------------------
    console.log('R4: delivered artifact bytes');
    const storedBytes = store.objects.get(`${ORG_A}/${JOB_ID}.png`);
    const viewBytes = Buffer.from(
      await (await fetch(`${mock.url}/view?filename=mock-output.png&subfolder=&type=output`)).arrayBuffer()
    );
    const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
    assert('R4a', 'an object was stored under the org-scoped key', !!storedBytes);
    assert('R4b', 'stored bytes are byte-identical to the backend output',
      !!storedBytes && sha256(storedBytes) === sha256(viewBytes),
      storedBytes ? sha256(storedBytes) : undefined);
    if (storedBytes) {
      await writeFile(path.join(outDir, 'result.png'), storedBytes);
    }

    // --- R5: two-organisation isolation assertions (prep §4.2 step 3) -----
    console.log('R5: organisation isolation');
    assert('R5a', "org B's studio history contains no trace of the test job",
      store.listJobsAs(ORG_B).length === 0);
    const orgBRead = store.readJobAs(ORG_B, JOB_ID);
    const unknownRead = store.readJobAs(ORG_B, UNKNOWN_JOB_ID);
    assert('R5b', "org B reading org A's job gets null", orgBRead === null);
    assert('R5c', 'org B reading an unknown job gets null', unknownRead === null);
    assert('R5d', 'cross-org and unknown are indistinguishable (both null -> 404)',
      orgBRead === unknownRead);
    assert('R5e', "the stored object's key is under org A's prefix only",
      [...store.objects.keys()].every((k) => k.startsWith(`${ORG_A}/`)));
    assert('R5f', 'org A can read its own job', store.readJobAs(ORG_A, JOB_ID)?.id === JOB_ID);

    // --- R6/R7: close-out (prep §4.2 step 4) -------------------------------
    console.log('R6/R7: close-out');
    assert('R6a', 'queue message deleted exactly once on completion',
      store.deletedMsgIds.length === 1 && store.deletedMsgIds[0] === String(MSG_ID),
      store.deletedMsgIds.join(','));
    assert('R6b', 'no further claim is possible for the completed job',
      store.claim(JOB_ID) === null);
    const queue = (await (await fetch(`${mock.url}/queue`)).json()) as {
      queue_running: unknown[];
      queue_pending: unknown[];
    };
    assert('R7a', 'ComfyUI queue is empty at close-out',
      queue.queue_running.length === 0 && queue.queue_pending.length === 0);
    assert('R7b', 'job is in a terminal state', row.status === 'completed');

    // --- Evidence pack ------------------------------------------------------
    const evidence = {
      kind: 'MOCK-LANE REHEARSAL — not the acceptance test',
      basedOn: 'IMAGE-STUDIO-ACCEPTANCE-PREP.md §4, development task D3',
      startedAt,
      finishedAt: new Date().toISOString(),
      realComponents: [
        'MediaWorker (apps/worker/src/media-worker.ts)',
        'ComfyUIAdapter incl. lane-scoped validateObjectInfo (packages/ai-providers/src/comfyui.ts)',
        'mock ComfyUI HTTP server (apps/worker/src/e2e/mock-comfyui.ts)',
      ],
      simulatedComponents: [
        'Postgres RPCs / PGMQ / Storage via the in-memory RehearsalStore (no local Supabase stack in this environment); the real RPCs are proven by the pgTAP suite, not by this rehearsal',
        'the web route layer (the rehearsal enters at the job row + queue message, the worker-visible shape of submit_media_job)',
      ],
      fixedInputs: { prompt: TEST_PROMPT, width: TEST_WIDTH, height: TEST_HEIGHT, seed: TEST_SEED },
      job: {
        jobId: JOB_ID,
        organizationId: ORG_A,
        promptId: row.prompt_id,
        model: EXPECTED_MODEL,
        gpuSecondsRecorded: row.gpu_seconds,
        wallClockMs,
        resultPath: row.result_path,
        resultSha256: storedBytes ? sha256(storedBytes) : null,
        resultBytesNote:
          "result.png is the mock ComfyUI server's fixed 1x1 test PNG, NOT a FLUX render; the rehearsal proves the pipeline, never the model's output",
      },
      rpcSequence: store.rpcLog,
      assertions: results,
      failures,
    };
    await writeFile(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log(`evidence pack written to ${outDir}`);
  } finally {
    await mock.close();
  }

  if (failures > 0) {
    console.error(`\nREHEARSAL FAILED: ${failures} assertion(s) failed`);
    process.exit(1);
  }
  console.log('\nREHEARSAL PASSED: all assertions green');
}

main().catch((e) => {
  console.error(`REHEARSAL crashed: ${(e as Error).message}`);
  process.exit(1);
});
