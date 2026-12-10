import { getSessionContext } from '@/lib/tenant/server';
import { redirect } from 'next/navigation';

/**
 * The dashboard's outer gate: a session is required, a tenant is not —
 * /dashboard/welcome (create an organization, F-4) must stay reachable for a
 * signed-in person who has no organization yet. Tenant-less sessions are
 * redirected to /dashboard/welcome by the hub page and the (tools) layout,
 * which are the surfaces that cannot render without an organization.
 */
export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const s = await getSessionContext();
  if (!s) redirect('/auth/login');
  return children;
}
