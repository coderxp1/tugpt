/**
 * @file media-submission-lifecycle.ts
 * @description The F4 submission lifecycle gate — the web copy of the
 * worker module (apps/worker/src/media-submission-lifecycle.ts). The
 * two implementations must not diverge: the sequence, the stamp, the
 * verification and the retry policy are identical.
 *
 * The mandated sequence for every potentially billable external
 * submission (ChatGPT review ruling — flag BEFORE submit, never an
 * operational mitigation):
 *   1. AUTHORIZE org + user (enqueue gates + the executor's
 *      fail-closed audit hook).
 *   2. RESERVE the allowance (submit_media_job: quota check +
 *      reserve-by-job-row + enqueue, one database transaction; the
 *      job row IS the media layer's reservation).
 *   3. PERSIST the submission intent and its idempotency identity
 *      (begin_media_submission).
 *   4. ATOMICALLY transition the reservation to
 *      reconciliation-pending — the SAME durable write as step 3:
 *      the attempt is stamped `submissionState:
 *      'reconciliation_pending'` / `reconciliationPending: true`.
 *   5. ONLY THEN permit the provider submission — through
 *      submitOnce(), at most once per arm.
 *   6. PERSIST the provider outcome (record_media_submission).
 *   7. RECONCILE exactly once — an unrecordable outcome moves the
 *      job to submission_uncertain; reconciliation or an explicit
 *      human resolution is the only way forward.
 *
 * armSubmission() performs steps 3+4 and VERIFIES by re-reading the
 * job: unless the persisted attempt carries the stamp and the armed
 * identity, it throws and the provider is never called.
 *
 * RETRY POLICY: a provider without idempotency or a reliable status
 * lookup makes an ambiguous submit outcome indistinguishable from an
 * accepted one, so ambiguous outcomes NEVER trigger an automatic
 * paid retry — not in-process, not on redelivery, not on restart.
 * The only second submission is the explicit, audited
 * resubmit_authorized resolution. A plain expired entitlement
 * reservation stays non-consumable (F2): nothing here revives or
 * consumes an expired hold.
 */
import type { MediaJobRow, MediaSubmissionAttempt } from './media-bridge';

export const SUBMISSION_STATE_RECONCILIATION_PENDING = 'reconciliation_pending' as const;

export class SubmissionLifecycleError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'SubmissionLifecycleError';
  }
}

/** The durable-write seam the gate needs (satisfied by the web media jobs port). */
export interface SubmissionArmPort {
  beginSubmission(jobId: string, attempt: MediaSubmissionAttempt): Promise<void>;
  getJob(jobId: string): Promise<MediaJobRow | null>;
}

/** A verified armed submission: the ONLY token submitOnce() accepts. Single-use by construction. */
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
 * Steps 3+4 of the mandated sequence, verified. Throws BEFORE any
 * provider call when the arm does not land exactly as armed — the
 * caller treats a throw here as "the provider was never called".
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
 * a throw inside the submit nor a second call site can produce a
 * second provider submission from the same arm.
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
 * True when a persisted attempt is an armed-but-unrecorded
 * submission: intent + reconciliation-pending stamp present, no
 * external id recorded. Every resume path routes such a job to
 * reconciliation, NEVER to a fresh submission.
 */
export function isArmedUnrecorded(job: Pick<MediaJobRow, 'promptId' | 'submissionAttempt'>): boolean {
  const attempt = job.submissionAttempt;
  return job.promptId == null
    && attempt != null
    && attempt.submissionState === SUBMISSION_STATE_RECONCILIATION_PENDING
    && attempt.reconciliationPending === true;
}
