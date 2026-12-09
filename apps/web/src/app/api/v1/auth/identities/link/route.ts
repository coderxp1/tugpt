/**
 * POST /api/v1/auth/identities/link
 *
 * Starts an explicit provider-identity link for the signed-in user and
 * returns the provider URL the browser should navigate to.
 *
 * WHY THIS IS A SERVER ROUTE AND NOT A BROWSER CALL
 *
 * Dashboard sessions are server-only: there is no browser Supabase client
 * (`getBrowserClient()` throws by design), so the account screen cannot call
 * `supabase.auth.linkIdentity()` itself. This route makes that call with the
 * authenticated server client instead, with `skipBrowserRedirect` set, and
 * hands back only the URL. The session that authorizes the link is derived
 * from the server-side session — never from a user id in the request body.
 *
 * The provider and the return path are both allowlisted. The provider set is
 * the one the account screen offers (`LINKABLE_PROVIDERS`); the return path
 * is the account screen itself, the only caller. Anything else is rejected
 * before any identity work happens, so this route cannot be used as an open
 * redirect or to link a provider the product does not support.
 *
 * Failures are reported as a generic 503 and never echo the provider's or
 * Supabase's error: whether linking is unavailable is all the caller learns.
 */

import { NextResponse } from 'next/server';
import { AuthService } from '@tugpt/auth';
import { createAuthenticatedServerClient } from '@/lib/supabase/server';
import {
  applicationOrigin,
  crossOriginMutationResponse,
  readJsonRecord,
} from '@/lib/http/mutations';
import { LINKABLE_PROVIDERS, type LinkableProvider } from '@/lib/auth/identities';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };

/** The only screen a completed link may return the person to. */
const LINK_RETURN_PATHS: readonly string[] = ['/dashboard/settings/accounts'];

function isLinkableProvider(value: unknown): value is LinkableProvider {
  return (
    typeof value === 'string' &&
    (LINKABLE_PROVIDERS as readonly string[]).includes(value)
  );
}

export async function POST(request: Request) {
  const blocked = crossOriginMutationResponse(request);
  if (blocked) return blocked;

  let body: Record<string, unknown>;
  try {
    body = await readJsonRecord(request, ['provider', 'returnTo']);
  } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400, headers });
  }
  if (!isLinkableProvider(body.provider)) {
    return NextResponse.json({ error: 'Provider not allowed' }, { status: 400, headers });
  }
  if (typeof body.returnTo !== 'string' || !LINK_RETURN_PATHS.includes(body.returnTo)) {
    return NextResponse.json({ error: 'Return path not allowed' }, { status: 400, headers });
  }

  try {
    const supabase = await createAuthenticatedServerClient();
    const auth = new AuthService(supabase);
    const user = await auth.getCurrentUser();
    if (!user) return NextResponse.json({ error: 'Unauthenticated' }, { status: 401, headers });

    const redirectTo = `${applicationOrigin(request)}/auth/callback?next=${encodeURIComponent(body.returnTo)}`;
    const { data, error } = await supabase.auth.linkIdentity({
      provider: body.provider,
      options: { redirectTo, skipBrowserRedirect: true },
    });
    if (error || !data.url) {
      return NextResponse.json({ error: 'Identity linking unavailable' }, { status: 503, headers });
    }
    return NextResponse.json({ url: data.url }, { headers });
  } catch {
    return NextResponse.json({ error: 'Identity linking unavailable' }, { status: 503, headers });
  }
}
