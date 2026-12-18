/**
 * @file media-scoped-client.ts
 * @description Scoped transport for the GPU media worker (migration
 * 20261129000016): the worker connects to Postgres directly as the
 * `tugpt_media_worker` role instead of holding the service_role key,
 * and uploads results through the server-side upload gateway instead
 * of holding a storage credential.
 *
 * The class implements exactly the supabase-js surface MediaWorker and
 * MediaQueueAdapter use — .rpc() for the six lifecycle RPCs plus, since
 * migration 20261129000036, the screening pair (record_media_screening
 * and the is_feature_enabled flag reader), .from()
 * for the three job-state reads, .storage.from('media').upload() —
 * and nothing else:
 *
 *   - .rpc() issues `SELECT * FROM public.<fn>(...)` with the
 *     function's declared argument order, and maps pg errors onto the
 *     { data, error } shape (SQLSTATE preserved, e.g. P3M11/P3M15), so
 *     the worker's existing error handling is unchanged.
 *   - .from('media_generation_jobs') NEVER queries the table — the role
 *     holds zero table grants. The by-id reads are served by
 *     get_media_job_for_worker and the recovery scan by
 *     list_media_recovery_jobs; any other query shape throws instead
 *     of silently widening the surface.
 *   - .storage upload first requests a per-job upload grant over the
 *     job channel (request_media_upload — the database derives the
 *     canonical object path and refuses non-processing jobs), then
 *     PUTs the bytes plus the single-use token to the upload gateway,
 *     which redeems the grant and performs the Storage write with its
 *     own server-side credential.
 */

import { Pool } from 'pg';

export type MediaWorkerConfig =
  | { mode: 'scoped'; databaseUrl: string; uploadGatewayUrl: string }
  | { mode: 'legacy'; supabaseUrl: string; serviceRoleKey: string };

/**
 * Resolve the worker's connection mode from the environment. Scoped
 * mode is selected by MEDIA_WORKER_DATABASE_URL (a postgres:// URL for
 * the tugpt_media_worker login) and additionally requires the upload
 * gateway; without it the worker falls back to the legacy service-role
 * client so existing non-GPU deployments keep working unchanged.
 */
export function resolveMediaWorkerConfig(
  env: Readonly<Record<string, string | undefined>>
): MediaWorkerConfig {
  const databaseUrl = env.MEDIA_WORKER_DATABASE_URL;
  if (databaseUrl) {
    const uploadGatewayUrl = env.MEDIA_UPLOAD_GATEWAY_URL;
    if (!uploadGatewayUrl) {
      throw new Error(
        'MEDIA_UPLOAD_GATEWAY_URL is required when MEDIA_WORKER_DATABASE_URL is set (scoped media worker mode)'
      );
    }
    return { mode: 'scoped', databaseUrl, uploadGatewayUrl };
  }
  const supabaseUrl = env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error(
      'Missing required environment variables: NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (legacy mode), or MEDIA_WORKER_DATABASE_URL and MEDIA_UPLOAD_GATEWAY_URL (scoped mode)'
    );
  }
  return { mode: 'legacy', supabaseUrl, serviceRoleKey };
}

export type MediaWorkerDomain = 'image' | 'video';

/**
 * Resolve the media lanes this worker instance serves, from
 * MEDIA_WORKER_DOMAINS (comma-separated, e.g. "image" for an
 * image-only deployment). The boot check is scoped to exactly these
 * lanes (mismatch M6): a lane that is not enabled imposes no model
 * requirements, and every enabled lane keeps its full fail-closed
 * requirements. Unset means both lanes, the historical behaviour.
 * An empty or unknown value is a configuration error: the worker
 * must refuse to start rather than guess which lanes it serves.
 */
export function resolveMediaWorkerDomains(
  env: Readonly<Record<string, string | undefined>>
): readonly MediaWorkerDomain[] {
  const raw = env.MEDIA_WORKER_DOMAINS;
  if (raw === undefined || raw.trim() === '') return ['image', 'video'];
  const domains: MediaWorkerDomain[] = [];
  for (const part of raw.split(',')) {
    const value = part.trim().toLowerCase();
    if (value !== 'image' && value !== 'video') {
      throw new Error(
        `Invalid MEDIA_WORKER_DOMAINS value '${raw}': expected a comma-separated subset of image,video`
      );
    }
    if (!domains.includes(value)) domains.push(value);
  }
  if (domains.length === 0) {
    throw new Error(
      `Invalid MEDIA_WORKER_DOMAINS value '${raw}': at least one of image,video must be enabled`
    );
  }
  return domains;
}

/** The slice of pg.Pool this client uses (the test seam). */
export interface PgQueryPool {
  query(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
}

type FetchLike = (
  url: string,
  init: { method: string; body: Uint8Array; headers: Record<string, string> }
) => Promise<{ ok: boolean; status: number }>;

interface RpcResult {
  data: unknown;
  error: { code: string; message: string } | null;
}

/** Declared argument order for every function the worker may call. */
const RPC_ARGS: Readonly<Record<string, readonly string[]>> = {
  read_media_jobs: ['p_visibility_timeout_seconds', 'p_limit'],
  set_media_visibility: ['p_msg_id', 'p_visibility_timeout_seconds'],
  delete_media_job: ['p_msg_id'],
  record_media_submission: ['p_job_id', 'p_prompt_id'],
  archive_media_failed_job: [
    'p_msg_id',
    'p_media_job_id',
    'p_error_code',
    'p_provider_error_detail',
  ],
  complete_media_job: ['p_job_id', 'p_result_path', 'p_gpu_seconds'],
  request_media_upload: ['p_job_id'],
  get_media_job_for_worker: ['p_job_id'],
  list_media_recovery_jobs: [],
  // Screening (migration 20261129000036): the recording authority and
  // the flag reader the common screening gate consults before it. Both
  // are granted to tugpt_media_worker by that migration; without these
  // allowlist entries the scoped client refused them and screening
  // silently stayed off in scoped mode.
  record_media_screening: [
    'p_job_id',
    'p_msg_id',
    'p_outcome',
    'p_band',
    'p_score',
    'p_model',
    'p_artifact_path',
  ],
  is_feature_enabled: ['p_organization_id', 'p_flag_key'],
};

/** Functions whose single return value is unwrapped to a scalar `data`. */
const SCALAR_RPCS: ReadonlySet<string> = new Set([
  'set_media_visibility',
  'delete_media_job',
  'complete_media_job',
  'record_media_screening',
  'is_feature_enabled',
]);

/** pg returns timestamptz as Date; the worker expects ISO strings. */
function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = value instanceof Date ? value.toISOString() : value;
  }
  return out;
}

export class ScopedMediaDbClient {
  constructor(
    private pool: PgQueryPool,
    private uploadGatewayUrl: string,
    private fetchFn: FetchLike = fetch as unknown as FetchLike
  ) {}

  async rpc(name: string, args: Record<string, unknown> = {}): Promise<RpcResult> {
    const argNames = RPC_ARGS[name];
    if (!argNames) {
      return {
        data: null,
        error: { code: 'UNSUPPORTED_RPC', message: `scoped media client: unsupported rpc ${name}` },
      };
    }
    const placeholders = argNames.map((_, i) => `$${i + 1}`).join(', ');
    const values = argNames.map((argName) => args[argName] ?? null);
    try {
      const { rows } = await this.pool.query(
        `SELECT * FROM public.${name}(${placeholders})`,
        values
      );
      const normalized = rows.map(normalizeRow);
      if (name === 'record_media_submission') {
        return { data: null, error: null };
      }
      if (SCALAR_RPCS.has(name)) {
        const first = normalized[0];
        const scalar = first ? Object.values(first)[0] : null;
        return { data: scalar ?? null, error: null };
      }
      return { data: normalized, error: null };
    } catch (err) {
      const e = err as { code?: string; message?: string };
      return {
        data: null,
        error: { code: e.code ?? 'UNKNOWN', message: e.message ?? 'database error' },
      };
    }
  }

  from(table: string): ScopedJobQuery {
    if (table !== 'media_generation_jobs') {
      throw new Error(`scoped media client: unsupported table ${table}`);
    }
    return new ScopedJobQuery(this);
  }

  readonly storage = {
    from: (bucket: string) => {
      if (bucket !== 'media') {
        throw new Error(`scoped media client: unsupported bucket ${bucket}`);
      }
      return { upload: this.uploadViaGateway.bind(this) };
    },
  };

  /**
   * Upload = grant + gateway PUT. The grant is requested for the job
   * named by the object path (<org>/<job>.<ext> — the shape
   * complete_media_job enforces); a path that does not match the
   * grant's server-derived path is refused before any byte moves.
   */
  private async uploadViaGateway(
    path: string,
    bytes: Uint8Array,
    options?: { contentType?: string; upsert?: boolean }
  ): Promise<{ data: { path: string } | null; error: { message: string } | null }> {
    const fileName = path.split('/').pop() ?? '';
    const jobId = fileName.replace(/\.[^.]+$/, '');
    if (!jobId) {
      return { data: null, error: { message: `cannot derive job id from object path ${path}` } };
    }

    const grant = await this.rpc('request_media_upload', { p_job_id: jobId });
    if (grant.error) {
      return {
        data: null,
        error: { message: `upload grant refused: ${grant.error.message}` },
      };
    }
    const row = (grant.data as Array<Record<string, unknown>>)?.[0];
    const grantedPath = row?.['object_path'];
    const token = row?.['upload_token'];
    if (typeof grantedPath !== 'string' || typeof token !== 'string') {
      return { data: null, error: { message: 'upload grant returned no token' } };
    }
    if (grantedPath !== path) {
      return {
        data: null,
        error: { message: `upload grant path mismatch: granted ${grantedPath}, requested ${path}` },
      };
    }

    const gateway = this.uploadGatewayUrl.replace(/\/$/, '');
    let response: { ok: boolean; status: number };
    try {
      response = await this.fetchFn(`${gateway}/upload/${token}`, {
        method: 'PUT',
        body: bytes,
        headers: { 'content-type': options?.contentType ?? 'application/octet-stream' },
      });
    } catch (err) {
      return {
        data: null,
        error: { message: `upload gateway unreachable: ${(err as Error).message}` },
      };
    }
    if (!response.ok) {
      return {
        data: null,
        error: { message: `upload gateway answered ${response.status}` },
      };
    }
    return { data: { path }, error: null };
  }
}

/**
 * The .from('media_generation_jobs') surface, backed exclusively by
 * the job-state functions. Supports exactly the worker's three query
 * shapes; anything else throws — a new direct-table read in the worker
 * must be added here deliberately, with its own function and grant.
 */
export class ScopedJobQuery {
  private eqFilters: Array<readonly [string, unknown]> = [];
  private notFilters: Array<readonly [string, string, unknown]> = [];

  constructor(private client: ScopedMediaDbClient) {}

  select(_columns?: string): this {
    return this;
  }

  eq(column: string, value: unknown): this {
    this.eqFilters.push([column, value] as const);
    return this;
  }

  not(column: string, operator: string, value: unknown): this {
    this.notFilters.push([column, operator, value] as const);
    return this;
  }

  async maybeSingle(): Promise<{ data: unknown; error: { message: string } | null }> {
    const idFilter = this.eqFilters.find(([column]) => column === 'id');
    if (!idFilter || this.eqFilters.length !== 1 || this.notFilters.length !== 0) {
      throw new Error('scoped media client: unsupported by-id query shape');
    }
    const { data, error } = await this.client.rpc('get_media_job_for_worker', {
      p_job_id: idFilter[1],
    });
    if (error) {
      return { data: null, error: { message: error.message } };
    }
    const rows = data as Array<Record<string, unknown>>;
    return { data: rows[0] ?? null, error: null };
  }

  /** Awaiting the builder itself is the recovery scan's shape. */
  then<TResult1, TResult2>(
    onfulfilled?: ((value: { data: unknown; error: { message: string } | null }) => TResult1) | null,
    onrejected?: ((reason: unknown) => TResult2) | null
  ): Promise<TResult1 | TResult2> {
    return this.executeRecovery().then(onfulfilled, onrejected);
  }

  private async executeRecovery(): Promise<{
    data: unknown;
    error: { message: string } | null;
  }> {
    const isRecoveryShape =
      this.eqFilters.length === 1 &&
      this.eqFilters[0]?.[0] === 'status' &&
      this.eqFilters[0]?.[1] === 'processing' &&
      this.notFilters.length === 1 &&
      this.notFilters[0]?.[0] === 'prompt_id' &&
      this.notFilters[0]?.[1] === 'is' &&
      this.notFilters[0]?.[2] === null;
    if (!isRecoveryShape) {
      throw new Error('scoped media client: unsupported list query shape');
    }
    const { data, error } = await this.client.rpc('list_media_recovery_jobs', {});
    if (error) {
      return { data: null, error: { message: error.message } };
    }
    return { data, error: null };
  }
}

/** Build the scoped client (and its pool) for a scoped-mode config. */
export function createScopedMediaClient(config: {
  databaseUrl: string;
  uploadGatewayUrl: string;
}): { client: ScopedMediaDbClient; close: () => Promise<void> } {
  const pool = new Pool({ connectionString: config.databaseUrl, max: 4 });
  const client = new ScopedMediaDbClient(pool as unknown as PgQueryPool, config.uploadGatewayUrl);
  return { client, close: () => pool.end() };
}
