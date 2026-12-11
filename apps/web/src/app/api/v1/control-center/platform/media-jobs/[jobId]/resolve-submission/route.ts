import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminSupabaseClient } from '@tugpt/database';
import { createMediaJobsPort } from '@/lib/platform/media-jobs-port';
import type { MediaUncertaintyResolution } from '@/lib/platform/media-bridge';
import { errorResponse } from '@/lib/platform/route-helpers';

// Operator surface (proxy-gated by CONTROL_CENTER_TOKEN); never cached.
export const dynamic = 'force-dynamic';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST — resolve a media job stuck in submission_uncertain (migration
 * 20261129000017, paul 2026-12-10 §2). This is the ONLY way out of
 * that state, and it is deliberately a human act: the executor's
 * recovery, retry and restart paths all stop at the state.
 *
 * Body: {
 *   resolution: 'reconciled' | 'resubmit_authorized' | 'abandoned',
 *   actor: string,               // who is authorizing this (recorded)
 *   note?: string,               // REQUIRED for resubmit_authorized
 *   discoveredPromptId?: string, // REQUIRED for reconciled
 * }
 *
 * 'reconciled' records the provider id reconciliation discovered and
 * returns the job to processing (it will be polled, never
 * resubmitted). 'resubmit_authorized' permits exactly one new billable
 * submission, with the note as its audit record. 'abandoned' closes
 * the job as cancelled; nothing is ever submitted for it again.
 */
export async function POST(request: Request, ctx: { params: Promise<{ jobId: string }> }) {
  const { jobId } = await ctx.params;
  if (!UUID_REGEX.test(jobId)) {
    return errorResponse(400, 'INVALID_REQUEST', 'jobId must be a UUID');
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return errorResponse(400, 'INVALID_REQUEST', 'Request body must be valid JSON');
  }

  const resolution = body['resolution'];
  const actor = body['actor'];
  const note = body['note'];
  const discoveredPromptId = body['discoveredPromptId'];
  if (resolution !== 'reconciled' && resolution !== 'resubmit_authorized' && resolution !== 'abandoned') {
    return errorResponse(400, 'INVALID_REQUEST', "resolution must be 'reconciled', 'resubmit_authorized' or 'abandoned'");
  }
  if (typeof actor !== 'string' || actor.trim() === '') {
    return errorResponse(400, 'INVALID_REQUEST', 'actor is required (the resolution is recorded under this identity)');
  }
  if (note !== undefined && typeof note !== 'string') {
    return errorResponse(400, 'INVALID_REQUEST', 'note must be a string');
  }
  if (resolution === 'resubmit_authorized' && (typeof note !== 'string' || note.trim() === '')) {
    return errorResponse(400, 'INVALID_REQUEST', 'resubmit_authorized requires a note recording the authorization');
  }
  if (resolution === 'reconciled' && (typeof discoveredPromptId !== 'string' || discoveredPromptId.trim() === '')) {
    return errorResponse(400, 'INVALID_REQUEST', 'reconciled requires the discoveredPromptId found in provider history');
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    return errorResponse(503, 'NOT_CONFIGURED', 'platform storage is not configured');
  }
  const jobs = createMediaJobsPort(createAdminSupabaseClient(url, key) as unknown as SupabaseClient);

  const job = await jobs.getJob(jobId).catch(() => null);
  if (!job) {
    return errorResponse(404, 'NOT_FOUND', 'media job not found');
  }
  if (job.status !== 'submission_uncertain') {
    return errorResponse(409, 'INVALID_MEDIA_JOB_STATE', 'only a submission_uncertain job can be resolved');
  }

  const input: MediaUncertaintyResolution = resolution === 'reconciled'
    ? { resolution, actor, note: note as string | undefined, discoveredPromptId: discoveredPromptId as string }
    : resolution === 'resubmit_authorized'
      ? { resolution, actor, note: note as string }
      : { resolution, actor, note: note as string | undefined };

  try {
    await jobs.resolveSubmissionUncertain(jobId, input);
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    if (message.includes('MEDIA_JOB_NOT_FOUND')) return errorResponse(404, 'NOT_FOUND', 'media job not found');
    if (message.includes('INVALID_MEDIA_JOB_STATE') || message.includes('MEDIA_SUBMISSION_ALREADY_RECORDED')) {
      return errorResponse(409, 'INVALID_MEDIA_JOB_STATE', 'the job is no longer in the uncertain state');
    }
    if (message.includes('INVALID_MEDIA_PARAMS')) return errorResponse(400, 'INVALID_REQUEST', message);
    return errorResponse(500, 'INTERNAL', 'Something went wrong');
  }

  const resolved = await jobs.getJob(jobId).catch(() => null);
  return NextResponse.json({
    jobId,
    status: resolved?.status ?? null,
    promptId: resolved?.promptId ?? null,
  });
}
