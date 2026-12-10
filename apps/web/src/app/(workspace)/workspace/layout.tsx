/**
 * The Workspace: where people work with AI (chat today; library, agents, workflows, meetings later).
 * Same origin, session cookie, organization, permissions and /api/v1 backend as the Dashboard;
 * a separate route group and frame. The proxy protects /workspace like every unlisted path.
 */
import { cookies } from 'next/headers';
import { I18nProvider } from '@/i18n/provider';
import { redirect } from 'next/navigation';
import { getSessionContext } from '@/lib/tenant/server';
import { initialThreads } from '@/lib/chat/initial-threads';
import { canApproveMcpCalls } from '@/lib/tenant/roles';
import { ThreadsProvider } from '@/components/workspace/ThreadsProvider';
import { WorkspaceFrame } from '@/components/workspace/WorkspaceFrame';

export const dynamic = 'force-dynamic';

export default async function WorkspaceLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const session = await getSessionContext();
  if (!session) redirect('/auth/login');
  // The Workspace is the default landing after sign-in, so a tenant-less
  // first-run user arrives here: send them to create an organization (F-4)
  // instead of dead-ending them.
  if (!session.tenant) redirect('/dashboard/welcome');
  const threads = await initialThreads();
  const locale = (await cookies()).get('tugpt_workspace_locale')?.value === 'es' ? 'es' : 'en';
  return (
    <I18nProvider locale={locale}><ThreadsProvider initialThreads={threads}>
      <WorkspaceFrame fullName={session.fullName ?? null} email={session.email || null} organizationName={session.tenant.organizationName} organizationRole={session.tenant.role} organizationId={session.tenant.organizationId} canDecide={canApproveMcpCalls(session)}>{children}</WorkspaceFrame>
    </ThreadsProvider></I18nProvider>
  );
}
