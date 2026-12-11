/**
 * The finished PNG, for the owner only. Delivery changed with the
 * consolidation: results live in the private `media` Storage bucket under
 * the job's canonical path, so this route redirects to a short-lived
 * signed URL (the same delivery the media result endpoint uses) instead
 * of proxying bytes from a private service's local disk. The signed URL
 * is minted only after the creator-scoped read has authorized the
 * caller, and the redirect itself is never cached.
 */
import { NextResponse } from 'next/server';
import { chatContext, isUuid, PRIVATE_HEADERS } from '@/lib/chat/request';
import { studioClients, studioNotConfigured, StudioError } from '@/lib/create/media-studio';
import { createError, failure } from '@/lib/create/request';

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
    if (job.status !== 'completed') {
      return failure(new StudioError(409, 'RESULT_NOT_READY', 'The image is not finished yet.'));
    }
    if (!job.resultPath) {
      return failure(new StudioError(410, 'RESULT_EXPIRED', 'This image has expired and is no longer stored.'));
    }
    const download = new URL(request.url).searchParams.get('download') === '1';
    const url = await clients.service.createResultSignedUrl(
      job.resultPath,
      download ? { downloadFileName: `tugpt-image-${imageId.slice(0, 8)}.png` } : undefined
    );
    return NextResponse.redirect(url, { status: 302, headers: PRIVATE_HEADERS });
  } catch (e) { return failure(e); }
}
