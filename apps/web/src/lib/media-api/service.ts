// Media API service layer.
// Encapsulates Supabase access for media job submission, listing, detail,
// cancellation, and result retrieval.
//
// Two clients, two jobs: the user-session client is used for reads so RLS
// applies automatically (every read also filters by the resolved active
// tenant's organization_id — RLS answers "may this user see the row", the
// explicit filter answers "is this row part of the org the caller asked
// about"); the service-role client is used for the RPCs and for minting
// signed URLs, because the media RPCs are granted to service_role only and
// there are deliberately no customer-facing storage policies on the private
// `media` bucket (see 20260927000001).

import type { TypedSupabaseClient } from '@tugpt/database';
import type {
  MediaJob,
  MediaJobKind,
  MediaJobStatus,
  MediaJobSubmitRequest,
  MediaLane,
} from './types';
import { toMediaJob } from './types';
import {
  assertMediaPromptAllowed,
  mediaPromptFilterConfigFromEnv,
  type PromptFilterConfig,
} from './prompt-filter';

const JOBS_TABLE = 'media_generation_jobs';
const QUOTAS_TABLE = 'media_quotas';
const MEDIA_BUCKET = 'media';

/** Lifetime of a result signed URL, in seconds. */
export const RESULT_URL_EXPIRES_IN = 300;

export const DEFAULT_LIST_LIMIT = 20;
export const MAX_LIST_LIMIT = 50;

/**
 * Resolve the cost lane for a submission, mirroring the database's
 * lane derivation in 20260928000002: image jobs are always the image
 * lane (any lane param is ignored); video jobs read params.lane and
 * default to 'lightning' — the adapter's prod default — when absent.
 *
 * Throws a P3M12-coded error for an invalid lane so the route answers
 * 400 INVALID_REQUEST through the normal SQLSTATE mapping. Runs before
 * the quota check so a malformed lane never consumes a quota decision.
 */
export function resolveMediaLane(
  kind: MediaJobKind,
  params?: Record<string, unknown>
): MediaLane {
  if (kind === 'image') {
    return 'image';
  }
  const lane = params?.['lane'];
  if (lane === undefined || lane === null) {
    return 'lightning';
  }
  if (lane === 'lightning' || lane === 'quality') {
    return lane;
  }
  throw {
    code: 'P3M12',
    message: `params.lane must be 'lightning' or 'quality'`,
  };
}

const JOB_COLUMNS = `
  id, kind, status, prompt, params, prompt_id,
  attempts, idempotency_key, error_code, error_reason,
  cancel_reason, screening_outcome, screening_band, screening_score,
  result_path, gpu_seconds,
  progress_percent, progress_stage, result_metadata,
  submission_uncertain_at,
  created_at, updated_at, started_at, finished_at
`;

export interface MediaApiServiceOptions {
  /** Prompt-moderation configuration; defaults to the environment-derived one. */
  readonly promptFilterConfig?: PromptFilterConfig;
}

/**
 * Optional narrowing for job reads. `createdBy` restricts results to one
 * creator inside the organization — the Workspace Image Studio is
 * owner-private (a member sees only their own generations) even though
 * media jobs are organization-scoped everywhere else. `created_by` is
 * selected only when scoping is requested and is never projected into
 * the MediaJob DTO, so the Dashboard media API's wire shape is unchanged.
 */
export interface MediaJobReadScope {
  readonly kind?: MediaJobKind;
  readonly createdBy?: string;
}

export class MediaApiService {
  constructor(
    private supabase: TypedSupabaseClient,
    private admin: TypedSupabaseClient,
    private options?: MediaApiServiceOptions
  ) {}

  /**
   * Submit a media job through the atomic submit_media_job RPC: lane
   * resolution + quota gate + reserve + enqueue happen in ONE database
   * transaction under a per-org advisory lock, so the quota check can
   * never be separated from the reservation it guards. Throws the raw RPC
   * error (P3Mxx) for the route to map — P3M16 (quota, with the lane in
   * the detail), P3M09/P3M10/P3M12/P3M13/P3M14 from the enqueue step.
   *
   * The top-level negativePrompt is folded into params.negativePrompt
   * because that is where the media worker reads it (media-worker.ts);
   * an explicit params.negativePrompt wins over the top-level one.
   */
  async submitMediaJob(
    organizationId: string,
    userId: string,
    input: MediaJobSubmitRequest
  ): Promise<MediaJob> {
    // The lane is validated client-side first so a malformed lane answers
    // 400 without touching the database at all.
    resolveMediaLane(input.kind, input.params);

    // Moderation gate: the pre-submission prompt filter (prompt-filter.ts)
    // refuses before any database call, so a blocked prompt consumes no
    // quota decision and leaves no job row. Throws MediaPromptBlockedError
    // (wire code MEDIA_PROMPT_BLOCKED; the matched category stays in the
    // server-side message only). Only the positive prompt is checked —
    // the negative prompt describes what to exclude.
    assertMediaPromptAllowed(
      input.prompt,
      this.options?.promptFilterConfig ?? mediaPromptFilterConfigFromEnv()
    );

    // Enablement guard: no explicit limits row, no submission (see
    // assertExplicitMediaLimits). Runs before the RPC so an unconfigured
    // org never reaches the quota check that would read "missing row"
    // as "unlimited".
    await this.assertExplicitMediaLimits(organizationId);

    const params: Record<string, unknown> = { ...(input.params ?? {}) };
    if (input.negativePrompt !== undefined && params['negativePrompt'] === undefined) {
      params['negativePrompt'] = input.negativePrompt;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const submitted = await (this.admin as any).rpc('submit_media_job', {
      p_user_id: userId,
      p_organization_id: organizationId,
      p_kind: input.kind,
      p_prompt: input.prompt,
      p_params: params,
      p_idempotency_key: input.idempotencyKey ?? null,
    });
    if (submitted.error) {
      throw submitted.error;
    }

    const rows = submitted.data as Array<{ job_id: string }> | null;
    const jobId = rows?.[0]?.job_id;
    if (!jobId) {
      throw new Error('submit_media_job returned no job id');
    }

    const job = await this.getMediaJob(organizationId, jobId);
    if (!job) {
      throw new Error('submitted media job is not visible to the caller');
    }
    return job;
  }

  /**
   * Fail-closed enablement guard: an organization may only submit media
   * jobs once explicit limits exist for it in media_quotas.
   *
   * Why: in 20260928000002 a MISSING media_quotas row means "no caps at
   * all" — unlimited submissions — by deliberate schema design (limits
   * are a launch decision, never numeric defaults; see that migration's
   * header and ADR-019 Q4). Flag-only enablement is therefore unsafe:
   * turning media_generation on for an org before its limit rows are
   * inserted would enable unbounded GPU spend. Submission is the one
   * customer path that spends, so it refuses until the row exists. A
   * present row is honoured exactly as the schema defines it: NULL
   * limits are an explicit, recorded operator decision ("no cap" for
   * that dimension) and 0 disables a lane — the guard requires the
   * decision to exist, it does not second-guess its contents.
   *
   * Reads, cancellation and result retrieval are deliberately NOT gated
   * here: an org must always be able to see and cancel its existing
   * jobs, including after its limits row is removed.
   *
   * The refusal reuses P3M10 (FEATURE_UNAVAILABLE), the same answer the
   * feature-flag gate gives: from the caller's seat the feature is not
   * available until it is configured, and no new wire code is invented
   * for an operator-side precondition. The specific cause stays in the
   * thrown message for server logs. A read error refuses too (fail
   * closed), mirroring checkMediaFeatureGate.
   */
  /**
   * Whether explicit media limits exist for the organization (the same
   * read the submission guard performs). Surfaces that need to report
   * "configured but not yet submittable" — the Image Studio's
   * availability badge — use this instead of duplicating the query.
   * A read error answers false (fail closed), mirroring the guard.
   */
  async hasExplicitMediaLimits(organizationId: string): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (this.admin as any)
      .from(QUOTAS_TABLE)
      .select('organization_id')
      .eq('organization_id', organizationId)
      .maybeSingle();

    return !error && Boolean(data);
  }

  private async assertExplicitMediaLimits(organizationId: string): Promise<void> {
    if (!(await this.hasExplicitMediaLimits(organizationId))) {
      throw {
        code: 'P3M10',
        message: 'media limits are not configured for this organization',
      };
    }
  }

  /**
   * List media jobs for the active organization with optional status filter
   * and pagination. Reads go through the user-session client (RLS).
   */
  async listMediaJobs(
    organizationId: string,
    status: 'all' | MediaJobStatus = 'all',
    page: number = 1,
    limit: number = DEFAULT_LIST_LIMIT,
    scope?: MediaJobReadScope
  ): Promise<{ jobs: MediaJob[]; total: number }> {
    const offset = (page - 1) * limit;
    const clampedLimit = Math.min(Math.max(limit, 1), MAX_LIST_LIMIT);

    const columns = scope?.createdBy ? `${JOB_COLUMNS}, created_by` : JOB_COLUMNS;

    let query = this.supabase
      .from(JOBS_TABLE)
      .select(columns, { count: 'exact' })
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false });

    if (status !== 'all') {
      query = query.eq('status', status);
    }
    if (scope?.kind) {
      query = query.eq('kind', scope.kind);
    }
    if (scope?.createdBy) {
      query = query.eq('created_by', scope.createdBy);
    }

    // .range() is last: it resolves the builder (the mock's range returns
    // the result, mirroring the drafts service), so no filter may follow it.
    const { data, error, count } = await query.range(
      offset,
      offset + clampedLimit - 1
    );

    if (error) {
      throw error;
    }

    const jobs = ((data || []) as unknown as Array<Record<string, unknown>>).map(
      toMediaJob
    );
    return { jobs, total: count || 0 };
  }

  /**
   * Get a single media job, scoped to the active organization.
   * Returns null for unknown ids AND for other orgs' jobs — the route
   * answers 404 in both cases so existence does not leak across tenants.
   */
  async getMediaJob(
    organizationId: string,
    jobId: string,
    scope?: MediaJobReadScope
  ): Promise<MediaJob | null> {
    const columns = scope?.createdBy ? `${JOB_COLUMNS}, created_by` : JOB_COLUMNS;

    let query = this.supabase
      .from(JOBS_TABLE)
      .select(columns)
      .eq('id', jobId)
      .eq('organization_id', organizationId);

    if (scope?.createdBy) {
      query = query.eq('created_by', scope.createdBy);
    }

    const { data, error } = await query.single();

    if (error || !data) {
      return null;
    }

    return toMediaJob(data as unknown as Record<string, unknown>);
  }

  /**
   * Cancel a media job through the service-role client (the RPC re-checks
   * membership and state). Throws the raw RPC error for the route to map.
   */
  async cancelMediaJob(
    organizationId: string,
    userId: string,
    jobId: string,
    reason?: string,
    scope?: MediaJobReadScope
  ): Promise<MediaJob | null> {
    // The RPC raises P3M01 for an unknown job and P3M13 when the caller is
    // not a member of the job's org — both map to 404/403 without leaking
    // which one it was. But the org-scoped read below already refuses
    // cross-org jobs, so check existence in this org first and answer null
    // (→ 404) rather than letting the RPC's tenant check speak. A creator
    // scope narrows existence the same way: another member's job is
    // indistinguishable from an unknown one.
    const existing = await this.getMediaJob(organizationId, jobId, scope);
    if (!existing) {
      return null;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cancelled = await (this.admin as any).rpc('cancel_media_job', {
      p_user_id: userId,
      p_job_id: jobId,
      p_reason: reason ?? 'Cancelled by user',
    });
    if (cancelled.error) {
      throw cancelled.error;
    }

    return this.getMediaJob(organizationId, jobId, scope);
  }

  /**
   * Mint a short-lived signed URL for a completed job's result.
   * Uses the service-role client — there are no customer-facing storage
   * policies on the private `media` bucket by design, so the API mints
   * the URL after the org-scoped read above has authorized the caller.
   */
  async createResultSignedUrl(
    resultPath: string,
    options?: { downloadFileName?: string }
  ): Promise<string> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const storage = (this.admin as any).storage;
    const bucket = storage.from(MEDIA_BUCKET);
    // The two-argument call is the established shape; the download
    // variant is used only when a caller names the downloaded file.
    const { data, error } = options?.downloadFileName
      ? await bucket.createSignedUrl(resultPath, RESULT_URL_EXPIRES_IN, {
          download: options.downloadFileName,
        })
      : await bucket.createSignedUrl(resultPath, RESULT_URL_EXPIRES_IN);

    if (error || !data?.signedUrl) {
      throw error ?? new Error('could not mint a signed URL for the result');
    }

    return data.signedUrl as string;
  }
}

/** Re-exported so routes do not reach past the service for these. */
export type { MediaJobKind, MediaJobStatus, MediaLane };
