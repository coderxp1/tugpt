// GET  /api/v1/media/review/held/:jobId — one held artifact, for review.
// POST /api/v1/media/review/held/:jobId — decide it: release or reject.
//
// The decision endpoint of the held-artifact review workflow (see
// lib/media-api/review-service.ts for the authorization, transition
// and audit discipline). Body: { decision: 'release' | 'reject',
// reason: string } — the reason is required and becomes part of the
// append-only audit record.
//
// Status mapping: an unknown id, another organization's job, and a job
// that is not held all answer 404 HELD_JOB_NOT_FOUND, so existence
// never leaks across tenants; a job decided between read and write
// answers 409 REVIEW_CONFLICT; a non-reviewer answers 403
// REVIEW_FORBIDDEN. As with the list route, the media_generation
// feature gate deliberately does not apply (see the list route).

import { NextResponse } from 'next/server';
import { defaultLogger } from '@tugpt/observability';
import { crossOriginMutationResponse } from '@/lib/http/mutations';
import { createAuthenticatedServerClient } from '@/lib/supabase/server';
import { createAdminSupabaseClient } from '@tugpt/database';
import { AuthService } from '@tugpt/auth';
import {
  MediaReviewError,
  MediaReviewService,
  type MediaReviewDecision,
} from '@/lib/media-api/review-service';
import type { ApiError } from '@/lib/media-api/types';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function errorResponse(status: number, code: string, message: string) {
  const body: ApiError = { error: { code, message } };
  return NextResponse.json(body, { status });
}

function reviewErrorResponse(err: unknown) {
  if (err instanceof MediaReviewError) {
    switch (err.code) {
      case 'REVIEW_FORBIDDEN':
        return errorResponse(403, err.code, err.message);
      case 'HELD_JOB_NOT_FOUND':
        return errorResponse(404, err.code, err.message);
      case 'REVIEW_CONFLICT':
      case 'REVIEW_ARTIFACT_MISSING':
        return errorResponse(409, err.code, err.message);
      case 'REVIEW_REASON_REQUIRED':
        return errorResponse(400, err.code, err.message);
      case 'REVIEW_AUDIT_FAILED':
        return errorResponse(500, err.code, err.message);
    }
  }
  return null;
}

async function resolveReviewContext(request: Request) {
  const rawTenantId = request.headers.get('x-tenant-id');
  const supabase = await createAuthenticatedServerClient();
  const authService = new AuthService(supabase);
  const user = await authService.getCurrentUser();
  if (!user) {
    return { error: errorResponse(401, 'UNAUTHENTICATED', 'Authentication required') };
  }
  const activeTenant = await authService.resolveTenantContext(user.id, rawTenantId);
  if (!activeTenant) {
    return { error: errorResponse(403, 'FORBIDDEN', 'No active organization found') };
  }
  const adminClient = createAdminSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
  return {
    user,
    organizationId: activeTenant.organizationId,
    reviewService: new MediaReviewService(adminClient),
  };
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ jobId: string }> }
) {
  const requestId = request.headers.get('x-request-id') || `req-${Date.now()}`;

  try {
    const { jobId } = await params;
    if (!UUID_REGEX.test(jobId)) {
      return errorResponse(400, 'INVALID_UUID', 'Invalid job ID format');
    }

    const ctx = await resolveReviewContext(request);
    if ('error' in ctx) return ctx.error;

    const item = await ctx.reviewService.getHeldJob(ctx.organizationId, ctx.user.id, jobId);
    if (!item) {
      return errorResponse(404, 'HELD_JOB_NOT_FOUND', 'Held media job not found');
    }
    return NextResponse.json({ item });
  } catch (err) {
    const mapped = reviewErrorResponse(err);
    if (mapped) return mapped;
    defaultLogger.error('Held media detail failed', err as Error, { requestId });
    return errorResponse(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ jobId: string }> }
) {
  // CSRF/origin guard first: no session, DB, storage or review-service
  // work for a cross-origin or non-JSON mutation.
  const csrf = crossOriginMutationResponse(request);
  if (csrf) return csrf;

  const requestId = request.headers.get('x-request-id') || `req-${Date.now()}`;

  try {
    const { jobId } = await params;
    if (!UUID_REGEX.test(jobId)) {
      return errorResponse(400, 'INVALID_UUID', 'Invalid job ID format');
    }

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return errorResponse(400, 'INVALID_REQUEST', 'Request body must be valid JSON');
    }

    const decision = body['decision'];
    if (decision !== 'release' && decision !== 'reject') {
      return errorResponse(400, 'INVALID_REQUEST', "decision must be 'release' or 'reject'");
    }
    const reason = body['reason'];
    if (reason !== undefined && typeof reason !== 'string') {
      return errorResponse(400, 'INVALID_REQUEST', 'reason must be a string');
    }

    const ctx = await resolveReviewContext(request);
    if ('error' in ctx) return ctx.error;

    const result = await ctx.reviewService.decideHeldJob(
      ctx.organizationId,
      ctx.user.id,
      jobId,
      decision as MediaReviewDecision,
      (reason as string | undefined) ?? ''
    );

    return NextResponse.json(result);
  } catch (err) {
    const mapped = reviewErrorResponse(err);
    if (mapped) return mapped;
    defaultLogger.error('Held media decision failed', err as Error, { requestId });
    return errorResponse(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}
