// CRM companies — list and create.
//
// GET  /api/v1/crm/companies — the active organization's companies,
//      name order. Members may read. ?q=<text> searches server-side
//      over name and email with the shared CRM sanitizer (see the
//      contacts list); a q that sanitizes to nothing is ignored.
// POST /api/v1/crm/companies — create a company. Owner/admin only
//      (RLS companies_write, 20261129000012). Unlike contacts — which
//      are born from the ingest path — a company exists because
//      someone in the organization says it does, so this API is its
//      birthplace.

import { defaultLogger } from '@tugpt/observability';
import { isSameOriginMutation, readJsonRecord } from '@/lib/http/mutations';
import {
  resolveCrmContext,
  crmError,
  crmWriteError,
  parseRequiredText,
  parseEmail,
  parseNullableText,
  privateJson,
  sanitizeSearchPattern,
  type CompanyRow,
} from '@/lib/crm-api/context';

export const COMPANY_COLUMNS =
  'id, organization_id, name, email, notes, created_at, updated_at';
const LIST_LIMIT = 200;

export async function GET(request: Request) {
  const resolved = await resolveCrmContext(request);
  if ('response' in resolved) return resolved.response;
  const { supabase, organizationId, requestId } = resolved.context;

  const q = new URL(request.url).searchParams.get('q');
  const pattern = q === null ? '' : sanitizeSearchPattern(q);

  try {
    let query = supabase
      .from('companies')
      .select(COMPANY_COLUMNS)
      .eq('organization_id', organizationId)
      .order('name', { ascending: true })
      .limit(LIST_LIMIT);
    if (pattern.length > 0) {
      query = query.or(`name.ilike.%${pattern}%,email.ilike.%${pattern}%`);
    }
    const { data, error } = await query;

    if (error) {
      defaultLogger.warn('CRM company list failed', {
        requestId,
        organizationId,
        sqlstateCode: error.code,
      });
      return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
    }

    return privateJson({ companies: (data ?? []) as CompanyRow[] });
  } catch (err) {
    defaultLogger.error('CRM company list failed', err as Error, { requestId });
    return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}

export async function POST(request: Request) {
  if (!isSameOriginMutation(request)) {
    return crmError(403, 'FORBIDDEN', 'Same-origin JSON request required');
  }

  const resolved = await resolveCrmContext(request);
  if ('response' in resolved) return resolved.response;
  const { supabase, organizationId, requestId } = resolved.context;

  try {
    const body = await readJsonRecord(request, ['name', 'email', 'notes']).catch(() => null);
    if (!body) {
      return crmError(400, 'VALIDATION_ERROR', 'A JSON body is required');
    }

    const name = parseRequiredText(body.name, 200);
    if ('error' in name) {
      return crmError(400, 'VALIDATION_ERROR', `name ${name.error}`);
    }
    const email = parseEmail(body.email);
    if ('error' in email) {
      return crmError(400, 'VALIDATION_ERROR', `email ${email.error}`);
    }
    const notes = parseNullableText(body.notes, 5000);
    if ('error' in notes) {
      return crmError(400, 'VALIDATION_ERROR', `notes ${notes.error}`);
    }

    const { data, error } = await supabase
      .from('companies')
      .insert({
        organization_id: organizationId,
        name: name.value,
        email: email.value,
        notes: notes.value,
      })
      .select(COMPANY_COLUMNS);

    if (error) {
      return crmWriteError(error);
    }
    const rows = (data ?? []) as CompanyRow[];
    return privateJson({ company: rows[0] }, { status: 201 });
  } catch (err) {
    defaultLogger.error('CRM company create failed', err as Error, { requestId });
    return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}
