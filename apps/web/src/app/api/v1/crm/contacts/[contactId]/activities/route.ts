// CRM contact activities — list and append.
//
// GET  /api/v1/crm/contacts/:contactId/activities — the contact's
//      activity log, newest first. Members may read.
// POST /api/v1/crm/contacts/:contactId/activities — append a note.
//      Any member may append (the insert RLS policy pins the actor to
//      the caller). Only `note` is creatable through this API: the
//      other kinds (message, call, deal_event, appointment) are facts
//      the system records about itself, and a human minting them by
//      hand would make the log lie. The log is append-only — there is
//      no PATCH or DELETE here, matching the grants (20261129000002).
//      A note may carry the typed tags of 20261129000012: dealId (a
//      deal OF THIS CONTACT — anything else is a 400 here and would
//      be a composite-FK refusal at the database) and companyId (a
//      company of this organization).

import { defaultLogger } from '@tugpt/observability';
import { isSameOriginMutation, readJsonRecord } from '@/lib/http/mutations';
import {
  resolveCrmContext,
  crmError,
  crmWriteError,
  parseUuid,
  parseRequiredText,
  parseCompanyId,
  privateJson,
  type ContactActivityRow,
} from '@/lib/crm-api/context';

const ACTIVITY_COLUMNS =
  'id, organization_id, contact_id, kind, body, actor_user_id, source_ref, company_id, deal_id, created_at';
const LIST_LIMIT = 100;

async function contactExists(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  organizationId: string,
  contactId: string
): Promise<boolean> {
  const { data, error } = await supabase
    .from('contacts')
    .select('id')
    .eq('id', contactId)
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (error) throw error;
  return data !== null;
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ contactId: string }> }
) {
  const { contactId } = await params;
  if (!parseUuid(contactId)) {
    return crmError(400, 'INVALID_UUID', 'Invalid contact ID format');
  }

  const resolved = await resolveCrmContext(request);
  if ('response' in resolved) return resolved.response;
  const { supabase, organizationId, requestId } = resolved.context;

  try {
    if (!(await contactExists(supabase, organizationId, contactId))) {
      return crmError(404, 'CONTACT_NOT_FOUND', 'Contact not found');
    }

    const { data, error } = await supabase
      .from('contact_activities')
      .select(ACTIVITY_COLUMNS)
      .eq('contact_id', contactId)
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false })
      .limit(LIST_LIMIT);

    if (error) {
      defaultLogger.warn('CRM activity list failed', {
        requestId,
        organizationId,
        sqlstateCode: error.code,
      });
      return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
    }

    return privateJson({ activities: (data ?? []) as ContactActivityRow[] });
  } catch (err) {
    defaultLogger.error('CRM activity list failed', err as Error, { requestId });
    return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ contactId: string }> }
) {
  if (!isSameOriginMutation(request)) {
    return crmError(403, 'FORBIDDEN', 'Same-origin JSON request required');
  }
  const { contactId } = await params;
  if (!parseUuid(contactId)) {
    return crmError(400, 'INVALID_UUID', 'Invalid contact ID format');
  }

  const resolved = await resolveCrmContext(request);
  if ('response' in resolved) return resolved.response;
  const { supabase, userId, organizationId, requestId } = resolved.context;

  try {
    const body = await readJsonRecord(request, ['body', 'kind', 'dealId', 'companyId']).catch(
      () => null
    );
    if (!body) {
      return crmError(400, 'VALIDATION_ERROR', 'A JSON body is required');
    }
    if (body.kind !== undefined && body.kind !== 'note') {
      return crmError(
        400,
        'VALIDATION_ERROR',
        'Only notes can be added through this API; other activity kinds are recorded by the system'
      );
    }
    const text = parseRequiredText(body.body, 10000);
    if ('error' in text) {
      return crmError(400, 'VALIDATION_ERROR', `body ${text.error}`);
    }

    // Typed tags (20261129000012). Both are validated against rows of
    // THIS organization and, for the deal, of THIS contact — the same
    // facts the composite foreign keys enforce — so a bad tag is a
    // clean 400 rather than a database refusal, and neither response
    // confirms the row exists anywhere else.
    let dealId: string | null = null;
    if (body.dealId !== undefined && body.dealId !== null) {
      if (typeof body.dealId !== 'string' || !parseUuid(body.dealId)) {
        return crmError(400, 'VALIDATION_ERROR', 'dealId must be a deal ID');
      }
      dealId = body.dealId;
    }
    const company = parseCompanyId(body.companyId);
    if ('error' in company) {
      return crmError(400, 'VALIDATION_ERROR', `companyId ${company.error}`);
    }

    if (!(await contactExists(supabase, organizationId, contactId))) {
      return crmError(404, 'CONTACT_NOT_FOUND', 'Contact not found');
    }
    if (dealId !== null) {
      const { data: deal, error: dealError } = await supabase
        .from('deals')
        .select('id')
        .eq('id', dealId)
        .eq('contact_id', contactId)
        .eq('organization_id', organizationId)
        .maybeSingle();
      if (dealError) throw dealError;
      if (!deal) {
        return crmError(400, 'VALIDATION_ERROR', 'dealId must name a deal of this contact');
      }
    }
    if (company.value !== null) {
      const { data: companyRow, error: companyError } = await supabase
        .from('companies')
        .select('id')
        .eq('id', company.value)
        .eq('organization_id', organizationId)
        .maybeSingle();
      if (companyError) throw companyError;
      if (!companyRow) {
        return crmError(400, 'VALIDATION_ERROR', 'companyId must name a company of this organization');
      }
    }

    const { data, error } = await supabase
      .from('contact_activities')
      .insert({
        organization_id: organizationId,
        contact_id: contactId,
        kind: 'note',
        body: text.value,
        actor_user_id: userId,
        deal_id: dealId,
        company_id: company.value,
      })
      .select(ACTIVITY_COLUMNS);

    if (error) {
      return crmWriteError(error);
    }
    const rows = (data ?? []) as ContactActivityRow[];
    return privateJson({ activity: rows[0] }, { status: 201 });
  } catch (err) {
    defaultLogger.error('CRM activity create failed', err as Error, { requestId });
    return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}
