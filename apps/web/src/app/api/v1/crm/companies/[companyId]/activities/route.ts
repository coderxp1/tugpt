// CRM company activities — the company timeline, as a rollup.
//
// GET /api/v1/crm/companies/:companyId/activities — newest first.
//      Members may read.
//
// The activity log is per-contact by design (migration
// 20261129000012, decision 3): contact_id is NOT NULL, so a company
// has no log of its own. Its timeline is the rollup of two sets, both
// read on the session client under RLS and both organization-filtered:
// rows TAGGED with this company (company_id), plus rows on the
// timelines of this company's CONTACTS. The two sets are merged and
// de-duplicated here; a row in both appears once.

import { defaultLogger } from '@tugpt/observability';
import {
  resolveCrmContext,
  crmError,
  parseUuid,
  privateJson,
  type ContactActivityRow,
} from '@/lib/crm-api/context';

const ACTIVITY_COLUMNS =
  'id, organization_id, contact_id, kind, body, actor_user_id, source_ref, company_id, deal_id, created_at';
const LIST_LIMIT = 100;

export async function GET(
  request: Request,
  { params }: { params: Promise<{ companyId: string }> }
) {
  const { companyId } = await params;
  if (!parseUuid(companyId)) {
    return crmError(400, 'INVALID_UUID', 'Invalid company ID format');
  }

  const resolved = await resolveCrmContext(request);
  if ('response' in resolved) return resolved.response;
  const { supabase, organizationId, requestId } = resolved.context;

  try {
    const { data: company, error: companyError } = await supabase
      .from('companies')
      .select('id')
      .eq('id', companyId)
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (companyError) {
      defaultLogger.warn('CRM company activity list failed', {
        requestId,
        organizationId,
        sqlstateCode: companyError.code,
      });
      return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
    }
    if (!company) {
      return crmError(404, 'COMPANY_NOT_FOUND', 'Company not found');
    }

    const { data: tagged, error: taggedError } = await supabase
      .from('contact_activities')
      .select(ACTIVITY_COLUMNS)
      .eq('company_id', companyId)
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false })
      .limit(LIST_LIMIT);
    if (taggedError) throw taggedError;

    const { data: companyContacts, error: contactsError } = await supabase
      .from('contacts')
      .select('id')
      .eq('company_id', companyId)
      .eq('organization_id', organizationId)
      .limit(1000);
    if (contactsError) throw contactsError;

    const contactIds = ((companyContacts ?? []) as { id: string }[]).map((c) => c.id);
    let onContacts: ContactActivityRow[] = [];
    if (contactIds.length > 0) {
      const { data, error } = await supabase
        .from('contact_activities')
        .select(ACTIVITY_COLUMNS)
        .in('contact_id', contactIds)
        .eq('organization_id', organizationId)
        .order('created_at', { ascending: false })
        .limit(LIST_LIMIT);
      if (error) throw error;
      onContacts = (data ?? []) as ContactActivityRow[];
    }

    const byId = new Map<string, ContactActivityRow>();
    for (const row of [...((tagged ?? []) as ContactActivityRow[]), ...onContacts]) {
      if (!byId.has(row.id)) byId.set(row.id, row);
    }
    const activities = [...byId.values()]
      .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
      .slice(0, LIST_LIMIT);

    return privateJson({ activities });
  } catch (err) {
    defaultLogger.error('CRM company activity list failed', err as Error, { requestId });
    return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}
