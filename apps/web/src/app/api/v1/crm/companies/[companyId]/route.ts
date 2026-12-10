// CRM company — read and update one company.
//
// GET   /api/v1/crm/companies/:companyId — the company. A
//       cross-organization id returns the same 404 as a missing
//       company, so ids cannot be probed across tenants.
// PATCH /api/v1/crm/companies/:companyId — edit name, email and/or
//       notes. Partial: omitted fields keep their values, an explicit
//       null clears (name cannot be cleared — a company with no name
//       is not a record). Owner/admin only (RLS companies_write).
//       There is no DELETE: a referenced company is RESTRICT-bound in
//       the schema, and an unreferenced one is an operator decision,
//       not an API verb.

import { defaultLogger } from '@tugpt/observability';
import { isSameOriginMutation, readJsonRecord } from '@/lib/http/mutations';
import {
  resolveCrmContext,
  crmError,
  crmWriteError,
  parseUuid,
  parseRequiredText,
  parseNullableText,
  parseEmail,
  privateJson,
  type CompanyRow,
} from '@/lib/crm-api/context';
import { COMPANY_COLUMNS } from '../route';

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
    const { data, error } = await supabase
      .from('companies')
      .select(COMPANY_COLUMNS)
      .eq('id', companyId)
      .eq('organization_id', organizationId)
      .maybeSingle();

    if (error) {
      defaultLogger.warn('CRM company read failed', {
        requestId,
        organizationId,
        sqlstateCode: error.code,
      });
      return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
    }
    if (!data) {
      return crmError(404, 'COMPANY_NOT_FOUND', 'Company not found');
    }

    return privateJson({ company: data as CompanyRow });
  } catch (err) {
    defaultLogger.error('CRM company read failed', err as Error, { requestId });
    return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ companyId: string }> }
) {
  if (!isSameOriginMutation(request)) {
    return crmError(403, 'FORBIDDEN', 'Same-origin JSON request required');
  }
  const { companyId } = await params;
  if (!parseUuid(companyId)) {
    return crmError(400, 'INVALID_UUID', 'Invalid company ID format');
  }

  const resolved = await resolveCrmContext(request);
  if ('response' in resolved) return resolved.response;
  const { supabase, organizationId, requestId } = resolved.context;

  try {
    const body = await readJsonRecord(request, ['name', 'email', 'notes']).catch(() => null);
    if (!body) {
      return crmError(400, 'VALIDATION_ERROR', 'A JSON body is required');
    }

    const patch: { name?: string; email?: string | null; notes?: string | null } = {};
    if (body.name !== undefined) {
      const parsed = parseRequiredText(body.name, 200);
      if ('error' in parsed) {
        return crmError(400, 'VALIDATION_ERROR', `name ${parsed.error}`);
      }
      patch.name = parsed.value;
    }
    if (body.email !== undefined) {
      const parsed = parseEmail(body.email);
      if ('error' in parsed) {
        return crmError(400, 'VALIDATION_ERROR', `email ${parsed.error}`);
      }
      patch.email = parsed.value;
    }
    if (body.notes !== undefined) {
      const parsed = parseNullableText(body.notes, 5000);
      if ('error' in parsed) {
        return crmError(400, 'VALIDATION_ERROR', `notes ${parsed.error}`);
      }
      patch.notes = parsed.value;
    }
    if (Object.keys(patch).length === 0) {
      return crmError(400, 'VALIDATION_ERROR', 'Nothing to update');
    }

    const { data, error } = await supabase
      .from('companies')
      .update(patch)
      .eq('id', companyId)
      .eq('organization_id', organizationId)
      .select(COMPANY_COLUMNS);

    if (error) {
      return crmWriteError(error);
    }
    const rows = (data ?? []) as CompanyRow[];
    if (rows.length === 0) {
      return crmError(404, 'COMPANY_NOT_FOUND', 'Company not found');
    }

    return privateJson({ company: rows[0] });
  } catch (err) {
    defaultLogger.error('CRM company update failed', err as Error, { requestId });
    return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}
