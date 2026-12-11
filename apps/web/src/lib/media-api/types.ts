// Media API types — the HTTP contract for /api/v1/media/jobs.
//
// A MediaJob is the camelCase projection of public.media_generation_jobs.
// `params` stays opaque: the adapter owns the render-parameter schema and
// the API must not invent a second one to keep in sync.

export type MediaJobKind = 'image' | 'video';

/**
 * The cost lane a submission is billed against. Image jobs are always the
 * image lane; video jobs are the lightning or quality lane (see
 * 20260928000002 — the quality lane costs ~5x the GPU time of lightning,
 * so each lane has its own quota caps).
 */
export type MediaLane = 'image' | 'lightning' | 'quality';

export type MediaJobStatus =
  | 'queued'
  | 'processing'
  | 'completed'
  | 'skipped'
  | 'cancelled'
  | 'dead_lettered'
  /**
   * The provider may have accepted the submission but its external id
   * was never recorded (migration 20261129000017). NOT terminal: the
   * job is being confirmed with the provider, and TuGPT will not
   * automatically submit another generation request for it. The
   * original submission may already have consumed provider credits —
   * surfaces must NOT promise that no charge occurred. Present it as
   * its own state, never as a failure or a success.
   */
  | 'submission_uncertain'
  | 'held';

/**
 * Statuses after which the job will never change again on its own.
 * `held` is included because a held job changes only through a future
 * operator review action, never through the pipeline — polling it
 * would spin forever. (20261129000019: held = parked by automated
 * image screening, artifact not delivered.)
 */
export const TERMINAL_STATUSES: ReadonlySet<MediaJobStatus> = new Set([
  'completed',
  'skipped',
  'cancelled',
  'dead_lettered',
  'held',
]);

/** Statuses the list page offers as filters. `skipped` is visible under `all`. */
export type MediaStatusFilter =
  | 'all'
  | 'queued'
  | 'processing'
  | 'completed'
  | 'cancelled'
  | 'dead_lettered'
  | 'submission_uncertain'
  | 'held';

/** The policy band an automated image screening outcome fell into. */
export type MediaScreeningBand = 'pass' | 'review' | 'quarantine';

export interface MediaJob {
  id: string;
  kind: MediaJobKind;
  status: MediaJobStatus;
  prompt: string;
  /** Opaque render parameters, owned by the ComfyUI adapter. */
  params: Record<string, unknown>;
  promptId: string | null;
  attempts: number;
  idempotencyKey: string | null;
  errorCode: string | null;
  errorReason: string | null;
  cancelReason: string | null;
  /**
   * Automated image screening outcome code (MEDIA_SCREENING_*), or null
   * when the job was never screened (screening is opt-in per
   * organization and off by default). Screening is a single-signal
   * automated check, not a complete content review — see the detail
   * page's screening note.
   */
  screeningOutcome: string | null;
  /** The band the screening score fell into; null when never screened or screening was unavailable. */
  screeningBand: MediaScreeningBand | null;
  /** The screening score (for video: max over sampled frames); null as above. */
  screeningScore: number | null;
  /** Storage object key inside the private `media` bucket, e.g. <org_id>/<job_id>.png. */
  resultPath: string | null;
  /**
   * Provider-reported generation progress, 0-100 (migration
   * 20261129000015). Null means the provider never reported a figure —
   * surfaces must show the stage instead of inventing a percentage.
   */
  progressPercent: number | null;
  /** Coarse generation stage ('generating' | 'delivering'); null until execution starts. */
  progressStage: string | null;
  /** ffprobe-measured artifact metadata recorded at ingest; null until verified. */
  resultMetadata: MediaResultMetadata | null;
  /** When the job entered the submission_uncertain state; null unless it is or was uncertain. */
  submissionUncertainAt: string | null;
  gpuSeconds: number | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** The ingest-verification record (ffprobe measurements, never provider claims). */
export interface MediaResultMetadata {
  format?: string;
  durationSeconds?: number;
  width?: number;
  height?: number;
  videoCodec?: string;
  audioCodec?: string | null;
  hasAudio?: boolean;
}

export interface MediaJobListResponse {
  jobs: MediaJob[];
  total: number;
  page: number;
  limit: number;
}

export interface MediaJobDetailResponse {
  job: MediaJob;
}

export interface MediaJobSubmitRequest {
  kind: MediaJobKind;
  prompt: string;
  negativePrompt?: string;
  params?: Record<string, unknown>;
  idempotencyKey?: string;
}

export interface MediaJobCancelRequest {
  reason?: string;
}

export interface MediaJobResultResponse {
  url: string;
  /** Signed-URL lifetime in seconds. */
  expiresIn: number;
}

export interface ApiError {
  error: {
    code: string;
    message: string;
  };
}

/** Map a media_generation_jobs row (snake_case) to the MediaJob DTO. */
export function toMediaJob(row: Record<string, unknown>): MediaJob {
  return {
    id: row['id'] as string,
    kind: row['kind'] as MediaJobKind,
    status: row['status'] as MediaJobStatus,
    prompt: row['prompt'] as string,
    params: (row['params'] as Record<string, unknown>) ?? {},
    promptId: (row['prompt_id'] as string | null) ?? null,
    attempts: (row['attempts'] as number) ?? 0,
    idempotencyKey: (row['idempotency_key'] as string | null) ?? null,
    errorCode: (row['error_code'] as string | null) ?? null,
    errorReason: (row['error_reason'] as string | null) ?? null,
    cancelReason: (row['cancel_reason'] as string | null) ?? null,
    screeningOutcome: (row['screening_outcome'] as string | null) ?? null,
    screeningBand: (row['screening_band'] as MediaScreeningBand | null) ?? null,
    screeningScore: (row['screening_score'] as number | null) ?? null,
    resultPath: (row['result_path'] as string | null) ?? null,
    progressPercent: (row['progress_percent'] as number | null) ?? null,
    progressStage: (row['progress_stage'] as string | null) ?? null,
    resultMetadata: (row['result_metadata'] as MediaResultMetadata | null) ?? null,
    submissionUncertainAt: (row['submission_uncertain_at'] as string | null) ?? null,
    gpuSeconds: (row['gpu_seconds'] as number | null) ?? null,
    createdAt: row['created_at'] as string,
    updatedAt: row['updated_at'] as string,
    startedAt: (row['started_at'] as string | null) ?? null,
    finishedAt: (row['finished_at'] as string | null) ?? null,
  };
}
