/**
 * @file media-screening-gate.ts
 * @description The COMMON pre-delivery screening gate: the one contract
 * every media delivery path passes through after an artifact exists and
 * before it is delivered.
 *
 * Two delivery paths consume it:
 *
 *   - the ComfyUI lane (MediaWorker.completeRender) — FLUX images and
 *     WAN video rendered on the GPU host;
 *   - the platform lane (platform-media-executor's finishWithUrl) —
 *     provider-rendered video (HeyGen) downloaded through the egress
 *     proxy for ingest.
 *
 * Before this module existed, the screening stage (media-screening.ts)
 * was wired only into the ComfyUI lane: a platform-lane video was
 * delivered with no screening stage at all, even for an organization
 * that had opted in. The gate is the shared seam both lanes now call,
 * so the screening contract — flag gating, band policy, recording, and
 * the held/quarantine settlement semantics of record_media_screening —
 * is identical no matter which engine produced the artifact.
 *
 * The gate is deliberately thin. MediaScreeningService decides (and
 * returns null when the organization's screening flag is off — the
 * default for every organization); the ScreeningArtifactSink persists
 * (each lane supplies its own: the persistence mechanics differ, the
 * contract does not). The gate owns only the disposition policy:
 *
 *   no decision (flag off) -> deliver; the sink is never touched and
 *                             the classifier was never invoked.
 *   pass                   -> record the outcome (best-effort: a
 *                             recording failure is logged, never
 *                             blocking — the artifact WAS screened and
 *                             passed; the row is audit, not a gate),
 *                             then deliver.
 *   review band / stage    -> preserve the bytes at the job's screening
 *   unavailable               key (never the deliverable key), then
 *                             record; the record RPC parks the job
 *                             'held' and settles its queue message.
 *                             Settled: the caller must NOT deliver,
 *                             complete, or settle the message again.
 *   quarantine             -> record only (the RPC dead-letters the
 *                             job through the archive path); the bytes
 *                             are discarded — never uploaded anywhere.
 *                             Settled, as above.
 *
 * A sink failure on a settled path (preserve or record) THROWS: the
 * caller fails the job through its normal failure path rather than
 * delivering an artifact screening condemned or could not clear. An
 * artifact an organization opted to screen is never delivered
 * unscreened, and never delivered after a hold/quarantine decision
 * whose recording failed.
 *
 * REPRESENTATION LIMIT (binding, as in media-screening.ts): this is
 * automated image screening — one binary classifier's signal over a
 * still image or sampled video frames. It is NOT comprehensive content
 * moderation: no violence, text, audio or child-safety detection, no
 * context or intent. Nothing built on this gate may present it as more
 * than that.
 */

import {
  MediaScreeningService,
  type ScreeningDecision,
  type ScreeningOutcomeCode,
} from './media-screening.js';

/** The job identity the gate needs — every lane's job row carries these. */
export interface ScreeningGateJob {
  readonly id: string;
  readonly organizationId: string;
  readonly kind: 'image' | 'video';
  /** The claimed queue message id, when the lane's row carries one. */
  readonly pgmqMsgId: number | string | null;
}

/**
 * The one legal non-deliverable key for a job's artifact:
 * <org>/<job>.screening.<ext>. record_media_screening enforces exactly
 * this shape (P3M15), and complete_media_job accepts only the
 * deliverable key, so an artifact preserved here can never be recorded
 * as a job result or signed for download.
 */
export function screeningArtifactKey(organizationId: string, jobId: string, kind: 'image' | 'video'): string {
  return `${organizationId}/${jobId}.screening.${kind === 'video' ? 'mp4' : 'png'}`;
}

/** The deliverable key the media RPCs require: <org>/<job>.<ext>. */
export function deliverableArtifactKey(organizationId: string, jobId: string, kind: 'image' | 'video'): string {
  return `${organizationId}/${jobId}.${kind === 'video' ? 'mp4' : 'png'}`;
}

export function mediaContentType(kind: 'image' | 'video'): string {
  return kind === 'video' ? 'video/mp4' : 'image/png';
}

export interface ScreeningRecordInput {
  readonly jobId: string;
  readonly msgId: number | string | null;
  readonly decision: ScreeningDecision;
  /** The screening key the bytes were preserved at; null for pass/quarantine. */
  readonly artifactPath: string | null;
}

/**
 * A lane's persistence seam for the gate. Implementations must throw on
 * failure (the gate's fail-closed policy depends on it) and must record
 * through record_media_screening — the one way a screening outcome is
 * recorded (migration 20261129000019).
 */
export interface ScreeningArtifactSink {
  /** Upload the bytes to the job's screening key; resolves to that key. */
  preserveScreeningArtifact(job: ScreeningGateJob, bytes: Uint8Array): Promise<string>;
  /** Record the decision via record_media_screening. Throws on RPC failure. */
  recordScreening(input: ScreeningRecordInput): Promise<void>;
}

export type ScreeningGateResult =
  /** Screening does not apply, or the artifact passed: deliver exactly as the lane always has. */
  | { readonly action: 'deliver' }
  /**
   * The job is settled by the screening record (parked 'held', or
   * dead-lettered as quarantined) and its queue message is settled
   * inside the database: the caller must not deliver, complete, or
   * settle the message again.
   */
  | { readonly action: 'settled'; readonly outcome: ScreeningOutcomeCode };

/** The port the delivery paths depend on (the gate class implements it; tests stub it). */
export interface MediaScreeningGatePort {
  screenBeforeDelivery(job: ScreeningGateJob, bytes: Uint8Array): Promise<ScreeningGateResult>;
}

export interface MediaScreeningGateOptions {
  /**
   * Structured log sink. Events: {kind:'record-error', jobId, message}
   * (pass-band recording failure — logged, never blocking),
   * {kind:'held', jobId, outcome, score} and {kind:'quarantined',
   * jobId, score} for settled outcomes.
   */
  readonly log?: (event: Record<string, unknown>) => void;
}

function defaultLog(event: Record<string, unknown>): void {
  console.log(JSON.stringify({ service: 'media-screening-gate', ...event }));
}

export class MediaScreeningGate implements MediaScreeningGatePort {
  private readonly log: (event: Record<string, unknown>) => void;

  constructor(
    private readonly service: MediaScreeningService,
    private readonly sink: ScreeningArtifactSink,
    options?: MediaScreeningGateOptions
  ) {
    this.log = options?.log ?? defaultLog;
  }

  async screenBeforeDelivery(
    job: ScreeningGateJob,
    bytes: Uint8Array
  ): Promise<ScreeningGateResult> {
    const decision = job.kind === 'image'
      ? await this.service.screenImage(job.organizationId, bytes)
      : await this.service.screenVideo(job.organizationId, bytes);
    if (!decision) {
      // The organization's screening flag is off (the default): the
      // classifier was never invoked and delivery is unchanged.
      return { action: 'deliver' };
    }
    const settled = await this.applyDecision(job, decision, bytes);
    return settled
      ? { action: 'settled', outcome: decision.outcome }
      : { action: 'deliver' };
  }

  /**
   * Persist a decision through the sink and report whether the job is
   * settled (NOT delivered). The semantics are the ones the ComfyUI
   * lane established in Batch 05; both lanes now share them by
   * construction.
   */
  private async applyDecision(
    job: ScreeningGateJob,
    decision: ScreeningDecision,
    bytes: Uint8Array
  ): Promise<boolean> {
    const recordInput = (artifactPath: string | null): ScreeningRecordInput => ({
      jobId: job.id,
      msgId: job.pgmqMsgId,
      decision,
      artifactPath,
    });

    if (decision.band === 'pass') {
      try {
        await this.sink.recordScreening(recordInput(null));
      } catch (err) {
        this.log({
          kind: 'record-error',
          jobId: job.id,
          message: err instanceof Error ? err.message : 'unknown error',
        });
      }
      return false;
    }

    if (decision.outcome === 'MEDIA_SCREENING_QUARANTINED') {
      // Record only: the RPC dead-letters and archives the message.
      // The bytes are discarded — never uploaded anywhere. A record
      // failure throws, so the caller fails the job through its normal
      // failure path instead of delivering a condemned artifact.
      await this.sink.recordScreening(recordInput(null));
      this.log({ kind: 'quarantined', jobId: job.id, score: decision.score });
      return true;
    }

    // HELD (review band) or UNAVAILABLE (the stage could not run):
    // preserve the bytes at the screening key, then record; the RPC
    // parks the job 'held' and settles its queue message. Preserve or
    // record failure throws for the same fail-closed reason.
    const artifactPath = await this.sink.preserveScreeningArtifact(job, bytes);
    await this.sink.recordScreening(recordInput(artifactPath));
    this.log({
      kind: 'held',
      jobId: job.id,
      outcome: decision.outcome,
      score: decision.score,
    });
    return true;
  }
}

// ---------------------------------------------------------------------------
// Supabase sink: the binding for lanes whose client is a Supabase-shaped
// client (the ComfyUI worker's admin/scoped client shape). The platform
// lane builds its sink from its jobs port + store instead — same
// contract, different mechanics.
// ---------------------------------------------------------------------------

export interface ScreeningSupabaseLikeClient {
  rpc(
    name: string,
    args: Record<string, unknown>
  ): Promise<{ data: unknown; error: { message: string } | null }>;
  storage: {
    from(bucket: string): {
      upload(
        path: string,
        bytes: Uint8Array,
        options: { contentType: string; upsert: boolean }
      ): Promise<{ error: { message: string } | null }>;
    };
  };
}

export const MEDIA_BUCKET_NAME = 'media';

export function createSupabaseScreeningSink(
  client: ScreeningSupabaseLikeClient,
  bucket: string = MEDIA_BUCKET_NAME
): ScreeningArtifactSink {
  return {
    async preserveScreeningArtifact(job, bytes) {
      const path = screeningArtifactKey(job.organizationId, job.id, job.kind);
      const { error } = await client.storage.from(bucket).upload(path, bytes, {
        contentType: mediaContentType(job.kind),
        upsert: true,
      });
      if (error) {
        // The 'Storage upload failed' prefix is load-bearing: callers
        // map it onto their storage error code.
        throw new Error(`Storage upload failed: ${error.message}`);
      }
      return path;
    },
    async recordScreening(input) {
      const { error } = await client.rpc('record_media_screening', {
        p_job_id: input.jobId,
        p_msg_id: input.msgId,
        p_outcome: input.decision.outcome,
        p_band: input.decision.band,
        p_score: input.decision.score,
        p_model: input.decision.model,
        p_artifact_path: input.artifactPath,
      });
      if (error) {
        throw new Error(`Screening record failed: ${error.message}`);
      }
    },
  };
}
