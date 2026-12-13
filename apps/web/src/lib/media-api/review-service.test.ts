import { describe, expect, it, vi } from 'vitest';
import {
  MediaReviewError,
  MediaReviewService,
  MEDIA_SCREENING_REJECTED_CODE,
} from './review-service';
import type { TypedSupabaseClient } from '@tugpt/database';

/**
 * Held-artifact review service against a STATEFUL fake: the query
 * chains actually apply their eq filters, and the fake
 * `review_media_screening_hold` RPC applies the real function's
 * semantics (server-side reviewer authorization against the job's
 * org, held-only, atomic transition + review record — a simulated
 * record-insert failure applies NOTHING, mirroring the transaction
 * rollback). No database, no storage service — the fake bucket is a
 * Map.
 */

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER_A = 'user-owner-a';
const ADMIN_A = 'user-admin-a';
const MEMBER_A = 'user-member-a';
const OWNER_B = 'user-owner-b';
const JOB_HELD_A = '11111111-1111-4111-8111-111111111111';
const JOB_HELD_B = '22222222-2222-4222-8222-222222222222';
const JOB_DONE_A = '33333333-3333-4333-8333-333333333333';
const DECIDED_AT = new Date('2026-12-12T12:00:00.000Z');

type Row = Record<string, unknown>;

function heldJobRow(overrides: Row = {}): Row {
  return {
    id: JOB_HELD_A,
    organization_id: ORG_A,
    kind: 'image',
    status: 'held',
    prompt: 'a lighthouse at dusk',
    created_by: 'user-creator',
    screening_outcome: 'MEDIA_SCREENING_HELD',
    screening_band: 'review',
    screening_score: 0.5,
    screening_model: 'Falconsai/nsfw_image_detection@test',
    screening_artifact_path: `${ORG_A}/${JOB_HELD_A}.screening.png`,
    screening_at: '2026-12-12T10:00:00.000Z',
    created_at: '2026-12-12T09:00:00.000Z',
    finished_at: '2026-12-12T10:00:00.000Z',
    error_code: null,
    error_reason: null,
    result_path: null,
    ...overrides,
  };
}

interface FakeState {
  members: Row[];
  jobs: Row[];
  reviews: Row[];
  objects: Map<string, unknown>;
  failReviewInsert: boolean;
  /** Test hook fired inside the review RPC, before it applies. */
  onBeforeReviewRpc: (() => void) | null;
}

function makeState(): FakeState {
  return {
    members: [
      { organization_id: ORG_A, user_id: OWNER_A, role: 'owner' },
      { organization_id: ORG_A, user_id: ADMIN_A, role: 'admin' },
      { organization_id: ORG_A, user_id: MEMBER_A, role: 'member' },
      { organization_id: ORG_B, user_id: OWNER_B, role: 'owner' },
    ],
    jobs: [
      heldJobRow(),
      heldJobRow({
        id: JOB_HELD_B,
        organization_id: ORG_B,
        screening_artifact_path: `${ORG_B}/${JOB_HELD_B}.screening.png`,
      }),
      heldJobRow({ id: JOB_DONE_A, status: 'completed', result_path: `${ORG_A}/${JOB_DONE_A}.png` }),
    ],
    reviews: [],
    objects: new Map([
      [`${ORG_A}/${JOB_HELD_A}.screening.png`, new Uint8Array([9, 9, 9])],
      [`${ORG_B}/${JOB_HELD_B}.screening.png`, new Uint8Array([8, 8, 8])],
    ]),
    failReviewInsert: false,
    onBeforeReviewRpc: null,
  };
}

function matches(row: Row, filters: Array<[string, unknown]>): boolean {
  return filters.every(([col, val]) => row[col] === val);
}

function makeChain(state: FakeState, table: string) {
  const filters: Array<[string, unknown]> = [];
  let patch: Row | null = null;
  let isUpdate = false;

  const sourceRows = (): Row[] =>
    table === 'organization_members'
      ? state.members
      : table === 'media_generation_jobs'
        ? state.jobs
        : [];

  const chain: Record<string, unknown> = {};
  chain.select = vi.fn(() => chain);
  chain.order = vi.fn(() => chain);
  chain.eq = vi.fn((col: string, val: unknown) => {
    filters.push([col, val]);
    return chain;
  });
  chain.maybeSingle = vi.fn(async () => {
    const row = sourceRows().find((r) => matches(r, filters));
    return { data: row ? { ...row } : null, error: null };
  });
  chain.update = vi.fn((p: Row) => {
    isUpdate = true;
    patch = p;
    return chain;
  });
  chain.insert = vi.fn(async () => {
    return { error: { message: `unexpected insert into ${table}` } };
  });
  // Awaiting the chain resolves the pending operation: a filtered read
  // (list) or an update (with or without a trailing .select()).
  const resolveChain = () => {
    if (isUpdate) {
      const matched = sourceRows().filter((r) => matches(r, filters));
      for (const row of matched) Object.assign(row, patch as Row);
      return { data: matched.map((r) => ({ id: r['id'] })), error: null };
    }
    return {
      data: sourceRows().filter((r) => matches(r, filters)).map((r) => ({ ...r })),
      error: null,
    };
  };
  chain.then = (
    onFulfilled: (v: unknown) => unknown,
    onRejected?: (e: unknown) => unknown
  ) => Promise.resolve().then(resolveChain).then(onFulfilled, onRejected);
  return chain;
}

function makeAdmin(state: FakeState) {
  return {
    rpc: vi.fn(async (name: string, args: Row) => {
      if (name !== 'review_media_screening_hold') {
        return { data: null, error: { code: '42883', message: `unknown rpc ${name}` } };
      }
      // The real RPC's semantics (migration 20261129000037): authorize
      // against the JOB's org, require held, then transition + record
      // atomically — the failure branch applies nothing at all.
      state.onBeforeReviewRpc?.();
      const job = state.jobs.find((j) => j['id'] === args['p_job_id']);
      if (!job) {
        return { data: null, error: { code: 'P3M01', message: 'MEDIA_JOB_NOT_FOUND' } };
      }
      const member = state.members.find(
        (m) => m['organization_id'] === job['organization_id'] && m['user_id'] === args['p_reviewer_user_id']
      );
      if (!member || !['owner', 'admin'].includes(member['role'] as string)) {
        return { data: null, error: { code: '42501', message: 'REVIEW_FORBIDDEN' } };
      }
      if (job['status'] !== 'held') {
        return { data: null, error: { code: 'P3M11', message: 'INVALID_MEDIA_JOB_STATE' } };
      }
      if (state.failReviewInsert) {
        return { data: null, error: { code: '23505', message: 'review record insert failed' } };
      }
      let newStatus: string;
      let resultPath: string | null = null;
      if (args['p_decision'] === 'release') {
        if (!job['screening_artifact_path']) {
          return { data: null, error: { code: 'P3M17', message: 'MEDIA_SCREENING_ARTIFACT_MISSING' } };
        }
        resultPath = `${job['organization_id']}/${job['id']}.${job['kind'] === 'video' ? 'mp4' : 'png'}`;
        if (args['p_result_path'] && args['p_result_path'] !== resultPath) {
          return { data: null, error: { code: 'P3M15', message: 'MEDIA_RESULT_PATH_MISMATCH' } };
        }
        job['status'] = 'completed';
        job['result_path'] = resultPath;
        job['finished_at'] = DECIDED_AT.toISOString();
        newStatus = 'completed';
      } else {
        job['status'] = 'dead_lettered';
        job['error_code'] = MEDIA_SCREENING_REJECTED_CODE;
        job['error_reason'] = String(args['p_reason']).slice(0, 512);
        newStatus = 'dead_lettered';
      }
      const review: Row = {
        job_id: job['id'],
        organization_id: job['organization_id'],
        reviewer_user_id: args['p_reviewer_user_id'],
        reviewer_role: member['role'],
        decision: args['p_decision'],
        reason: args['p_reason'],
        screening_outcome: job['screening_outcome'],
        screening_band: job['screening_band'],
        screening_score: job['screening_score'],
        screening_model: job['screening_model'],
        screening_artifact_path: job['screening_artifact_path'],
        screening_at: job['screening_at'],
        previous_status: 'held',
        new_status: newStatus,
        result_path: resultPath,
        created_at: DECIDED_AT.toISOString(),
      };
      state.reviews.push(review);
      return {
        data: [{ o_new_status: newStatus, o_result_path: resultPath }],
        error: null,
      };
    }),
    from: vi.fn((table: string) => makeChain(state, table)),
    storage: {
      from: vi.fn(() => ({
        download: vi.fn(async (path: string) => {
          const bytes = state.objects.get(path);
          return bytes !== undefined
            ? { data: bytes, error: null }
            : { data: null, error: { message: 'object not found' } };
        }),
        upload: vi.fn(async (path: string, bytes: unknown) => {
          state.objects.set(path, bytes);
          return { error: null };
        }),
      })),
    },
  } as unknown as TypedSupabaseClient;
}

function makeService(state: FakeState) {
  return new MediaReviewService(makeAdmin(state));
}

function jobById(state: FakeState, id: string): Row {
  const job = state.jobs.find((j) => j['id'] === id);
  if (!job) throw new Error(`fixture job ${id} missing`);
  return job;
}

async function expectReviewError(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ name: 'MediaReviewError', code });
}

describe('MediaReviewService authorization', () => {
  it('list: owner sees only their own organization\u2019s held jobs', async () => {
    const state = makeState();
    const items = await makeService(state).listHeldJobs(ORG_A, OWNER_A);
    expect(items.map((i) => i.id)).toEqual([JOB_HELD_A]);
    expect(items[0]).toMatchObject({
      organizationId: ORG_A,
      status: 'held',
      screeningBand: 'review',
      screeningScore: 0.5,
      screeningArtifactPath: `${ORG_A}/${JOB_HELD_A}.screening.png`,
    });
  });

  it('list: admin role is also a reviewer', async () => {
    const state = makeState();
    const items = await makeService(state).listHeldJobs(ORG_A, ADMIN_A);
    expect(items.map((i) => i.id)).toEqual([JOB_HELD_A]);
  });

  it('list: a plain member is forbidden', async () => {
    const state = makeState();
    await expectReviewError(makeService(state).listHeldJobs(ORG_A, MEMBER_A), 'REVIEW_FORBIDDEN');
  });

  it('list: a non-member is forbidden (same answer as insufficient role)', async () => {
    const state = makeState();
    await expectReviewError(makeService(state).listHeldJobs(ORG_A, 'user-stranger'), 'REVIEW_FORBIDDEN');
  });

  it('list: an owner of another organization is forbidden here', async () => {
    const state = makeState();
    await expectReviewError(makeService(state).listHeldJobs(ORG_A, OWNER_B), 'REVIEW_FORBIDDEN');
  });

  it('get: another organization\u2019s held job answers null (404 semantics, no leak)', async () => {
    const state = makeState();
    const item = await makeService(state).getHeldJob(ORG_A, OWNER_A, JOB_HELD_B);
    expect(item).toBeNull();
  });

  it('get: a completed job is not a held item', async () => {
    const state = makeState();
    const item = await makeService(state).getHeldJob(ORG_A, OWNER_A, JOB_DONE_A);
    expect(item).toBeNull();
  });
});

describe('MediaReviewService release', () => {
  it('release: artifact copied to the deliverable key, job completes with result_path, review record appended', async () => {
    const state = makeState();
    const result = await makeService(state).decideHeldJob(
      ORG_A, OWNER_A, JOB_HELD_A, 'release', 'False positive — editorial photo, approved.'
    );

    expect(result).toEqual({
      jobId: JOB_HELD_A,
      decision: 'release',
      status: 'completed',
      resultPath: `${ORG_A}/${JOB_HELD_A}.png`,
    });

    // The visibility contract: status completed + result_path is
    // exactly what the customer result route requires before it mints
    // a signed URL.
    const job = jobById(state, JOB_HELD_A);
    expect(job['status']).toBe('completed');
    expect(job['result_path']).toBe(`${ORG_A}/${JOB_HELD_A}.png`);
    expect(job['finished_at']).toBe(DECIDED_AT.toISOString());

    // Bytes now exist at the deliverable key; the screening-key
    // evidence object is untouched.
    expect(state.objects.get(`${ORG_A}/${JOB_HELD_A}.png`)).toEqual(new Uint8Array([9, 9, 9]));
    expect(state.objects.get(`${ORG_A}/${JOB_HELD_A}.screening.png`)).toEqual(new Uint8Array([9, 9, 9]));

    // Decision-record completeness: who, why, what was judged,
    // before/after — one append-only review row, written atomically
    // with the transition by the RPC.
    expect(state.reviews).toHaveLength(1);
    expect(state.reviews[0]).toMatchObject({
      organization_id: ORG_A,
      reviewer_user_id: OWNER_A,
      reviewer_role: 'owner',
      decision: 'release',
      reason: 'False positive — editorial photo, approved.',
      previous_status: 'held',
      new_status: 'completed',
      result_path: `${ORG_A}/${JOB_HELD_A}.png`,
      screening_outcome: 'MEDIA_SCREENING_HELD',
      screening_band: 'review',
      screening_score: 0.5,
      screening_artifact_path: `${ORG_A}/${JOB_HELD_A}.screening.png`,
      created_at: DECIDED_AT.toISOString(),
    });
  });

  it('release: a held job with no preserved artifact is refused and stays held', async () => {
    const state = makeState();
    jobById(state, JOB_HELD_A)['screening_artifact_path'] = null;
    await expectReviewError(
      makeService(state).decideHeldJob(ORG_A, OWNER_A, JOB_HELD_A, 'release', 'looks fine'),
      'REVIEW_ARTIFACT_MISSING'
    );
    expect(jobById(state, JOB_HELD_A)['status']).toBe('held');
    expect(state.reviews).toHaveLength(0);
  });

  it('release: a missing storage object is refused and stays held', async () => {
    const state = makeState();
    state.objects.delete(`${ORG_A}/${JOB_HELD_A}.screening.png`);
    await expectReviewError(
      makeService(state).decideHeldJob(ORG_A, OWNER_A, JOB_HELD_A, 'release', 'looks fine'),
      'REVIEW_ARTIFACT_MISSING'
    );
    expect(jobById(state, JOB_HELD_A)['status']).toBe('held');
    expect(state.reviews).toHaveLength(0);
  });

  it('release: review-record failure leaves the job in its exact held state (atomic RPC)', async () => {
    const state = makeState();
    state.failReviewInsert = true;
    await expectReviewError(
      makeService(state).decideHeldJob(ORG_A, OWNER_A, JOB_HELD_A, 'release', 'approved'),
      'REVIEW_AUDIT_FAILED'
    );
    const job = jobById(state, JOB_HELD_A);
    expect(job['status']).toBe('held');
    expect(job['result_path']).toBeNull();
    expect(job['finished_at']).toBe('2026-12-12T10:00:00.000Z');
  });
});

describe('MediaReviewService reject', () => {
  it('reject: job dead-letters with the rejection code and reason, artifact stays hidden, review record appended', async () => {
    const state = makeState();
    const result = await makeService(state).decideHeldJob(
      ORG_A, ADMIN_A, JOB_HELD_A, 'reject', 'Confirmed policy violation on review.'
    );

    expect(result).toEqual({
      jobId: JOB_HELD_A,
      decision: 'reject',
      status: 'dead_lettered',
      resultPath: null,
    });
    const job = jobById(state, JOB_HELD_A);
    expect(job['status']).toBe('dead_lettered');
    expect(job['error_code']).toBe(MEDIA_SCREENING_REJECTED_CODE);
    expect(job['error_reason']).toBe('Confirmed policy violation on review.');
    // Hidden means: no result_path, and no object at the deliverable key.
    expect(job['result_path']).toBeNull();
    expect(state.objects.has(`${ORG_A}/${JOB_HELD_A}.png`)).toBe(false);
    // The screening-key evidence object is preserved, not deleted.
    expect(state.objects.has(`${ORG_A}/${JOB_HELD_A}.screening.png`)).toBe(true);

    expect(state.reviews).toHaveLength(1);
    expect(state.reviews[0]).toMatchObject({
      organization_id: ORG_A,
      reviewer_user_id: ADMIN_A,
      reviewer_role: 'admin',
      decision: 'reject',
      reason: 'Confirmed policy violation on review.',
      previous_status: 'held',
      new_status: 'dead_lettered',
      result_path: null,
    });
  });

  it('reject: a long reason is truncated on the row (512) but kept whole in the review record', async () => {
    const state = makeState();
    const longReason = 'x'.repeat(600);
    await makeService(state).decideHeldJob(ORG_A, OWNER_A, JOB_HELD_A, 'reject', longReason);
    expect(jobById(state, JOB_HELD_A)['error_reason']).toBe('x'.repeat(512));
    expect(state.reviews[0]?.['reason']).toBe(longReason);
  });

  it('reject: review-record failure leaves the job held with its original error fields (atomic RPC)', async () => {
    const state = makeState();
    state.failReviewInsert = true;
    await expectReviewError(
      makeService(state).decideHeldJob(ORG_A, OWNER_A, JOB_HELD_A, 'reject', 'violation'),
      'REVIEW_AUDIT_FAILED'
    );
    const job = jobById(state, JOB_HELD_A);
    expect(job['status']).toBe('held');
    expect(job['error_code']).toBeNull();
    expect(job['error_reason']).toBeNull();
  });
});

describe('MediaReviewService decision guards', () => {
  it('a reason is required — blank and whitespace reasons write nothing', async () => {
    const state = makeState();
    await expectReviewError(
      makeService(state).decideHeldJob(ORG_A, OWNER_A, JOB_HELD_A, 'release', '   '),
      'REVIEW_REASON_REQUIRED'
    );
    expect(jobById(state, JOB_HELD_A)['status']).toBe('held');
    expect(state.reviews).toHaveLength(0);
  });

  it('non-reviewer decision attempt: forbidden, and no writes of any kind', async () => {
    const state = makeState();
    await expectReviewError(
      makeService(state).decideHeldJob(ORG_A, MEMBER_A, JOB_HELD_A, 'release', 'let it through'),
      'REVIEW_FORBIDDEN'
    );
    expect(jobById(state, JOB_HELD_A)['status']).toBe('held');
    expect(state.reviews).toHaveLength(0);
    expect(state.objects.has(`${ORG_A}/${JOB_HELD_A}.png`)).toBe(false);
  });

  it('cross-tenant decision attempt: the org B owner deciding org A\u2019s job is forbidden', async () => {
    const state = makeState();
    await expectReviewError(
      makeService(state).decideHeldJob(ORG_A, OWNER_B, JOB_HELD_A, 'release', 'not my org'),
      'REVIEW_FORBIDDEN'
    );
    expect(jobById(state, JOB_HELD_A)['status']).toBe('held');
    expect(state.reviews).toHaveLength(0);
  });

  it('cross-tenant job id under the reviewer\u2019s own org: not found, no writes', async () => {
    const state = makeState();
    await expectReviewError(
      makeService(state).decideHeldJob(ORG_A, OWNER_A, JOB_HELD_B, 'release', 'wrong tenant'),
      'HELD_JOB_NOT_FOUND'
    );
    expect(jobById(state, JOB_HELD_B)['status']).toBe('held');
    expect(state.reviews).toHaveLength(0);
  });

  it('a job that is not held cannot be decided', async () => {
    const state = makeState();
    await expectReviewError(
      makeService(state).decideHeldJob(ORG_A, OWNER_A, JOB_DONE_A, 'reject', 'too late'),
      'HELD_JOB_NOT_FOUND'
    );
    expect(jobById(state, JOB_DONE_A)['status']).toBe('completed');
    expect(state.reviews).toHaveLength(0);
  });

  it('double decision: the second decision finds no held job', async () => {
    const state = makeState();
    const service = makeService(state);
    await service.decideHeldJob(ORG_A, OWNER_A, JOB_HELD_A, 'release', 'approved');
    await expectReviewError(
      service.decideHeldJob(ORG_A, OWNER_A, JOB_HELD_A, 'reject', 'changed my mind'),
      'HELD_JOB_NOT_FOUND'
    );
    expect(jobById(state, JOB_HELD_A)['status']).toBe('completed');
    expect(state.reviews).toHaveLength(1);
  });

  it('race: a job decided between read and the RPC answers REVIEW_CONFLICT and writes no review record', async () => {
    const state = makeState();
    // Another reviewer wins the race after our read: the row leaves
    // 'held' before the decision RPC runs.
    state.onBeforeReviewRpc = () => {
      jobById(state, JOB_HELD_A)['status'] = 'completed';
    };
    await expectReviewError(
      makeService(state).decideHeldJob(ORG_A, OWNER_A, JOB_HELD_A, 'reject', 'violation'),
      'REVIEW_CONFLICT'
    );
    expect(state.reviews).toHaveLength(0);
  });
});

describe('MediaReviewError shape', () => {
  it('carries a stable code for the route mapping', () => {
    const err = new MediaReviewError('REVIEW_FORBIDDEN', 'nope');
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('REVIEW_FORBIDDEN');
  });
});
