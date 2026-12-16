/**
 * @file platform-media-executor.ts
 * @description Executes one claimed platform video job to a terminal state.
 *
 * This is the production host implementation of the platform media bridge
 * (Plan B7, ADR-022 D8). The same state machine exists as library code in
 * web (`apps/web/src/lib/platform/media-bridge.ts`), where it has no
 * production caller — chat submits jobs and stops. This worker module is
 * the executor that library always pointed at ("generation itself happens
 * in the media pipeline, whose executor re-resolves the platform endpoint
 * per job and audits before the billable provider call"). It is ported
 * rather than imported because this repo does not import across apps; each
 * process carries its own adapters over the shared packages. The two
 * implementations must not diverge on the billable path — changes to the
 * lifecycle order or the typed codes land in both, or the web copy is
 * retired in favour of this one.
 *
 * The lifecycle, in order:
 *   1. Route on the PERSISTED row: a cancelled job returns at once (no
 *      call of any kind — the persisted state is authoritative at every
 *      resume path); an uncertain job only reconciles (below).
 *   2. Re-resolve the capability binding NOW (never trust submit-time
 *      state): binding present and enabled, or the job fails typed.
 *   3. Run the audit hook BEFORE the billable submit. If it throws, the
 *      provider is never called (fail-closed for billable operations).
 *   4. Record the submission INTENT (begin_media_submission) with the
 *      rendered arguments — including the correlation identifier
 *      embedded in the binding's correlation argument — THEN submit
 *      through the platform caller (which re-resolves endpoint,
 *      approved snapshot and broker token per call). Intent-first is
 *      what makes the crash window detectable: an attempt with no
 *      recorded id is never fresh work, and the preserved token is
 *      what reconciliation may adopt a provider video by.
 *   5. PERSIST the external id (record_media_submission) BEFORE any
 *      polling, so a crash mid-poll resumes instead of resubmitting —
 *      the provider bills on submission. If the record never lands
 *      across every retry, the job enters the UNCERTAIN state
 *      (migration 20261129000017): the queue message is archived with
 *      the state change, reconciliation against provider history is
 *      attempted, and only an explicit human resolution can ever
 *      authorize another billable submission. A job that already
 *      carries an external id is resumed, never resubmitted. A
 *      synchronous tool that returns the finished URL directly skips
 *      polling entirely.
 *   6. Poll the binding's status tool until a terminal status,
 *      persisting provider-reported progress as it arrives (percent
 *      only when the provider reports one — never interpolated) and
 *      watching for a local cancellation before every poll. Download
 *      the finished MP4 through the egress fetch, ffprobe-verify it,
 *      record the measured metadata, store it at the exact tenant key
 *      the media RPCs require (<org>/<job>.mp4), complete.
 *
 * Between verification and delivery the artifact passes through the
 * COMMON screening gate (media-screening-gate.ts) when the deps wire
 * one — the same contract the ComfyUI lane's completion path calls.
 * The gate is flag-gated per organization inside the screening service
 * (default off: no decision, delivery unchanged). A settled verdict
 * parks the job 'held' (or dead-letters it as quarantined) through
 * record_media_screening and ends the run with the 'held' outcome —
 * the artifact is NOT stored at the deliverable key and the job is NOT
 * completed. The screening stage exists only in this worker host: the
 * web media-bridge copy never executes jobs, so there is no second
 * copy of the stage to keep in step.
 *
 * Hard rules: a provider failure fails the job with a typed error — there
 * is NO fallback renderer (paul's standing rule). Job params carry only
 * the TuGPT capability key — never provider identity. Provider tool names
 * and payload paths are NOT hardcoded: they live in the operator's
 * capability binding config, set after discovery against the approved
 * snapshot.
 *
 * F4 (ChatGPT review ruling): the billable submit runs ONLY through
 * the media submission lifecycle gate (media-submission-lifecycle.ts).
 * The intent write (begin_media_submission) carries the
 * reconciliation-pending transition in the same durable step, the
 * arm is verified by re-reading the persisted attempt, and the
 * provider call itself goes through the single-use submitOnce token.
 * An AMBIGUOUS submit outcome — the call threw after it may have
 * reached the provider, its success response could not be read, or
 * it carried no identifiable result — is never terminally failed
 * and never retried: it enters submission_uncertain and reconciles,
 * exactly like an unrecorded external id. Only a DEFINITIVE
 * pre-acceptance rejection (endpoint resolution failure, or the tool
 * returning an error result) fails the job typed, because no
 * submission can have been accepted on those paths.
 */
import type { ToolOutput } from '@tugpt/connect-runtime';
import type { PlatformMediaRepository } from './platform-media-repo.js';
import { PlatformResolveError } from './platform-media-resolver.js';
import type { MediaScreeningGatePort } from './media-screening-gate.js';
import type { ScreeningOutcomeCode } from './media-screening.js';
import {
  capabilityKeyOf, VIDEO_CAPABILITY_KEY, type MediaJobRow, type PlatformMediaJobsPort,
} from './platform-media-jobs.js';
import {
  armSubmission, submitOnce, SubmissionLifecycleError,
} from './media-submission-lifecycle.js';
import { MediaProbeError, type Mp4Metadata } from './platform-media-probe.js';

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
  /**
   * Optional second phase for providers whose status read does not carry
   * the finished URL (HeyGen's recorded flow: poll the video-agent
   * session to completion, then call get_video for the playback URL).
   * When the terminal status payload has no result URL and resultTool is
   * set, the executor calls it once with resultArgs (template vars plus
   * {{statusVideoId}} from resultIdPath on the status payload) and reads
   * the URL from ITS payload via resultUrlPath.
   */
  resultTool?: string;
  resultArgs?: Record<string, string>;
  resultIdPath?: string;
  /**
   * Optional payload path (checked on the terminal status payload, then
   * on the result payload) carrying the provider's measured credit
   * consumption for this job. When it resolves to a number, the value is
   * forwarded to the completion audit event as providerCredits — the
   * metering hook ADR-022 D8's per-job attribution builds on. Absent or
   * non-numeric: no credit figure is recorded (never estimated).
   */
  creditsPath?: string;
  /**
   * Optional payload path on the status read carrying the provider's
   * generation progress (0-100). When it resolves to a number, the
   * executor persists it via record_media_progress (the RPC is
   * monotonic). Absent — as in HeyGen's recorded surface, which
   * documents no progress field — only the stage is persisted: a
   * percentage is NEVER derived or estimated.
   */
  progressPath?: string;
  /**
   * Optional provider-side cancellation: when the job is cancelled
   * locally while polling, the executor calls this tool once
   * (best-effort) with cancelArgs so the provider can stop work on its
   * side too. Providers whose recorded surface has no cancel/delete
   * tool (HeyGen, 2026-11-23) leave this unset: cancellation is then
   * purely local — polling stops, nothing further is submitted, and
   * the provider render, if already submitted, is abandoned.
   */
  cancelTool?: string;
  cancelArgs?: Record<string, string>;
  /**
   * Optional correlation argument (paul 2026-12-10 §2 hardening):
   * the name of a SUBMIT argument that carries the submission's
   * correlation identifier to the provider. The executor renders
   * correlationTemplate into this argument BEFORE the intent is
   * recorded, so the token is part of the preserved attempt and of
   * what the provider stores. Use a field the provider echoes back
   * in its history: for HeyGen's recorded surface the video title —
   * create_video_agent's `title` argument carries the token as a
   * suffix (confirm the argument exists in the approved snapshot at
   * registration; the resolver fails the submit closed, before any
   * billing, if it does not). A provider with a real metadata/tags
   * field in its snapshot should use that instead, with
   * correlationTemplate '{{correlationId}}'.
   */
  correlationArg?: string;
  /** Template for the correlation argument's value (default '{{prompt}} [{{correlationId}}]'). */
  correlationTemplate?: string;
  /**
   * Optional provider-history discovery for UNCERTAIN submissions
   * (migration 20261129000017): when a submission may have been
   * accepted but its external id was never recorded, the executor
   * calls this read tool (HeyGen's recorded surface: list_videos) and
   * matches its items against the preserved attempt. Adoption
   * REQUIRES the correlation identifier: an item is adoptable only
   * when the field at reconcileCorrelationPath carries the exact
   * token embedded at submission, inside the created-at window
   * around the attempt. Title text (reconcileTitlePath) is a
   * secondary signal only — it is counted and reported, and NEVER
   * adopts: another customer's video can share a title, it cannot
   * carry this job's token. Exactly one correlated match adopts the
   * discovered id (recorded through the resolve RPC, never a
   * resubmission); zero or several leave the job uncertain. A
   * binding without a reconcileTool records 'not_found' — discovery
   * is impossible, and the job waits for a human.
   */
  reconcileTool?: string;
  reconcileArgs?: Record<string, string>;
  /** Payload path to the discovery result array (default 'videos'). */
  reconcileListPath?: string;
  /** Item path to the provider video id (default: 'video_id', then 'id'). */
  reconcileIdPath?: string;
  /** Item path to the creation timestamp (default 'created_at'; ISO string or epoch seconds/ms). */
  reconcileCreatedPath?: string;
  /**
   * Item path to the field carrying the correlation identifier back
   * (HeyGen: 'title', where the submission's title suffix lands).
   * Defaults to reconcileTitlePath when unset.
   */
  reconcileCorrelationPath?: string;
  /** Optional item path to a title; a secondary signal only — counted and reported, never sufficient to adopt. */
  reconcileTitlePath?: string;
  /**
   * Optional pagination for the discovery read: extra arguments
   * rendered per page with {{page}} (1-based), {{pageToken}} (the
   * previous payload's token at reconcileNextPagePath, '' on the
   * first page) and the job vars. When reconcileNextPagePath is
   * unset the pass reads exactly one page.
   */
  reconcilePageArgs?: Record<string, string>;
  /** Payload path to the next-page token; a non-empty string continues the scan. */
  reconcileNextPagePath?: string;
  /** Hard bound on pages per pass (default 5, clamped to 1–10); every pass records how many pages it scanned. */
  reconcileMaxPages?: number;
}

export interface PlatformCallerPort {
  callTool(endpointId: string, toolName: string, args: Record<string, unknown>): Promise<ToolOutput>;
}

export interface PlatformMediaExecutorDeps {
  repo: PlatformMediaRepository;
  caller: PlatformCallerPort;
  jobs: PlatformMediaJobsPort;
  /** Downloads the finished media (through the egress proxy in production). */
  fetchBinary(url: string): Promise<{ bytes: Uint8Array; contentType: string }>;
  /**
   * ffprobe ingest verification (platform-media-probe): verifies the
   * downloaded artifact and returns its measured metadata. The deps
   * factory always wires it; when wired, a failed verification fails
   * the job with MEDIA_VERIFICATION_FAILED and the bytes are never
   * stored. Absent only in tests of unrelated paths.
   */
  probe?(bytes: Uint8Array, opts: { expectAudio: boolean }): Promise<Mp4Metadata>;
  /**
   * The common pre-delivery screening gate (media-screening-gate.ts),
   * shared with the ComfyUI lane. The deps factory always wires it;
   * the gate itself decides per organization (screening flags default
   * off — with them off it returns 'deliver' without invoking the
   * classifier, and delivery is exactly as before the stage existed).
   * Absent only in tests of unrelated paths.
   */
  screening?: MediaScreeningGatePort;
  /** Stores the media at the tenant key in the media bucket. */
  store(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  /** Clock seam for metering (defaults to Date.now). */
  now?(): number;
  /**
   * Randomness seam for the correlation token's nonce component
   * (defaults to a CSPRNG suffix). Injected in tests so the token a
   * submission carries is deterministic and assertable.
   */
  correlationNonce?(): string;
  /** Dual-attribution audit hook (org/user + platform connection). Fail-closed before billable calls. */
  audit?(event: Record<string, unknown>): Promise<void>;
}

export class PlatformMediaError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'PlatformMediaError';
  }
}

function renderTemplate(template: Record<string, string> | undefined, vars: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(template ?? {})) {
    out[k] = v.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => vars[name] ?? '');
  }
  return out;
}

function parseToolJson(out: ToolOutput): Record<string, unknown> {
  if (!out.ok) throw new PlatformMediaError('PLATFORM_CALL_FAILED', `platform tool call failed (${out.code})`);
  const data = (out as { data?: unknown }).data as { content?: unknown } | undefined;
  const text = typeof data?.content === 'string' ? data.content : '';
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed === 'object' && parsed !== null) return parsed as Record<string, unknown>;
  } catch { /* fall through */ }
  throw new PlatformMediaError('PLATFORM_RESULT_MALFORMED', 'the platform tool did not return a JSON object');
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

/**
 * The correlation identifier for one submission attempt
 * (paul 2026-12-10 §2 hardening): `tugpt:<jobId>:<attemptNo>:<nonce>`.
 * The nonce is a per-attempt CSPRNG suffix, so the token is
 * UNGUESSABLE from the job's public identifiers — an actor who knows
 * a victim job's UUID cannot mint its token into their own prompt
 * and have their video adopted as the victim's. Attempt numbers are
 * assigned by begin_media_submission, so the executor predicts the
 * next one exactly as the RPC computes it (first attempt 1; a begin
 * under a resubmit authorization increments the preserved attempt's
 * number). Without a nonce the legacy two-part form is produced —
 * used only by expectedCorrelationId's derivation fallback for
 * attempts recorded before the nonce existed (none exist in
 * production: nothing has ever been submitted live).
 */
export function correlationIdFor(jobId: string, attemptNo: number, nonce?: string): string {
  return nonce ? `tugpt:${jobId}:${attemptNo}:${nonce}` : `tugpt:${jobId}:${attemptNo}`;
}

/** 8 CSPRNG bytes as 16 lowercase hex characters — the token's nonce component. */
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
 * Extract the correlation token from a provider history field (e.g.
 * a title), ANCHORED: the token counts only as the field's entire
 * value (a dedicated metadata field rendered from '{{correlationId}}')
 * or as the bracketed suffix the correlation template appends
 * ('{{prompt}} [{{correlationId}}]'). A token quoted anywhere else —
 * inside the user-controlled prompt text, say — NEVER extracts: the
 * first-match extraction this replaces returned a victim's token
 * quoted mid-prompt (independent review, probe C). Null when no
 * anchored token is present.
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

/** Provider orientation word for an aspect ratio (HeyGen's recorded vocabulary). */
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
 * The bounded production brief for one video job — the Orba Video Studio
 * brief pattern (langdock-video-general.ts) adapted to TuGPT's job spec:
 * format + target resolution first, narration/music as explicit
 * instructions (both default ON, the video-agent convention; only an
 * explicit false in the job spec turns them off), then the user's own
 * creative brief verbatim. Exposed to binding templates as {{brief}};
 * {{prompt}} remains the user's raw prompt for providers that take it
 * directly. Kept byte-identical with the web media-bridge copy.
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

export type PlatformVideoJobOutcome =
  | { outcome: 'completed'; resultPath: string }
  | { outcome: 'failed'; errorCode: string }
  | { outcome: 'cancelled' }
  /**
   * The common screening gate settled the job at the delivery boundary:
   * record_media_screening parked it 'held' for review (review band, or
   * the stage could not run) or dead-lettered it (quarantine band), and
   * settled its queue message inside the database. The artifact was NOT
   * delivered and the job was NOT completed or archived by the
   * executor — the worker has nothing left to settle.
   */
  | { outcome: 'held'; screeningOutcome: ScreeningOutcomeCode }
  /**
   * The submission may have been accepted by the provider but its id
   * was never recorded: the job now sits in submission_uncertain and
   * NO path may submit for it again. `messageSettled` is true when the
   * mark RPC archived the queue message in its transaction (the
   * normal case); a job that arrived uncertain with a live message
   * reports false and the worker hands the message back for a later
   * reconciliation pass.
   */
  | { outcome: 'uncertain'; messageSettled: boolean };

/**
 * Persist the external id with bounded in-run retries. The provider has
 * already billed when this runs: a transient database failure must not
 * strand the run with the id only in memory (the worker would release
 * the message and the redelivery — finding no recorded id — would
 * submit a SECOND time). Retrying here shrinks the unclosable window
 * (provider acked, record never lands) to a database outage spanning
 * every retry; if all attempts fail the error propagates and the
 * worker's redelivery path owns what happens next.
 */
async function recordSubmissionWithRetry(
  deps: PlatformMediaExecutorDeps,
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

/** Template vars for one job (shared by the submit, poll and reconcile paths). */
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
    // nonce-carrying token it actually embeds and records (see
    // runPlatformVideoJob); the reconcile path derives its
    // expectation from the PRESERVED attempt instead — see
    // expectedCorrelationId.
    correlationId: correlationIdFor(job.id, nextAttemptNo(job)),
    orientation: orientationForAspect(aspectRatio),
    // The bounded production brief is the video-agent capability's
    // shape; other capabilities template the raw prompt ({{prompt}})
    // and get it here too rather than a brief written for another tool.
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

function failFn(deps: PlatformMediaExecutorDeps, job: MediaJobRow): FailFn {
  return async (errorCode: string, detail?: string) => {
    if (job.pgmqMsgId != null) {
      await deps.jobs.archiveFailed(job.pgmqMsgId, job.id, errorCode, detail).catch(() => undefined);
    }
    return { outcome: 'failed' as const, errorCode };
  };
}

/**
 * Execute one CLAIMED platform video job. Returns the terminal (or
 * uncertain) outcome; provider failures archive the job as failed with
 * a typed code — never a fallback render.
 *
 * Entry routing is by the PERSISTED row, which is authoritative at
 * every resume path (paul 2026-12-10 §§2–3):
 *   - 'cancelled'           → return 'cancelled' immediately: no
 *                             binding read, no audit, no provider call.
 *                             A cancelled job can never reappear as
 *                             active work after a restart.
 *   - 'submission_uncertain' → reconciliation only (below). Submitting
 *                             is structurally impossible from here.
 *   - a recorded prompt_id  → resume polling the paid submission.
 *   - an attempt with no id and no resubmit authorization → the wedged
 *                             crash window: mark uncertain, reconcile.
 *   - otherwise             → record the attempt intent FIRST, then
 *                             submit exactly once.
 */
export async function runPlatformVideoJob(
  deps: PlatformMediaExecutorDeps,
  job: MediaJobRow,
): Promise<PlatformVideoJobOutcome> {
  const fail = failFn(deps, job);

  // Cancelled is terminal and authoritative — checked before anything
  // that could spend or poll. The claim RPC also discards cancelled
  // jobs; this guard makes the executor itself safe on any delivery.
  if (job.status === 'cancelled') return { outcome: 'cancelled' };

  const capabilityKey = capabilityKeyOf(job);

  // An uncertain job only ever reconciles. (A job that arrives here in
  // the uncertain state still holds a live queue message only in the
  // defence-in-depth case; the mark RPC archived the original.)
  if (job.status === 'submission_uncertain') {
    return reconcilePlatformVideoJob(deps, job, false);
  }

  // 1. Re-resolve the binding at execution time, for THIS job's
  // capability (video.generate, or the avatar capability whose jobs
  // share this executor).
  const binding = await deps.repo.getBinding(capabilityKey);
  if (!binding || !binding.enabled) return fail('CAPABILITY_UNAVAILABLE', 'binding missing or disabled');
  const cfg = configOf(binding.config);
  const startedAt = deps.now ? deps.now() : Date.now();
  const vars = jobVars(job, capabilityKey);

  let externalId = job.promptId;
  if (!externalId) {
    // The wedged window, detected: a previous run recorded its intent
    // and may have submitted, but the id never landed and no human has
    // authorized a resubmit. Do NOT submit — mark uncertain (which
    // settles this delivery's message) and reconcile.
    if (job.submissionAttempt && job.submissionAttempt.authorizedResubmit !== true) {
      await deps.jobs.markSubmissionUncertain(
        job.id, 'a previous submission attempt was recorded but its external id never landed',
      );
      return reconcilePlatformVideoJob(deps, { ...job, status: 'submission_uncertain' }, true);
    }

    // 2. Fail-closed audit BEFORE the billable submit.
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

    // 3. Record the submission INTENT and ARM the reservation before
    // the billable call (F4 steps 3+4): armSubmission writes the
    // attempt — rendered args, idempotency identity — stamped
    // reconciliation-pending in the SAME durable step
    // (begin_media_submission), then re-reads the job and refuses
    // unless the persisted attempt carries the stamp and the armed
    // identity. From this write on, any crash leaves a detectable,
    // non-releasable attempt — the difference between "never
    // submitted" and "unknown" is exactly this row. A failure here
    // means the provider was never called: propagate and let the
    // redelivery retry the whole run.
    //
    // The correlation identifier is rendered into the binding's
    // correlation argument FIRST, so the preserved attempt carries
    // the exact args the provider will store — reconciliation later
    // matches provider history against this token, and nothing else.
    // The token minted here carries a fresh CSPRNG nonce: it is
    // recorded on the attempt by the arm below, and only that
    // recorded value is ever expected back from history. The
    // attempt's idempotency identity IS the correlation identifier
    // when the binding embeds one; otherwise it is the
    // job-and-attempt identity the lifecycle gate derives.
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

    // 4. Submit exactly once, through the armed token (the caller
    // re-resolves endpoint/snapshot/token per call). Outcome
    // classification (F4 retry policy):
    //   - endpoint RESOLUTION failure: the call never reached the
    //     provider — definitive, fail typed.
    //   - the tool returned an ERROR result: the provider/broker
    //     rejected the call itself — definitive, fail typed.
    //   - the call THREW, or its success response could not be
    //     read, or it carried neither an external id nor a result
    //     URL: the provider may have accepted a submission we
    //     cannot name — AMBIGUOUS. Never retry, never
    //     terminal-fail-and-forget: enter uncertain and reconcile.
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
    // 5. Persist the external id BEFORE any polling (restart-safe
    // resume). If the record never lands across every retry, the
    // provider may hold a paid submission we cannot name: the job
    // enters the uncertain state instead of failing or resubmitting.
    try {
      await recordSubmissionWithRetry(deps, job.id, externalId);
    } catch {
      return enterUncertain(deps, job, 'the provider accepted the submission but its external id could not be recorded');
    }
  }

  return pollAndFinish(deps, job, binding, cfg, vars, externalId, startedAt, fail);
}

/**
 * Enter the uncertain state after a submission whose id never landed,
 * then immediately attempt one reconciliation pass (provider history
 * may already know the job). The mark RPC archived the queue message,
 * so the returned outcome reports the message settled.
 */
async function enterUncertain(
  deps: PlatformMediaExecutorDeps,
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
  // Re-read the row: the attempt begun during THIS run (with its
  // server timestamp) is the reconciliation window's anchor, and the
  // caller's snapshot predates it.
  const fresh = await deps.jobs.getJob(job.id).catch(() => null);
  return reconcilePlatformVideoJob(
    deps, { ...(fresh ?? job), status: 'submission_uncertain' }, true,
  );
}

/** Discovery window around the recorded attempt: a video the provider created for this submission appears in its history at (just before) the attempt time; the after-window covers clock skew and slow catalogue indexing. */
const RECONCILE_WINDOW_BEFORE_MS = 5 * 60_000;
const RECONCILE_WINDOW_AFTER_MS = 30 * 60_000;

function timestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Epoch seconds vs milliseconds: video timestamps post-2001 in
    // seconds are < 1e11; in milliseconds > 1e12.
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/**
 * One reconciliation pass over an UNCERTAIN job: ask the provider's
 * history (the binding's reconcileTool — HeyGen: list_videos, paged
 * when the binding configures pagination) whether the preserved
 * attempt produced a video, and adopt it if exactly one candidate
 * carries the attempt's correlation identifier. This function NEVER
 * submits: its only provider calls are reads, and its only writes
 * are the reconciliation record and — on a unique match — the
 * resolve RPC that records the discovered id so the normal poll
 * path can finish the job.
 *
 * Matching is deliberately conservative (paul 2026-12-10 §2
 * hardening): candidates must fall in the created-at window around
 * the recorded attempt AND carry the exact correlation token that
 * was embedded in the submission. A title match is reported as a
 * secondary signal but NEVER adopts — titles are not ownership
 * evidence. Zero correlated matches → 'not_found' (the video may
 * simply not be visible yet; later sweep passes re-scan); several
 * → 'ambiguous'. Both leave the job uncertain for a later pass or a
 * human resolution — reconciliation never guesses.
 */
export async function reconcilePlatformVideoJob(
  deps: PlatformMediaExecutorDeps,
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
  const record = async (attempt: Parameters<PlatformMediaJobsPort['recordReconciliation']>[1]) => {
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
  // A video the provider has not indexed YET is simply absent from
  // this pass — 'not_found' for now, and the sweep's later passes
  // re-scan within their attempt budget. A mid-scan failure is an
  // 'error' record; either way the job stays uncertain.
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
    if (Number.isNaN(attemptedAtMs)) return true; // no attempt timestamp recorded: window cannot exclude
    const created = timestampMs(getPath(item as Record<string, unknown>, cfg.reconcileCreatedPath ?? 'created_at'));
    if (created === null) return false;
    return created >= attemptedAtMs - RECONCILE_WINDOW_BEFORE_MS
      && created <= attemptedAtMs + RECONCILE_WINDOW_AFTER_MS;
  });

  // The title is a secondary signal only: counted for the record,
  // never sufficient to adopt (another customer's video can share
  // this job's title; it cannot carry this job's correlation token).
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
  // The session-based flow polls by session id; a discovered VIDEO id
  // is polled through the binding's result tool instead, so it is
  // recorded with the 'video:' scope marker the poll loop understands.
  // Bindings whose status tool already reads the video (the avatar
  // flow) record the plain id.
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
    // The resolve itself failed (database): stay uncertain; a later
    // pass re-discovers the same candidate and retries the resolve.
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
 * Poll a recorded submission to completion and finish it. Shared by
 * the fresh-submit path, the resume path and the reconciled path. A
 * 'video:'-scoped external id (adopted from provider history) is
 * polled through the binding's result tool, whose payload carries
 * both the status and the URL; any other id is polled through the
 * status tool with the optional second result phase.
 */
async function pollAndFinish(
  deps: PlatformMediaExecutorDeps,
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

  // Progress surface state (migration 20261129000015): the stage is
  // always real; the percent exists only when the provider reports one
  // at the binding's progressPath. Writes are best-effort — a progress
  // write must never fail a billable job — and happen only on change.
  let lastPercent = job.progressPercent;
  let lastStage = job.progressStage;
  const writeProgress = async (percent: number | null, stage: string) => {
    if (percent === lastPercent && stage === lastStage) return;
    try {
      await deps.jobs.recordProgress(job.id, percent, stage);
      lastPercent = percent;
      lastStage = stage;
    } catch { /* surface state only; the job itself is unaffected */ }
  };
  await writeProgress(lastPercent, 'generating');

  for (let attempt = 0; attempt < maxPolls; attempt += 1) {
    if (attempt > 0) await deps.sleep(interval);
    // Local cancellation: the cancel RPC already wrote the terminal
    // state. Observe it before spending another poll — stop here, call
    // the binding's provider-side cancel tool once if it has one
    // (best-effort), and never archive or complete a cancelled job.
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
      if (e instanceof PlatformMediaError) return fail(e.code, e.message);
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
        // Second phase: the status read is terminal but carries no URL —
        // fetch it from the binding's result tool (HeyGen: get_video).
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
          if (e instanceof PlatformMediaError) return fail(e.code, e.message);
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
    // Non-terminal: persist the provider's progress figure when this
    // poll carried one (clamped to the column's range); otherwise the
    // stage alone stands. Nothing is interpolated between polls.
    const reported = numericAt(payload, cfg.progressPath);
    const percent = reported !== undefined
      ? Math.min(100, Math.max(0, Math.round(reported)))
      : lastPercent;
    await writeProgress(percent, 'generating');
  }
  return fail('PLATFORM_TIMEOUT', `no terminal status after ${maxPolls} polls; the external id stays recorded for resume`);
}

async function finishWithUrl(
  deps: PlatformMediaExecutorDeps,
  job: MediaJobRow,
  url: string,
  fail: (errorCode: string, detail?: string) => Promise<{ outcome: 'failed'; errorCode: string }>,
  metering?: { durationMs?: number; providerCredits?: number },
): Promise<
  | { outcome: 'completed'; resultPath: string }
  | { outcome: 'failed'; errorCode: string }
  | { outcome: 'held'; screeningOutcome: ScreeningOutcomeCode }
> {
  const resultPath = `${job.organizationId}/${job.id}.mp4`;
  await deps.jobs.recordProgress(job.id, null, 'delivering').catch(() => undefined);
  let media: { bytes: Uint8Array; contentType: string };
  try {
    media = await deps.fetchBinary(url);
  } catch (e) {
    return fail('MEDIA_DELIVERY_FAILED', e instanceof Error ? e.message : 'delivery failed');
  }
  // Ingest verification (Orba's probe discipline): the artifact is
  // ffprobe-verified BEFORE it is stored or the job completes — a
  // broken or wrong file fails the job typed and is never presented
  // as a finished video. Audio is expected whenever the job's spec
  // left narration or music on (both default on).
  let metadata: Mp4Metadata | undefined;
  if (deps.probe) {
    try {
      const expectAudio = paramBool(job.params, 'narration') !== false || paramBool(job.params, 'music') !== false;
      metadata = await deps.probe(media.bytes, { expectAudio });
    } catch (e) {
      if (e instanceof MediaProbeError) return fail(e.code, e.message);
      return fail('MEDIA_VERIFICATION_FAILED', e instanceof Error ? e.message : 'ingest verification failed');
    }
  }
  // Common screening gate (media-screening-gate.ts): the same stage
  // the ComfyUI lane passes through, at the same point in the flow —
  // the artifact exists and is verified, and is not yet delivered.
  // With the organization's screening flag off (the default) the gate
  // returns 'deliver' without invoking the classifier and the flow
  // below is unchanged. A settled verdict means record_media_screening
  // parked (held) or dead-lettered (quarantined) the job and settled
  // its queue message: the artifact is not stored at the deliverable
  // key and the job is not completed. A gate failure (the screening
  // record could not be persisted) fails the job typed instead of
  // delivering an artifact screening condemned or could not clear.
  if (deps.screening) {
    let gate;
    try {
      gate = await deps.screening.screenBeforeDelivery(
        { id: job.id, organizationId: job.organizationId, kind: 'video', pgmqMsgId: job.pgmqMsgId },
        media.bytes,
      );
    } catch (e) {
      return fail('MEDIA_INTERNAL_ERROR', `screening settlement failed: ${e instanceof Error ? e.message : 'unknown error'}`);
    }
    if (gate.action === 'settled') {
      if (deps.audit) {
        await deps.audit({
          phase: 'screening-settled', organizationId: job.organizationId, userId: job.createdBy, jobId: job.id,
          capability: capabilityKeyOf(job), screeningOutcome: gate.outcome,
        }).catch(() => undefined);
      }
      return { outcome: 'held', screeningOutcome: gate.outcome };
    }
  }
  try {
    if (metadata) {
      await deps.jobs.recordResultMetadata(job.id, { ...metadata });
    }
    await deps.store(resultPath, media.bytes, media.contentType || 'video/mp4');
    await deps.jobs.complete(job.id, resultPath);
  } catch (e) {
    return fail('MEDIA_DELIVERY_FAILED', e instanceof Error ? e.message : 'delivery failed');
  }
  if (deps.audit) {
    // Metering hook (ADR-022 D8): wall-clock duration always; the
    // provider's own measured credit figure only when the terminal
    // payload carried one at the binding's creditsPath — never estimated.
    await deps.audit({
      phase: 'completed', organizationId: job.organizationId, userId: job.createdBy, jobId: job.id,
      capability: capabilityKeyOf(job), resultPath,
      ...(metering?.durationMs !== undefined ? { durationMs: metering.durationMs } : {}),
      ...(metering?.providerCredits !== undefined ? { providerCredits: metering.providerCredits } : {}),
    }).catch(() => undefined);
  }
  return { outcome: 'completed', resultPath };
}
