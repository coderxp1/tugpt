// Server loader for the CRM product-surface gate (see access.ts).
// Reads the same list_chat_capabilities registry the Integrations
// page and the chat toolset read, through the caller's own RLS-bound
// session client. A failed read resolves to 'unknown' — the section
// renders its honest "could not check" state, never a guessed one.

import { createAuthenticatedServerClient } from '@/lib/supabase/server';
import { asChatDb, listCapabilities } from '@/lib/chat/store';
import { deriveCrmAccess, type CrmAccess } from './access';

export async function loadCrmAccess(organizationId: string): Promise<CrmAccess> {
  try {
    const db = asChatDb(await createAuthenticatedServerClient());
    return deriveCrmAccess(await listCapabilities(db, organizationId));
  } catch {
    return 'unknown';
  }
}
