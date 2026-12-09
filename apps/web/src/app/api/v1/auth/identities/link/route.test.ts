import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';

const mocks = vi.hoisted(() => ({ user: vi.fn(), link: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({
  createAuthenticatedServerClient: vi.fn(async () => ({ auth: { linkIdentity: mocks.link } })),
}));
vi.mock('@tugpt/auth', () => ({
  AuthService: vi.fn().mockImplementation(function () {
    return { getCurrentUser: mocks.user };
  }),
}));

const PROVIDER_URL = 'https://provider.example/authorize?state=abc';
const RETURN_TO = '/dashboard/settings/accounts';

function req(body: unknown = { provider: 'google', returnTo: RETURN_TO }, headers: Record<string, string> = {}) {
  return new Request('https://staging.example/api/v1/auth/identities/link', {
    method: 'POST',
    headers: { origin: 'https://staging.example', 'content-type': 'application/json', 'x-tugpt-csrf': '1', ...headers },
    body: JSON.stringify(body),
  });
}

afterEach(() => vi.unstubAllEnvs());
beforeEach(() => {
  vi.stubEnv('TUGPT_APP_ORIGIN', 'https://staging.example');
  vi.clearAllMocks();
  mocks.user.mockResolvedValue({ id: 'user-1' });
  mocks.link.mockResolvedValue({ data: { provider: 'google', url: PROVIDER_URL, flowId: null }, error: null });
});

describe('identity link route', () => {
  it('rejects unauthenticated requests', async () => {
    mocks.user.mockResolvedValue(null);
    const r = await POST(req());
    expect(r.status).toBe(401);
    expect(mocks.link).not.toHaveBeenCalled();
  });

  it.each(['azure', 'email', 'facebook', '', 42, null])('rejects a non-allowlisted provider: %j', async (provider) => {
    const r = await POST(req({ provider, returnTo: RETURN_TO }));
    expect(r.status).toBe(400);
    expect(mocks.link).not.toHaveBeenCalled();
  });

  it.each(['https://evil.example/steal', '//evil.example', '/dashboard', '/dashboard/settings', 'dashboard/settings/accounts'])(
    'rejects a return path outside the allowlist: %j',
    async (returnTo) => {
      const r = await POST(req({ provider: 'google', returnTo }));
      expect(r.status).toBe(400);
      expect(mocks.link).not.toHaveBeenCalled();
    }
  );

  it.each<Record<string, string>>([
    { origin: 'https://evil.example' },
    { 'x-tugpt-csrf': '' },
    { 'content-type': 'text/plain' },
    { 'sec-fetch-site': 'cross-site' },
  ])('enforces same-origin before any identity work: %j', async (headers) => {
    const r = await POST(req(undefined, headers));
    expect(r.status).toBe(403);
    expect(mocks.user).not.toHaveBeenCalled();
    expect(mocks.link).not.toHaveBeenCalled();
  });

  it('fails closed if the public origin is missing', async () => {
    vi.stubEnv('TUGPT_APP_ORIGIN', '');
    const r = await POST(req());
    expect(r.status).toBe(403);
    expect(mocks.user).not.toHaveBeenCalled();
  });

  it('returns the provider redirect URL for an allowlisted provider', async () => {
    const r = await POST(req({ provider: 'github', returnTo: RETURN_TO }));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ url: PROVIDER_URL });
    expect(mocks.link).toHaveBeenCalledTimes(1);
    const call = mocks.link.mock.calls[0][0] as {
      provider: string;
      options: { redirectTo: string; skipBrowserRedirect: boolean };
    };
    expect(call.provider).toBe('github');
    expect(call.options.skipBrowserRedirect).toBe(true);
    expect(call.options.redirectTo).toBe(
      `https://staging.example/auth/callback?next=${encodeURIComponent(RETURN_TO)}`
    );
  });

  it('reports a provider refusal generically, without echoing its message', async () => {
    mocks.link.mockResolvedValue({ data: { provider: 'google', url: null, flowId: null }, error: { message: 'provider secret detail' } });
    const r = await POST(req());
    expect(r.status).toBe(503);
    expect(await r.text()).not.toContain('provider secret detail');
  });

  it('reports a missing URL as unavailable instead of returning an empty redirect', async () => {
    mocks.link.mockResolvedValue({ data: { provider: 'google', url: null, flowId: null }, error: null });
    const r = await POST(req());
    expect(r.status).toBe(503);
  });

  it('rejects unexpected body fields', async () => {
    const r = await POST(req({ provider: 'google', returnTo: RETURN_TO, userId: 'someone-else' }));
    expect(r.status).toBe(400);
    expect(mocks.link).not.toHaveBeenCalled();
  });
});
