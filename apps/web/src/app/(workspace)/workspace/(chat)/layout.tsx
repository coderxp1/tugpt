import { customerModels } from '@/lib/workspace/assistant-capabilities';
/**
 * The chat lives in this layout, not in the pages, so it stays mounted while the address moves
 * between /workspace (new chat) and /workspace/c/<id> (an open chat): starting a chat, opening one
 * from the sidebar and Back/Forward never interrupt an answer that is streaming. The pages below
 * only make those addresses real routes (and validate the id).
 */
import { configuredModels, publicModels } from '@/lib/chat/models';
import { getSessionContext } from '@/lib/tenant/server';
import { canApproveMcpCalls } from '@/lib/tenant/roles';
import { ChatView } from '@/components/chat/ChatView';
import { firstName } from '@/lib/workspace/greeting';
import { redirect } from 'next/navigation';

export default async function ChatLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const session = await getSessionContext().catch(() => null);
  // A signed-in person with no organization cannot chat: every thread call
  // is tenant-scoped, so the composer would only fail. The Dashboard hub
  // already sends tenant-less sessions to organization creation (F-4); the
  // post-handoff landing is /workspace (see /auth/complete), so the same
  // redirect belongs here — otherwise a first-time customer lands in a
  // broken chat instead of onboarding. A null session (signed out, or the
  // resolver failed) renders as before: the proxy is the auth boundary.
  // redirect() throws by design, so it stays outside any try/catch.
  if (session && !session.tenant) redirect('/dashboard/welcome');
  return (
    <>
      <ChatView uploadScope={session?.tenant && !session.requestedTenantRejected ? `${session.tenant.organizationId}:${session.userId}` : undefined} models={customerModels(publicModels(configuredModels()))} canApprove={canApproveMcpCalls(session)} firstName={firstName(session?.fullName)} />
      {children}
    </>
  );
}
