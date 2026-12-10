// CRM deals — list and create.
//
// GET  /api/v1/crm/deals — the active organization's deals, most
//      recently updated first. Optional ?stage= and ?contactId=
//      filters, or ?view=leads / ?view=opportunities: the stage views
//      over the one pipeline (20261129000012, decision 1 — a lead is a
//      deal at 'lead', an opportunity is a deal at 'qualified' or
//      'proposal'; there are no separate lead/opportunity entities).
//      ?view= and ?stage= are mutually exclusive. Members may read.
// POST /api/v1/crm/deals — open a deal on a contact of this
//      organization, optionally linked to a company of this
//      organization. Owner/admin only (RLS deals_write,
//      20261129000002). The composite foreign keys refuse a contactId
//      or companyId from another organization at the database; that
//      refusal (23503) is mapped to the same 400 the other validation
//      failures get, so the response does not confirm the contact or
//      company exists elsewhere.

import { defaultLogger } from '@tugpt/observability';
import { isSameOriginMutation, readJsonRecord } from '@/lib/http/mutations';
import {
  resolveCrmContext,
  crmError,
  crmWriteError,
  parseUuid,
  parseRequiredText,
  parseStage,
  parseDealView,
  parseCompanyId,
  parseAmountCents,
  parseCurrency,
  parseExpectedClose,
  privateJson,
  DEAL_VIEWS,
  type DealRow,
} from '@/lib/crm-api/context';

const DEAL_COLUMNS =
  'id, organization_id, contact_id, title, amount_cents, currency, stage, expected_close_on, owner_user_id, company_id, created_at, updated_at';
const LIST_LIMIT = 200;

export async function GET(request: Request) {
  const resolved = await resolveCrmContext(request);
  if ('response' in resolved) return resolved.response;
  const { supabase, organizationId, requestId } = resolved.context;

  const url = new URL(request.url);
  const stageParam = url.searchParams.get('stage');
  const viewParam = url.searchParams.get('view');
  const contactParam = url.searchParams.get('contactId');

  if (stageParam !== null && viewParam !== null) {
    return crmError(400, 'VALIDATION_ERROR', 'stage and view are mutually exclusive');
  }
  let stage: string | null = null;
  if (stageParam !== null) {
    const parsed = parseStage(stageParam);
    if ('error' in parsed) {
      return crmError(400, 'VALIDATION_ERROR', `stage ${parsed.error}`);
    }
    stage = parsed.value;
  }
  let viewStages: readonly string[] | null = null;
  if (viewParam !== null) {
    const parsed = parseDealView(viewParam);
    if ('error' in parsed) {
      return crmError(400, 'VALIDATION_ERROR', `view ${parsed.error}`);
    }
    viewStages = DEAL_VIEWS[parsed.value];
  }
  if (contactParam !== null && !parseUuid(contactParam)) {
    return crmError(400, 'INVALID_UUID', 'Invalid contact ID format');
  }

  try {
    let query = supabase
      .from('deals')
      .select(DEAL_COLUMNS)
      .eq('organization_id', organizationId)
      .order('updated_at', { ascending: false })
      .limit(LIST_LIMIT);
    if (stage !== null) query = query.eq('stage', stage);
    if (viewStages !== null) query = query.in('stage', [...viewStages]);
    if (contactParam !== null) query = query.eq('contact_id', contactParam);

    const { data, error } = await query;
    if (error) {
      defaultLogger.warn('CRM deal list failed', {
        requestId,
        organizationId,
        sqlstateCode: error.code,
      });
      return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
    }

    return privateJson({ deals: (data ?? []) as DealRow[] });
  } catch (err) {
    defaultLogger.error('CRM deal list failed', err as Error, { requestId });
    return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}

export async function POST(request: Request) {
  if (!isSameOriginMutation(request)) {
    return crmError(403, 'FORBIDDEN', 'Same-origin JSON request required');
  }

  const resolved = await resolveCrmContext(request);
  if ('response' in resolved) return resolved.response;
  const { supabase, userId, organizationId, requestId } = resolved.context;

  try {
    const body = await readJsonRecord(request, [
      'contactId',
      'title',
      'amountCents',
      'currency',
      'stage',
      'expectedCloseOn',
      'companyId',
    ]).catch(() => null);
    if (!body) {
      return crmError(400, 'VALIDATION_ERROR', 'A JSON body is required');
    }

    if (typeof body.contactId !== 'string' || !parseUuid(body.contactId)) {
      return crmError(400, 'VALIDATION_ERROR', 'contactId must be a contact ID');
    }
    const title = parseRequiredText(body.title, 200);
    if ('error' in title) {
      return crmError(400, 'VALIDATION_ERROR', `title ${title.error}`);
    }
    const amount = parseAmountCents(body.amountCents);
    if ('error' in amount) {
      return crmError(400, 'VALIDATION_ERROR', `amountCents ${amount.error}`);
    }
    const currency = parseCurrency(body.currency);
    if ('error' in currency) {
      return crmError(400, 'VALIDATION_ERROR', `currency ${currency.error}`);
    }
    const close = parseExpectedClose(body.expectedCloseOn);
    if ('error' in close) {
      return crmError(400, 'VALIDATION_ERROR', `expectedCloseOn ${close.error}`);
    }
    let stage = 'lead';
    if (body.stage !== undefined) {
      const parsed = parseStage(body.stage);
      if ('error' in parsed) {
        return crmError(400, 'VALIDATION_ERROR', `stage ${parsed.error}`);
      }
      stage = parsed.value;
    }
    const company = parseCompanyId(body.companyId);
    if ('error' in company) {
      return crmError(400, 'VALIDATION_ERROR', `companyId ${company.error}`);
    }

    const { data, error } = await supabase
      .from('deals')
      .insert({
        organization_id: organizationId,
        contact_id: body.contactId,
        title: title.value,
        amount_cents: amount.value,
        currency: currency.value,
        stage,
        expected_close_on: close.value,
        owner_user_id: userId,
        company_id: company.value,
      })
      .select(DEAL_COLUMNS);

    if (error) {
      return crmWriteError(error);
    }
    const rows = (data ?? []) as DealRow[];
    return privateJson({ deal: rows[0] }, { status: 201 });
  } catch (err) {
    defaultLogger.error('CRM deal create failed', err as Error, { requestId });
    return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}
