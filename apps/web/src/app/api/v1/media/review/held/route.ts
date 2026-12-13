// GET /api/v1/media/review/held — held-artifact review queue for the
// active organization.
//
// The reviewer surface behind the automated screening stage's `held`
// state (see lib/media-api/review-service.ts). Authorization is NOT
// mere membership: the service requires the caller's role in the
// organization to be owner or admin, resolved server-side on every
// call. A plain member answers 403 REVIEW_FORBIDDEN.
//
// Deliberately NOT behind the media_generation feature gate: the gate
// controls generation spend. Held artifacts already exist; disabling
// generation (e.g. during an incident) must not strand them beyond the
// reach of review.

import { NextResponse } from 'next/server';
import { defaultLogger } from '@tugpt/observability';
import { createAuthenticatedServerClient } from '@/lib/supabase/server';
import { createAdminSupabaseClient } from '@tugpt/database';
import { AuthService } from '@tugpt/auth';
import {
  MediaReviewError,
  MediaReviewService,
} from '@/lib/media-api/review-service';
import type { ApiError } from '@/lib/media-api/types';

function errorResponse(status: number, code: string, message: string) {
  const body: ApiError = { error: { code, message } };
  return NextResponse.json(body, { status });
}

export async function GET(request: Request) {
  const requestId = request.headers.get('x-request-id') || `req-${Date.now()}`;
  const rawTenantId = request.headers.get('x-tenant-id');

  try {
    const supabase = await createAuthenticatedServerClient();
    const authService = new AuthService(supabase);
    const user = await authService.getCurrentUser();

    if (!user) {
      return errorResponse(401, 'UNAUTHENTICATED', 'Authentication required');
    }

    const activeTenant = await authService.resolveTenantContext(user.id, rawTenantId);
    if (!activeTenant) {
      return errorResponse(403, 'FORBIDDEN', 'No active organization found');
    }

    const adminClient = createAdminSupabaseClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );
    const reviewService = new MediaReviewService(adminClient);
    const items = await reviewService.listHeldJobs(activeTenant.organizationId, user.id);

    return NextResponse.json({ items });
  } catch (err) {
    if (err instanceof MediaReviewError && err.code === 'REVIEW_FORBIDDEN') {
      return errorResponse(403, 'REVIEW_FORBIDDEN', err.message);
    }
    defaultLogger.error('Held media list failed', err as Error, { requestId });
    return errorResponse(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}
