/**
 * GET /api/v1/billing/overview
 *
 * The subscription & usage read behind the Dashboard's billing section
 * (billing architecture, 2026-12-13): the organization's resolved
 * entitlements and its unified usage across the three real ledgers
 * (model usage, media jobs, integration tool calls), joined by
 * lib/billing. Query: range = 7d | 30d | 90d (default 30d).
 *
 * WHAT THIS ROUTE DELIBERATELY DOES NOT DO
 *
 * It does not sell anything. There is no plan catalogue content, no
 * price, no checkout and no payment provider behind this route, and
 * the response says so in its own shape: `billing.available` is false
 * until an owner decision fills the catalogue and selects a provider.
 * Inventing a plan here would put numbers in an API where they would
 * be read as decided — the same reason migration 20260903000001 seeds
 * no plans.
 *
 * Owner/admin only: subscription management is an organization-admin
 * surface, and two of the underlying reads are only org-wide for
 * owner/admin anyway (org_usage_report answers P3S02 otherwise;
 * connect_tool_calls shows actors only their own calls). Refusing here
 * keeps one honest scope instead of a summary that silently narrows.
 *
 * The reads run on the caller's RLS-bound session client, never a
 * service-role client: org_usage_report and organization_entitlements
 * derive their caller from auth.uid() inside their definers.
 */

import { NextResponse } from 'next/server';
import { defaultLogger } from '@tugpt/observability';
import { AuthService } from '@tugpt/auth';
import { createAuthenticatedServerClient } from '@/lib/supabase/server';
import { getRequestedTenantId } from '@/lib/tenant/request';
import { resolveUsageWindow } from '@/lib/analytics/window';
import { loadOrgEntitlements } from '@/lib/billing/entitlements';
import {
  loadOrgUsageSummary,
  type BillingRpcClient,
  type BillingTableClient,
} from '@/lib/billing/usage-summary';
import type { ApiError } from '@/lib/draft-api/types';

function errorResponse(status: number, code: string, message: string) {
  const body: ApiError = { error: { code, message } };
  return privateJson(body, { status });
}

/** Personalized/error responses must never enter a shared response cache. */
function privateJson(body: unknown, init?: ResponseInit) {
  const headers = new Headers(init?.headers);
  headers.set('Cache-Control', 'private, no-store');
  return NextResponse.json(body, { ...init, headers });
}

export async function GET(request: Request) {
  const requestId = request.headers.get('x-request-id') || `req-${Date.now()}`;
  const rawTenantId = getRequestedTenantId(request.headers);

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
    if (activeTenant.role !== 'owner' && activeTenant.role !== 'admin') {
      return errorResponse(403, 'FORBIDDEN', 'Organization billing requires owner or admin');
    }

    const params = new URL(request.url).searchParams;
    const window = resolveUsageWindow(params.get('range'), new Date());
    if (window === null) {
      return errorResponse(400, 'INVALID_QUERY', 'Invalid range; use 7d, 30d or 90d');
    }

    const client = supabase as unknown as BillingRpcClient & BillingTableClient;
    const [entitlements, usage] = await Promise.all([
      loadOrgEntitlements(client, activeTenant.organizationId),
      loadOrgUsageSummary(client, activeTenant.organizationId, window),
    ]);

    defaultLogger.info('Billing overview retrieved', {
      requestId,
      organizationId: activeTenant.organizationId,
      range: window.range,
      entitlementsLoaded: entitlements !== null,
    });

    return privateJson({
      // No catalogue content, no prices, no provider: billing is not
      // available, and the response carries that as data rather than
      // letting an empty plan list read as a free plan.
      billing: { available: false, state: 'not_available' },
      range: window.range,
      window: { from: window.from, to: window.to },
      // True when any metric resolves from a plan or an override —
      // i.e. somebody has actually decided something for this org.
      planAssigned:
        entitlements !== null &&
        entitlements.some((row) => row.source === 'plan' || row.source === 'override'),
      entitlements,
      usage,
    });
  } catch (err) {
    defaultLogger.error('Billing overview failed', err as Error, { requestId });
    return errorResponse(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}
