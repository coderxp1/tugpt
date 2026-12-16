/**
 * @file media-submission-lifecycle.ts
 * @description The F4 submission lifecycle gate (ChatGPT review
 * ruling): the flag-before-submit sequence is MANDATORY for every
 * potentially billable external submission, not an operational
 * mitigation an operator must remember to apply.
 *
 * The mandated sequence, and where each step lives in the media layer:
 *
 *   1. AUTHORIZE org + user — the enqueue path (submit_media_job:
 *      membership check, feature-flag gate) and the executor's
 *      fail-closed audit hook, both BEFORE anything below runs.
 *   2. RESERVE the allowance — submit_media_job's quota check +
 *      reserve-by-job-row, atomically with the enqueue, in one
 *      database transaction. The job row IS the media layer's
 *      reservation (see AGENT6-F4-ENFORCEMENT.md for how this
 *      composes with migration 041's entitlement reservations at
 *      integration).
 *   3. PERSIST the submission intent and its idempotency identity —
 *      begin_media_submission records the rendered attempt.
 *   4. ATOMICALLY transition the reservation to
 *      reconciliation-pending — the SAME durable write as step 3:
 *      the attempt is stamped `submissionState:
 *      'reconciliation_pending'` / `reconciliationPending: true` by
 *      the begin RPC's single row update. There is no instant at
 *      which the intent exists without the pending stamp, and no
 *      path may submit against an unstamped attempt.
 *   5. ONLY THEN permit the provider submission — through
 *      submitOnce() below, which is the only sanctioned way to invoke
 *      a billable submit against an armed attempt, and which can fire
 *      at most once per arm.
 *   6. PERSIST the provider outcome — record_media_submission before
 *      any polling (bounded retries in the executors).
 *   7. RECONCILE exactly once — an outcome that cannot be recorded
 *      moves the job to submission_uncertain; reconciliation
 *      (provider-history discovery where the provider supports it,
 *      otherwise explicit human resolution) is the only way forward.
 *
 * armSubmission() is steps 3+4 with verification: it performs the
 * begin write, then RE-READS the job and refuses (throws
 * SubmissionLifecycleError, provider never called) unless the
 * persisted attempt carries the reconciliation-pending stamp and the
 * exact idempotency identity that was armed. A port that silently
 * failed to persist the arm therefore cannot produce a submission.
 *
 * RETRY POLICY (stated here because this module is where it is
 * enforced): a provider WITHOUT idempotency support or a reliable
 * status lookup gives no safe way to distinguish "never accepted"
 * from "accepted, acknowledgement lost". An ambiguous submit outcome
 * (transport failure, unreadable success response, unrecorded
 * external id) therefore NEVER triggers an automatic paid retry —
 * not in-process, not on queue redelivery, not on worker restart.
 * Every such path routes to submission_uncertain and reconciliation.
 * The only second submission a job can ever receive is the explicit,
 * audited resubmit_authorized resolution
 * (resolve_media_submission_uncertain), which is a human act, never
 * an automatic one. A plain expired 041-style reservation stays
 * non-consumable (F2): nothing in this module revives, extends, or
 * consumes an expired hold — the media job row has no TTL, and the
 * pending stamp exists precisely so that no TTL-style sweeper may
 * auto-release a possibly-billed submission at integration time.
 */
import type { MediaJobRow, MediaSubmissionAttempt } from './platform-media-jobs.js';

export const SUBMISSION_STATE_RECONCILIATION_PENDING = 'reconciliation_pending' as const;

export class SubmissionLifecycleError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'SubmissionLifecycleError';
  }
}

/** The durable-write seam the gate needs (satisfied by PlatformMediaJobsPort and by the ComfyUI worker's RPC adapter). */
export interface SubmissionArmPort {
  beginSubmission(jobId: string, attempt: MediaSubmissionAttempt): Promise<void>;
  getJob(jobId: string): Promise<MediaJobRow | null>;
}

/**
 * A verified armed submission: the ONLY token submitOnce() accepts.
 * Minted exclusively by armSubmission() after the persisted attempt
 * has been re-read and found stamped reconciliation-pending with the
 * armed idempotency identity. Single-use by construction.
 */
export interface ArmedSubmission {
  readonly jobId: string;
  readonly idempotencyIdentity: string;
  readonly attemptNo: number | null;
  consumed: boolean;
}

/** The idempotency identity for one attempt of one job, when the caller supplies none. */
export function defaultIdempotencyIdentity(jobId: string, attemptNo: number | null): string {
  return `media-job:${jobId}:${attemptNo ?? 1}`;
}

/**
 * Steps 3+4 of the mandated sequence, verified: persist the intent
 * and idempotency identity with the reconciliation-pending transition
 * in the same durable write, then re-read and prove the stamp landed.
 * Throws (SubmissionLifecycleError, or the port's own error from the
 * begin write) BEFORE any provider call when anything is off — the
 * caller must treat a throw here as "the provider was never called".
 */
export async function armSubmission(
  port: SubmissionArmPort,
  jobId: string,
  attempt: MediaSubmissionAttempt,
): Promise<ArmedSubmission> {
  const idempotencyIdentity = attempt.idempotencyIdentity
    ?? attempt.correlationId
    ?? defaultIdempotencyIdentity(jobId, null);
  await port.beginSubmission(jobId, {
    ...attempt,
    submissionState: SUBMISSION_STATE_RECONCILIATION_PENDING,
    reconciliationPending: true,
    idempotencyIdentity,
  });
  const persisted = await port.getJob(jobId);
  const persistedAttempt = persisted?.submissionAttempt ?? null;
  if (
    !persistedAttempt
    || persistedAttempt.submissionState !== SUBMISSION_STATE_RECONCILIATION_PENDING
    || persistedAttempt.reconciliationPending !== true
    || persistedAttempt.idempotencyIdentity !== idempotencyIdentity
  ) {
    throw new SubmissionLifecycleError(
      'SUBMISSION_ARM_UNVERIFIED',
      'the submission intent was written but the persisted attempt does not carry the '
      + 'reconciliation-pending stamp with the armed idempotency identity; refusing to submit',
    );
  }
  return {
    jobId,
    idempotencyIdentity,
    attemptNo: persistedAttempt.attemptNo ?? null,
    consumed: false,
  };
}

/**
 * Step 5: invoke the billable submit exactly once for an armed
 * attempt. The token is consumed BEFORE the submit runs, so neither
 * a throw inside the submit nor a second call site can ever produce
 * a second provider submission from the same arm. Reusing a consumed
 * token is a programming error and throws without calling anything.
 */
export async function submitOnce<T>(
  armed: ArmedSubmission,
  submit: () => Promise<T>,
): Promise<T> {
  if (armed.consumed) {
    throw new SubmissionLifecycleError(
      'SUBMISSION_ALREADY_CONSUMED',
      `the armed submission for job ${armed.jobId} was already consumed; `
      + 'a second provider submission requires a new arm under an explicit resubmit authorization',
    );
  }
  armed.consumed = true;
  return submit();
}

/**
 * True when a persisted attempt is an armed-but-unrecorded submission:
 * intent + reconciliation-pending stamp present, no external id
 * recorded. Every resume path must route such a job to reconciliation
 * (submission_uncertain), NEVER to a fresh submission — this is the
 * crash window between steps 4 and 6, detected from durable state.
 */
export function isArmedUnrecorded(job: Pick<MediaJobRow, 'promptId' | 'submissionAttempt'>): boolean {
  const attempt = job.submissionAttempt;
  return job.promptId == null
    && attempt != null
    && attempt.submissionState === SUBMISSION_STATE_RECONCILIATION_PENDING
    && attempt.reconciliationPending === true;
}
