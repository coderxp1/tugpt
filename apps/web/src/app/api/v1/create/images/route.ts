/**
 * Create > Images. GET: the caller's own history plus whether generation is
 * available. POST: submit one generation to the platform media lane.
 * The organization always comes from the session, never from the request body.
 *
 * Consolidated onto the media capability (paul 2026-12-10): submissions go
 * through MediaApiService → submit_media_job → media_jobs, so the
 * media_generation flag, the explicit-limits guard, the per-lane quota and
 * the one-active-job rule apply here exactly as on every media surface.
 * History is creator-scoped: the studio stays owner-private even though
 * media jobs are organization-scoped.
 */
import { randomInt } from 'node:crypto';
import { NextResponse } from 'next/server';
import { isSameOriginMutation, readJsonRecord } from '@/lib/http/mutations';
import { chatContext, PRIVATE_HEADERS } from '@/lib/chat/request';
import {
  IMAGE_SIZES,
  isImageSize,
  projectJob,
  studioAvailability,
  studioClients,
  studioNotConfigured,
} from '@/lib/create/media-studio';
import { createError, failure, publicImage, validPrompt } from '@/lib/create/request';

export const dynamic = 'force-dynamic';

const HISTORY_LIMIT = 24;

export async function GET(request: Request) {
  const ctx = await chatContext(request);
  if (ctx instanceof NextResponse) return ctx;
  try {
    const clients = await studioClients();
    if (!clients) {
      return NextResponse.json({
        service: { configured: false, available: false },
        sizes: IMAGE_SIZES,
        images: [],
      }, { headers: PRIVATE_HEADERS });
    }
    const organizationId = ctx.tenant.organizationId;
    const [availability, history] = await Promise.all([
      studioAvailability(clients, organizationId),
      clients.service.listMediaJobs(organizationId, 'all', 1, HISTORY_LIMIT, {
        kind: 'image',
        createdBy: ctx.userId,
      }),
    ]);
    return NextResponse.json({
      // CONF-1/N2: availability only; the image model name stays on the server.
      service: availability,
      sizes: IMAGE_SIZES,
      images: history.jobs.map((job) => publicImage(projectJob(job))),
    }, { headers: PRIVATE_HEADERS });
  } catch (e) { return failure(e); }
}

export async function POST(request: Request) {
  if (!isSameOriginMutation(request)) return createError(403, 'INVALID_ORIGIN', 'Invalid origin.');
  let body: Record<string, unknown>;
  try { body = await readJsonRecord(request, ['prompt', 'size', 'seed']); } catch { return createError(400, 'INVALID_REQUEST', 'Invalid request.'); }
  const prompt = validPrompt(body.prompt);
  if (!prompt) return createError(400, 'INVALID_PROMPT', 'Describe the image in 1 to 1000 characters.');
  if (!isImageSize(body.size)) return createError(400, 'INVALID_SIZE', 'Choose square, landscape or portrait.');
  let seed: number;
  if (body.seed === undefined) seed = randomInt(0, 2147483647);
  else if (typeof body.seed === 'number' && Number.isInteger(body.seed) && body.seed >= 0 && body.seed <= 2147483647) seed = body.seed;
  else return createError(400, 'INVALID_SEED', 'Seed must be a whole number from 0 to 2147483647.');

  const ctx = await chatContext(request);
  if (ctx instanceof NextResponse) return ctx;
  try {
    const clients = await studioClients();
    if (!clients) return failure(studioNotConfigured());
    const organizationId = ctx.tenant.organizationId;
    // The same feature gate every media surface runs; the RPC re-checks
    // the flag atomically, this only shapes the customer answer.
    const availability = await studioAvailability(clients, organizationId);
    if (!availability.configured) return failure(studioNotConfigured());
    const { width, height } = IMAGE_SIZES[body.size];
    const job = await clients.service.submitMediaJob(organizationId, ctx.userId, {
      kind: 'image',
      prompt,
      params: { width, height, seed },
    });
    return NextResponse.json(
      { image: publicImage(projectJob(job)) },
      { status: 202, headers: PRIVATE_HEADERS }
    );
  } catch (e) { return failure(e); }
}
