/**
 * F4 submission lifecycle gate (media-submission-lifecycle.ts):
 * the flag-before-submit sequence as a unit.
 *
 *   - armSubmission persists intent + idempotency identity with the
 *     reconciliation-pending stamp in ONE write, then verifies by
 *     re-reading: a port whose write did not land (or landed without
 *     the stamp / with a different identity) produces NO token and
 *     the provider submit is never invoked.
 *   - submitOnce fires at most once per arm, consuming the token
 *     BEFORE the submit runs (a throwing submit cannot be retried
 *     through the same token).
 *   - isArmedUnrecorded recognizes exactly the crash window between
 *     the arm and the outcome record.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  armSubmission, isArmedUnrecorded, submitOnce, SubmissionLifecycleError,
  type SubmissionArmPort,
} from '../src/media-submission-lifecycle';
import type { MediaJobRow, MediaSubmissionAttempt } from '../src/platform-media-jobs';

const JOB = '10000000-0000-4000-8000-000000000001';

const ATTEMPT: MediaSubmissionAttempt = {
  endpointId: 'ep-1', toolName: 'create_video_agent', capability: 'video.generate',
  args: { prompt: 'a bakery at dawn' },
  correlationId: `tugpt:${JOB}:1:0123456789abcdef`,
};

function rowOf(attempt: MediaSubmissionAttempt | null): MediaJobRow {
  return {
    id: JOB, organizationId: 'org-1', createdBy: 'u-1', status: 'processing',
    prompt: 'a bakery at dawn', params: {}, promptId: null, pgmqMsgId: 42,
    progressPercent: null, progressStage: null,
    submissionAttempt: attempt, reconciliation: null,
  };
}

/** A port that persists exactly what begin_media_submission persists (caller keys + server keys). */
function persistingPort() {
  let stored: MediaSubmissionAttempt | null = null;
  const port: SubmissionArmPort = {
    beginSubmission: async (_jobId, attempt) => {
      stored = { ...attempt, attemptedAt: '2026-12-15T00:00:00.000Z', attemptNo: 1, authorizedResubmit: false };
    },
    getJob: async () => rowOf(stored),
  };
  return { port, stored: () => stored };
}

describe('armSubmission — the atomic flag-before-submit transition', () => {
  it('stamps reconciliation-pending + identity in the same write that records intent, and verifies by re-read', async () => {
    const { port, stored } = persistingPort();
    const armed = await armSubmission(port, JOB, ATTEMPT);
    expect(stored()).toMatchObject({
      submissionState: 'reconciliation_pending',
      reconciliationPending: true,
      idempotencyIdentity: ATTEMPT.correlationId, // the correlation identity wins when present
      endpointId: 'ep-1',
    });
    expect(armed.idempotencyIdentity).toBe(ATTEMPT.correlationId);
    expect(armed.attemptNo).toBe(1);
    expect(armed.consumed).toBe(false);
  });

  it('derives the job-and-attempt identity when no correlation identity exists', async () => {
    const { port, stored } = persistingPort();
    const { correlationId: _drop, ...noCorrelation } = ATTEMPT;
    const armed = await armSubmission(port, JOB, noCorrelation);
    expect(armed.idempotencyIdentity).toBe(`media-job:${JOB}:1`);
    expect(stored()?.idempotencyIdentity).toBe(`media-job:${JOB}:1`);
  });

  it('crash BEFORE the transition (begin write fails): no token, the submit is never invoked', async () => {
    const port: SubmissionArmPort = {
      beginSubmission: async () => { throw new Error('database unavailable'); },
      getJob: async () => rowOf(null),
    };
    const submit = vi.fn(async () => 'submitted');
    await expect((async () => {
      const armed = await armSubmission(port, JOB, ATTEMPT);
      return submitOnce(armed, submit);
    })()).rejects.toThrow('database unavailable');
    expect(submit).not.toHaveBeenCalled();
  });

  it('arm write that does not persist the stamp: refuses with SUBMISSION_ARM_UNVERIFIED, submit never invoked', async () => {
    // A port that accepts the write but drops the F4 fields (the
    // silent-no-op failure the re-read exists to catch).
    const port: SubmissionArmPort = {
      beginSubmission: async () => undefined,
      getJob: async () => rowOf({ ...ATTEMPT, attemptNo: 1 }),
    };
    const submit = vi.fn(async () => 'submitted');
    await expect((async () => {
      const armed = await armSubmission(port, JOB, ATTEMPT);
      return submitOnce(armed, submit);
    })()).rejects.toMatchObject({ code: 'SUBMISSION_ARM_UNVERIFIED' });
    expect(submit).not.toHaveBeenCalled();
  });

  it('arm write that persists a DIFFERENT identity: refuses, submit never invoked', async () => {
    const port: SubmissionArmPort = {
      beginSubmission: async () => undefined,
      getJob: async () => rowOf({
        ...ATTEMPT, attemptNo: 1,
        submissionState: 'reconciliation_pending', reconciliationPending: true,
        idempotencyIdentity: 'media-job:someone-else:1',
      }),
    };
    await expect(armSubmission(port, JOB, ATTEMPT))
      .rejects.toBeInstanceOf(SubmissionLifecycleError);
  });
});

describe('submitOnce — exactly one provider submission per arm', () => {
  it('a second invocation throws WITHOUT calling the provider again, even after a successful first submit', async () => {
    const { port } = persistingPort();
    const armed = await armSubmission(port, JOB, ATTEMPT);
    const submit = vi.fn(async () => 'ok');
    await expect(submitOnce(armed, submit)).resolves.toBe('ok');
    await expect(submitOnce(armed, submit))
      .rejects.toMatchObject({ code: 'SUBMISSION_ALREADY_CONSUMED' });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('the token is consumed BEFORE the submit runs: a throwing submit cannot be retried through it', async () => {
    const { port } = persistingPort();
    const armed = await armSubmission(port, JOB, ATTEMPT);
    const submit = vi.fn(async () => { throw new Error('socket reset'); });
    await expect(submitOnce(armed, submit)).rejects.toThrow('socket reset');
    await expect(submitOnce(armed, submit))
      .rejects.toMatchObject({ code: 'SUBMISSION_ALREADY_CONSUMED' });
    expect(submit).toHaveBeenCalledTimes(1); // ambiguous outcome: no automatic paid retry
  });
});

describe('isArmedUnrecorded — the crash window between arm and record', () => {
  it('true only for a stamped attempt with no recorded external id', () => {
    const stamped = {
      ...ATTEMPT, submissionState: 'reconciliation_pending' as const, reconciliationPending: true,
    };
    expect(isArmedUnrecorded({ promptId: null, submissionAttempt: stamped })).toBe(true);
    expect(isArmedUnrecorded({ promptId: 'vid-1', submissionAttempt: stamped })).toBe(false);
    expect(isArmedUnrecorded({ promptId: null, submissionAttempt: ATTEMPT })).toBe(false);
    expect(isArmedUnrecorded({ promptId: null, submissionAttempt: null })).toBe(false);
  });
});
