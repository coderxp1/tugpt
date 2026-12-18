import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Tenant-less landing regression: /auth/complete lands every signed-in
 * person on /workspace. A person with NO organization cannot chat (every
 * thread call is tenant-scoped), so the chat layout sends them to
 * organization creation — the same F-4 redirect the Dashboard hub performs —
 * instead of leaving them in a composer that only fails. A person WITH an
 * organization, and a null session (signed out / resolver failure, where the
 * proxy is the auth boundary), must render untouched.
 */
const redirect = vi.fn((to: string) => { throw new Error(`REDIRECT:${to}`); });
vi.mock('next/navigation', () => ({ redirect: (to: string) => redirect(to) }));

const session = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('@/lib/tenant/server', () => ({ getSessionContext: async () => session.value }));
vi.mock('@/lib/tenant/roles', () => ({ canApproveMcpCalls: () => false }));
vi.mock('@/lib/chat/models', () => ({ configuredModels: () => [], publicModels: (m: unknown) => m }));
vi.mock('@/lib/workspace/assistant-capabilities', () => ({ customerModels: (m: unknown) => m }));
vi.mock('@/lib/workspace/greeting', () => ({ firstName: () => null }));
vi.mock('@/components/chat/ChatView', () => ({ ChatView: () => null }));

import ChatLayout from './layout';

const member = {
  userId: 'u1', email: 'member@example.com', fullName: 'Member One',
  tenant: { organizationId: 'org-1', organizationName: 'Acme', role: 'owner', locale: 'en' },
  requestedTenantRejected: false,
};
const tenantLess = { ...member, tenant: null };

beforeEach(() => { redirect.mockClear(); });

describe('/workspace chat layout tenant-less redirect', () => {
  it('sends a signed-in person with no organization to /dashboard/welcome', async () => {
    session.value = tenantLess;
    await expect(ChatLayout({ children: null })).rejects.toThrow('REDIRECT:/dashboard/welcome');
    expect(redirect).toHaveBeenCalledWith('/dashboard/welcome');
  });

  it('renders for a person with an organization', async () => {
    session.value = member;
    await expect(ChatLayout({ children: null })).resolves.toBeTruthy();
    expect(redirect).not.toHaveBeenCalled();
  });

  it('renders when there is no session context (proxy is the auth boundary)', async () => {
    session.value = null;
    await expect(ChatLayout({ children: null })).resolves.toBeTruthy();
    expect(redirect).not.toHaveBeenCalled();
  });
});
