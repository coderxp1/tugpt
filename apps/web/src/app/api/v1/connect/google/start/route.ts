/**
 * GET /api/v1/connect/google/start
 *
 * Begins the Connect (v2) Google Calendar connection. On any failure the
 * browser is redirected back to the settings page with a stable, human-safe
 * reason (B-6) â€” never raw JSON, credentials, or OAuth details.
 */

import { NextResponse } from 'next/server';
import { createAuthenticatedServerClient } from '@/lib/supabase/server';
import { createAdminSupabaseClient } from '@tugpt/database';
import { AuthService } from '@tugpt/auth';
import { startGoogleConnectOAuth } from '@tugpt/connect-server';
import { publicAppOrigin, settingsIntegrationsUrl } from '@/lib/google-integrations/redirect-uri';

const CONNECT_CALLBACK_PATH = '/api/v1/connect/oauth/callback/google';

export async function GET(request: Request) {
  const fail = (reason: string) => NextResponse.redirect(settingsIntegrationsUrl(request, { google: 'error', reason }));
  try {
    const supabase = await createAuthenticatedServerClient();
    const authService = new AuthService(supabase);
    const user = await authService.getCurrentUser();
    if (!user) return fail('forbidden');

    const hint = request.headers.get('x-tenant-id') ?? new URL(request.url).searchParams.get('tenant');
    const tenant = await authService.resolveTenantContext(user.id, hint);
    if (!tenant) return fail('forbidden');
    if (tenant.role !== 'owner' && tenant.role !== 'admin') return fail('forbidden');

    const adminClient = createAdminSupabaseClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    const redirectUri = `${publicAppOrigin(request)}${CONNECT_CALLBACK_PATH}`;
    // The browser may name registry capabilities (?capability=<key>,
    // repeatable) — never raw scopes. The flow resolves scopes from the
    // registry and fails closed on an unknown key, which lands here as
    // not_configured like every other start failure. With no parameter
    // the flow defaults to calendar.find_availability (the proving
    // slice), exactly as before.
    const capabilities = new URL(request.url).searchParams.getAll('capability');
    const result = await startGoogleConnectOAuth({
      db: adminClient,
      oauth: { client: adminClient, env: process.env },
      organizationId: tenant.organizationId,
      userId: user.id,
      redirectUri,
      ...(capabilities.length > 0 ? { capabilities } : {}),
    });

    return NextResponse.redirect(result.url);
  } catch {
    return fail('not_configured');
  }
}
