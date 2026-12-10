import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * @file meeting-intelligence-queue-adapter.ts
 * @description SPIKE (2026-12-09): the pgmq adapter for a future
 * `meeting_intelligence` queue, in the exact shape of
 * transcription-queue-adapter.ts — same verbs, same shapes, same error
 * style, because the runbooks and operational queries already speak
 * that vocabulary.
 *
 * The RPCs it calls (`read_meeting_intelligence_jobs`,
 * `delete_meeting_intelligence_job`,
 * `set_meeting_intelligence_job_visibility`) DO NOT EXIST YET. They are
 * the contract a substrate migration would provide, mirroring the
 * transcription queue's RPCs (20260905000001): the read RPC reconciles
 * the job row's attempt count with pgmq's read_ct and refuses to hand
 * back a job that already finished, so a stale message cannot become a
 * second transcription submission. Nothing in this spike creates the
 * queue or the RPCs, and nothing constructs this adapter outside
 * tests — it is here so the follow-up slice starts from a reviewed
 * contract instead of a blank file.
 */

export interface MeetingIntelligenceQueueMessage {
  msgId: bigint;
  readCt: number;
  payload: Record<string, unknown>;
  enqueuedAt: string;
  vt: string;
}

/**
 * Default lease. An attempt waits on Gladia for up to 300s (the
 * transcription worker's bound), so the lease must not expire mid-wait
 * and hand the job to a second worker while the first is still
 * legitimately polling — the same reasoning as
 * TRANSCRIPTION_DEFAULT_VISIBILITY_SECONDS, at meeting scale.
 */
export const MEETING_DEFAULT_VISIBILITY_SECONDS = 360;

export class MeetingQueueReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MeetingQueueReadError';
  }
}

export class MeetingIntelligencePgmqAdapter {
  constructor(private client: SupabaseClient) {}

  async readJobs(
    limit = 1,
    visibilityTimeoutSeconds = MEETING_DEFAULT_VISIBILITY_SECONDS
  ): Promise<MeetingIntelligenceQueueMessage[]> {
    const { data, error } = await this.client.rpc('read_meeting_intelligence_jobs', {
      p_visibility_timeout_seconds: visibilityTimeoutSeconds,
      p_limit: limit,
    });

    if (error) {
      throw new MeetingQueueReadError(error.message);
    }
    if (!data || (Array.isArray(data) && data.length === 0)) {
      return [];
    }

    const rows = Array.isArray(data) ? data : [data];
    return rows.map((row: Record<string, unknown>) => ({
      msgId: BigInt(row.msg_id as string | number),
      readCt: row.read_ct as number,
      payload: row.payload as Record<string, unknown>,
      enqueuedAt: row.enqueued_at as string,
      vt: row.vt as string,
    }));
  }

  async deleteJob(msgId: bigint): Promise<boolean> {
    const { data, error } = await this.client.rpc('delete_meeting_intelligence_job', {
      p_msg_id: msgId.toString(),
    });
    if (error) {
      throw new MeetingQueueReadError(error.message);
    }
    return data === true;
  }

  async setVisibility(msgId: bigint, visibilityTimeoutSeconds: number): Promise<boolean> {
    const { data, error } = await this.client.rpc('set_meeting_intelligence_job_visibility', {
      p_msg_id: msgId.toString(),
      p_visibility_timeout_seconds: visibilityTimeoutSeconds,
    });
    if (error) {
      throw new MeetingQueueReadError(error.message);
    }
    return data === true;
  }
}
