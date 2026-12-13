// Held-artifact review service: the operator workflow behind the
// automated screening stage's `held` state (migration 20261129000019).
//
// A job lands in `held` when its generated artifact screened into the
// review band — or could not be screened at all — and the pipeline
// preserved the bytes at the job's screening key
// (<org>/<job>.screening.<ext>) in the private `media` bucket. Held is
// terminal for the pipeline: nothing delivers, completes or retries a
// held job. This service is the way out, and it is a human act:
//
//   release — the preserved artifact is copied to the deliverable key
//             and the job completes with that key as its result_path,
//             so the owner sees it through the ordinary media surfaces
//             (org-scoped reads + service-minted signed URLs). The
//             screening-key object is left in place as evidence.
//   reject  — the job dead-letters with MEDIA_SCREENING_REJECTED and
//             the reviewer's reason; no result_path is ever set, so
//             the artifact stays hidden. The screening-key object is
//             likewise preserved (retention is an operator decision,
//             not a side effect of rejection).
//
// AUTHORIZATION (enforced here, server-side, on every call): the
// reviewer must be a member of the JOB'S organization with role
// 'owner' or 'admin' — the same tier the membership RPCs treat as the
// organization's managers. A non-member, a plain member, and a
// reviewer from another organization all fail closed: list/get answer
// as if nothing existed for them (403 at the route), and a decision
// against another org's job answers 404, so existence never leaks
// across tenants.
//
// DECISION RECORD: every decision is recorded in the dedicated
// append-only `media_screening_reviews` table (migration
// 20261129000037) — organization, reviewer user id and role, decision,
// reason, the screening record that was judged, and the before/after
// states. The transition and the record are ONE transaction inside
// the SECURITY DEFINER RPC `review_media_screening_hold`, which
// re-verifies reviewer authorization server-side (owner/admin in the
// job's organization), locks the job row, requires `held`, performs
// the transition and inserts the review row atomically: if the record
// insert fails, the transition rolls back with it, so a decision
// never stands without its record. This service keeps its own
// pre-checks (reason, reviewer, org-scoped held fetch, artifact
// presence) so its error vocabulary is unchanged, and on release it
// performs the storage copy BEFORE the RPC call — the copy is inert
// until the RPC points the job row at the deliverable key, and the
// RPC verifies the supplied key against the canonical deliverable
// key it derives itself.
//
// REPRESENTATION LIMIT (binding, as everywhere in this pipeline): the
// screening that held these artifacts is automated image screening —
// one binary classifier's signal. A review decision is a human
// judgment about that signal, not a safety certification, and no
// surface may present either as comprehensive content moderation.

import type { TypedSupabaseClient } from '@tugpt/database';
import type { MediaJobKind, MediaScreeningBand } from './types';

const JOBS_TABLE = 'media_generation_jobs';
const MEMBERS_TABLE = 'organization_members';
const MEDIA_BUCKET = 'media';
/** The atomic decision RPC (migration 20261129000037). */
const REVIEW_RPC = 'review_media_screening_hold';

/** Roles allowed to review held artifacts in their own organization. */
export const MEDIA_REVIEWER_ROLES: readonly string[] = ['owner', 'admin'];

/** Row-level code stamped on a job a reviewer rejects (see the header). */
export const MEDIA_SCREENING_REJECTED_CODE = 'MEDIA_SCREENING_REJECTED';

export type MediaReviewDecision = 'release' | 'reject';

export type MediaReviewErrorCode =
  | 'REVIEW_FORBIDDEN'
  | 'HELD_JOB_NOT_FOUND'
  | 'REVIEW_CONFLICT'
  | 'REVIEW_REASON_REQUIRED'
  | 'REVIEW_ARTIFACT_MISSING'
  | 'REVIEW_AUDIT_FAILED';

export class MediaReviewError extends Error {
  constructor(
    readonly code: MediaReviewErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'MediaReviewError';
  }
}

export interface HeldMediaItem {
  id: string;
  organizationId: string;
  kind: MediaJobKind;
  status: string;
  prompt: string;
  createdBy: string | null;
  screeningOutcome: string | null;
  screeningBand: MediaScreeningBand | null;
  screeningScore: number | null;
  screeningModel: string | null;
  screeningArtifactPath: string | null;
  screeningAt: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface MediaReviewDecisionResult {
  jobId: string;
  decision: MediaReviewDecision;
  /** The status the decision moved the job to ('completed' | 'dead_lettered'). */
  status: string;
  /** Set on release: the deliverable key now recorded as the job's result_path. */
  resultPath: string | null;
}

const REVIEW_COLUMNS = `
  id, organization_id, kind, status, prompt, created_by,
  screening_outcome, screening_band, screening_score, screening_model,
  screening_artifact_path, screening_at,
  created_at, finished_at
`;

interface HeldJobRow extends Record<string, unknown> {
  id: string;
  organization_id: string;
  kind: MediaJobKind;
  status: string;
  prompt: string;
  created_by: string | null;
  screening_outcome: string | null;
  screening_band: MediaScreeningBand | null;
  screening_score: number | null;
  screening_model: string | null;
  screening_artifact_path: string | null;
  screening_at: string | null;
  created_at: string;
  finished_at: string | null;
  error_code: string | null;
  error_reason: string | null;
}

function toHeldItem(row: HeldJobRow): HeldMediaItem {
  return {
    id: row.id,
    organizationId: row.organization_id,
    kind: row.kind,
    status: row.status,
    prompt: row.prompt,
    createdBy: row.created_by ?? null,
    screeningOutcome: row.screening_outcome ?? null,
    screeningBand: row.screening_band ?? null,
    screeningScore: row.screening_score ?? null,
    screeningModel: row.screening_model ?? null,
    screeningArtifactPath: row.screening_artifact_path ?? null,
    screeningAt: row.screening_at ?? null,
    createdAt: row.created_at,
    finishedAt: row.finished_at ?? null,
  };
}

/** The deliverable key complete_media_job's discipline requires: <org>/<job>.<ext>. */
function deliverableKey(organizationId: string, jobId: string, kind: MediaJobKind): string {
  return `${organizationId}/${jobId}.${kind === 'video' ? 'mp4' : 'png'}`;
}

function contentTypeFor(kind: MediaJobKind): string {
  return kind === 'video' ? 'video/mp4' : 'image/png';
}

export class MediaReviewService {
  constructor(private admin: TypedSupabaseClient) {}

  /**
   * The reviewer gate: resolve the caller's role IN THE JOB'S
   * ORGANIZATION through the service-role client (never a
   * client-supplied claim) and require owner/admin. Any failure —
   * read error, no membership, insufficient role — is the same
   * REVIEW_FORBIDDEN, so the answer never distinguishes "not a
   * member" from "not senior enough".
   */
  private async requireReviewer(
    organizationId: string,
    reviewerUserId: string
  ): Promise<string> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (this.admin as any)
      .from(MEMBERS_TABLE)
      .select('role')
      .eq('organization_id', organizationId)
      .eq('user_id', reviewerUserId)
      .maybeSingle();

    const role = (data as { role?: unknown } | null)?.role;
    if (error || typeof role !== 'string' || !MEDIA_REVIEWER_ROLES.includes(role)) {
      throw new MediaReviewError(
        'REVIEW_FORBIDDEN',
        'the caller is not an authorized reviewer for this organization'
      );
    }
    return role;
  }

  /** Held jobs for the reviewer's own organization, newest hold first. */
  async listHeldJobs(
    organizationId: string,
    reviewerUserId: string
  ): Promise<HeldMediaItem[]> {
    await this.requireReviewer(organizationId, reviewerUserId);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (this.admin as any)
      .from(JOBS_TABLE)
      .select(REVIEW_COLUMNS)
      .eq('organization_id', organizationId)
      .eq('status', 'held')
      .order('screening_at', { ascending: false });

    if (error) {
      throw error;
    }
    return ((data ?? []) as HeldJobRow[]).map(toHeldItem);
  }

  /**
   * One held job in the reviewer's organization. Returns null for
   * unknown ids, other organizations' jobs, and jobs not in `held` —
   * the route answers 404 in all three cases.
   */
  async getHeldJob(
    organizationId: string,
    reviewerUserId: string,
    jobId: string
  ): Promise<HeldMediaItem | null> {
    await this.requireReviewer(organizationId, reviewerUserId);
    const row = await this.fetchHeldRow(organizationId, jobId);
    return row ? toHeldItem(row) : null;
  }

  private async fetchHeldRow(
    organizationId: string,
    jobId: string
  ): Promise<HeldJobRow | null> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (this.admin as any)
      .from(JOBS_TABLE)
      .select(`${REVIEW_COLUMNS}, error_code, error_reason`)
      .eq('id', jobId)
      .eq('organization_id', organizationId)
      .eq('status', 'held')
      .maybeSingle();

    if (error || !data) {
      return null;
    }
    return data as HeldJobRow;
  }

  /**
   * Decide one held job. `reason` is required — it is the "why" of the
   * audit record, and a decision without one is refused before any
   * state is read or written.
   */
  async decideHeldJob(
    organizationId: string,
    reviewerUserId: string,
    jobId: string,
    decision: MediaReviewDecision,
    reason: string
  ): Promise<MediaReviewDecisionResult> {
    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    if (trimmedReason === '') {
      throw new MediaReviewError(
        'REVIEW_REASON_REQUIRED',
        'a review decision requires a recorded reason'
      );
    }

    // Pre-check for this service's error vocabulary; the RPC
    // re-verifies authorization server-side and is the authority.
    await this.requireReviewer(organizationId, reviewerUserId);

    const job = await this.fetchHeldRow(organizationId, jobId);
    if (!job) {
      throw new MediaReviewError(
        'HELD_JOB_NOT_FOUND',
        'no held media job with this id in this organization'
      );
    }

    return decision === 'release'
      ? this.release(organizationId, reviewerUserId, job, trimmedReason)
      : this.reject(reviewerUserId, job, trimmedReason);
  }

  private async release(
    organizationId: string,
    reviewerUserId: string,
    job: HeldJobRow,
    reason: string
  ): Promise<MediaReviewDecisionResult> {
    if (!job.screening_artifact_path) {
      // A held job with no preserved artifact has nothing to deliver;
      // completing it would mint result URLs for bytes that do not
      // exist. Fail closed — the job stays held for investigation.
      throw new MediaReviewError(
        'REVIEW_ARTIFACT_MISSING',
        'the held job has no preserved screening artifact to release'
      );
    }

    const resultPath = deliverableKey(organizationId, job.id, job.kind);

    // 1. Copy the preserved bytes to the deliverable key. The copy is
    //    idempotent (upsert of the same job's bytes) and inert on its
    //    own: nothing can see the object until the decision RPC points
    //    the job row at it.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const storage = (this.admin as any).storage.from(MEDIA_BUCKET);
    const { data: bytes, error: downloadError } = await storage.download(
      job.screening_artifact_path
    );
    if (downloadError || !bytes) {
      throw new MediaReviewError(
        'REVIEW_ARTIFACT_MISSING',
        'the preserved screening artifact could not be read from private storage'
      );
    }
    const { error: uploadError } = await storage.upload(resultPath, bytes, {
      contentType: contentTypeFor(job.kind),
      upsert: true,
    });
    if (uploadError) {
      throw new Error(`Storage upload failed: ${uploadError.message}`);
    }

    // 2. The atomic decision: transition + append-only review record
    //    in one transaction inside the RPC, which verifies the copied
    //    key against the canonical deliverable key it derives itself.
    const decided = await this.callReviewRpc(reviewerUserId, job, 'release', reason, resultPath);
    return {
      jobId: job.id,
      decision: 'release',
      status: decided.status,
      resultPath: decided.resultPath,
    };
  }

  private async reject(
    reviewerUserId: string,
    job: HeldJobRow,
    reason: string
  ): Promise<MediaReviewDecisionResult> {
    // The RPC stamps the row: dead_lettered + MEDIA_SCREENING_REJECTED
    // + the reviewer's reason at the 512-char row discipline, and
    // records the full reason in the review record — atomically.
    const decided = await this.callReviewRpc(reviewerUserId, job, 'reject', reason, null);
    return { jobId: job.id, decision: 'reject', status: decided.status, resultPath: null };
  }

  /**
   * The one decision call. The RPC re-verifies everything server-side
   * (reviewer owner/admin in the job's org, job held, artifact and key
   * discipline on release) and performs transition + decision record
   * in a single transaction, so its failures leave the job held:
   *   42501  -> REVIEW_FORBIDDEN (the pre-check above normally catches
   *             this first; the RPC is the authority)
   *   P3M01  -> HELD_JOB_NOT_FOUND
   *   P3M11  -> REVIEW_CONFLICT (decided between our read and the call)
   *   P3M17  -> REVIEW_ARTIFACT_MISSING
   *   22023  -> REVIEW_REASON_REQUIRED
   *   anything else (e.g. the review-record insert failed) ->
   *             REVIEW_AUDIT_FAILED: the transaction rolled back, so
   *             no decision stands without its record.
   */
  private async callReviewRpc(
    reviewerUserId: string,
    job: HeldJobRow,
    decision: MediaReviewDecision,
    reason: string,
    resultPath: string | null
  ): Promise<{ status: string; resultPath: string | null }> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (this.admin as any).rpc(REVIEW_RPC, {
      p_job_id: job.id,
      p_reviewer_user_id: reviewerUserId,
      p_decision: decision,
      p_reason: reason,
      p_result_path: resultPath,
    });

    if (error) {
      const code = (error as { code?: string }).code;
      switch (code) {
        case '42501':
          throw new MediaReviewError(
            'REVIEW_FORBIDDEN',
            'the caller is not an authorized reviewer for this organization'
          );
        case 'P3M01':
          throw new MediaReviewError(
            'HELD_JOB_NOT_FOUND',
            'no held media job with this id in this organization'
          );
        case 'P3M11':
          throw new MediaReviewError(
            'REVIEW_CONFLICT',
            'the job is no longer held (already decided or state changed)'
          );
        case 'P3M17':
          throw new MediaReviewError(
            'REVIEW_ARTIFACT_MISSING',
            'the held job has no preserved screening artifact to release'
          );
        case '22023':
          throw new MediaReviewError(
            'REVIEW_REASON_REQUIRED',
            'a review decision requires a recorded reason'
          );
        default:
          throw new MediaReviewError(
            'REVIEW_AUDIT_FAILED',
            'the review decision could not be recorded; the job remains held'
          );
      }
    }

    const row = (Array.isArray(data) ? data[0] : data) as
      | { o_new_status?: unknown; o_result_path?: unknown }
      | undefined;
    if (!row || typeof row.o_new_status !== 'string') {
      throw new MediaReviewError(
        'REVIEW_AUDIT_FAILED',
        'the review decision could not be recorded; the job remains held'
      );
    }
    return {
      status: row.o_new_status,
      resultPath: typeof row.o_result_path === 'string' ? row.o_result_path : null,
    };
  }
}
