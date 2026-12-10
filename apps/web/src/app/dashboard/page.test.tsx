import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Tenant-less redirect regression (F-4): the hub sends a signed-in person
 * with NO organization to /dashboard/welcome — and must never send a person
 * who HAS one (an owner, or an invited member whose tenant resolved from
 * their membership) there, or existing users would be forced to create a
 * duplicate organization. A null session (Supabase unreachable) renders.
 */
const redirect = vi.fn((to: string) => { throw new Error(`REDIRECT:${to}`); });
vi.mock('next/navigation', () => ({ redirect: (to: string) => redirect(to) }));

const session = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('@/lib/tenant/server', () => ({ getSessionContext: async () => session.value }));
vi.mock('@/i18n/server', () => ({ getRequestLocale: async () => 'en' }));
vi.mock('@/lib/supabase/server', () => ({ createAuthenticatedServerClient: async () => ({}) }));
vi.mock('@/lib/hub/signals', () => ({
  UNAVAILABLE_SIGNALS: {},
  loadHubSignals: async () => ({}),
}));
vi.mock('@/lib/hub/features.server', () => ({ loadOrgFeatures: async () => [] }));
vi.mock('@/lib/hub/features', () => ({ featureMap: () => ({}) }));
vi.mock('@/lib/hub/products', () => ({ resolveProducts: () => [] }));
vi.mock('@/components/hub/ProductHub', () => ({ ProductHub: () => null }));
vi.mock('@/components/hub/OverviewPanels', () => ({ OverviewPanels: () => null }));
vi.mock('@/components/hub/HubCapabilities', () => ({ HubCapabilities: () => null }));
vi.mock('@/components/hub/HubMcpActivity', () => ({ HubMcpActivity: () => null }));

import DashboardHubPage from './page';

const member = {
  userId: 'u1', email: 'member@example.com', fullName: 'Member One',
  tenant: { organizationId: 'org-1', organizationName: 'Acme', role: 'member', locale: 'en' },
  requestedTenantRejected: false,
};
const tenantLess = { ...member, tenant: null };

beforeEach(() => { redirect.mockClear(); });

describe('/dashboard tenant-less redirect', () => {
  it('a member of an organization is NOT redirected to onboarding', async () => {
    session.value = member;
    const el = await DashboardHubPage();
    expect(el).toBeTruthy();
    expect(redirect).not.toHaveBeenCalled();
  });

  it('an owner is NOT redirected either', async () => {
    session.value = { ...member, tenant: { ...member.tenant, role: 'owner' } };
    const el = await DashboardHubPage();
    expect(el).toBeTruthy();
    expect(redirect).not.toHaveBeenCalled();
  });

  it('a signed-in person with no organization IS sent to create one', async () => {
    session.value = tenantLess;
    await expect(DashboardHubPage()).rejects.toThrow('REDIRECT:/dashboard/welcome');
  });

  it('a null session (backend unreachable) renders instead of redirecting', async () => {
    session.value = null;
    const el = await DashboardHubPage();
    expect(el).toBeTruthy();
    expect(redirect).not.toHaveBeenCalled();
  });
});
