import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';

const ORIGIN = 'https://dashboard.example';
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEMBER_A = 'user-member-a';
const JOB_HELD_A = '11111111-1111-4111-8111-111111111111';
const JOB_HELD_B = '22222222-2222-4222-8222-222222222222';

type Row = Record<string, unknown>;

const harness = vi.hoisted(() => {
  const heldJob = (id: string, organizationId: string): Row => ({
    id,
    organization_id: organizationId,
    kind: 'image',
    status: 'held',
    prompt: 'a lighthouse at dusk',
    created_by: 'user-creator',
    screening_outcome: 'MEDIA_SCREENING_HELD',
    screening_band: 'review',
    screening_score: 0.5,
    screening_model: 'Falconsai/nsfw_image_detection@test',
    screening_artifact_path: `${organizationId}/${id}.screening.png`,
    screening_at: '2026-12-12T10:00:00.000Z',
    created_at: '2026-12-12T09:00:00.000Z',
    finished_at: '2026-12-12T10:00:00.000Z',
    error_code: null,
    error_reason: null,
    result_path: null,
  });

  const freshState = () => ({
    members: [
      { organization_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', user_id: 'user-owner-a', role: 'owner' },
      { organization_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', user_id: 'user-member-a', role: 'member' },
      { organization_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', user_id: 'user-owner-b', role: 'owner' },
    ] as Row[],
    jobs: [
      heldJob(
        '11111111-1111-4111-8111-111111111111',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      ),
      heldJob(
        '22222222-2222-4222-8222-222222222222',
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
      ),
    ] as Row[],
    reviews: [] as Row[],
    objects: new Map<string, unknown>([
      [
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/11111111-1111-4111-8111-111111111111.screening.png',
        new Uint8Array([9, 9, 9]),
      ],
      [
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/22222222-2222-4222-8222-222222222222.screening.png',
        new Uint8Array([8, 8, 8]),
      ],
    ]),
  });

  const calls = {
    authenticatedClient: 0,
    getCurrentUser: 0,
    resolveTenantContext: 0,
    adminClient: 0,
    from: [] as string[],
    rpc: [] as Array<[string, Row]>,
    storageFrom: [] as string[],
    download: [] as string[],
    upload: [] as string[],
  };

  let state = freshState();
  let currentUser: { id: string } | null = { id: 'user-owner-a' };

  const matches = (row: Row, filters: Array<[string, unknown]>) =>
    filters.every(([column, value]) => row[column] === value);

  const makeChain = (table: string) => {
    const filters: Array<[string, unknown]> = [];
    const rows = () =>
      table === 'organization_members'
        ? state.members
        : table === 'media_generation_jobs'
          ? state.jobs
          : [];
    const chain: Record<string, unknown> = {};
    chain.select = () => chain;
    chain.order = () => chain;
    chain.eq = (column: string, value: unknown) => {
      filters.push([column, value]);
      return chain;
    };
    chain.maybeSingle = async () => {
      const row = rows().find((candidate) => matches(candidate, filters));
      return { data: row ? { ...row } : null, error: null };
    };
    return chain;
  };

  const adminClient = {
    from: (table: string) => {
      calls.from.push(table);
      return makeChain(table);
    },
    rpc: async (name: string, args: Row) => {
      calls.rpc.push([name, args]);
      if (name !== 'review_media_screening_hold') {
        return { data: null, error: { code: '42883', message: `unknown rpc ${name}` } };
      }
      const job = state.jobs.find((candidate) => candidate['id'] === args['p_job_id']);
      if (!job) return { data: null, error: { code: 'P3M01', message: 'not found' } };
      const member = state.members.find(
        (candidate) =>
          candidate['organization_id'] === job['organization_id'] &&
          candidate['user_id'] === args['p_reviewer_user_id']
      );
      if (!member || !['owner', 'admin'].includes(member['role'] as string)) {
        return { data: null, error: { code: '42501', message: 'forbidden' } };
      }
      if (job['status'] !== 'held') {
        return { data: null, error: { code: 'P3M11', message: 'conflict' } };
      }

      let newStatus: string;
      let resultPath: string | null = null;
      if (args['p_decision'] === 'release') {
        resultPath = `${job['organization_id']}/${job['id']}.png`;
        job['status'] = 'completed';
        job['result_path'] = resultPath;
        newStatus = 'completed';
      } else {
        job['status'] = 'dead_lettered';
        job['error_code'] = 'MEDIA_SCREENING_REJECTED';
        job['error_reason'] = String(args['p_reason']).slice(0, 512);
        newStatus = 'dead_lettered';
      }
      state.reviews.push({
        job_id: job['id'],
        organization_id: job['organization_id'],
        reviewer_user_id: args['p_reviewer_user_id'],
        reviewer_role: member['role'],
        decision: args['p_decision'],
        reason: args['p_reason'],
        previous_status: 'held',
        new_status: newStatus,
        result_path: resultPath,
      });
      return { data: [{ o_new_status: newStatus, o_result_path: resultPath }], error: null };
    },
    storage: {
      from: (bucket: string) => {
        calls.storageFrom.push(bucket);
        return {
          download: async (path: string) => {
            calls.download.push(path);
            const bytes = state.objects.get(path);
            return bytes !== undefined
              ? { data: bytes, error: null }
              : { data: null, error: { message: 'object not found' } };
          },
          upload: async (path: string, bytes: unknown) => {
            calls.upload.push(path);
            state.objects.set(path, bytes);
            return { error: null };
          },
        };
      },
    },
  };

  return {
    adminClient,
    calls,
    get state() {
      return state;
    },
    get currentUser() {
      return currentUser;
    },
    setCurrentUser(user: { id: string } | null) {
      currentUser = user;
    },
    tenantFor(userId: string) {
      if (userId === 'user-owner-b') {
        return {
          organizationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          organizationName: 'Org B',
          role: 'owner',
        };
      }
      if (userId === 'user-member-a') {
        return {
          organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          organizationName: 'Org A',
          role: 'member',
        };
      }
      return {
        organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        organizationName: 'Org A',
        role: 'owner',
      };
    },
    reset() {
      state = freshState();
      currentUser = { id: 'user-owner-a' };
      calls.authenticatedClient = 0;
      calls.getCurrentUser = 0;
      calls.resolveTenantContext = 0;
      calls.adminClient = 0;
      calls.from.length = 0;
      calls.rpc.length = 0;
      calls.storageFrom.length = 0;
      calls.download.length = 0;
      calls.upload.length = 0;
    },
    snapshot() {
      return JSON.stringify({
        jobs: state.jobs,
        reviews: state.reviews,
        objects: [...state.objects.entries()].map(([path, bytes]) => [
          path,
          bytes instanceof Uint8Array ? [...bytes] : bytes,
        ]),
      });
    },
  };
});

vi.mock('@/lib/supabase/server', () => ({
  createAuthenticatedServerClient: vi.fn(async () => {
    harness.calls.authenticatedClient += 1;
    return {};
  }),
}));

vi.mock('@tugpt/database', () => ({
  createAdminSupabaseClient: vi.fn(() => {
    harness.calls.adminClient += 1;
    return harness.adminClient;
  }),
}));

vi.mock('@tugpt/auth', () => ({
  AuthService: class {
    getCurrentUser = async () => {
      harness.calls.getCurrentUser += 1;
      return harness.currentUser;
    };
    resolveTenantContext = async (userId: string) => {
      harness.calls.resolveTenantContext += 1;
      return harness.tenantFor(userId);
    };
  },
}));

function request(
  jobId = JOB_HELD_A,
  overrides: Record<string, string | undefined> = {},
  body: unknown = { decision: 'release', reason: 'Approved after human review.' }
) {
  const headers = new Headers({
    origin: ORIGIN,
    'content-type': 'application/json',
    'x-tugpt-csrf': '1',
    'sec-fetch-site': 'same-origin',
    'x-tenant-id': ORG_A,
  });
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) headers.delete(name);
    else headers.set(name, value);
  }
  return new Request(`${ORIGIN}/api/v1/media/review/held/${jobId}`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const params = (jobId: string) => ({ params: Promise.resolve({ jobId }) });

async function callPost(request: Request, jobId: string): Promise<Response> {
  const response = await POST(request, params(jobId));
  if (!response) throw new Error('POST returned no response');
  return response;
}

beforeEach(() => {
  harness.reset();
  vi.stubEnv('TUGPT_APP_ORIGIN', ORIGIN);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://supabase.example');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('POST /api/v1/media/review/held/[jobId]', () => {
  it('allows a legitimate same-origin reviewer decision and records the state change', async () => {
    const response = await callPost(request(), JOB_HELD_A);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      jobId: JOB_HELD_A,
      decision: 'release',
      status: 'completed',
      resultPath: `${ORG_A}/${JOB_HELD_A}.png`,
    });
    expect(harness.state.jobs.find((job) => job['id'] === JOB_HELD_A)?.['status']).toBe('completed');
    expect(harness.state.reviews).toHaveLength(1);
    expect(harness.calls.rpc).toHaveLength(1);
    expect(harness.calls.upload).toEqual([`${ORG_A}/${JOB_HELD_A}.png`]);
  });

  it.each<Record<string, string | undefined>>([
    { origin: 'https://evil.example' },
    { origin: undefined },
    { 'x-tugpt-csrf': '' },
    { 'content-type': 'text/plain' },
    { 'sec-fetch-site': 'cross-site' },
  ])('rejects a cross-origin mutation before any auth, DB, storage or RPC work: %j', async (headers) => {
    const before = harness.snapshot();

    const response = await callPost(request(JOB_HELD_A, headers), JOB_HELD_A);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(harness.calls.authenticatedClient).toBe(0);
    expect(harness.calls.getCurrentUser).toBe(0);
    expect(harness.calls.adminClient).toBe(0);
    expect(harness.calls.from).toEqual([]);
    expect(harness.calls.rpc).toEqual([]);
    expect(harness.calls.download).toEqual([]);
    expect(harness.calls.upload).toEqual([]);
    expect(harness.snapshot()).toBe(before);
  });

  it('rejects a cross-origin request before parsing its body', async () => {
    const before = harness.snapshot();

    const response = await callPost(
      request(JOB_HELD_A, { origin: 'https://evil.example' }, '{not json'),
      JOB_HELD_A
    );

    expect(response.status).toBe(403);
    expect(harness.calls.getCurrentUser).toBe(0);
    expect(harness.snapshot()).toBe(before);
  });

  it('rejects an unauthenticated same-origin request without creating the admin client or changing state', async () => {
    harness.setCurrentUser(null);
    const before = harness.snapshot();

    const response = await callPost(request(), JOB_HELD_A);

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
    expect(harness.calls.adminClient).toBe(0);
    expect(harness.calls.rpc).toEqual([]);
    expect(harness.calls.download).toEqual([]);
    expect(harness.calls.upload).toEqual([]);
    expect(harness.snapshot()).toBe(before);
  });

  it('forbids a non-reviewer organization member and writes nothing', async () => {
    harness.setCurrentUser({ id: MEMBER_A });
    const before = harness.snapshot();

    const response = await callPost(request(), JOB_HELD_A);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'REVIEW_FORBIDDEN' } });
    expect(harness.calls.rpc).toEqual([]);
    expect(harness.calls.download).toEqual([]);
    expect(harness.calls.upload).toEqual([]);
    expect(harness.snapshot()).toBe(before);
  });

  it('keeps another organization’s held job indistinguishable from not found', async () => {
    const before = harness.snapshot();

    const response = await callPost(request(JOB_HELD_B), JOB_HELD_B);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'HELD_JOB_NOT_FOUND' } });
    expect(harness.calls.rpc).toEqual([]);
    expect(harness.calls.download).toEqual([]);
    expect(harness.calls.upload).toEqual([]);
    expect(harness.snapshot()).toBe(before);
  });
});
