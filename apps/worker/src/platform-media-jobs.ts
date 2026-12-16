/**
 * @file platform-media-jobs.ts
 * @description Media jobs port for the platform media executor, over the
 * public media RPCs (migration 20260927000001) with the process admin
 * client.
 *
 * A worker-side port of the web media jobs port
 * (`apps/web/src/lib/platform/media-bridge.ts`): the executor never
 * enqueues — submission is the chat/API side's job — so this port is the
 * execution subset: read the job row, record the provider's external id,
 * complete, and archive-as-failed. `complete_media_job` and
 * `archive_media_failed_job` settle the queue message themselves (delete /
 * archive inside the RPC), so the worker never deletes a message it has
 * driven to a terminal state.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ScreeningDecision } from './media-screening.js';

export const VIDEO_CAPABILITY_KEY = 'video.generate';
export const AVATAR_CAPABILITY_KEY = 'video.generate_from_avatar';
/** Capability keys this executor drives (job params carry the key; the binding is resolved per key). */
export const PLATFORM_MEDIA_CAPABILITY_KEYS: readonly string[] = [VIDEO_CAPABILITY_KEY, AVATAR_CAPABILITY_KEY];
export const MEDIA_BUCKET = 'media';
/** The org feature flag that gates the capability (ADR-015 operative gate). */
export const MEDIA_GENERATION_FLAG = 'media_generation';

/**
 * One billable submission attempt, as recorded by begin_media_submission
 * BEFORE the provider call (migration 20261129000017). The rendered args
 * are preserved verbatim: if the external id never lands, this record —
 * plus the job's prompt/params — is the whole audit trail of what may
 * have been billed. `history` carries prior attempts (an authorized
 * resubmit preserves the attempt it replaced).
 */
export interface MediaSubmissionAttempt {
  attemptedAt?: string;
  attemptNo?: number;
  endpointId: string;
  toolName: string;
  capability: string;
  args: Record<string, unknown>;
  /** True only when resolve_media_submission_uncertain wrote an explicit authorization onto this attempt. */
  authorizedResubmit?: boolean;
  authorization?: { by: string; at: string; note: string };
  /**
   * The authorization this attempt consumed, stamped by
   * begin_media_submission when it accepted a begin under a
   * resubmit authorization (migration 20261129000018): the audit
   * chain survives on the attempt that spent it.
   */
  consumedAuthorization?: { by: string; at: string; note: string };
  /**
   * The correlation identifier embedded in the provider submission
   * (paul 2026-12-10 §2 hardening): `tugpt:<jobId>:<attemptNo>:<nonce>`
   * where the nonce is a CSPRNG suffix generated per attempt, so the
   * token is unguessable from the job's public identifiers; carried
   * to the provider in the binding's correlation argument (HeyGen:
   * the title suffix). Reconciliation may adopt a provider video
   * ONLY when its history entry carries this exact token as its
   * anchored suffix — title text alone never adopts. Absent when
   * the binding embeds no correlation (or for attempts recorded
   * before the hardening).
   */
  correlationId?: string;
  /**
   * F4 enforcement state (ChatGPT review ruling): the attempt is
   * written with the reservation ALREADY transitioned to
   * reconciliation-pending — `submissionState` is the state name and
   * `reconciliationPending` its boolean form (both spellings are read
   * back by the mapper). The stamp is part of the SAME durable write
   * that records the submission intent (begin_media_submission): from
   * that write on, the reservation can never be auto-released or
   * treated as fresh work — it can only be recorded, reconciled, or
   * explicitly resolved. A submission port must refuse to call the
   * provider for an attempt that does not carry this stamp (see
   * media-submission-lifecycle.ts, armSubmission).
   */
  submissionState?: 'reconciliation_pending';
  reconciliationPending?: boolean;
  /**
   * The idempotency identity of this submission: the correlation
   * identifier when the binding embeds one, otherwise
   * `media-job:<jobId>:<attemptNo>` — one job row (one reservation)
   * carries exactly one live submission identity per attempt.
   */
  idempotencyIdentity?: string;
  history?: MediaSubmissionAttempt[];
}

export type MediaReconciliationOutcome = 'found' | 'not_found' | 'ambiguous' | 'error';

/** One provider-history discovery attempt against an uncertain submission. */
export interface MediaReconciliationAttempt {
  at?: string;
  tool: string;
  outcome: MediaReconciliationOutcome;
  /** Entries carrying the submission's correlation identifier (the only adoptable kind). */
  candidateCount: number;
  /** History pages read during this pass (bounded by the binding's reconcileMaxPages). */
  pagesScanned?: number;
  /** What established the match on a 'found' outcome — always the correlation identifier. */
  matchBasis?: 'correlation';
  discoveredPromptId?: string;
  detail?: string;
}

/** The job's reconciliation record (append-only attempts + last outcome). */
export interface MediaReconciliationRecord {
  attempts: MediaReconciliationAttempt[];
  lastOutcome?: MediaReconciliationOutcome;
  lastAttemptAt?: string;
  discoveredPromptId?: string;
}

export type MediaUncertaintyResolution =
  | { resolution: 'reconciled'; actor: string; note?: string; discoveredPromptId: string }
  | { resolution: 'resubmit_authorized'; actor: string; note: string }
  | { resolution: 'abandoned'; actor: string; note?: string };

export interface MediaJobRow {
  id: string;
  organizationId: string;
  createdBy: string;
  status: string;
  prompt: string;
  params: Record<string, unknown>;
  promptId: string | null;
  pgmqMsgId: number | null;
  /** Provider-reported progress (migration 20261129000015); null = never reported. */
  progressPercent: number | null;
  progressStage: string | null;
  /** The current submission attempt (migration 20261129000017); null until the first begin. */
  submissionAttempt: MediaSubmissionAttempt | null;
  /** Reconciliation record for an uncertain submission; null until the first discovery attempt. */
  reconciliation: MediaReconciliationRecord | null;
}

export interface PlatformMediaJobsPort {
  getJob(jobId: string): Promise<MediaJobRow | null>;
  /** Record the submission intent BEFORE the billable provider call (migration 20261129000017). */
  beginSubmission(jobId: string, attempt: MediaSubmissionAttempt): Promise<void>;
  recordSubmission(jobId: string, externalId: string): Promise<void>;
  /**
   * Move a job whose submission may have been accepted but never recorded
   * into the submission_uncertain state (the RPC archives the queue
   * message in the same transaction — no redelivery can resubmit).
   */
  markSubmissionUncertain(jobId: string, detail?: string): Promise<void>;
  /** Append one reconciliation attempt to an uncertain job's record. */
  recordReconciliation(jobId: string, attempt: MediaReconciliationAttempt): Promise<void>;
  /** The only way out of the uncertain state: an explicit, audited resolution. */
  resolveSubmissionUncertain(jobId: string, resolution: MediaUncertaintyResolution): Promise<void>;
  /** Platform jobs waiting in the uncertain state (reconciliation sweep input). */
  listUncertainJobs(limit: number): Promise<MediaJobRow[]>;
  /**
   * Platform jobs a resolution returned to 'processing' (an
   * uncertainty_resolution record exists) — the resume-scan input.
   * Resolution archives no queue message and sends none, so these
   * jobs hold no live message: the table is their only driver, the
   * same discipline the reconciliation sweep runs on.
   */
  listResolvedJobs(limit: number): Promise<MediaJobRow[]>;
  /** Persist provider-reported progress / stage (best-effort surface state; the RPC is monotonic). */
  recordProgress(jobId: string, progressPercent: number | null, progressStage: string | null): Promise<void>;
  /** Record the ffprobe-measured artifact metadata (ingest verification record, pre-completion). */
  recordResultMetadata(jobId: string, metadata: Record<string, unknown>): Promise<void>;
  /**
   * Record an automated screening outcome through record_media_screening
   * (migration 20261129000019) — the common screening gate's persistence
   * seam for this lane (media-screening-gate.ts). The RPC performs the
   * state transition atomically with the recording: HELD/UNAVAILABLE
   * park the job 'held' and delete its queue message, QUARANTINED
   * dead-letters through the archive path.
   */
  recordScreening(jobId: string, msgId: number | null, decision: ScreeningDecision, artifactPath: string | null): Promise<void>;
  complete(jobId: string, resultPath: string): Promise<void>;
  archiveFailed(msgId: number, jobId: string, errorCode: string, detail?: string): Promise<void>;
  /** True when at least one platform job is claimable (queued, processing with a recorded submission to resume, or uncertain). */
  hasClaimablePlatformJob(): Promise<boolean>;
}

export class MediaJobsError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'MediaJobsError';
  }
}

function rpcFail(error: { code?: string; message?: string }): never {
  throw new MediaJobsError(error.code ?? 'MEDIA_RPC_FAILED', error.message ?? 'media RPC failed');
}

/**
 * Platform jobs are the ones the platform submit path enqueues: their
 * params carry TuGPT's capability key and the platform source marker —
 * never provider identity. Everything else on the shared `media_jobs`
 * queue belongs to another lane's consumer.
 */
export function isPlatformMediaJob(job: Pick<MediaJobRow, 'params'>): boolean {
  return job.params.source === 'platform'
    && typeof job.params.capability === 'string'
    && PLATFORM_MEDIA_CAPABILITY_KEYS.includes(job.params.capability);
}

/** The capability a job belongs to (params carry the key; legacy rows default to video.generate). */
export function capabilityKeyOf(job: Pick<MediaJobRow, 'params'>): string {
  return typeof job.params.capability === 'string' && PLATFORM_MEDIA_CAPABILITY_KEYS.includes(job.params.capability)
    ? job.params.capability
    : VIDEO_CAPABILITY_KEY;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    if (typeof record[key] === 'string') return record[key] as string;
  }
  return undefined;
}

function numberField(record: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    if (typeof record[key] === 'number' && Number.isFinite(record[key] as number)) return record[key] as number;
  }
  return undefined;
}

/**
 * THE mapping seam for the submission-attempt JSONB (migrations
 * 20261129000017/18). The persisted shape is MIXED by construction:
 * the executor writes endpointId / toolName / capability / args /
 * correlationId / authorization (camelCase) through the begin RPC,
 * and SQL merges in its own snake_case keys — attempted_at,
 * attempt_no, authorized_resubmit, consumed_authorization — plus the
 * history of prior attempts in the same shape. Every TS reader goes
 * through this one mapper; a raw cast reads the SQL-written fields
 * back as undefined (the defect the independent review's probes
 * demonstrated: authorized resubmits never spent, the reconcile
 * window unanchored). The web copies carry the identical mapper
 * (media-bridge.ts) — the two must not diverge.
 */
export function submissionAttemptFromPersisted(raw: unknown): MediaSubmissionAttempt | null {
  const record = asRecord(raw);
  if (!record) return null;
  const authorization = asRecord(record.authorization);
  const consumedAuthorization = asRecord(record.consumed_authorization ?? record.consumedAuthorization);
  const history = Array.isArray(record.history)
    ? record.history
      .map((entry) => submissionAttemptFromPersisted(entry))
      .filter((entry): entry is MediaSubmissionAttempt => entry !== null)
    : undefined;
  const attemptedAt = stringField(record, 'attempted_at', 'attemptedAt');
  const attemptNo = numberField(record, 'attempt_no', 'attemptNo');
  const authorizedResubmit = typeof record.authorized_resubmit === 'boolean'
    ? record.authorized_resubmit
    : typeof record.authorizedResubmit === 'boolean' ? record.authorizedResubmit : undefined;
  return {
    endpointId: typeof record.endpointId === 'string' ? record.endpointId : '',
    toolName: typeof record.toolName === 'string' ? record.toolName : '',
    capability: typeof record.capability === 'string' ? record.capability : '',
    args: asRecord(record.args) ?? {},
    ...(attemptedAt !== undefined ? { attemptedAt } : {}),
    ...(attemptNo !== undefined ? { attemptNo } : {}),
    ...(authorizedResubmit !== undefined ? { authorizedResubmit } : {}),
    ...(authorization
      ? {
        authorization: {
          by: typeof authorization.by === 'string' ? authorization.by : '',
          at: typeof authorization.at === 'string' ? authorization.at : '',
          note: typeof authorization.note === 'string' ? authorization.note : '',
        },
      }
      : {}),
    ...(consumedAuthorization
      ? {
        consumedAuthorization: {
          by: typeof consumedAuthorization.by === 'string' ? consumedAuthorization.by : '',
          at: typeof consumedAuthorization.at === 'string' ? consumedAuthorization.at : '',
          note: typeof consumedAuthorization.note === 'string' ? consumedAuthorization.note : '',
        },
      }
      : {}),
    ...(typeof record.correlationId === 'string' ? { correlationId: record.correlationId } : {}),
    ...(record.submission_state === 'reconciliation_pending' || record.submissionState === 'reconciliation_pending'
      ? { submissionState: 'reconciliation_pending' as const }
      : {}),
    ...(typeof record.reconciliation_pending === 'boolean'
      ? { reconciliationPending: record.reconciliation_pending }
      : typeof record.reconciliationPending === 'boolean'
        ? { reconciliationPending: record.reconciliationPending }
        : {}),
    ...(typeof record.idempotency_identity === 'string'
      ? { idempotencyIdentity: record.idempotency_identity }
      : typeof record.idempotencyIdentity === 'string'
        ? { idempotencyIdentity: record.idempotencyIdentity }
        : {}),
    ...(history !== undefined ? { history } : {}),
  };
}

/**
 * THE mapping seam for the reconciliation JSONB (migration
 * 20261129000017). SQL writes the whole record snake_case —
 * last_outcome, last_attempt_at, discovered_prompt_id, and each
 * appended attempt's candidate_count / pages_scanned / match_basis /
 * discovered_prompt_id (the record RPC's accepted key spellings) —
 * so every TS reader goes through this one mapper; a raw cast reads
 * lastAttemptAt back as undefined and silently defeats the sweep's
 * minimum-interval gate. Identical mapper in the web copies.
 */
export function reconciliationFromPersisted(raw: unknown): MediaReconciliationRecord | null {
  const record = asRecord(raw);
  if (!record) return null;
  const attemptsRaw = Array.isArray(record.attempts) ? record.attempts : [];
  const attempts: MediaReconciliationAttempt[] = attemptsRaw.flatMap((entry) => {
    const attempt = asRecord(entry);
    if (!attempt) return [];
    const at = stringField(attempt, 'at');
    const discoveredPromptId = stringField(attempt, 'discovered_prompt_id', 'discoveredPromptId');
    const pagesScanned = numberField(attempt, 'pages_scanned', 'pagesScanned');
    const matchBasis = stringField(attempt, 'match_basis', 'matchBasis');
    const detail = stringField(attempt, 'detail');
    return [{
      tool: typeof attempt.tool === 'string' ? attempt.tool : '',
      outcome: (typeof attempt.outcome === 'string' ? attempt.outcome : 'error') as MediaReconciliationOutcome,
      candidateCount: numberField(attempt, 'candidate_count', 'candidateCount') ?? 0,
      ...(at !== undefined ? { at } : {}),
      ...(pagesScanned !== undefined ? { pagesScanned } : {}),
      ...(matchBasis === 'correlation' ? { matchBasis } : {}),
      ...(discoveredPromptId !== undefined ? { discoveredPromptId } : {}),
      ...(detail !== undefined ? { detail } : {}),
    }];
  });
  const lastOutcome = stringField(record, 'last_outcome', 'lastOutcome');
  const lastAttemptAt = stringField(record, 'last_attempt_at', 'lastAttemptAt');
  const discoveredPromptId = stringField(record, 'discovered_prompt_id', 'discoveredPromptId');
  return {
    attempts,
    ...(lastOutcome !== undefined
      ? { lastOutcome: lastOutcome as MediaReconciliationOutcome }
      : {}),
    ...(lastAttemptAt !== undefined ? { lastAttemptAt } : {}),
    ...(discoveredPromptId !== undefined ? { discoveredPromptId } : {}),
  };
}

function rowOf(data: Record<string, unknown>): MediaJobRow {
  return {
    id: data.id as string, organizationId: data.organization_id as string,
    createdBy: data.created_by as string, status: data.status as string,
    prompt: data.prompt as string, params: (data.params ?? {}) as Record<string, unknown>,
    promptId: (data.prompt_id as string | null) ?? null,
    pgmqMsgId: (data.pgmq_msg_id as number | null) ?? null,
    progressPercent: (data.progress_percent as number | null) ?? null,
    progressStage: (data.progress_stage as string | null) ?? null,
    submissionAttempt: submissionAttemptFromPersisted(data.submission_attempt),
    reconciliation: reconciliationFromPersisted(data.reconciliation),
  };
}

const JOB_COLUMNS = 'id, organization_id, created_by, status, prompt, params, prompt_id, pgmq_msg_id, progress_percent, progress_stage, submission_attempt, reconciliation';

export function createPlatformMediaJobsPort(db: SupabaseClient): PlatformMediaJobsPort {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const client = db as any;
  return {
    async getJob(jobId) {
      const { data, error } = await client.from('media_generation_jobs')
        .select(JOB_COLUMNS)
        .eq('id', jobId).maybeSingle();
      if (error) return rpcFail(error);
      if (!data) return null;
      return rowOf(data as Record<string, unknown>);
    },
    async beginSubmission(jobId, attempt) {
      const { error } = await client.rpc('begin_media_submission', {
        p_job_id: jobId,
        p_attempt: {
          endpointId: attempt.endpointId, toolName: attempt.toolName,
          capability: attempt.capability, args: attempt.args,
          ...(attempt.correlationId ? { correlationId: attempt.correlationId } : {}),
          ...(attempt.submissionState ? { submissionState: attempt.submissionState } : {}),
          ...(attempt.reconciliationPending !== undefined
            ? { reconciliationPending: attempt.reconciliationPending }
            : {}),
          ...(attempt.idempotencyIdentity ? { idempotencyIdentity: attempt.idempotencyIdentity } : {}),
        },
      });
      if (error) return rpcFail(error);
    },
    async recordSubmission(jobId, externalId) {
      const { error } = await client.rpc('record_media_submission', { p_job_id: jobId, p_prompt_id: externalId });
      if (error) return rpcFail(error);
    },
    async markSubmissionUncertain(jobId, detail) {
      const { error } = await client.rpc('mark_media_submission_uncertain', {
        p_job_id: jobId, p_detail: detail ?? null,
      });
      if (error) return rpcFail(error);
    },
    async recordReconciliation(jobId, attempt) {
      const { error } = await client.rpc('record_media_reconciliation', {
        p_job_id: jobId,
        p_attempt: {
          tool: attempt.tool, outcome: attempt.outcome, candidate_count: attempt.candidateCount,
          ...(attempt.pagesScanned !== undefined ? { pages_scanned: attempt.pagesScanned } : {}),
          ...(attempt.matchBasis ? { match_basis: attempt.matchBasis } : {}),
          ...(attempt.discoveredPromptId ? { discovered_prompt_id: attempt.discoveredPromptId } : {}),
          ...(attempt.detail ? { detail: attempt.detail } : {}),
        },
      });
      if (error) return rpcFail(error);
    },
    async resolveSubmissionUncertain(jobId, resolution) {
      const { error } = await client.rpc('resolve_media_submission_uncertain', {
        p_job_id: jobId,
        p_resolution: resolution.resolution,
        p_actor: resolution.actor,
        p_note: resolution.note ?? null,
        p_discovered_prompt_id: resolution.resolution === 'reconciled' ? resolution.discoveredPromptId : null,
      });
      if (error) return rpcFail(error);
    },
    async listUncertainJobs(limit) {
      const { data, error } = await client.from('media_generation_jobs')
        .select(JOB_COLUMNS)
        .eq('status', 'submission_uncertain')
        .order('submission_uncertain_at', { ascending: true })
        .limit(Math.max(1, Math.min(limit, 25)));
      if (error) return rpcFail(error);
      return ((data ?? []) as Record<string, unknown>[]).map(rowOf)
        .filter((r) => r.status === 'submission_uncertain' && isPlatformMediaJob(r));
    },
    async listResolvedJobs(limit) {
      const { data, error } = await client.from('media_generation_jobs')
        .select(JOB_COLUMNS)
        .eq('status', 'processing')
        .not('uncertainty_resolution', 'is', null)
        .order('updated_at', { ascending: true })
        .limit(Math.max(1, Math.min(limit, 25)));
      if (error) return rpcFail(error);
      return ((data ?? []) as Record<string, unknown>[]).map(rowOf)
        .filter((r) => r.status === 'processing' && isPlatformMediaJob(r));
    },
    async recordProgress(jobId, progressPercent, progressStage) {
      const { error } = await client.rpc('record_media_progress', {
        p_job_id: jobId, p_progress_percent: progressPercent, p_progress_stage: progressStage,
      });
      if (error) return rpcFail(error);
    },
    async recordResultMetadata(jobId, metadata) {
      const { error } = await client.rpc('record_media_result_metadata', { p_job_id: jobId, p_metadata: metadata });
      if (error) return rpcFail(error);
    },
    async recordScreening(jobId, msgId, decision, artifactPath) {
      const { error } = await client.rpc('record_media_screening', {
        p_job_id: jobId,
        p_msg_id: msgId,
        p_outcome: decision.outcome,
        p_band: decision.band,
        p_score: decision.score,
        p_model: decision.model,
        p_artifact_path: artifactPath,
      });
      if (error) return rpcFail(error);
    },
    async complete(jobId, resultPath) {
      const { error } = await client.rpc('complete_media_job', { p_job_id: jobId, p_result_path: resultPath, p_gpu_seconds: null });
      if (error) return rpcFail(error);
    },
    async archiveFailed(msgId, jobId, errorCode, detail) {
      const { error } = await client.rpc('archive_media_failed_job', {
        p_msg_id: msgId, p_media_job_id: jobId, p_error_code: errorCode, p_provider_error_detail: detail ?? null,
      });
      if (error) return rpcFail(error);
    },
    async hasClaimablePlatformJob() {
      const { data, error } = await client.from('media_generation_jobs')
        .select('id, status, params, prompt_id')
        .in('status', ['queued', 'processing', 'submission_uncertain'])
        .order('created_at', { ascending: true })
        .limit(25);
      if (error) return rpcFail(error);
      const rows = (data ?? []) as { status: string; params: Record<string, unknown> | null; prompt_id: string | null }[];
      return rows.some((r) => {
        const params = (r.params ?? {}) as Record<string, unknown>;
        if (params.source !== 'platform'
          || typeof params.capability !== 'string'
          || !PLATFORM_MEDIA_CAPABILITY_KEYS.includes(params.capability)) return false;
        // An uncertain job is always claimable work: its reconciliation
        // sweep runs off the table, not the queue. A processing job is
        // only claimable work for this executor when a submission was
        // already recorded (resume) — a processing job with no external
        // id is either mid-claim by the claim RPC or wedged; the queue
        // redelivery path reconciles it, not this pre-check.
        return r.status === 'queued' || r.status === 'submission_uncertain' || r.prompt_id != null;
      });
    },
  };
}
