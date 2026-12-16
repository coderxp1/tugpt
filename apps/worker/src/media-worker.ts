/**
 * @file media-worker.ts
 * @description Dedicated queue processor for ComfyUI media generation jobs.
 *
 * Consumes the `media_jobs` PGMQ queue through MediaQueueAdapter (the actual
 * media RPCs: read_media_jobs / delete_media_job / set_media_visibility).
 *
 * The queue payload carries only the job identity (`mediaJobId`). Every
 * render parameter — organization, kind, prompt, params — is loaded from the
 * authoritative `media_generation_jobs` row, never trusted from the payload.
 *
 * The queue is SHARED with the platform media executor (ADR-022): it
 * claims platform `video.generate` jobs from the same `media_jobs` queue.
 * A platform job's row looks like an ordinary video job to this worker
 * (kind 'video'), so lane discipline is explicit here, mirroring
 * platform-media-worker.ts: a job whose params carry the platform marker
 * (see isPlatformMediaJob) is handed back untouched — released with a
 * minimal lease via set_media_visibility, never rendered, archived,
 * deleted, or otherwise state-changed by this worker. The same skip
 * applies to the startup recovery scan.
 *
 * F4 submission lifecycle (ChatGPT review ruling; the gate itself is
 * media-submission-lifecycle.ts): this lane previously submitted to
 * ComfyUI FIRST and recorded the prompt_id afterwards — a crash in
 * between left a render the redelivery could not distinguish from
 * fresh work, and it resubmitted (a second, duplicate render). The
 * sequence is now the mandated one: the job row was authorized and
 * quota-reserved atomically at enqueue (submit_media_job); before
 * any ComfyUI call the worker ARMS the submission —
 * begin_media_submission persists the intent, the idempotency
 * identity (`media-job:<jobId>:1` — one job row, one reservation,
 * one submission) and the reconciliation-pending stamp in ONE
 * durable write, verified by re-reading the row — and the submit
 * itself runs through the single-use arm token. A crash after the
 * arm but before the record leaves an armed-unrecorded attempt,
 * which every resume path (redelivery, the startup recovery scan)
 * routes to submission_uncertain: ComfyUI offers no
 * history-by-identity lookup, so reconciliation there is the
 * explicit human resolution, and NO path submits again. An ambiguous
 * submit outcome (submitPrompt throws after the prompt may have
 * been queued) takes the same route — never an automatic retry.
 *
 * Customer cancellation (cancel_media_job, 20260927000001 §11): cancelling
 * a queued job deletes its queue message in the database, so this worker
 * only ever meets cancellation on a job it has already claimed. The row
 * becomes 'cancelled' while the render runs; this worker observes that on
 * a periodic status check during polling (and again immediately after
 * submission and before completion), interrupts its own ComfyUI prompt
 * through the adapter's targeted interrupt, and deletes the queue
 * message. A cancelled job is NEVER archived as failed and NEVER
 * completed: the row's terminal state stays 'cancelled', exactly as the
 * customer set it. The database RPCs are the backstop — complete_media_job
 * refuses a non-processing row (P3M11) and archive_media_failed_job
 * refuses a terminal row (P3M05) — but the worker does not rely on
 * tripping them.
 */

import { MediaQueueAdapter, MediaQueueMessage } from './media-queue-adapter.js';
import {
  isPlatformMediaJob, submissionAttemptFromPersisted, VIDEO_CAPABILITY_KEY,
  type MediaJobRow as PlatformMediaJobRow,
} from './platform-media-jobs.js';
import {
  armSubmission, submitOnce, type ArmedSubmission, type SubmissionArmPort,
} from './media-submission-lifecycle.js';
import { MediaScreeningService } from './media-screening.js';
import {
  MediaScreeningGate,
  createSupabaseScreeningSink,
  deliverableArtifactKey,
} from './media-screening-gate.js';
import { ComfyUIAdapter, MediaGenerationRequest, MediaOutputInfo } from '@tugpt/ai-providers';

export interface MediaWorkerOptions {
  readonly pollIntervalMs?: number;
  readonly visibilityTimeoutSeconds?: number;
  readonly maxWaitMs?: number;
  /** Lease given back when a claimed message turns out to belong to the platform lane. */
  readonly foreignReleaseSeconds?: number;
  /** How often a running render's job row is re-read for customer cancellation. */
  readonly statusCheckIntervalMs?: number;
  /**
   * Post-generation, pre-delivery automated image screening
   * (media-screening.ts). Optional: a worker constructed without it
   * behaves exactly as before the stage existed. When present, the
   * service itself gates per organization on the screening flags
   * (default off) — a null decision means "deliver as today".
   */
  readonly screening?: MediaScreeningService;
}

/**
 * How a render ended at the completion boundary. `delivered` means the
 * artifact was uploaded to the deliverable key and the job completed.
 * A screening-settled completion means record_media_screening already
 * parked (held) or dead-lettered (quarantined) the job AND settled its
 * queue message inside the database — the caller must not delete the
 * message again or complete the job.
 */
export type MediaCompletionResult =
  | { readonly delivered: true }
  | { readonly delivered: false; readonly screeningOutcome: string };

interface MediaJobRow {
  id: string;
  organization_id: string;
  kind: 'image' | 'video';
  status: string;
  prompt: string;
  params: Record<string, unknown>;
  prompt_id: string | null;
  attempts: number;
  result_path: string | null;
  /** The preserved submission attempt (migration 20261129000017), raw JSONB — read through submissionAttemptFromPersisted. */
  submission_attempt?: unknown;
  /** Present on recovery scans; the live path carries the msg id separately. */
  pgmq_msg_id?: string | number | null;
}

/**
 * Error-code allowlist of `archive_media_failed_job` (20260927000001,
 * ADR-019 D6). The worker's internal codes are mapped onto it at the
 * archive boundary; the specific reason is preserved in
 * `p_provider_error_detail`. Unknown codes fail closed to
 * MEDIA_INTERNAL_ERROR rather than tripping INVALID_MEDIA_FAILURE_CODE.
 */
const ARCHIVE_CODE_ALLOWLIST = new Set([
  'MEDIA_EXHAUSTED_RETRIES',
  'MEDIA_PROVIDER_ERROR',
  'MEDIA_TIMEOUT',
  'MEDIA_INTERNAL_ERROR',
  'MEDIA_MODEL_UNAVAILABLE',
  'MEDIA_STORAGE_ERROR',
  // Screening quarantine archives through record_media_screening, not
  // through this worker's archiveFailed — the code is listed so the
  // mapping knows it if a future path ever routes it here.
  'MEDIA_SCREENING_QUARANTINED',
]);

function mapToArchiveCode(code: string): string {
  if (ARCHIVE_CODE_ALLOWLIST.has(code)) return code;
  switch (code) {
    case 'MEDIA_INTERRUPTED':
    case 'MEDIA_HISTORY_LOST':
    case 'MEDIA_ABORTED':
    case 'MEDIA_PROMPT_LOST':
      return 'MEDIA_PROVIDER_ERROR';
    default:
      return 'MEDIA_INTERNAL_ERROR';
  }
}

export class MediaWorker {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly client: any;
  private readonly queue: MediaQueueAdapter;
  private readonly adapterFactory: () => ComfyUIAdapter;
  private readonly pollIntervalMs: number;
  private readonly visibilityTimeoutSeconds: number;
  private readonly maxWaitMs: number;
  private readonly foreignReleaseSeconds: number;
  private readonly statusCheckIntervalMs: number;
  private readonly screeningGate?: MediaScreeningGate;

  constructor(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client: any,
    adapterFactory: () => ComfyUIAdapter = () => new ComfyUIAdapter(),
    options?: MediaWorkerOptions
  ) {
    this.client = client;
    this.queue = new MediaQueueAdapter(client);
    this.adapterFactory = adapterFactory;
    this.pollIntervalMs = options?.pollIntervalMs ?? 5000;
    this.visibilityTimeoutSeconds = options?.visibilityTimeoutSeconds ?? 600;
    this.maxWaitMs = options?.maxWaitMs ?? 600000;
    // Same default as the platform worker's foreign release: one poll
    // interval, so the owning lane can claim the job on its next cycle.
    this.foreignReleaseSeconds = options?.foreignReleaseSeconds
      ?? Math.max(1, Math.ceil(this.pollIntervalMs / 1000));
    this.statusCheckIntervalMs = options?.statusCheckIntervalMs ?? 5000;
    // The screening stage runs through the COMMON gate
    // (media-screening-gate.ts) — the same contract the platform
    // (HeyGen) lane's executor calls — with this lane's Supabase sink.
    // Constructed only when a screening service is configured; the
    // gate's logger reproduces this worker's historical log lines.
    this.screeningGate = options?.screening
      ? new MediaScreeningGate(options.screening, createSupabaseScreeningSink(client), {
        log: (event) => {
          if (event.kind === 'record-error') {
            console.error(JSON.stringify({
              service: 'media-worker',
              errorCode: 'SCREENING_RECORD_ERROR',
              jobId: event.jobId,
              message: event.message,
            }));
          } else if (event.kind === 'quarantined') {
            console.log(JSON.stringify({
              service: 'media-worker',
              status: 'screening-quarantined',
              jobId: event.jobId,
              screeningScore: event.score,
            }));
          } else if (event.kind === 'held') {
            console.log(JSON.stringify({
              service: 'media-worker',
              status: event.outcome === 'MEDIA_SCREENING_UNAVAILABLE'
                ? 'screening-unavailable-held'
                : 'screening-held',
              jobId: event.jobId,
              screeningScore: event.score,
            }));
          }
        },
      })
      : undefined;
  }

  async run(signal: AbortSignal): Promise<void> {
    console.log(JSON.stringify({ service: 'media-worker', status: 'started' }));

    // M2 hook: reconcile interrupted jobs before polling for new work.
    await this.recoverInterruptedJobs(signal);

    while (!signal.aborted) {
      try {
        const jobs = await this.queue.readJobs(1, this.visibilityTimeoutSeconds);

        if (jobs.length === 0) {
          await this.sleep(this.pollIntervalMs, signal);
          continue;
        }

        for (const job of jobs) {
          if (signal.aborted) break;
          await this.processJob(job, signal);
        }
      } catch (err: unknown) {
        if (signal.aborted) break;
        console.error(JSON.stringify({
          service: 'media-worker',
          errorCode: 'QUEUE_READ_ERROR',
          message: (err as Error).message,
        }));
        await this.sleep(this.pollIntervalMs, signal);
      }
    }

    console.log(JSON.stringify({ service: 'media-worker', status: 'stopped' }));
  }

  /**
   * Load the authoritative job row. The queue payload is identity only;
   * everything the render needs comes from this row.
   */
  private async loadJobRow(mediaJobId: string): Promise<MediaJobRow | null> {
    const { data, error } = await this.client
      .from('media_generation_jobs')
      .select('id, organization_id, kind, status, prompt, params, prompt_id, attempts, result_path, pgmq_msg_id, submission_attempt')
      .eq('id', mediaJobId)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to load job row: ${error.message}`);
    }

    return data as MediaJobRow | null;
  }

  /**
   * Status-only re-read for cancellation checks. Returns null when the
   * row is gone or the read fails — callers treat that as "not observed
   * cancelled" and rely on the database RPC guards as the backstop,
   * never on this check alone.
   */
  private async loadJobStatus(mediaJobId: string): Promise<string | null> {
    try {
      const { data, error } = await this.client
        .from('media_generation_jobs')
        .select('status')
        .eq('id', mediaJobId)
        .maybeSingle();
      if (error || !data) return null;
      return (data as { status?: unknown }).status as string;
    } catch {
      return null;
    }
  }

  private async isJobCancelled(mediaJobId: string): Promise<boolean> {
    return (await this.loadJobStatus(mediaJobId)) === 'cancelled';
  }

  /**
   * Settle a claimed message whose job the customer cancelled: delete the
   * queue message and stop. The row already carries its terminal state
   * ('cancelled', with the customer's reason) — the worker must not
   * archive it as a failure or complete it, so neither RPC is called.
   */
  private async finalizeCancellation(mediaJobId: string, msgId: bigint): Promise<void> {
    await this.queue.deleteJob(msgId);
    console.log(JSON.stringify({
      service: 'media-worker',
      status: 'cancelled-observed',
      jobId: mediaJobId,
    }));
  }

  async processJob(job: MediaQueueMessage, signal: AbortSignal): Promise<void> {
    const { msgId, payload } = job;
    const mediaJobId = payload.mediaJobId as string;

    if (!mediaJobId) {
      // Malformed payload: no job identity at all -> dead-letter the message.
      await this.queue.deleteJob(msgId);
      console.error(JSON.stringify({
        service: 'media-worker',
        errorCode: 'INVALID_MEDIA_PAYLOAD',
        message: 'Queue message missing mediaJobId',
      }));
      return;
    }

    // Authoritative job row: the single source of truth for render inputs.
    let jobRow: MediaJobRow | null;
    try {
      jobRow = await this.loadJobRow(mediaJobId);
    } catch (err: unknown) {
      // DB read failed: leave the message; the lease expires and it redelivers.
      console.error(JSON.stringify({
        service: 'media-worker',
        errorCode: 'JOB_ROW_READ_ERROR',
        jobId: mediaJobId,
        message: (err as Error).message,
      }));
      return;
    }

    if (!jobRow) {
      // Queue message with no job row: archive the message, nothing to render.
      await this.archiveFailed(mediaJobId, msgId, 'INVALID_MEDIA_JOB', 'No media_generation_jobs row for queue message');
      return;
    }

    // Not ours: a platform video.generate job that happened to be at the
    // head of the shared queue. Rendering it here would send it to the
    // wrong engine (WAN instead of the platform provider) and burn its
    // deliveries. Hand the message back untouched — no render, no
    // archive, no delete, no state change beyond the claim RPC's own
    // reconciliation — with a minimal lease, exactly as the platform
    // worker hands this lane's jobs back (platform-media-worker.ts).
    if (isPlatformMediaJob(jobRow)) {
      await this.queue.setVisibility(msgId, this.foreignReleaseSeconds).catch((err: unknown) => {
        console.error(JSON.stringify({
          service: 'media-worker',
          errorCode: 'FOREIGN_RELEASE_ERROR',
          jobId: mediaJobId,
          message: (err as Error).message,
        }));
      });
      console.log(JSON.stringify({
        service: 'media-worker',
        status: 'released-foreign',
        jobId: mediaJobId,
        capability: VIDEO_CAPABILITY_KEY,
      }));
      return;
    }

    // The read_media_jobs RPC already discards terminal-state messages, but
    // a concurrent cancel can land between claim and here — never render a
    // job that is no longer queued/processing.
    if (jobRow.status !== 'queued' && jobRow.status !== 'processing') {
      await this.queue.deleteJob(msgId);
      console.log(JSON.stringify({
        service: 'media-worker',
        status: 'skipped-terminal',
        jobId: mediaJobId,
        jobStatus: jobRow.status,
      }));
      return;
    }

    const organizationId = jobRow.organization_id;
    const kind = jobRow.kind;
    const prompt = jobRow.prompt;
    const params = jobRow.params || {};

    if (!organizationId || !prompt || (kind !== 'image' && kind !== 'video')) {
      await this.archiveFailed(mediaJobId, msgId, 'INVALID_MEDIA_PARAMS', 'Job row missing required render fields');
      return;
    }

    const adapter = this.adapterFactory();

    try {
      // 1. Submit prompt to ComfyUI — unless a previous attempt already did.
      // A stored prompt_id means ComfyUI accepted the job; resubmitting would
      // render (and bill) twice. Reconcile instead (M2).
      let promptId = jobRow.prompt_id;
      if (!promptId) {
        // F4 wedged window, detected from durable state: an attempt
        // was armed (intent + reconciliation-pending stamp) but its
        // prompt_id never landed. ComfyUI may already hold the
        // render and offers no discovery by submission identity, so
        // this job NEVER submits again from here: it enters
        // submission_uncertain for explicit resolution (the mark RPC
        // settles the queue message in its transaction).
        if (submissionAttemptFromPersisted(jobRow.submission_attempt)) {
          await this.enterSubmissionUncertain(
            mediaJobId,
            'a previous submission attempt was recorded but its prompt_id never landed; ComfyUI may already hold the render',
          );
          return;
        }

        const req: MediaGenerationRequest = {
          organizationId,
          jobId: mediaJobId,
          domain: kind,
          lane: (params.lane as 'lightning' | 'quality') || 'lightning',
          prompt,
          width: params.width as number | undefined,
          height: params.height as number | undefined,
          frames: params.frames as number | undefined,
          fps: params.fps as number | undefined,
          seed: params.seed as number | undefined,
        };

        // F4 ARM (steps 3+4 of the mandated sequence): persist the
        // intent and idempotency identity with the
        // reconciliation-pending transition in the same durable
        // write, verified by re-read — BEFORE the provider call.
        let armed: ArmedSubmission;
        try {
          armed = await armSubmission(this.submissionArmPort(), mediaJobId, {
            endpointId: 'comfyui',
            toolName: 'submitPrompt',
            capability: kind === 'image' ? 'comfyui.image' : 'comfyui.video',
            args: {
              organizationId, jobId: mediaJobId, domain: kind, lane: req.lane,
              prompt, width: req.width, height: req.height,
              frames: req.frames, fps: req.fps, seed: req.seed,
            },
            idempotencyIdentity: `media-job:${mediaJobId}:1`,
          });
        } catch (armErr: unknown) {
          // The provider was NEVER called. If an attempt landed
          // concurrently, the job is in the wedged window — route it
          // to uncertain. Otherwise the arm itself failed (database
          // unavailable): leave the queue message unsettled so the
          // redelivery retries the arm; submitting is impossible
          // from this state either way.
          const fresh = await this.loadJobRow(mediaJobId).catch(() => null);
          if (fresh && submissionAttemptFromPersisted(fresh.submission_attempt)) {
            await this.enterSubmissionUncertain(
              mediaJobId,
              'a previous submission attempt was recorded but its prompt_id never landed; ComfyUI may already hold the render',
            );
            return;
          }
          console.error(JSON.stringify({
            service: 'media-worker',
            errorCode: 'SUBMISSION_ARM_ERROR',
            jobId: mediaJobId,
            message: (armErr as Error).message,
          }));
          return;
        }

        // The one permitted provider call for this arm. A throw is
        // AMBIGUOUS — the prompt may already be queued in ComfyUI —
        // so it routes to uncertain, never to a retry or a
        // terminal failure that would strand the possible charge.
        let submitRes: { promptId: string };
        try {
          submitRes = await submitOnce(armed, () => adapter.submitPrompt(req, signal));
        } catch (submitErr: unknown) {
          if (signal.aborted) {
            // Worker shutdown mid-submit: leave the message; the
            // redelivery finds the armed attempt and routes the job
            // to reconciliation — it cannot resubmit.
            return;
          }
          await this.enterSubmissionUncertain(
            mediaJobId,
            `the ComfyUI submission did not complete cleanly (${(submitErr as Error).message || 'unknown error'}); the prompt may already be queued`,
          );
          return;
        }
        promptId = submitRes.promptId;

        // Record prompt_id in DB BEFORE any polling — the handle that makes
        // a timeout resumable instead of re-rendered. The record is
        // enforced, not assumed: if it never lands across every retry,
        // ComfyUI holds a render we cannot name. Under F4 that is
        // the uncertain state (reconcile / human resolution), NOT a
        // terminal archive that would strand the charge and NOT a
        // silent resubmission.
        try {
          await this.recordSubmissionWithRetry(mediaJobId, promptId, signal);
        } catch {
          await this.enterSubmissionUncertain(
            mediaJobId,
            'ComfyUI accepted the submission but its prompt_id could not be recorded',
          );
          return;
        }

        // A cancel can land while the prompt was being submitted (the row
        // was still 'processing' when read). Do not start polling a job
        // the customer has already cancelled: interrupt the just-submitted
        // prompt — the adapter's interrupt is targeted at this prompt
        // only — and settle the message as a cancellation.
        if (await this.isJobCancelled(mediaJobId)) {
          await adapter.interrupt(promptId, signal).catch(() => undefined);
          await this.finalizeCancellation(mediaJobId, msgId);
          return;
        }
      } else {
        console.log(JSON.stringify({
          service: 'media-worker',
          status: 'reconciling-prompt',
          jobId: mediaJobId,
          promptId,
        }));
      }

      // 2. Poll ComfyUI /history for completion, extending the queue lease
      // while the render is in flight so no second worker claims it.
      // promptId is non-null here: either it came from the row or we just submitted.
      const { result, cancelObserved } = await this.pollWithLease(adapter, promptId as string, msgId, mediaJobId, signal);

      if (result.status === 'completed' && result.output) {
        // Final cancellation recheck before any bytes move: a cancel that
        // landed in the last poll interval must not produce an uploaded
        // result or a completion the customer no longer wants. (The
        // complete_media_job RPC would refuse the cancelled row anyway —
        // after the upload had already orphaned an object.)
        if (cancelObserved || (await this.isJobCancelled(mediaJobId))) {
          await this.finalizeCancellation(mediaJobId, msgId);
          return;
        }
        const completion = await this.completeRender(
          jobRow, result.output, signal, Math.ceil(result.latencyMs / 1000));

        if (completion.delivered) {
          // Delete from PGMQ queue
          await this.queue.deleteJob(msgId);
        } else {
          // Screening settled the job and its queue message inside the
          // database (held or quarantined): nothing to delete, and the
          // job must not be completed or archived from here.
          console.log(JSON.stringify({
            service: 'media-worker',
            status: 'screening-settled',
            jobId: mediaJobId,
            screeningOutcome: completion.screeningOutcome,
          }));
        }
      } else if (result.status === 'cancelled') {
        // Two different events share this adapter status: the customer
        // cancelled the job (the status check observed the row, or the
        // row reads cancelled now) — settle it as a cancellation; or the
        // prompt was interrupted externally / the worker is shutting
        // down — the pre-existing failure path, unchanged.
        if (cancelObserved || (await this.isJobCancelled(mediaJobId))) {
          await this.finalizeCancellation(mediaJobId, msgId);
          return;
        }
        await this.archiveFailed(mediaJobId, msgId, 'MEDIA_INTERNAL_ERROR', result.errorDetail || 'Job interrupted');
      } else if (result.status === 'timed_out') {
        await this.archiveFailed(mediaJobId, msgId, 'MEDIA_TIMEOUT', result.errorDetail || 'Job timed out');
      } else {
        const code = result.errorCode === 'MEDIA_EXECUTION_ERROR' ? 'MEDIA_PROVIDER_ERROR' : (result.errorCode || 'MEDIA_PROVIDER_ERROR');
        await this.archiveFailed(mediaJobId, msgId, code, result.errorDetail || 'ComfyUI render failed');
      }
    } catch (err: unknown) {
      // A failure that races a customer cancel (e.g. complete_media_job
      // refusing the now-cancelled row) settles as a cancellation, not a
      // failure: the archive RPC would refuse the terminal row anyway.
      if (await this.isJobCancelled(mediaJobId)) {
        await this.finalizeCancellation(mediaJobId, msgId);
        return;
      }
      const message = (err as Error).message || '';
      const code = message.includes('Storage upload failed') || message.startsWith('MEDIA_STORAGE_ERROR')
        ? 'MEDIA_STORAGE_ERROR'
        : 'MEDIA_INTERNAL_ERROR';
      await this.archiveFailed(mediaJobId, msgId, code, message);
    }
  }

  /**
   * The F4 arm port over this worker's raw RPC client (the lifecycle
   * gate's durable-write seam): begin_media_submission persists the
   * attempt, and the verification re-read goes through the same
   * authoritative row load processJob uses, mapped through the shared
   * submission-attempt mapper.
   */
  private submissionArmPort(): SubmissionArmPort {
    return {
      beginSubmission: async (jobId, attempt) => {
        const { error } = await this.client.rpc('begin_media_submission', {
          p_job_id: jobId,
          p_attempt: {
            endpointId: attempt.endpointId, toolName: attempt.toolName,
            capability: attempt.capability, args: attempt.args,
            ...(attempt.submissionState ? { submissionState: attempt.submissionState } : {}),
            ...(attempt.reconciliationPending !== undefined
              ? { reconciliationPending: attempt.reconciliationPending }
              : {}),
            ...(attempt.idempotencyIdentity ? { idempotencyIdentity: attempt.idempotencyIdentity } : {}),
          },
        });
        if (error) throw new Error(`begin_media_submission failed: ${error.message}`);
      },
      getJob: async (jobId) => {
        const row = await this.loadJobRow(jobId);
        if (!row) return null;
        return {
          id: row.id,
          organizationId: row.organization_id,
          createdBy: '',
          status: row.status,
          prompt: row.prompt,
          params: row.params ?? {},
          promptId: row.prompt_id,
          pgmqMsgId: typeof row.pgmq_msg_id === 'number' ? row.pgmq_msg_id : null,
          progressPercent: null,
          progressStage: null,
          submissionAttempt: submissionAttemptFromPersisted(row.submission_attempt),
          reconciliation: null,
        } satisfies PlatformMediaJobRow;
      },
    };
  }

  /**
   * Move a job into submission_uncertain (migration
   * 20261129000017): the RPC archives the queue message in the same
   * transaction, so the caller must simply return afterwards — no
   * delete, no archive, no further provider call for this job, ever,
   * until an explicit audited resolution. A failure here propagates:
   * silently continuing would leave a possibly-billed job in a
   * resubmittable state.
   */
  private async enterSubmissionUncertain(mediaJobId: string, detail: string): Promise<void> {
    const { error } = await this.client.rpc('mark_media_submission_uncertain', {
      p_job_id: mediaJobId,
      p_detail: detail,
    });
    if (error) {
      throw new Error(`mark_media_submission_uncertain failed: ${error.message}`);
    }
    console.log(JSON.stringify({
      service: 'media-worker',
      status: 'submission-uncertain',
      jobId: mediaJobId,
    }));
  }

  /**
   * Persist the ComfyUI prompt_id with bounded in-run retries — the same
   * discipline the platform executor applies to its external id
   * (recordSubmissionWithRetry in platform-media-executor.ts). The RPC is
   * idempotent for the same (job, prompt_id) pair, so a retry can never
   * double-record; a DIFFERENT recorded prompt_id (P3M08) is a real
   * identity fault and retrying it is harmless — it fails every time and
   * the final error propagates. Three attempts, then throw.
   */
  private async recordSubmissionWithRetry(
    mediaJobId: string,
    promptId: string,
    signal: AbortSignal
  ): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { error } = await this.client.rpc('record_media_submission', {
        p_job_id: mediaJobId,
        p_prompt_id: promptId,
      });
      if (!error) return;
      lastError = new Error(`record_media_submission failed: ${error.message}`);
      if (attempt < 2) await this.sleep(200, signal);
    }
    throw lastError;
  }

  /**
   * Poll ComfyUI for completion while extending the PGMQ lease, so a render
   * longer than the initial visibility timeout is not claimed twice.
   *
   * In parallel, the job row is re-read every statusCheckIntervalMs: if the
   * customer cancelled the job, this worker interrupts its own ComfyUI
   * prompt (the adapter's interrupt is targeted — it removes a pending
   * prompt from the queue, or POSTs /interrupt only when this prompt is
   * the running one) and aborts the poll. The returned cancelObserved flag
   * lets the caller settle the message as a cancellation instead of a
   * failure or a completion.
   */
  private async pollWithLease(
    adapter: ComfyUIAdapter,
    promptId: string,
    msgId: bigint,
    mediaJobId: string,
    signal: AbortSignal
  ): Promise<{ result: Awaited<ReturnType<ComfyUIAdapter['pollHistory']>>; cancelObserved: boolean }> {
    // Extend the lease in the background while polling.
    const leaseTimer = setInterval(() => {
      this.queue.setVisibility(msgId, this.visibilityTimeoutSeconds).catch((err: unknown) => {
        console.error(JSON.stringify({
          service: 'media-worker',
          errorCode: 'LEASE_EXTEND_ERROR',
          message: (err as Error).message,
        }));
      });
    }, Math.floor(this.visibilityTimeoutSeconds / 2) * 1000);
    // Do not hold the process open on this timer alone.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (leaseTimer as any).unref?.();

    // The poll runs on a derived signal so a customer cancellation can
    // stop it without aborting the worker itself; the worker's own abort
    // (shutdown) is forwarded unchanged.
    const pollController = new AbortController();
    const forwardAbort = () => pollController.abort();
    if (signal.aborted) {
      pollController.abort();
    } else {
      signal.addEventListener('abort', forwardAbort, { once: true });
    }

    let cancelObserved = false;
    const statusTimer = setInterval(() => {
      void (async () => {
        if (cancelObserved) return;
        if ((await this.loadJobStatus(mediaJobId)) !== 'cancelled') return;
        cancelObserved = true;
        // Best-effort and targeted: stop this prompt consuming GPU time,
        // then stop polling. If the interrupt fails, the render may still
        // finish in ComfyUI — its result is discarded by the caller's
        // pre-completion recheck, never delivered.
        await adapter.interrupt(promptId, signal).catch(() => undefined);
        pollController.abort();
      })();
    }, this.statusCheckIntervalMs);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (statusTimer as any).unref?.();

    try {
      const result = await adapter.pollHistory(promptId, pollController.signal, this.maxWaitMs);
      return { result, cancelObserved };
    } finally {
      clearInterval(leaseTimer);
      clearInterval(statusTimer);
      signal.removeEventListener('abort', forwardAbort);
    }
  }

  /**
   * M2: reconcile interrupted jobs on startup.
   *
   * Any job row in `processing` with a stored `prompt_id` is a render that
   * may still be alive in ComfyUI from before the restart. Reconcile each
   * against /history and /queue BEFORE polling for new work:
   * - completed in history  -> collect the result (fetch, upload, complete)
   * - error in history      -> archive as failed (visible, auditable)
   * - still pending/running -> leave it; the redelivered queue message is
   *                            adopted by processJob's prompt_id check
   * - absent from both      -> archive as MEDIA_PROMPT_LOST. This is the
   *                            "never silently resubmit" rule: a prompt
   *                            ComfyUI has no record of is failed loudly,
   *                            not re-rendered as if nothing happened.
   */
  protected async recoverInterruptedJobs(signal: AbortSignal): Promise<void> {
    let rows: MediaJobRow[] | null;
    try {
      const { data, error } = await this.client
        .from('media_generation_jobs')
        .select('id, organization_id, kind, status, prompt, params, prompt_id, attempts, result_path, pgmq_msg_id')
        .eq('status', 'processing')
        .not('prompt_id', 'is', null);
      if (error) throw new Error(error.message);
      rows = data as MediaJobRow[];
    } catch (err: unknown) {
      console.error(JSON.stringify({
        service: 'media-worker',
        errorCode: 'RECOVERY_LIST_ERROR',
        message: (err as Error).message,
      }));
      return;
    }

    if (!rows || rows.length === 0) {
      console.log(JSON.stringify({ service: 'media-worker', status: 'recovery-clean' }));
      // The armed-unrecorded scan is independent of the prompt_id
      // scan: a clean prompt_id scan must not skip it.
      await this.recoverArmedUnrecordedJobs(signal);
      return;
    }

    console.log(JSON.stringify({
      service: 'media-worker',
      status: 'recovery-start',
      interruptedJobs: rows.length,
    }));

    const adapter = this.adapterFactory();

    for (const jobRow of rows) {
      if (signal.aborted) break;
      // Lane discipline applies to recovery too: a platform job in
      // processing carries the provider's external id in prompt_id, and
      // reconciling it against ComfyUI would archive it as lost. It is
      // the platform executor's job to reconcile, not this worker's.
      if (isPlatformMediaJob(jobRow)) {
        console.log(JSON.stringify({
          service: 'media-worker',
          status: 'recovery-skipped-foreign',
          jobId: jobRow.id,
          capability: VIDEO_CAPABILITY_KEY,
        }));
        continue;
      }
      const promptId = jobRow.prompt_id as string;
      const logBase = { service: 'media-worker', jobId: jobRow.id, promptId };

      try {
        const peek = await adapter.peekHistory(promptId, signal);

        if (peek.found && peek.status === 'completed' && peek.output) {
          console.log(JSON.stringify({ ...logBase, status: 'recovery-completed' }));
          // Recovery has no measured latency; the render predates this worker.
          const completion = await this.completeRender(jobRow, peek.output, signal, 0);
          if (!completion.delivered) {
            console.log(JSON.stringify({
              ...logBase,
              status: 'recovery-screening-settled',
              screeningOutcome: completion.screeningOutcome,
            }));
          }
          continue;
        }

        if (peek.found && peek.status === 'error') {
          console.log(JSON.stringify({ ...logBase, status: 'recovery-error' }));
          const { error: archiveError } = await this.client.rpc('archive_media_failed_job', {
            p_msg_id: String(jobRow.pgmq_msg_id),
            p_media_job_id: jobRow.id,
            p_error_code: mapToArchiveCode('MEDIA_EXECUTION_ERROR'),
            p_provider_error_detail: (peek.errorDetail || 'ComfyUI execution error').slice(0, 512),
          });
          if (archiveError) {
            // Not swallowed: the job stays 'processing' and the next
            // restart's recovery pass retries the archive.
            console.error(JSON.stringify({
              ...logBase,
              errorCode: 'RECOVERY_ARCHIVE_ERROR',
              message: archiveError.message,
            }));
          }
          continue;
        }

        if (peek.found && peek.status === 'pending') {
          // Finalizing in history; the redelivered queue message adopts it.
          console.log(JSON.stringify({ ...logBase, status: 'recovery-pending-adopt' }));
          continue;
        }

        // Not in history: confirm it is not still queued/running in ComfyUI.
        const qState = await adapter.checkQueue(promptId, signal);
        if (qState.isPending || qState.isRunning) {
          console.log(JSON.stringify({ ...logBase, status: 'recovery-alive-adopt' }));
          continue;
        }

        // Genuinely lost: ComfyUI has no record. Fail loudly — never silently
        // resubmit work the render farm cannot account for.
        console.error(JSON.stringify({ ...logBase, status: 'recovery-lost' }));
        const { error: lostArchiveError } = await this.client.rpc('archive_media_failed_job', {
          p_msg_id: String(jobRow.pgmq_msg_id),
          p_media_job_id: jobRow.id,
          p_error_code: mapToArchiveCode('MEDIA_PROMPT_LOST'),
          p_provider_error_detail: 'ComfyUI has no record of prompt_id after worker restart; not resubmitted',
        });
        if (lostArchiveError) {
          console.error(JSON.stringify({
            ...logBase,
            errorCode: 'RECOVERY_ARCHIVE_ERROR',
            message: lostArchiveError.message,
          }));
        }
      } catch (err: unknown) {
        console.error(JSON.stringify({
          ...logBase,
          errorCode: 'RECOVERY_JOB_ERROR',
          message: (err as Error).message,
        }));
      }
    }

    await this.recoverArmedUnrecordedJobs(signal);

    console.log(JSON.stringify({ service: 'media-worker', status: 'recovery-done' }));
  }

  /**
   * F4: armed-but-unrecorded jobs. A job in 'processing' with a
   * preserved submission attempt and NO prompt_id sits in the crash
   * window between the arm and the record: ComfyUI may hold a render
   * we cannot name, and no discovery by identity exists. Route each
   * one to submission_uncertain at startup, so no later path —
   * including a redelivery racing this scan — can mistake it for
   * fresh work. Platform-lane jobs are skipped: their reconciliation
   * is the platform executor's.
   */
  private async recoverArmedUnrecordedJobs(signal: AbortSignal): Promise<void> {
    try {
      const { data: armedRows, error: armedError } = await this.client
        .from('media_generation_jobs')
        .select('id, organization_id, kind, status, prompt, params, prompt_id, attempts, result_path, pgmq_msg_id, submission_attempt')
        .eq('status', 'processing')
        .is('prompt_id', null)
        .not('submission_attempt', 'is', null);
      if (armedError) throw new Error(armedError.message);
      for (const row of (armedRows ?? []) as MediaJobRow[]) {
        if (signal.aborted) break;
        if (isPlatformMediaJob(row)) continue;
        if (!submissionAttemptFromPersisted(row.submission_attempt)) continue;
        await this.enterSubmissionUncertain(
          row.id,
          'worker restart found an armed submission attempt with no recorded prompt_id; ComfyUI may already hold the render',
        ).catch((err: unknown) => {
          console.error(JSON.stringify({
            service: 'media-worker',
            errorCode: 'RECOVERY_UNCERTAIN_ERROR',
            jobId: row.id,
            message: (err as Error).message,
          }));
        });
      }
    } catch (err: unknown) {
      console.error(JSON.stringify({
        service: 'media-worker',
        errorCode: 'RECOVERY_ARMED_SCAN_ERROR',
        message: (err as Error).message,
      }));
    }
  }

  /**
   * Shared completion flow: fetch output bytes, run the screening stage
   * when it applies, upload to the private media bucket, mark the job
   * complete. Used by both the live path (with measured GPU seconds) and
   * recovery (0 — the render predates this worker).
   *
   * Screening sits exactly here because this is the one point where the
   * artifact exists and is not yet delivered: after fetchOutputBytes,
   * before the deliverable upload and complete_media_job. It runs
   * through the common gate (media-screening-gate.ts) — the same
   * contract the platform lane's executor passes through — so both
   * media paths share one screening disposition policy. A 'deliver'
   * verdict (the organization's screening flag is off, the artifact
   * passed, or no screening service is configured) leaves the flow
   * byte-for-byte the original; a 'settled' verdict means the gate
   * parked (held) or dead-lettered (quarantined) the job and settled
   * its queue message inside the database.
   */
  private async completeRender(
    jobRow: MediaJobRow,
    output: MediaOutputInfo,
    signal: AbortSignal,
    gpuSeconds: number
  ): Promise<MediaCompletionResult> {
    const adapter = this.adapterFactory();
    const fileBytes = await adapter.fetchOutputBytes(output, signal);

    if (this.screeningGate) {
      const gate = await this.screeningGate.screenBeforeDelivery(
        {
          id: jobRow.id,
          organizationId: jobRow.organization_id,
          kind: jobRow.kind,
          pgmqMsgId: jobRow.pgmq_msg_id ?? null,
        },
        fileBytes
      );
      if (gate.action === 'settled') {
        return { delivered: false, screeningOutcome: gate.outcome };
      }
      // Deliver: screening does not apply, or the artifact passed and
      // the outcome is recorded; delivery proceeds unchanged.
    }

    const storagePath = deliverableArtifactKey(jobRow.organization_id, jobRow.id, jobRow.kind);

    const { error: uploadError } = await this.client.storage
      .from('media')
      .upload(storagePath, fileBytes, {
        contentType: jobRow.kind === 'video' ? 'video/mp4' : 'image/png',
        upsert: true,
      });

    if (uploadError) {
      throw new Error(`Storage upload failed: ${uploadError.message}`);
    }

    // The completion record is the job's terminal state: if this RPC
    // fails and the caller still treated the job as delivered, it would
    // delete the queue message and strand the job in 'processing' with
    // an uploaded artifact and no path forward until a restart's
    // recovery scan. Throw instead — the live path archives the job
    // visibly, the recovery path logs and leaves it for the next pass.
    const { error: completeError } = await this.client.rpc('complete_media_job', {
      p_job_id: jobRow.id,
      p_result_path: storagePath,
      p_gpu_seconds: gpuSeconds,
    });
    if (completeError) {
      throw new Error(`complete_media_job failed: ${completeError.message}`);
    }

    return { delivered: true };
  }

  private async archiveFailed(
    jobId: string,
    msgId: bigint,
    errorCode: string,
    errorDetail: string
  ): Promise<void> {
    try {
      if (jobId) {
        const { error } = await this.client.rpc('archive_media_failed_job', {
          p_msg_id: msgId.toString(),
          p_media_job_id: jobId,
          p_error_code: mapToArchiveCode(errorCode),
          p_provider_error_detail: errorDetail,
        });
        if (error) {
          // Never swallow silently: an un-archived failure leaves the job
          // stuck in a non-terminal state with no queue message.
          console.error(JSON.stringify({
            service: 'media-worker',
            errorCode: 'ARCHIVE_RPC_ERROR',
            jobId,
            message: error.message,
          }));
        }
      }
      await this.queue.deleteJob(msgId);
    } catch {
      // Swallowed: best-effort archive
    }
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  }
}
