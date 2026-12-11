/** One generation's live status. The media job row IS the live state: the worker
 * owns every transition, so unlike the private-service path there is nothing to
 * poll and nothing to write back. Ownership is creator-scoped — another
 * member's job is indistinguishable from an unknown id. */
import { NextResponse } from 'next/server';
import { chatContext, isUuid, PRIVATE_HEADERS } from '@/lib/chat/request';
import { projectJob, studioClients, studioNotConfigured } from '@/lib/create/media-studio';
import { createError, failure, publicImage } from '@/lib/create/request';

export const dynamic = 'force-dynamic';

export async function GET(request: Request, { params }: { params: Promise<{ imageId: string }> }) {
  const { imageId } = await params;
  if (!isUuid(imageId)) return createError(404, 'NOT_FOUND', 'Not found.');
  const ctx = await chatContext(request);
  if (ctx instanceof NextResponse) return ctx;
  try {
    const clients = await studioClients();
    if (!clients) return failure(studioNotConfigured());
    const job = await clients.service.getMediaJob(ctx.tenant.organizationId, imageId, {
      createdBy: ctx.userId,
    });
    if (!job) return createError(404, 'NOT_FOUND', 'Not found.');
    return NextResponse.json({ image: publicImage(projectJob(job)) }, { headers: PRIVATE_HEADERS });
  } catch (e) { return failure(e); }
}
