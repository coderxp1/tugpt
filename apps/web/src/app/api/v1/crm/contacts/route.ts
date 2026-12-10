// CRM contacts — list.
//
// GET /api/v1/crm/contacts — the active organization's contacts, newest
// first. Members may read; RLS is the enforcement and the organization
// filter keeps the shape deterministic (see lib/crm-api/context.ts).
// Contacts are created by the ingest path (resolve_contact), never by
// this API — there is deliberately no POST here.

import { defaultLogger } from '@tugpt/observability';
import {
  resolveCrmContext,
  crmError,
  privateJson,
  type ContactRow,
} from '@/lib/crm-api/context';

const CONTACT_COLUMNS =
  'id, organization_id, phone, display_name, email, notes, company_id, created_at, updated_at';
const LIST_LIMIT = 100;

export async function GET(request: Request) {
  const resolved = await resolveCrmContext(request);
  if ('response' in resolved) return resolved.response;
  const { supabase, organizationId, requestId } = resolved.context;

  try {
    const { data, error } = await supabase
      .from('contacts')
      .select(CONTACT_COLUMNS)
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false })
      .limit(LIST_LIMIT);

    if (error) {
      defaultLogger.warn('CRM contact list failed', {
        requestId,
        organizationId,
        sqlstateCode: error.code,
      });
      return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
    }

    return privateJson({ contacts: (data ?? []) as ContactRow[] });
  } catch (err) {
    defaultLogger.error('CRM contact list failed', err as Error, { requestId });
    return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}
