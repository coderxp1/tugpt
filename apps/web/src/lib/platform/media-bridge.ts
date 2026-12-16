/**
 * Platform media bridge (Plan B7, ADR-022 D8).
 *
 * Turns an entitled org's video.generate request into a media_generation_jobs
 * row and executes it against the platform connection: submit through the
 * B5 platform caller, PERSIST the external id (record_media_submission)
 * before any polling, poll the binding's status tool, download the finished
 * MP4 through the egress fetch, store it at the exact tenant key the media
 * RPCs require (<org>/<job>.mp4 in the media bucket), and complete the job.
 *
 * Hard rules: a provider failure fails the job with a typed error — there
 * is NO fallback renderer (paul's standing rule). The audit hook, when
 * wired, runs BEFORE the billable submit; if it throws, the provider is
 * never called (fail-closed for billable operations). Job params carry
 * only the TuGPT capability key — never provider identity. Per-job credit
 * attribution lands with B8's verified metering; the bridge forwards raw
 * provider payloads to the caller's audit hook for that purpose.
 *
 * The HeyGen-specific tool names and payload paths are NOT hardcoded: they
 * live in the operator's capability binding config, set after discovery
 * against the approved snapshot. The version-controlled registration
 * preset for HeyGen lives with the worker executor
 * (apps/worker/src/platform-media-heygen-preset.ts) and is applied by an
 * operator through the platform control-center routes.
 */
import type { TypedSupabaseClient } from '@tugpt/database';
import type { ToolOutput } from '@tugpt/connect-runtime';
import type { PlatformRepository } from './platform-repo';
import { PlatformResolveError } from './platform-resolver';
import {
  armSubmission, submitOnce, SubmissionLifecycleError,
} from './media-submission-lifecycle';
import {
  assertMediaPromptAllowed,
  mediaPromptFilterConfigFromEnv,
  MediaPromptBlockedError,
  MEDIA_PROMPT_BLOCKED_CODE,
} from '@/lib/media-api/prompt-filter';

export const VIDEO_CAPABILITY_KEY = 'video.generate';
export const AVATAR_CAPABILITY_KEY = 'video.generate_from_avatar';
export const PLATFORM_MEDIA_CAPABILITY_KEYS: readonly string[] = [VIDEO_CAPABILITY_KEY, AVATAR_CAPABILITY_KEY];
export const MEDIA_BUCKET = 'media';

/** The capability a job belongs to (params carry the key; legacy rows default to video.generate). */
export function capabilityKeyOf(job: Pick<MediaJobRow, 'params'>): string {
  return typeof job.params.capability === 'string' && PLATFORM_MEDIA_CAPABILITY_KEYS.includes(job.params.capability)
    ? job.params.capability
    : VIDEO_CAPABILITY_KEY;
}

export interface VideoBindingConfig {
  statusTool?: string;
  submitArgs?: Record<string, string>;
  statusArgs?: Record<string, string>;
  idPath?: string;
  statusPath?: string;
  resultUrlPath?: string;
  doneValues?: string[];
  failedValues?: string[];
  maxPolls?: number;
  pollIntervalMs?: number;
  /** Optional second phase when the status read carries no result URL:
   * call resultTool once (vars plus {{statusVideoId}} from resultIdPath
   * on the status payload) and read the URL from its payload. Mirrors
   * the worker executor — see platform-media-executor.ts. */
  resultTool?: string;
  resultArgs?: Record<string, string>;
  resultIdPath?: string;
  /** Optional payload path carrying the provider's measured credit
   * consumption; forwarded to the completion audit as providerCredits. */
  creditsPath?: string;
  /** Optional status-payload path carrying provider-reported progress
   * (0-100); persisted via record_media_progress. Absent: stage only —
   * a percentage is never derived. Mirrors the worker executor. */
  progressPath?: string;
  /** Optional provider-side cancel tool, called once (best-effort) when
   * the job is cancelled locally while polling. Providers with no
   * recorded cancel tool leave it unset (local cancellation only). */
  cancelTool?: string;
  cancelArgs?: Record<string, string>;
  /** Optional correlation argument (paul 2026-12-10 §2 hardening):
   * a SUBMIT argument carrying the submission's correlation
   * identifier (HeyGen: the title suffix). Rendered before the intent
   * is recorded. Mirrors the worker executor. */
  correlationArg?: string;
  /** Template for the correlation argument's value (default '{{prompt}} [{{correlationId}}]'). */
  correlationTemplate?: string;
  /** Optional provider-history discovery for UNCERTAIN submissions
   * (migration 20261129000017): a read tool (HeyGen: list_videos)
   * whose items are matched against the preserved attempt. Adoption
   * REQUIRES the correlation identifier inside the created-at
   * window; title text is a secondary signal only and NEVER adopts.
   * Exactly one correlated match adopts the discovered id; zero or
   * several leave the job uncertain. Mirrors the worker executor —
   * see platform-media-executor.ts. */
  reconcileTool?: string;
  reconcileArgs?: Record<string, string>;
  reconcileListPath?: string;
  reconcileIdPath?: string;
  reconcileCreatedPath?: string;
  /** Item path to the field carrying the correlation identifier back (default: reconcileTitlePath). */
  reconcileCorrelationPath?: string;
  /** Optional item path to a title; a secondary signal only — counted and reported, never sufficient to adopt. */
  reconcileTitlePath?: string;
  /** Optional pagination for the discovery read: per-page args with {{page}} / {{pageToken}} vars. */
  reconcilePageArgs?: Record<string, string>;
  /** Payload path to the next-page token; a non-empty string continues the scan. */
  reconcileNextPagePath?: string;
  /** Hard bound on pages per pass (default 5, clamped to 1–10); passes record pages scanned. */
  reconcileMaxPages?: number;
}

/** One billable submission attempt (migration 20261129000017), recorded BEFORE the provider call. Mirrors the worker port. */
export interface MediaSubmissionAttempt {
  attemptedAt?: string;
  attemptNo?: number;
  endpointId: string;
  toolName: string;
  capability: string;
  args: Record<string, unknown>;
  authorizedResubmit?: boolean;
  authorization?: { by: string; at: string; note: string };
  /** The authorization this attempt consumed, stamped by begin_media_submission (migration 20261129000018). */
  consumedAuthorization?: { by: string; at: string; note: string };
  /** The correlation identifier embedded in the submission (`tugpt:<jobId>:<attemptNo>:<nonce>`, CSPRNG nonce — unguessable); adoption requires it as the anchored suffix. */
  correlationId?: string;
  /**
   * F4 enforcement state (identical to the worker port): the attempt
   * is written with the reservation ALREADY transitioned to
   * reconciliation-pending, in the same durable write that records
   * the intent. A submission port must refuse to call the provider
   * for an attempt that does not carry this stamp (see
   * media-submission-lifecycle.ts, armSubmission).
   */
  submissionState?: 'reconciliation_pending';
  reconciliationPending?: boolean;
  /** The idempotency identity of this submission (the correlation identifier when embedded, else `media-job:<jobId>:<attemptNo>`). */
  idempotencyIdentity?: string;
  history?: MediaSubmissionAttempt[];
}

export type MediaReconciliationOutcome = 'found' | 'not_found' | 'ambiguous' | 'error';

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

export interface MediaJobsPort {
  enqueue(input: { userId: string; organizationId: string; prompt: string; params: Record<string, unknown>; idempotencyKey?: string }):
    Promise<{ jobId: string; alreadyExists: boolean; pgmqMsgId: number | null }>;
  getJob(jobId: string): Promise<MediaJobRow | null>;
  /** Record the submission intent BEFORE the billable provider call (migration 20261129000017). */
  beginSubmission(jobId: string, attempt: MediaSubmissionAttempt): Promise<void>;
  recordSubmission(jobId: string, externalId: string): Promise<void>;
  /** Move a job whose submission may have been accepted but never recorded into submission_uncertain. */
  markSubmissionUncertain(jobId: string, detail?: string): Promise<void>;
  /** Append one reconciliation attempt to an uncertain job's record. */
  recordReconciliation(jobId: string, attempt: MediaReconciliationAttempt): Promise<void>;
  /** The only way out of the uncertain state: an explicit, audited resolution. */
  resolveSubmissionUncertain(jobId: string, resolution: MediaUncertaintyResolution): Promise<void>;
  /** Platform jobs waiting in the uncertain state. */
  listUncertainJobs(limit: number): Promise<MediaJobRow[]>;
  /**
   * Platform jobs a resolution returned to 'processing' (an
   * uncertainty_resolution record exists) — the resume-scan input.
   * Resolution sends no queue message, so these jobs hold no live
   * message: the table is their only driver. Mirrors the worker port.
   */
  listResolvedJobs(limit: number): Promise<MediaJobRow[]>;
  /** Persist provider-reported progress / stage (the RPC is monotonic). */
  recordProgress(jobId: string, progressPercent: number | null, progressStage: string | null): Promise<void>;
  /** Record the ffprobe-measured artifact metadata (ingest verification record, pre-completion). */
  recordResultMetadata(jobId: string, metadata: Record<string, unknown>): Promise<void>;
  complete(jobId: string, resultPath: string): Promise<void>;
  archiveFailed(msgId: number, jobId: string, errorCode: string, detail?: string): Promise<void>;
}

export class MediaBridgeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'MediaBridgeError';
  }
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
 * demonstrated). Identical mapper in the worker port
 * (platform-media-jobs.ts) — the two must not diverge.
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
 * 20261129000017): SQL writes the whole record snake_case
 * (last_outcome, last_attempt_at, discovered_prompt_id, and each
 * attempt's candidate_count / pages_scanned / match_basis /
 * discovered_prompt_id), so every TS reader goes through this one
 * mapper — a raw cast reads lastAttemptAt back as undefined and
 * silently defeats the sweep's minimum-interval gate. Identical
 * mapper in the worker port.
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

function rpcFail(error: { message?: string }): never {
  throw new MediaBridgeError('MEDIA_RPC_FAILED', error.message ?? 'media RPC failed');
}

/** One persisted job row → the domain shape (JSONB fields through the mapping seams above). */
function jobRowFromPersisted(data: Record<string, unknown>): MediaJobRow {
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

export function createMediaJobsPort(admin: TypedSupabaseClient): MediaJobsPort {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = admin as any;
  return {
    async enqueue(input) {
      // Same pre-submission prompt filter as the customer media API
      // (media-api/prompt-filter.ts): the platform lane is not a
      // moderation bypass. Surfaced as a MediaBridgeError carrying the
      // filter's wire code, per this module's single-error-type rule.
      try {
        assertMediaPromptAllowed(input.prompt, mediaPromptFilterConfigFromEnv());
      } catch (err) {
        if (err instanceof MediaPromptBlockedError) {
          throw new MediaBridgeError(MEDIA_PROMPT_BLOCKED_CODE, err.message);
        }
        throw err;
      }
      const { data, error } = await db.rpc('enqueue_media_job', {
        p_user_id: input.userId, p_organization_id: input.organizationId, p_kind: 'video',
        p_prompt: input.prompt, p_params: input.params, p_idempotency_key: input.idempotencyKey ?? null,
      });
      if (error) return rpcFail(error);
      const row = (Array.isArray(data) ? data[0] : data) as { job_id: string; already_exists: boolean; pgmq_msg_id: number | null };
      return { jobId: row.job_id, alreadyExists: row.already_exists === true, pgmqMsgId: row.pgmq_msg_id ?? null };
    },
    async getJob(jobId) {
      const { data, error } = await db.from('media_generation_jobs')
        .select(JOB_COLUMNS)
        .eq('id', jobId).maybeSingle();
      if (error) return rpcFail(error);
      if (!data) return null;
      return jobRowFromPersisted(data as Record<string, unknown>);
    },
    async beginSubmission(jobId, attempt) {
      const { error } = await db.rpc('begin_media_submission', {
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
      const { error } = await db.rpc('record_media_submission', { p_job_id: jobId, p_prompt_id: externalId });
      if (error) return rpcFail(error);
    },
    async markSubmissionUncertain(jobId, detail) {
      const { error } = await db.rpc('mark_media_submission_uncertain', {
        p_job_id: jobId, p_detail: detail ?? null,
      });
      if (error) return rpcFail(error);
    },
    async recordReconciliation(jobId, attempt) {
      const { error } = await db.rpc('record_media_reconciliation', {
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
      const { error } = await db.rpc('resolve_media_submission_uncertain', {
        p_job_id: jobId,
        p_resolution: resolution.resolution,
        p_actor: resolution.actor,
        p_note: resolution.note ?? null,
        p_discovered_prompt_id: resolution.resolution === 'reconciled' ? resolution.discoveredPromptId : null,
      });
      if (error) return rpcFail(error);
    },
    async listUncertainJobs(limit) {
      const { data, error } = await db.from('media_generation_jobs')
        .select(JOB_COLUMNS)
        .eq('status', 'submission_uncertain')
        .order('submission_uncertain_at', { ascending: true })
        .limit(Math.max(1, Math.min(limit, 25)));
      if (error) return rpcFail(error);
      return ((data ?? []) as Record<string, unknown>[]).map(jobRowFromPersisted)
        .filter((r) => r.params.source === 'platform'
          && typeof r.params.capability === 'string'
          && PLATFORM_MEDIA_CAPABILITY_KEYS.includes(r.params.capability));
    },
    async listResolvedJobs(limit) {
      const { data, error } = await db.from('media_generation_jobs')
        .select(JOB_COLUMNS)
        .eq('status', 'processing')
        .not('uncertainty_resolution', 'is', null)
        .order('updated_at', { ascending: true })
        .limit(Math.max(1, Math.min(limit, 25)));
      if (error) return rpcFail(error);
      return ((data ?? []) as Record<string, unknown>[]).map(jobRowFromPersisted)
        .filter((r) => r.params.source === 'platform'
          && typeof r.params.capability === 'string'
          && PLATFORM_MEDIA_CAPABILITY_KEYS.includes(r.params.capability));
    },
    async recordProgress(jobId, progressPercent, progressStage) {
      const { error } = await db.rpc('record_media_progress', {
        p_job_id: jobId, p_progress_percent: progressPercent, p_progress_stage: progressStage,
      });
      if (error) return rpcFail(error);
    },
    async recordResultMetadata(jobId, metadata) {
      const { error } = await db.rpc('record_media_result_metadata', { p_job_id: jobId, p_metadata: metadata });
      if (error) return rpcFail(error);
    },
    async complete(jobId, resultPath) {
      const { error } = await db.rpc('complete_media_job', { p_job_id: jobId, p_result_path: resultPath, p_gpu_seconds: null });
      if (error) return rpcFail(error);
    },
    async archiveFailed(msgId, jobId, errorCode, detail) {
      const { error } = await db.rpc('archive_media_failed_job', {
        p_msg_id: msgId, p_media_job_id: jobId, p_error_code: errorCode, p_provider_error_detail: detail ?? null,
      });
      if (error) return rpcFail(error);
    },
  };
}

export interface PlatformCallerPort {
  callTool(endpointId: string, toolName: string, args: Record<string, unknown>): Promise<ToolOutput>;
}

export interface MediaBridgeDeps {
  repo: PlatformRepository;
  caller: PlatformCallerPort;
  jobs: MediaJobsPort;
  /** Downloads the finished media (through the egress proxy in production). */
  fetchBinary(url: string): Promise<{ bytes: Uint8Array; contentType: string }>;
  /**
   * Ingest verification seam (the worker host wires the real ffprobe
   * probe): verifies the downloaded artifact and returns its measured
   * metadata for record_media_result_metadata. Throws MediaBridgeError
   * with code MEDIA_VERIFICATION_FAILED on a failed verification.
   */
  verifyIngest?(bytes: Uint8Array, opts: { expectAudio: boolean }): Promise<Record<string, unknown>>;
  /** Stores the media at the tenant key in the media bucket. */
  store(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  /** Clock seam for metering (defaults to Date.now). */
  now?(): number;
  /**
   * Randomness seam for the correlation token's nonce component
   * (defaults to a CSPRNG suffix). Injected in tests so the token a
   * submission carries is deterministic. Mirrors the worker executor.
   */
  correlationNonce?(): string;
  /** Dual-attribution audit hook (org/user + platform connection). Fail-closed before billable calls. */
  audit?(event: Record<string, unknown>): Promise<void>;
}

function renderTemplate(template: Record<string, string> | undefined, vars: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(template ?? {})) {
    out[k] = v.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => vars[name] ?? '');
  }
  return out;
}

function parseToolJson(out: ToolOutput): Record<string, unknown> {
  if (!out.ok) throw new MediaBridgeError('PLATFORM_CALL_FAILED', `platform tool call failed (${out.code})`);
  const data = (out as { data?: unknown }).data as { content?: unknown } | undefined;
  const text = typeof data?.content === 'string' ? data.content : '';
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed === 'object' && parsed !== null) return parsed as Record<string, unknown>;
  } catch { /* fall through */ }
  throw new MediaBridgeError('PLATFORM_RESULT_MALFORMED', 'the platform tool did not return a JSON object');
}

function getPath(obj: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => (typeof acc === 'object' && acc !== null ? (acc as Record<string, unknown>)[key] : undefined), obj);
}

function configOf(raw: Record<string, unknown>): VideoBindingConfig {
  return raw as VideoBindingConfig;
}

function paramString(params: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const v = params[key];
    if (typeof v === 'string' && v !== '') return v;
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

function paramBool(params: Record<string, unknown>, key: string): boolean | undefined {
  const v = params[key];
  return typeof v === 'boolean' ? v : undefined;
}

function numericAt(obj: Record<string, unknown>, path: string | undefined): number | undefined {
  if (!path) return undefined;
  const v = getPath(obj, path);
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

/** Provider orientation word for an aspect ratio (HeyGen's recorded vocabulary). */
/**
 * The correlation identifier for one submission attempt
 * (`tugpt:<jobId>:<attemptNo>:<nonce>`, paul 2026-12-10 §2
 * hardening): the nonce is a per-attempt CSPRNG suffix, so the
 * token is UNGUESSABLE from the job's public identifiers. Attempt
 * numbers are assigned by begin_media_submission, so the executor
 * predicts the next one exactly as the RPC computes it. Without a
 * nonce the legacy two-part form is produced — used only by the
 * derivation fallback for pre-nonce attempts (none exist in
 * production). Mirrors the worker executor.
 */
export function correlationIdFor(jobId: string, attemptNo: number, nonce?: string): string {
  return nonce ? `tugpt:${jobId}:${attemptNo}:${nonce}` : `tugpt:${jobId}:${attemptNo}`;
}

/** 8 CSPRNG bytes as 16 lowercase hex characters — the token's nonce component. Mirrors the worker executor. */
export function newCorrelationNonce(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function nextAttemptNo(job: MediaJobRow): number {
  const prev = job.submissionAttempt;
  if (!prev) return 1;
  return (prev.attemptNo ?? 1) + 1; // mirrors begin_media_submission's numbering
}

const CORRELATION_TOKEN_PATTERN = 'tugpt:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}:\\d+(?::[0-9a-f]{16})?';
const CORRELATION_TOKEN_EXACT_RE = new RegExp(`^${CORRELATION_TOKEN_PATTERN}$`);
const CORRELATION_TOKEN_SUFFIX_RE = new RegExp(`\\[(${CORRELATION_TOKEN_PATTERN})\\]\\s*$`);

/**
 * Extract the correlation token from a provider history field,
 * ANCHORED: the token counts only as the field's entire value (a
 * dedicated metadata field) or as the bracketed suffix the
 * correlation template appends. A token quoted anywhere else —
 * inside user-controlled prompt text — NEVER extracts. Mirrors the
 * worker executor.
 */
export function extractCorrelationId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (CORRELATION_TOKEN_EXACT_RE.test(trimmed)) return trimmed;
  const match = value.match(CORRELATION_TOKEN_SUFFIX_RE);
  return match ? match[1] : null;
}

/** The correlation token a preserved attempt expects back from provider history (recorded value wins; derivation is the fallback). */
function expectedCorrelationId(job: MediaJobRow): string | null {
  const attempt = job.submissionAttempt;
  if (!attempt) return null;
  if (attempt.correlationId) return attempt.correlationId;
  return attempt.attemptNo ? correlationIdFor(job.id, attempt.attemptNo) : null;
}

export function orientationForAspect(aspectRatio: string): string {
  return aspectRatio === '9:16' ? 'portrait' : aspectRatio === '1:1' ? 'square' : 'landscape';
}

export interface VideoBriefSpec {
  prompt: string;
  aspectRatio: string;
  durationSeconds?: string;
  narration?: boolean;
  music?: boolean;
  language?: string;
}

/**
 * The bounded production brief for one video job (Orba Video Studio
 * brief pattern, adapted): format + target resolution, narration/music
 * as explicit instructions (default ON; only an explicit false turns
 * them off), then the user's creative brief verbatim. Exposed to binding
 * templates as {{brief}}. Kept byte-identical with the worker executor
 * copy (platform-media-executor.ts).
 */
export function buildVideoBrief(spec: VideoBriefSpec): string {
  const target = spec.aspectRatio === '9:16' ? '1080 × 1920' : spec.aspectRatio === '1:1' ? '1080 × 1080' : '1920 × 1080';
  const lines = [
    `Create a ${spec.durationSeconds ? `${spec.durationSeconds}-second, ` : ''}${spec.aspectRatio} (${orientationForAspect(spec.aspectRatio)}) video, targeting ${target}.`,
    spec.narration === false
      ? 'Do not add narration or voiceover.'
      : `Use professional narration${spec.language ? ` in ${spec.language}` : ''} that fits the creative brief.`,
    spec.music === false
      ? 'Do not add background music.'
      : 'Add background music that fits the creative brief.',
    `Creative brief from the user: ${spec.prompt}`,
  ];
  return lines.join('\n');
}

/** Enqueue a video.generate request. Entitlement + quota are the caller's gates (B6 + media quota). */
export async function submitPlatformVideoRequest(
  deps: Pick<MediaBridgeDeps, 'repo' | 'jobs'>,
  input: {
    organizationId: string; userId: string; prompt: string; aspectRatio?: string; idempotencyKey?: string;
    durationSeconds?: number; narration?: boolean; music?: boolean; language?: string;
  },
): Promise<{ jobId: string; alreadyExists: boolean }> {
  const binding = await deps.repo.getBinding(VIDEO_CAPABILITY_KEY);
  if (!binding || !binding.enabled) {
    throw new MediaBridgeError('CAPABILITY_UNAVAILABLE', 'the video generation capability is not available');
  }
  const enqueued = await deps.jobs.enqueue({
    userId: input.userId, organizationId: input.organizationId, prompt: input.prompt,
    params: {
      capability: VIDEO_CAPABILITY_KEY, aspectRatio: input.aspectRatio ?? '16:9', source: 'platform',
      ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
      ...(input.narration !== undefined ? { narration: input.narration } : {}),
      ...(input.music !== undefined ? { music: input.music } : {}),
      ...(input.language !== undefined ? { language: input.language } : {}),
    },
    idempotencyKey: input.idempotencyKey,
  });
  return { jobId: enqueued.jobId, alreadyExists: enqueued.alreadyExists };
}

/**
 * Submit side of the avatar capability (video.generate_from_avatar):
 * the same binding gate as the video capability — an org reaches it
 * only through an enabled operator binding — then an enqueue with the
 * avatar capability key in params. The worker executor resolves the
 * binding per job capability, so avatar jobs never touch the video
 * binding. No provider call happens here.
 */
export async function submitPlatformAvatarRequest(
  deps: Pick<MediaBridgeDeps, 'repo' | 'jobs'>,
  input: {
    organizationId: string; userId: string; prompt: string; avatarId: string;
    language?: string; idempotencyKey?: string;
  },
): Promise<{ jobId: string; alreadyExists: boolean }> {
  const binding = await deps.repo.getBinding(AVATAR_CAPABILITY_KEY);
  if (!binding || !binding.enabled) {
    throw new MediaBridgeError('CAPABILITY_UNAVAILABLE', 'the avatar video capability is not available');
  }
  const enqueued = await deps.jobs.enqueue({
    userId: input.userId, organizationId: input.organizationId, prompt: input.prompt,
    params: {
      capability: AVATAR_CAPABILITY_KEY, avatarId: input.avatarId, source: 'platform',
      ...(input.language !== undefined ? { language: input.language } : {}),
    },
    idempotencyKey: input.idempotencyKey,
  });
  return { jobId: enqueued.jobId, alreadyExists: enqueued.alreadyExists };
}

export type PlatformVideoJobOutcome =
  | { outcome: 'completed'; resultPath: string }
  | { outcome: 'failed'; errorCode: string }
  | { outcome: 'cancelled' }
  /**
   * The submission may have been accepted by the provider but its id
   * was never recorded: the job now sits in submission_uncertain and
   * NO path may submit for it again. `messageSettled` mirrors the
   * worker executor's outcome (the mark RPC archives the queue
   * message in its transaction).
   */
  | { outcome: 'uncertain'; messageSettled: boolean };

/**
 * Persist the external id with bounded in-run retries — the provider
 * has already billed when this runs, and a stranded id means the
 * redelivery resubmits. Mirrors the worker executor exactly.
 */
async function recordSubmissionWithRetry(
  deps: MediaBridgeDeps,
  jobId: string,
  externalId: string,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await deps.jobs.recordSubmission(jobId, externalId);
      return;
    } catch (e) {
      lastError = e;
      if (attempt < 2) await deps.sleep(200);
    }
  }
  throw lastError;
}

/** Template vars for one job (shared by the submit, poll and reconcile paths). Mirrors the worker executor. */
function jobVars(job: MediaJobRow, capabilityKey: string): Record<string, string> {
  const aspectRatio = paramString(job.params, 'aspectRatio', 'aspect_ratio') || '16:9';
  const durationSeconds = paramString(job.params, 'durationSeconds', 'duration_seconds');
  const language = paramString(job.params, 'language');
  return {
    prompt: job.prompt,
    aspectRatio,
    durationSeconds,
    referenceImageUrl: paramString(job.params, 'referenceImageUrl', 'reference_image_url'),
    avatarId: paramString(job.params, 'avatarId', 'avatar_id'),
    // The predicted token for the NEXT submission attempt, in the
    // legacy nonce-less form: the submit path replaces it with the
    // nonce-carrying token it actually embeds and records; the
    // reconcile path derives its expectation from the PRESERVED
    // attempt instead — see expectedCorrelationId.
    correlationId: correlationIdFor(job.id, nextAttemptNo(job)),
    orientation: orientationForAspect(aspectRatio),
    brief: capabilityKey === VIDEO_CAPABILITY_KEY
      ? buildVideoBrief({
        prompt: job.prompt, aspectRatio, durationSeconds,
        narration: paramBool(job.params, 'narration'),
        music: paramBool(job.params, 'music'),
        ...(language ? { language } : {}),
      })
      : job.prompt,
  };
}

type FailFn = (errorCode: string, detail?: string) => Promise<{ outcome: 'failed'; errorCode: string }>;

function failFn(deps: MediaBridgeDeps, job: MediaJobRow): FailFn {
  return async (errorCode: string, detail?: string) => {
    if (job.pgmqMsgId != null) {
      await deps.jobs.archiveFailed(job.pgmqMsgId, job.id, errorCode, detail).catch(() => undefined);
    }
    return { outcome: 'failed' as const, errorCode };
  };
}

/**
 * Execute one CLAIMED platform video job. Entry routing is by the
 * PERSISTED row, exactly as in the worker executor (the two
 * implementations must not diverge on the billable path): cancelled →
 * return at once; uncertain → reconcile only; recorded id → resume;
 * unrecorded attempt without authorization → mark uncertain and
 * reconcile; otherwise record the intent, then submit exactly once.
 */
export async function runPlatformVideoJob(
  deps: MediaBridgeDeps,
  job: MediaJobRow,
): Promise<PlatformVideoJobOutcome> {
  const fail = failFn(deps, job);

  if (job.status === 'cancelled') return { outcome: 'cancelled' };

  const capabilityKey = capabilityKeyOf(job);

  if (job.status === 'submission_uncertain') {
    return reconcilePlatformVideoJob(deps, job, false);
  }

  const binding = await deps.repo.getBinding(capabilityKey);
  if (!binding || !binding.enabled) return fail('CAPABILITY_UNAVAILABLE', 'binding missing or disabled');
  const cfg = configOf(binding.config);
  const startedAt = deps.now ? deps.now() : Date.now();
  const vars = jobVars(job, capabilityKey);

  let externalId = job.promptId;
  if (!externalId) {
    // The wedged window, detected: intent recorded, id never landed,
    // no authorization. Never submit — mark uncertain and reconcile.
    if (job.submissionAttempt && job.submissionAttempt.authorizedResubmit !== true) {
      await deps.jobs.markSubmissionUncertain(
        job.id, 'a previous submission attempt was recorded but its external id never landed',
      );
      return reconcilePlatformVideoJob(deps, { ...job, status: 'submission_uncertain' }, true);
    }

    // Fail-closed audit BEFORE the billable submit.
    if (deps.audit) {
      try {
        await deps.audit({
          phase: 'submit', organizationId: job.organizationId, userId: job.createdBy, jobId: job.id,
          capability: capabilityKey, endpointId: binding.endpointId, toolName: binding.toolName,
        });
      } catch {
        return fail('AUDIT_UNAVAILABLE', 'the audit sink rejected the submission record');
      }
    }

    // Record the submission INTENT and ARM the reservation before
    // the billable call (F4 steps 3+4, identical to the worker
    // executor): armSubmission writes the attempt — rendered args,
    // idempotency identity — stamped reconciliation-pending in the
    // SAME durable step, then re-reads the job and refuses unless
    // the persisted attempt carries the stamp and the armed
    // identity. The correlation identifier is rendered into the
    // binding's correlation argument FIRST, so the preserved
    // attempt carries the exact args the provider will store. The
    // token minted here carries a fresh CSPRNG nonce and is
    // recorded on the attempt by the arm below.
    if (cfg.correlationArg) {
      vars.correlationId = correlationIdFor(
        job.id, nextAttemptNo(job), deps.correlationNonce?.() ?? newCorrelationNonce(),
      );
    }
    const submitArgs = renderTemplate(cfg.submitArgs ?? { prompt: '{{prompt}}' }, vars);
    if (cfg.correlationArg) {
      const rendered = renderTemplate(
        { value: cfg.correlationTemplate ?? '{{prompt}} [{{correlationId}}]' }, vars,
      );
      submitArgs[cfg.correlationArg] = rendered.value;
    }
    const armed = await armSubmission(deps.jobs, job.id, {
      endpointId: binding.endpointId, toolName: binding.toolName,
      capability: capabilityKey, args: submitArgs,
      ...(cfg.correlationArg ? { correlationId: vars.correlationId } : {}),
    });

    // Submit exactly once, through the armed token. Outcome
    // classification (F4 retry policy, identical to the worker
    // executor): endpoint RESOLUTION failure and a tool ERROR
    // result are definitive pre-acceptance rejections (fail typed);
    // a THROWN call, an unreadable success response, or a result
    // with neither an external id nor a result URL is AMBIGUOUS —
    // the provider may hold a submission we cannot name — and
    // enters submission_uncertain to reconcile, never a retry and
    // never a terminal fail-and-forget.
    let submitOut: ToolOutput;
    try {
      submitOut = await submitOnce(armed, () => deps.caller.callTool(
        binding.endpointId, binding.toolName, submitArgs,
      ));
    } catch (e) {
      if (e instanceof PlatformResolveError) return fail(e.code, e.message);
      if (e instanceof SubmissionLifecycleError) throw e; // gate misuse: a bug, not a provider outcome
      return enterUncertain(
        deps, job,
        `the provider submission call did not complete cleanly (${e instanceof Error ? e.message : 'unknown error'}); the provider may have accepted it`,
      );
    }
    if (!submitOut.ok) {
      return fail('PLATFORM_CALL_FAILED', `platform tool call failed (${submitOut.code})`);
    }
    let submitPayload: Record<string, unknown>;
    try {
      submitPayload = parseToolJson(submitOut);
    } catch {
      return enterUncertain(
        deps, job,
        'the provider answered the submission but its result could not be read; the submission may exist without a readable id',
      );
    }
    const idValue = getPath(submitPayload, cfg.idPath ?? 'video_id') ?? getPath(submitPayload, 'id');
    if (typeof idValue !== 'string' || idValue === '') {
      // A synchronous tool may return the finished URL directly.
      const directUrl = getPath(submitPayload, cfg.resultUrlPath ?? 'video_url');
      if (typeof directUrl !== 'string' || directUrl === '') {
        return enterUncertain(
          deps, job,
          'the submit result carried no external id and no result URL; the provider may hold a submission we cannot identify',
        );
      }
      // complete_media_job requires a recorded submission; an inline result
      // records the job's own id as the (non-pollable) submission handle.
      try {
        await recordSubmissionWithRetry(deps, job.id, `inline:${job.id}`);
      } catch {
        return enterUncertain(deps, job, 'the inline result was received but its submission record never landed');
      }
      return finishWithUrl(deps, job, directUrl, fail, {
        durationMs: (deps.now ? deps.now() : Date.now()) - startedAt,
      });
    }
    externalId = idValue;
    // Persist the external id BEFORE any polling (restart-safe resume).
    // If the record never lands, the job enters the uncertain state.
    try {
      await recordSubmissionWithRetry(deps, job.id, externalId);
    } catch {
      return enterUncertain(deps, job, 'the provider accepted the submission but its external id could not be recorded');
    }
  }

  return pollAndFinish(deps, job, binding, cfg, vars, externalId, startedAt, fail);
}

/**
 * Resume scan (the web-world half of the re-drive, independent
 * review finding F2b): drive every job a resolution returned to
 * 'processing' through the executor once. Resolution sends no queue
 * message — the original was archived when the job entered the
 * uncertain state — so a resolved job strands unless something
 * drives it off the table. The worker runs the identical scan in
 * its poll cycle (platform-media-worker.ts); a host embedding this
 * bridge drives it the same way. Entry routing does the rest: a
 * reconciled job resumes polling its recorded id; a
 * resubmit-authorized job submits exactly once under its
 * authorization (the SQL begin gate serializes concurrent drivers).
 */
export async function resumeResolvedPlatformJobs(
  deps: MediaBridgeDeps,
  limit = 5,
): Promise<PlatformVideoJobOutcome[]> {
  const resolved = await deps.jobs.listResolvedJobs(limit);
  const outcomes: PlatformVideoJobOutcome[] = [];
  for (const job of resolved) {
    outcomes.push(await runPlatformVideoJob(deps, job));
  }
  return outcomes;
}

/** Enter the uncertain state, then attempt one reconciliation pass. Mirrors the worker executor. */
async function enterUncertain(
  deps: MediaBridgeDeps,
  job: MediaJobRow,
  detail: string,
): Promise<PlatformVideoJobOutcome> {
  await deps.jobs.markSubmissionUncertain(job.id, detail);
  if (deps.audit) {
    await deps.audit({
      phase: 'submission_uncertain', organizationId: job.organizationId, userId: job.createdBy,
      jobId: job.id, capability: capabilityKeyOf(job), detail,
    }).catch(() => undefined);
  }
  const fresh = await deps.jobs.getJob(job.id).catch(() => null);
  return reconcilePlatformVideoJob(
    deps, { ...(fresh ?? job), status: 'submission_uncertain' }, true,
  );
}

const RECONCILE_WINDOW_BEFORE_MS = 5 * 60_000;
const RECONCILE_WINDOW_AFTER_MS = 30 * 60_000;

function timestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/**
 * One reconciliation pass over an UNCERTAIN job: adopt the unique
 * provider-history entry carrying the preserved attempt's
 * correlation identifier through the resolve RPC, or leave the job
 * uncertain. Title matches never adopt. NEVER submits. Mirrors the
 * worker executor — see platform-media-executor.ts for the full
 * rationale.
 */
export async function reconcilePlatformVideoJob(
  deps: MediaBridgeDeps,
  job: MediaJobRow,
  messageSettled: boolean,
): Promise<PlatformVideoJobOutcome> {
  const fail = failFn(deps, job);
  const capabilityKey = capabilityKeyOf(job);
  const uncertain: PlatformVideoJobOutcome = { outcome: 'uncertain', messageSettled };
  const binding = await deps.repo.getBinding(capabilityKey);
  if (!binding || !binding.enabled) return uncertain;
  const cfg = configOf(binding.config);
  const vars = jobVars(job, capabilityKey);
  const record = async (attempt: MediaReconciliationAttempt) => {
    await deps.jobs.recordReconciliation(job.id, attempt).catch(() => undefined);
  };

  if (!cfg.reconcileTool) {
    await record({
      tool: '(none configured)', outcome: 'not_found', candidateCount: 0, pagesScanned: 0,
      detail: 'the binding configures no provider-history discovery tool',
    });
    return uncertain;
  }

  const attempt = job.submissionAttempt;
  const attemptedAtMs = attempt?.attemptedAt ? Date.parse(attempt.attemptedAt) : NaN;
  const expectedCorrelation = expectedCorrelationId(job);

  // Read the provider history, paging while the payload offers a
  // next-page token (bounded; the pass records how far it scanned).
  // A not-yet-visible video is absent from this pass — 'not_found'
  // for now; later passes re-scan. Mirrors the worker executor.
  const maxPages = Math.max(1, Math.min(cfg.reconcileMaxPages ?? 5, 10));
  const items: unknown[] = [];
  let pagesScanned = 0;
  let pageToken = '';
  try {
    for (let page = 1; page <= maxPages; page += 1) {
      const pageVars = {
        ...vars, attemptedAt: attempt?.attemptedAt ?? '',
        page: String(page), pageToken,
      };
      const out = await deps.caller.callTool(
        binding.endpointId, cfg.reconcileTool,
        {
          ...renderTemplate(cfg.reconcileArgs ?? {}, pageVars),
          ...renderTemplate(cfg.reconcilePageArgs ?? {}, pageVars),
        },
      );
      const payload = parseToolJson(out);
      pagesScanned += 1;
      const listValue = getPath(payload, cfg.reconcileListPath ?? 'videos');
      if (Array.isArray(listValue)) items.push(...listValue);
      if (!cfg.reconcileNextPagePath) break;
      const next = getPath(payload, cfg.reconcileNextPagePath);
      if (typeof next !== 'string' || next === '' || next === pageToken) break;
      pageToken = next;
    }
  } catch (e) {
    await record({
      tool: cfg.reconcileTool, outcome: 'error', candidateCount: 0, pagesScanned,
      detail: e instanceof Error ? e.message : 'discovery call failed',
    });
    return uncertain;
  }

  const inWindow = items.filter((item) => {
    if (typeof item !== 'object' || item === null) return false;
    if (Number.isNaN(attemptedAtMs)) return true;
    const created = timestampMs(getPath(item as Record<string, unknown>, cfg.reconcileCreatedPath ?? 'created_at'));
    if (created === null) return false;
    return created >= attemptedAtMs - RECONCILE_WINDOW_BEFORE_MS
      && created <= attemptedAtMs + RECONCILE_WINDOW_AFTER_MS;
  });

  // The title is a secondary signal only: counted for the record,
  // never sufficient to adopt. Mirrors the worker executor.
  const titleMatches = cfg.reconcileTitlePath
    ? inWindow.filter(
      (item) => getPath(item as Record<string, unknown>, cfg.reconcileTitlePath as string) === job.prompt,
    )
    : [];

  if (!expectedCorrelation) {
    await record({
      tool: cfg.reconcileTool, outcome: 'not_found', candidateCount: 0, pagesScanned,
      detail: 'the preserved attempt carries no correlation identifier; automatic adoption is disabled and a human resolution is required',
    });
    return uncertain;
  }
  const correlationPath = cfg.reconcileCorrelationPath ?? cfg.reconcileTitlePath;
  if (!correlationPath) {
    await record({
      tool: cfg.reconcileTool, outcome: 'not_found', candidateCount: 0, pagesScanned,
      detail: 'the binding configures no correlation readback path; automatic adoption is disabled',
    });
    return uncertain;
  }
  const candidates = inWindow.filter(
    (item) => extractCorrelationId(
      getPath(item as Record<string, unknown>, correlationPath),
    ) === expectedCorrelation,
  );

  if (candidates.length !== 1) {
    await record({
      tool: cfg.reconcileTool,
      outcome: candidates.length === 0 ? 'not_found' : 'ambiguous',
      candidateCount: candidates.length,
      pagesScanned,
      detail: candidates.length === 0
        ? (titleMatches.length > 0
          ? `${titleMatches.length} provider-history ${titleMatches.length === 1 ? 'entry matches' : 'entries match'} the request title but ${titleMatches.length === 1 ? 'carries' : 'carry'} no matching correlation identifier; title alone never adopts`
          : 'no provider-history entry carries the submission correlation identifier')
        : 'several provider-history entries carry the submission correlation identifier; refusing to guess',
    });
    return uncertain;
  }

  const discovered = getPath(candidates[0] as Record<string, unknown>, cfg.reconcileIdPath ?? 'video_id')
    ?? getPath(candidates[0] as Record<string, unknown>, 'id');
  if (typeof discovered !== 'string' || discovered === '') {
    await record({
      tool: cfg.reconcileTool, outcome: 'error', candidateCount: 1,
      detail: 'the matching history entry carried no video id',
    });
    return uncertain;
  }
  const discoveredPromptId = cfg.resultTool && cfg.statusTool !== cfg.resultTool
    ? `video:${discovered}`
    : discovered;
  await record({
    tool: cfg.reconcileTool, outcome: 'found', candidateCount: 1, discoveredPromptId,
    pagesScanned, matchBasis: 'correlation',
  });
  try {
    await deps.jobs.resolveSubmissionUncertain(job.id, {
      resolution: 'reconciled', actor: 'platform-media-executor',
      note: 'provider history matched the preserved attempt', discoveredPromptId,
    });
  } catch {
    return uncertain;
  }
  if (deps.audit) {
    await deps.audit({
      phase: 'reconciled', organizationId: job.organizationId, userId: job.createdBy,
      jobId: job.id, capability: capabilityKey, discoveredPromptId,
    }).catch(() => undefined);
  }
  const resolvedJob: MediaJobRow = { ...job, status: 'processing', promptId: discoveredPromptId };
  return pollAndFinish(
    deps, resolvedJob, binding, cfg, vars, discoveredPromptId,
    deps.now ? deps.now() : Date.now(), fail,
  );
}

/**
 * Poll a recorded submission to completion and finish it. A
 * 'video:'-scoped id (adopted from provider history) is polled
 * through the binding's result tool. Mirrors the worker executor.
 */
async function pollAndFinish(
  deps: MediaBridgeDeps,
  job: MediaJobRow,
  binding: { endpointId: string },
  cfg: VideoBindingConfig,
  vars: Record<string, string>,
  externalId: string,
  startedAt: number,
  fail: FailFn,
): Promise<PlatformVideoJobOutcome> {
  const videoScoped = externalId.startsWith('video:');
  const pollId = videoScoped ? externalId.slice('video:'.length) : externalId;
  const statusTool = videoScoped ? cfg.resultTool : cfg.statusTool;
  if (!statusTool) {
    return fail('PLATFORM_RESULT_MALFORMED', 'the binding has no status tool and the submit returned no result URL');
  }
  const doneValues = cfg.doneValues ?? ['completed', 'succeeded', 'complete', 'done'];
  const failedValues = cfg.failedValues ?? ['failed', 'error', 'cancelled'];
  const maxPolls = cfg.maxPolls ?? 40;
  const interval = cfg.pollIntervalMs ?? 15000;

  // Progress surface state (migration 20261129000015): stage always,
  // percent only when the provider reports one. Best-effort writes.
  let lastPercent = job.progressPercent;
  let lastStage = job.progressStage;
  const writeProgress = async (percent: number | null, stage: string) => {
    if (percent === lastPercent && stage === lastStage) return;
    try {
      await deps.jobs.recordProgress(job.id, percent, stage);
      lastPercent = percent;
      lastStage = stage;
    } catch { /* surface state only */ }
  };
  await writeProgress(lastPercent, 'generating');

  for (let attempt = 0; attempt < maxPolls; attempt += 1) {
    if (attempt > 0) await deps.sleep(interval);
    // Local cancellation, observed before every poll (mirrors the
    // worker executor): stop, best-effort provider cancel when the
    // binding configures one, never archive or complete.
    const current = await deps.jobs.getJob(job.id).catch(() => null);
    if (current?.status === 'cancelled') {
      if (cfg.cancelTool) {
        await deps.caller.callTool(
          binding.endpointId, cfg.cancelTool,
          renderTemplate(cfg.cancelArgs ?? { session_id: '{{externalId}}' }, { ...vars, externalId }),
        ).catch(() => undefined);
      }
      if (deps.audit) {
        await deps.audit({
          phase: 'cancelled', organizationId: job.organizationId, userId: job.createdBy, jobId: job.id,
          capability: capabilityKeyOf(job),
        }).catch(() => undefined);
      }
      return { outcome: 'cancelled' };
    }
    let payload: Record<string, unknown>;
    try {
      const out = await deps.caller.callTool(
        binding.endpointId, statusTool,
        videoScoped
          ? renderTemplate(cfg.resultArgs ?? { video_id: '{{statusVideoId}}' }, { ...vars, externalId: pollId, statusVideoId: pollId })
          : renderTemplate(cfg.statusArgs ?? { video_id: '{{externalId}}' }, { ...vars, externalId }),
      );
      payload = parseToolJson(out);
    } catch (e) {
      if (e instanceof PlatformResolveError) return fail(e.code, e.message);
      if (e instanceof MediaBridgeError) return fail(e.code, e.message);
      return fail('PLATFORM_POLL_FAILED', e instanceof Error ? e.message : 'poll failed');
    }
    const status = getPath(payload, cfg.statusPath ?? 'status');
    if (typeof status === 'string' && failedValues.includes(status)) {
      return fail('PLATFORM_GENERATION_FAILED', `provider reported status ${status}`);
    }
    if (typeof status === 'string' && doneValues.includes(status)) {
      let url = getPath(payload, cfg.resultUrlPath ?? 'video_url');
      let providerCredits = numericAt(payload, cfg.creditsPath);
      if (!videoScoped && (typeof url !== 'string' || url === '') && cfg.resultTool) {
        // Second phase: terminal status without a URL — fetch it from
        // the binding's result tool (HeyGen: get_video).
        const statusVideoId = getPath(payload, cfg.resultIdPath ?? 'video_id');
        let resultPayload: Record<string, unknown>;
        try {
          const out = await deps.caller.callTool(
            binding.endpointId, cfg.resultTool,
            renderTemplate(cfg.resultArgs ?? { video_id: '{{statusVideoId}}' }, {
              ...vars, externalId,
              statusVideoId: typeof statusVideoId === 'string' ? statusVideoId : '',
            }),
          );
          resultPayload = parseToolJson(out);
        } catch (e) {
          if (e instanceof PlatformResolveError) return fail(e.code, e.message);
          if (e instanceof MediaBridgeError) return fail(e.code, e.message);
          return fail('PLATFORM_POLL_FAILED', e instanceof Error ? e.message : 'result fetch failed');
        }
        url = getPath(resultPayload, cfg.resultUrlPath ?? 'video_url');
        providerCredits = providerCredits ?? numericAt(resultPayload, cfg.creditsPath);
      }
      if (typeof url !== 'string' || url === '') return fail('PLATFORM_RESULT_MALFORMED', 'completed without a result URL');
      return finishWithUrl(deps, job, url, fail, {
        durationMs: (deps.now ? deps.now() : Date.now()) - startedAt,
        ...(providerCredits !== undefined ? { providerCredits } : {}),
      });
    }
    const reported = numericAt(payload, cfg.progressPath);
    const percent = reported !== undefined
      ? Math.min(100, Math.max(0, Math.round(reported)))
      : lastPercent;
    await writeProgress(percent, 'generating');
  }
  return fail('PLATFORM_TIMEOUT', `no terminal status after ${maxPolls} polls; the external id stays recorded for resume`);
}

async function finishWithUrl(
  deps: MediaBridgeDeps,
  job: MediaJobRow,
  url: string,
  fail: (errorCode: string, detail?: string) => Promise<{ outcome: 'failed'; errorCode: string }>,
  metering?: { durationMs?: number; providerCredits?: number },
): Promise<{ outcome: 'completed'; resultPath: string } | { outcome: 'failed'; errorCode: string }> {
  const resultPath = `${job.organizationId}/${job.id}.mp4`;
  await deps.jobs.recordProgress(job.id, null, 'delivering').catch(() => undefined);
  let media: { bytes: Uint8Array; contentType: string };
  try {
    media = await deps.fetchBinary(url);
  } catch (e) {
    return fail('MEDIA_DELIVERY_FAILED', e instanceof Error ? e.message : 'delivery failed');
  }
  // Ingest verification, mirroring the worker executor: when the
  // verify seam is wired, the artifact is verified and its measured
  // metadata recorded BEFORE the bytes are stored or the job completes.
  if (deps.verifyIngest) {
    let metadata: Record<string, unknown>;
    try {
      const expectAudio = paramBool(job.params, 'narration') !== false || paramBool(job.params, 'music') !== false;
      metadata = await deps.verifyIngest(media.bytes, { expectAudio });
    } catch (e) {
      if (e instanceof MediaBridgeError) return fail(e.code, e.message);
      return fail('MEDIA_VERIFICATION_FAILED', e instanceof Error ? e.message : 'ingest verification failed');
    }
    try {
      await deps.jobs.recordResultMetadata(job.id, metadata);
      await deps.store(resultPath, media.bytes, media.contentType || 'video/mp4');
      await deps.jobs.complete(job.id, resultPath);
    } catch (e) {
      return fail('MEDIA_DELIVERY_FAILED', e instanceof Error ? e.message : 'delivery failed');
    }
  } else {
    try {
      await deps.store(resultPath, media.bytes, media.contentType || 'video/mp4');
      await deps.jobs.complete(job.id, resultPath);
    } catch (e) {
      return fail('MEDIA_DELIVERY_FAILED', e instanceof Error ? e.message : 'delivery failed');
    }
  }
  if (deps.audit) {
    // Metering hook (ADR-022 D8): wall-clock duration always; the
    // provider's measured credit figure only when the terminal payload
    // carried one at the binding's creditsPath — never estimated.
    await deps.audit({
      phase: 'completed', organizationId: job.organizationId, userId: job.createdBy, jobId: job.id,
      capability: capabilityKeyOf(job), resultPath,
      ...(metering?.durationMs !== undefined ? { durationMs: metering.durationMs } : {}),
      ...(metering?.providerCredits !== undefined ? { providerCredits: metering.providerCredits } : {}),
    }).catch(() => undefined);
  }
  return { outcome: 'completed', resultPath };
}
