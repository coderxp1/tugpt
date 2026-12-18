import { describe, expect, it, vi } from 'vitest';
import {
  resolveMediaWorkerConfig,
  resolveMediaWorkerDomains,
  ScopedMediaDbClient,
  type PgQueryPool,
} from './media-scoped-client.js';

const poolReturning = (rows: Array<Record<string, unknown>>) => {
  const query = vi.fn().mockResolvedValue({ rows });
  return { pool: { query } as unknown as PgQueryPool, query };
};

describe('resolveMediaWorkerConfig', () => {
  it('selects scoped mode from the database URL and requires the gateway', () => {
    expect(
      resolveMediaWorkerConfig({
        MEDIA_WORKER_DATABASE_URL: 'postgres://w:p@db:5432/postgres',
        MEDIA_UPLOAD_GATEWAY_URL: 'https://gw:8789',
      })
    ).toEqual({
      mode: 'scoped',
      databaseUrl: 'postgres://w:p@db:5432/postgres',
      uploadGatewayUrl: 'https://gw:8789',
    });
    expect(() =>
      resolveMediaWorkerConfig({ MEDIA_WORKER_DATABASE_URL: 'postgres://w:p@db/postgres' })
    ).toThrow(/MEDIA_UPLOAD_GATEWAY_URL/);
  });

  it('falls back to legacy service-role mode, and refuses an empty environment', () => {
    expect(
      resolveMediaWorkerConfig({
        NEXT_PUBLIC_SUPABASE_URL: 'https://x',
        SUPABASE_SERVICE_ROLE_KEY: 'k',
      })
    ).toEqual({ mode: 'legacy', supabaseUrl: 'https://x', serviceRoleKey: 'k' });
    expect(() => resolveMediaWorkerConfig({})).toThrow(/Missing required environment/);
  });
});

describe('resolveMediaWorkerDomains', () => {
  it('defaults to both lanes when unset or blank (historical behaviour)', () => {
    expect(resolveMediaWorkerDomains({})).toEqual(['image', 'video']);
    expect(resolveMediaWorkerDomains({ MEDIA_WORKER_DOMAINS: '  ' })).toEqual(['image', 'video']);
  });

  it('parses a single-lane and a both-lane scope, trimming and deduplicating', () => {
    expect(resolveMediaWorkerDomains({ MEDIA_WORKER_DOMAINS: 'image' })).toEqual(['image']);
    expect(resolveMediaWorkerDomains({ MEDIA_WORKER_DOMAINS: 'video' })).toEqual(['video']);
    expect(resolveMediaWorkerDomains({ MEDIA_WORKER_DOMAINS: ' video , image ' })).toEqual(['video', 'image']);
    expect(resolveMediaWorkerDomains({ MEDIA_WORKER_DOMAINS: 'image,image' })).toEqual(['image']);
  });

  it('refuses unknown or empty lane values instead of guessing', () => {
    expect(() => resolveMediaWorkerDomains({ MEDIA_WORKER_DOMAINS: 'audio' })).toThrow(/MEDIA_WORKER_DOMAINS/);
    expect(() => resolveMediaWorkerDomains({ MEDIA_WORKER_DOMAINS: 'image,' })).toThrow(/MEDIA_WORKER_DOMAINS/);
    expect(() => resolveMediaWorkerDomains({ MEDIA_WORKER_DOMAINS: ',' })).toThrow(/MEDIA_WORKER_DOMAINS/);
  });
});

describe('ScopedMediaDbClient.rpc', () => {
  it('calls read_media_jobs with the declared argument order and normalizes rows', async () => {
    const { pool, query } = poolReturning([
      {
        msg_id: '42',
        read_ct: 1,
        payload: { mediaJobId: 'job-1' },
        enqueued_at: new Date('2026-12-10T10:00:00Z'),
        vt: new Date('2026-12-10T10:10:00Z'),
      },
    ]);
    const client = new ScopedMediaDbClient(pool, 'https://gw:8789');
    const { data, error } = await client.rpc('read_media_jobs', {
      p_visibility_timeout_seconds: 600,
      p_limit: 1,
    });
    expect(error).toBeNull();
    expect(query).toHaveBeenCalledWith('SELECT * FROM public.read_media_jobs($1, $2)', [600, 1]);
    const rows = data as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({
      msg_id: '42',
      enqueued_at: '2026-12-10T10:00:00.000Z',
      vt: '2026-12-10T10:10:00.000Z',
    });
  });

  it('unwraps scalar RPCs (delete_media_job) to a boolean data', async () => {
    const { pool, query } = poolReturning([{ delete_media_job: true }]);
    const client = new ScopedMediaDbClient(pool, 'https://gw:8789');
    const { data, error } = await client.rpc('delete_media_job', { p_msg_id: '42' });
    expect(error).toBeNull();
    expect(data).toBe(true);
    expect(query).toHaveBeenCalledWith('SELECT * FROM public.delete_media_job($1)', ['42']);
  });

  it('preserves the SQLSTATE on pg errors (P3M15 stays P3M15)', async () => {
    const query = vi.fn().mockRejectedValue(
      Object.assign(new Error('MEDIA_RESULT_PATH_MISMATCH'), { code: 'P3M15' })
    );
    const client = new ScopedMediaDbClient({ query } as unknown as PgQueryPool, 'https://gw:8789');
    const { data, error } = await client.rpc('complete_media_job', {
      p_job_id: 'job-1',
      p_result_path: 'org/job-1.png',
      p_gpu_seconds: null,
    });
    expect(data).toBeNull();
    expect(error).toEqual({ code: 'P3M15', message: 'MEDIA_RESULT_PATH_MISMATCH' });
  });

  it('calls record_media_screening with the declared argument order and unwraps its scalar', async () => {
    const { pool, query } = poolReturning([{ record_media_screening: 'held' }]);
    const client = new ScopedMediaDbClient(pool, 'https://gw:8789');
    const { data, error } = await client.rpc('record_media_screening', {
      p_job_id: 'job-1',
      p_msg_id: '42',
      p_outcome: 'MEDIA_SCREENING_HELD',
      p_band: 'review',
      p_score: 0.95,
      p_model: 'Falconsai/nsfw_image_detection@test',
      p_artifact_path: 'org/job-1.screening.png',
    });
    expect(error).toBeNull();
    expect(data).toBe('held');
    expect(query).toHaveBeenCalledWith(
      'SELECT * FROM public.record_media_screening($1, $2, $3, $4, $5, $6, $7)',
      [
        'job-1',
        '42',
        'MEDIA_SCREENING_HELD',
        'review',
        0.95,
        'Falconsai/nsfw_image_detection@test',
        'org/job-1.screening.png',
      ]
    );
  });

  it('calls is_feature_enabled and unwraps its boolean scalar', async () => {
    const { pool, query } = poolReturning([{ is_feature_enabled: true }]);
    const client = new ScopedMediaDbClient(pool, 'https://gw:8789');
    const { data, error } = await client.rpc('is_feature_enabled', {
      p_organization_id: 'org-1',
      p_flag_key: 'media_image_screening',
    });
    expect(error).toBeNull();
    expect(data).toBe(true);
    expect(query).toHaveBeenCalledWith('SELECT * FROM public.is_feature_enabled($1, $2)', [
      'org-1',
      'media_image_screening',
    ]);
  });

  it('refuses RPCs outside the worker surface', async () => {
    const { pool, query } = poolReturning([]);
    const client = new ScopedMediaDbClient(pool, 'https://gw:8789');
    const { error } = await client.rpc('enqueue_media_job', {});
    expect(error?.code).toBe('UNSUPPORTED_RPC');
    expect(query).not.toHaveBeenCalled();
  });
});

describe('ScopedMediaDbClient.from (job-state reads)', () => {
  it('serves the by-id read through get_media_job_for_worker', async () => {
    const { pool, query } = poolReturning([{ id: 'job-1', status: 'processing' }]);
    const client = new ScopedMediaDbClient(pool, 'https://gw:8789');
    const { data, error } = await client
      .from('media_generation_jobs')
      .select('id, status')
      .eq('id', 'job-1')
      .maybeSingle();
    expect(error).toBeNull();
    expect(data).toMatchObject({ id: 'job-1', status: 'processing' });
    expect(query).toHaveBeenCalledWith('SELECT * FROM public.get_media_job_for_worker($1)', [
      'job-1',
    ]);
  });

  it('serves the recovery scan through list_media_recovery_jobs', async () => {
    const { pool, query } = poolReturning([{ id: 'job-9', status: 'processing', prompt_id: 'p-9' }]);
    const client = new ScopedMediaDbClient(pool, 'https://gw:8789');
    const { data, error } = await client
      .from('media_generation_jobs')
      .select('id, status, prompt_id')
      .eq('status', 'processing')
      .not('prompt_id', 'is', null);
    expect(error).toBeNull();
    expect(data).toMatchObject([{ id: 'job-9' }]);
    expect(query).toHaveBeenCalledWith('SELECT * FROM public.list_media_recovery_jobs()', []);
  });

  it('throws on any other table or query shape instead of widening the surface', async () => {
    const { pool } = poolReturning([]);
    const client = new ScopedMediaDbClient(pool, 'https://gw:8789');
    expect(() => client.from('profiles')).toThrow(/unsupported table/);
    await expect(
      (async () =>
        client
          .from('media_generation_jobs')
          .select('id')
          .eq('status', 'queued'))()
    ).rejects.toThrow(/unsupported list query shape/);
  });
});

describe('ScopedMediaDbClient.storage upload (grant + gateway)', () => {
  const grantPool = () =>
    poolReturning([
      {
        bucket: 'media',
        object_path: 'org-1/job-1.png',
        upload_token: 'a'.repeat(64),
        expires_at: new Date('2026-12-10T10:10:00Z'),
      },
    ]);

  it('requests a grant for the job in the path, then PUTs bytes + token to the gateway', async () => {
    const { pool, query } = grantPool();
    const fetchFn = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    const client = new ScopedMediaDbClient(pool, 'https://gw:8789/', fetchFn);
    const bytes = new Uint8Array([1, 2, 3]);
    const { data, error } = await client.storage
      .from('media')
      .upload('org-1/job-1.png', bytes, { contentType: 'image/png', upsert: true });

    expect(error).toBeNull();
    expect(data).toEqual({ path: 'org-1/job-1.png' });
    expect(query).toHaveBeenCalledWith('SELECT * FROM public.request_media_upload($1)', ['job-1']);
    expect(fetchFn).toHaveBeenCalledWith(`https://gw:8789/upload/${'a'.repeat(64)}`, {
      method: 'PUT',
      body: bytes,
      headers: { 'content-type': 'image/png' },
    });
  });

  it('refuses when the granted path differs from the requested path', async () => {
    const { pool } = poolReturning([
      {
        bucket: 'media',
        object_path: 'org-2/job-1.png',
        upload_token: 'a'.repeat(64),
        expires_at: new Date(),
      },
    ]);
    const fetchFn = vi.fn();
    const client = new ScopedMediaDbClient(pool, 'https://gw:8789', fetchFn);
    const { error } = await client.storage
      .from('media')
      .upload('org-1/job-1.png', new Uint8Array([1]), { contentType: 'image/png' });
    expect(error?.message).toMatch(/path mismatch/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('surfaces a refused grant (job no longer processing) as an upload error', async () => {
    const query = vi.fn().mockRejectedValue(
      Object.assign(new Error('INVALID_MEDIA_JOB_STATE'), { code: 'P3M11' })
    );
    const client = new ScopedMediaDbClient(
      { query } as unknown as PgQueryPool,
      'https://gw:8789',
      vi.fn()
    );
    const { error } = await client.storage
      .from('media')
      .upload('org-1/job-1.png', new Uint8Array([1]), { contentType: 'image/png' });
    expect(error?.message).toMatch(/upload grant refused/);
  });

  it('surfaces a gateway failure as an upload error', async () => {
    const { pool } = grantPool();
    const fetchFn = vi.fn().mockResolvedValue({ ok: false, status: 403 });
    const client = new ScopedMediaDbClient(pool, 'https://gw:8789', fetchFn);
    const { error } = await client.storage
      .from('media')
      .upload('org-1/job-1.png', new Uint8Array([1]), { contentType: 'image/png' });
    expect(error?.message).toMatch(/gateway answered 403/);
  });
});
