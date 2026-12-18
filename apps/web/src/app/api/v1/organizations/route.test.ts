// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';

const mocks = vi.hoisted(() => ({ user: vi.fn(), rpc: vi.fn(), orgRow: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({
  createAuthenticatedServerClient: vi.fn(async () => ({
    rpc: mocks.rpc,
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          single: mocks.orgRow,
        })),
      })),
    })),
  })),
}));
vi.mock('@tugpt/auth', () => ({
  AuthService: vi.fn().mockImplementation(function () {
    return { getCurrentUser: mocks.user, resolveTenantContext: vi.fn(), getUserOrganizations: vi.fn() };
  }),
}));

function req(body: unknown) {
  return new Request('https://staging.example/api/v1/organizations', {
    method: 'POST',
    headers: { origin: 'https://staging.example', 'content-type': 'application/json', 'x-tugpt-csrf': '1' },
    body: JSON.stringify(body),
  });
}

afterEach(() => vi.unstubAllEnvs());
beforeEach(() => {
  vi.stubEnv('TUGPT_APP_ORIGIN', 'https://staging.example');
  vi.clearAllMocks();
  mocks.user.mockResolvedValue({ id: 'user-1' });
  mocks.rpc.mockResolvedValue({ data: 'org-1', error: null });
  mocks.orgRow.mockResolvedValue({ data: { id: 'org-1', name: 'Acme', slug: 'acme' }, error: null });
});

describe('POST /api/v1/organizations', () => {
  it('creates the organization through the owner RPC', async () => {
    const r = await POST(req({ name: 'Acme', slug: 'acme' }));
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.organization).toEqual({ id: 'org-1', name: 'Acme', slug: 'acme' });
    expect(mocks.rpc).toHaveBeenCalledWith('create_organization_with_owner', { p_name: 'Acme', p_slug: 'acme', p_owner_id: 'user-1' });
  });

  it('rejects invalid name/slug with a distinguishable VALIDATION code', async () => {
    const r = await POST(req({ name: 'Acme', slug: 'Not A Slug' }));
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe('VALIDATION');
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('maps a unique violation from the RPC to 409 SLUG_TAKEN', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } });
    const r = await POST(req({ name: 'Acme', slug: 'acme' }));
    expect(r.status).toBe(409);
    expect((await r.json()).code).toBe('SLUG_TAKEN');
  });

  it('keeps other RPC failures on the generic 400 without a code leak', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'permission denied' } });
    const r = await POST(req({ name: 'Acme', slug: 'acme' }));
    expect(r.status).toBe(400);
    const body = await r.json();
    expect(body.code).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('permission denied');
  });

  it('rejects unauthenticated creation', async () => {
    mocks.user.mockResolvedValue(null);
    expect((await POST(req({ name: 'Acme', slug: 'acme' }))).status).toBe(401);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('rejects cross-origin mutations before identity resolution', async () => {
    const bad = new Request('https://staging.example/api/v1/organizations', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json', 'x-tugpt-csrf': '1' },
      body: JSON.stringify({ name: 'Acme', slug: 'acme' }),
    });
    expect((await POST(bad)).status).toBe(403);
    expect(mocks.user).not.toHaveBeenCalled();
  });

  it('forwards a well-formed idempotency key to the RPC', async () => {
    const key = '123e4567-e89b-12d3-a456-426614174000';
    const r = await POST(req({ name: 'Acme', slug: 'acme', idempotencyKey: key }));
    expect(r.status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith('create_organization_with_owner', {
      p_name: 'Acme', p_slug: 'acme', p_owner_id: 'user-1', p_idempotency_key: key,
    });
  });

  it('rejects a malformed idempotency key with VALIDATION and never calls the RPC', async () => {
    const r = await POST(req({ name: 'Acme', slug: 'acme', idempotencyKey: 'not-a-uuid' }));
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe('VALIDATION');
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('rejects unexpected body fields before the RPC', async () => {
    const r = await POST(req({ name: 'Acme', slug: 'acme', admin: true }));
    expect(r.status).toBe(400);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('answers a replay with the stored organization, not the retried request values', async () => {
    // The attempt created "Acme / acme"; the retry (response lost) edited
    // the slug. The RPC returns the original organization's id and the
    // route must report the stored row.
    mocks.orgRow.mockResolvedValue({ data: { id: 'org-1', name: 'Acme', slug: 'acme' }, error: null });
    const r = await POST(req({ name: 'Acme Renamed', slug: 'acme-renamed', idempotencyKey: '123e4567-e89b-12d3-a456-426614174000' }));
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.organization).toEqual({ id: 'org-1', name: 'Acme', slug: 'acme' });
  });

  it('fails closed with 500 when the created organization cannot be read back', async () => {
    mocks.orgRow.mockResolvedValue({ data: null, error: { message: 'row missing' } });
    const r = await POST(req({ name: 'Acme', slug: 'acme' }));
    expect(r.status).toBe(500);
    const body = await r.json();
    expect(body.organization).toBeUndefined();
  });
});
