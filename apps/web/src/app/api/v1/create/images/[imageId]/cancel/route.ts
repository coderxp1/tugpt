/** Cancel a queued or running generation the caller owns. Terminal jobs are
 * returned as they are; a job that reaches a terminal state while the cancel
 * is in flight is answered with its final state, not an error. */
import { NextResponse } from 'next/server';
import { isSameOriginMutation } from '@/lib/http/mutations';
import { chatContext, isUuid, PRIVATE_HEADERS } from '@/lib/chat/request';
import { projectJob, studioClients, studioNotConfigured } from '@/lib/create/media-studio';
import { TERMINAL_STATUSES } from '@/lib/media-api/types';
import { createError, failure, publicImage } from '@/lib/create/request';

export const dynamic = 'force-dynamic';

export async function POST(request: Request, { params }: { params: Promise<{ imageId: string }> }) {
  if (!isSameOriginMutation(request)) return createError(403, 'INVALID_ORIGIN', 'Invalid origin.');
  const { imageId } = await params;
  if (!isUuid(imageId)) return createError(404, 'NOT_FOUND', 'Not found.');
  const ctx = await chatContext(request);
  if (ctx instanceof NextResponse) return ctx;
  const org = ctx.tenant.organizationId;
  const scope = { createdBy: ctx.userId };
  try {
    const clients = await studioClients();
    if (!clients) return failure(studioNotConfigured());
    const job = await clients.service.getMediaJob(org, imageId, scope);
    if (!job) return createError(404, 'NOT_FOUND', 'Not found.');
    if (TERMINAL_STATUSES.has(job.status)) {
      return NextResponse.json({ image: publicImage(projectJob(job)) }, { headers: PRIVATE_HEADERS });
    }
    let next;
    try {
      next = await clients.service.cancelMediaJob(org, ctx.userId, imageId, 'Cancelled by user', scope);
    } catch (e) {
      // The job finished between the read and the cancel (P3M11): answer
      // with its final state rather than surfacing a state conflict.
      if ((e as { code?: string } | null | undefined)?.code !== 'P3M11') throw e;
      next = await clients.service.getMediaJob(org, imageId, scope);
    }
    if (!next) return createError(404, 'NOT_FOUND', 'Not found.');
    return NextResponse.json({ image: publicImage(projectJob(next)) }, { headers: PRIVATE_HEADERS });
  } catch (e) { return failure(e); }
}
