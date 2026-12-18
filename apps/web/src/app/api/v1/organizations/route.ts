import { isSameOriginMutation, isUuid, readJsonRecord } from '@/lib/http/mutations';
import { getRequestedTenantId } from '@/lib/tenant/request';
import { NextResponse } from 'next/server';
import { defaultLogger } from '@tugpt/observability';
import { createAuthenticatedServerClient } from '@/lib/supabase/server';
import { AuthService } from '@tugpt/auth';

export async function GET(request: Request) {
  const requestId = request.headers.get('x-request-id') || `req-${Date.now()}`;
  const rawTenantId = getRequestedTenantId(request.headers);

  try {
    const supabase = await createAuthenticatedServerClient();
    const authService = new AuthService(supabase);
    const user = await authService.getCurrentUser();

    if (!user) {
      return privateJson(
        { error: 'Unauthenticated' },
        { status: 401 }
      );
    }

    // Server-side validation of active tenant
    const activeTenant = await authService.resolveTenantContext(user.id, rawTenantId);
    if (rawTenantId && (!activeTenant || activeTenant.organizationId !== rawTenantId)) {
      return privateJson(
        { error: 'Access denied to requested tenant' },
        { status: 403 }
      );
    }

    const orgs = await authService.getUserOrganizations(user.id);

    defaultLogger.info('Organizations list retrieved', {
      requestId,
      userId: user.id,
      count: orgs.length,
    });

    return privateJson({
      organizations: orgs,
      activeTenant,
      total: orgs.length,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    defaultLogger.error('Organizations list failed', err as Error, { requestId });
    return privateJson({ error: 'Internal Server Error' }, { status: 500 });
  }
}

export async function POST(request: Request) {
  if (!isSameOriginMutation(request)) return privateJson({ error: 'Same-origin JSON request required' }, { status: 403 });
  const requestId = request.headers.get('x-request-id') || `req-${Date.now()}`;

  try {
    const supabase = await createAuthenticatedServerClient();
    const authService = new AuthService(supabase);
    const user = await authService.getCurrentUser();

    if (!user) {
      return privateJson(
        { error: 'Unauthenticated' },
        { status: 401 }
      );
    }

    let body: Record<string, unknown>;
    try { body = await readJsonRecord(request, ['name', 'slug', 'idempotencyKey']); }
    catch { return privateJson({ error: 'Invalid JSON body' }, { status: 400 }); }

    if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 120 || typeof body.slug !== 'string' || !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(body.slug)) {
      return privateJson(
        { error: 'Missing required fields: name and slug', code: 'VALIDATION' },
        { status: 400 }
      );
    }

    // Optional per-attempt idempotency key (G-6): the onboarding form mints
    // one UUID per form instance and reuses it on every submit of that
    // attempt, so a retry after a lost response returns the organization
    // the attempt created instead of creating a second one. Absent for
    // other callers, whose behavior is unchanged.
    if (body.idempotencyKey !== undefined && !isUuid(body.idempotencyKey)) {
      return privateJson(
        { error: 'Invalid idempotency key', code: 'VALIDATION' },
        { status: 400 }
      );
    }

    // Call public.create_organization_with_owner RPC
    // Args cast to unknown until supabase gen types is run to generate Database types.
    const { data: orgId, error: rpcError } = await supabase.rpc(
      'create_organization_with_owner',
      {
        p_name: body.name,
        p_slug: body.slug,
        p_owner_id: user.id,
        ...(body.idempotencyKey !== undefined ? { p_idempotency_key: body.idempotencyKey } : {}),
      } as unknown as undefined
    );

    if (rpcError) {
      defaultLogger.error('Failed atomic organization creation RPC', rpcError, { requestId });
      // The slug is the only user-chosen unique value in the creation RPC, so a
      // Postgres unique violation (PostgREST surfaces it as code 23505) means
      // the slug is taken. The onboarding form maps this code to a specific,
      // fixable message instead of the generic failure below.
      if ((rpcError as { code?: unknown }).code === '23505') {
        return privateJson({ error: 'Organization slug is already taken', code: 'SLUG_TAKEN' }, { status: 409 });
      }
      return privateJson({ error: 'Failed to create organization' }, { status: 400 });
    }

    // The response reports the STORED organization, never the request's
    // echo: on an idempotent replay the stored name/slug are the ones the
    // original attempt created, which may differ from what this retry
    // submitted. The creator is the organization's owner, so the row is
    // readable under the members-can-view policy. If the read fails the
    // creation still stands; answering 500 keeps the client from acting
    // on invented values, and a retry with the same key replays cleanly.
    const { data: stored, error: readError } = await supabase
      .from('organizations')
      .select('id, name, slug')
      .eq('id', orgId as string)
      .single();

    if (readError || !stored) {
      defaultLogger.error('Organization created but read-back failed', readError ?? new Error('organization row missing after creation'), { requestId, organizationId: orgId, userId: user.id });
      return privateJson({ error: 'Failed to create organization' }, { status: 500 });
    }

    const organization = stored as { id: string; name: string; slug: string };

    defaultLogger.info('Organization created successfully', {
      requestId,
      organizationId: organization.id,
      userId: user.id,
    });

    return privateJson({
      success: true,
      organization: {
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
      },
    });
  } catch (err) {
    defaultLogger.error('Organization creation failed', err as Error, { requestId });
    return privateJson({ error: 'Internal Server Error' }, { status: 500 });
  }
}
/** Personalized/error responses must never enter a shared response cache. */
function privateJson(body: unknown, init?: ResponseInit) {
  const headers = new Headers(init?.headers);
  headers.set('Cache-Control', 'private, no-store');
  return NextResponse.json(body, { ...init, headers });
}
