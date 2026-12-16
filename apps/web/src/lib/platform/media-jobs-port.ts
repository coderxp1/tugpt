/**
 * MediaJobsPort over the public media RPCs (migration 20260927000001),
 * for hosts that hold a trusted server-side client (the sso-control
 * client in web). enqueue is the thin public wrapper over
 * private.enqueue_media_job: it membership-checks the user and applies
 * the media_generation feature gate inside the database, so a caller
 * cannot enqueue for an organization the user is not a member of, nor
 * while the capability flag is off.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  reconciliationFromPersisted, submissionAttemptFromPersisted,
  type MediaJobRow, type MediaJobsPort,
} from './media-bridge';
import {
  assertMediaPromptAllowed,
  mediaPromptFilterConfigFromEnv,
} from '@/lib/media-api/prompt-filter';

interface RpcRow { job_id?: unknown; already_exists?: unknown; pgmq_msg_id?: unknown }

function toRow(d: Record<string, unknown>): MediaJobRow {
  return {
    id: String(d.id),
    organizationId: String(d.organization_id),
    createdBy: String(d.created_by ?? d.requested_by ?? ''),
    status: String(d.status),
    prompt: String(d.prompt ?? ''),
    params: (d.params && typeof d.params === 'object' ? d.params : {}) as Record<string, unknown>,
    promptId: typeof d.prompt_id === 'string' ? d.prompt_id : null,
    pgmqMsgId: typeof d.pgmq_msg_id === 'number' ? d.pgmq_msg_id : null,
    progressPercent: typeof d.progress_percent === 'number' ? d.progress_percent : null,
    progressStage: typeof d.progress_stage === 'string' ? d.progress_stage : null,
    // Through the mapping seams (media-bridge.ts): the persisted
    // JSONB mixes the executor's camelCase writes with SQL's
    // snake_case merges — a raw cast reads the SQL-written fields
    // (authorized_resubmit, attempted_at, last_attempt_at, …) back
    // as undefined.
    submissionAttempt: submissionAttemptFromPersisted(d.submission_attempt),
    reconciliation: reconciliationFromPersisted(d.reconciliation),
  };
}

export function createMediaJobsPort(db: SupabaseClient): MediaJobsPort {
  return {
    async enqueue(input) {
      // The same pre-submission prompt filter the customer media API
      // applies (media-api/prompt-filter.ts): an agent-submitted video
      // prompt must not bypass the moderation minimum bar just because
      // it enters through the platform lane instead of MediaApiService.
      // Throws MediaPromptBlockedError before any database call.
      assertMediaPromptAllowed(input.prompt, mediaPromptFilterConfigFromEnv());
      const { data, error } = await db.rpc('enqueue_media_job', {
        p_user_id: input.userId,
        p_organization_id: input.organizationId,
        p_kind: 'video',
        p_prompt: input.prompt,
        p_params: input.params,
        p_idempotency_key: input.idempotencyKey ?? null,
      });
      if (error) throw new Error(`enqueue_media_job failed: ${error.message}`);
      const row = (Array.isArray(data) ? data[0] : data) as RpcRow | null;
      if (!row || typeof row.job_id !== 'string') throw new Error('enqueue_media_job returned no job');
      return {
        jobId: row.job_id,
        alreadyExists: row.already_exists === true,
        pgmqMsgId: typeof row.pgmq_msg_id === 'number' ? row.pgmq_msg_id : null,
      };
    },
    async getJob(jobId) {
      const { data, error } = await db.from('media_generation_jobs').select('*').eq('id', jobId).maybeSingle();
      if (error) throw new Error(`media job read failed: ${error.message}`);
      if (!data) return null;
      return toRow(data as Record<string, unknown>);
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
      if (error) throw new Error(`begin_media_submission failed: ${error.message}`);
    },
    async recordSubmission(jobId, externalId) {
      const { error } = await db.rpc('record_media_submission', { p_job_id: jobId, p_prompt_id: externalId });
      if (error) throw new Error(`record_media_submission failed: ${error.message}`);
    },
    async markSubmissionUncertain(jobId, detail) {
      const { error } = await db.rpc('mark_media_submission_uncertain', {
        p_job_id: jobId, p_detail: detail ?? null,
      });
      if (error) throw new Error(`mark_media_submission_uncertain failed: ${error.message}`);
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
      if (error) throw new Error(`record_media_reconciliation failed: ${error.message}`);
    },
    async resolveSubmissionUncertain(jobId, resolution) {
      const { error } = await db.rpc('resolve_media_submission_uncertain', {
        p_job_id: jobId,
        p_resolution: resolution.resolution,
        p_actor: resolution.actor,
        p_note: resolution.note ?? null,
        p_discovered_prompt_id: resolution.resolution === 'reconciled' ? resolution.discoveredPromptId : null,
      });
      if (error) throw new Error(`resolve_media_submission_uncertain failed: ${error.message}`);
    },
    async listUncertainJobs(limit) {
      const { data, error } = await db.from('media_generation_jobs')
        .select('*')
        .eq('status', 'submission_uncertain')
        .order('submission_uncertain_at', { ascending: true })
        .limit(Math.max(1, Math.min(limit, 25)));
      if (error) throw new Error(`uncertain media job read failed: ${error.message}`);
      return ((data ?? []) as Record<string, unknown>[]).map(toRow);
    },
    async listResolvedJobs(limit) {
      const { data, error } = await db.from('media_generation_jobs')
        .select('*')
        .eq('status', 'processing')
        .not('uncertainty_resolution', 'is', null)
        .order('updated_at', { ascending: true })
        .limit(Math.max(1, Math.min(limit, 25)));
      if (error) throw new Error(`resolved media job read failed: ${error.message}`);
      return ((data ?? []) as Record<string, unknown>[]).map(toRow)
        .filter((r) => r.status === 'processing');
    },
    async recordProgress(jobId, progressPercent, progressStage) {
      const { error } = await db.rpc('record_media_progress', {
        p_job_id: jobId, p_progress_percent: progressPercent, p_progress_stage: progressStage,
      });
      if (error) throw new Error(`record_media_progress failed: ${error.message}`);
    },
    async recordResultMetadata(jobId, metadata) {
      const { error } = await db.rpc('record_media_result_metadata', { p_job_id: jobId, p_metadata: metadata });
      if (error) throw new Error(`record_media_result_metadata failed: ${error.message}`);
    },
    async complete(jobId, resultPath) {
      const { error } = await db.rpc('complete_media_job', { p_job_id: jobId, p_result_path: resultPath });
      if (error) throw new Error(`complete_media_job failed: ${error.message}`);
    },
    async archiveFailed(msgId, jobId, errorCode, detail) {
      const { error } = await db.rpc('archive_media_failed_job', {
        p_msg_id: msgId, p_media_job_id: jobId, p_error_code: errorCode, p_provider_error_detail: detail ?? null,
      });
      if (error) throw new Error(`archive_media_failed_job failed: ${error.message}`);
    },
  };
}
