// CRM deal — update one deal.
//
// PATCH /api/v1/crm/deals/:dealId — partial update: stage (moving a
// deal through the one fixed pipeline, including closing it as won or
// lost), title, amount, currency, expected close date, and the
// company link (companyId; 20261129000012 — a cross-organization
// company is refused by the composite foreign key, 23503 → 400).
// Owner/admin only (RLS deals_write). Deals are never deleted
// through this API: closing is a stage, not a removal. A
// cross-organization id updates zero rows and returns the same 404
// as a missing deal.

import { defaultLogger } from '@tugpt/observability';
import { isSameOriginMutation, readJsonRecord } from '@/lib/http/mutations';
import {
  resolveCrmContext,
  crmError,
  crmWriteError,
  parseUuid,
  parseRequiredText,
  parseStage,
  parseCompanyId,
  parseAmountCents,
  parseCurrency,
  parseExpectedClose,
  privateJson,
  type DealRow,
} from '@/lib/crm-api/context';

const DEAL_COLUMNS =
  'id, organization_id, contact_id, title, amount_cents, currency, stage, expected_close_on, owner_user_id, company_id, created_at, updated_at';

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ dealId: string }> }
) {
  if (!isSameOriginMutation(request)) {
    return crmError(403, 'FORBIDDEN', 'Same-origin JSON request required');
  }
  const { dealId } = await params;
  if (!parseUuid(dealId)) {
    return crmError(400, 'INVALID_UUID', 'Invalid deal ID format');
  }

  const resolved = await resolveCrmContext(request);
  if ('response' in resolved) return resolved.response;
  const { supabase, organizationId, requestId } = resolved.context;

  try {
    const body = await readJsonRecord(request, [
      'title',
      'stage',
      'amountCents',
      'currency',
      'expectedCloseOn',
      'companyId',
    ]).catch(() => null);
    if (!body) {
      return crmError(400, 'VALIDATION_ERROR', 'A JSON body is required');
    }

    const patch: Record<string, unknown> = {};
    if (body.title !== undefined) {
      const parsed = parseRequiredText(body.title, 200);
      if ('error' in parsed) {
        return crmError(400, 'VALIDATION_ERROR', `title ${parsed.error}`);
      }
      patch.title = parsed.value;
    }
    if (body.stage !== undefined) {
      const parsed = parseStage(body.stage);
      if ('error' in parsed) {
        return crmError(400, 'VALIDATION_ERROR', `stage ${parsed.error}`);
      }
      patch.stage = parsed.value;
    }
    if (body.amountCents !== undefined) {
      const parsed = parseAmountCents(body.amountCents);
      if ('error' in parsed) {
        return crmError(400, 'VALIDATION_ERROR', `amountCents ${parsed.error}`);
      }
      patch.amount_cents = parsed.value;
    }
    if (body.currency !== undefined) {
      const parsed = parseCurrency(body.currency);
      if ('error' in parsed) {
        return crmError(400, 'VALIDATION_ERROR', `currency ${parsed.error}`);
      }
      patch.currency = parsed.value;
    }
    if (body.expectedCloseOn !== undefined) {
      const parsed = parseExpectedClose(body.expectedCloseOn);
      if ('error' in parsed) {
        return crmError(400, 'VALIDATION_ERROR', `expectedCloseOn ${parsed.error}`);
      }
      patch.expected_close_on = parsed.value;
    }
    if (body.companyId !== undefined) {
      const parsed = parseCompanyId(body.companyId);
      if ('error' in parsed) {
        return crmError(400, 'VALIDATION_ERROR', `companyId ${parsed.error}`);
      }
      patch.company_id = parsed.value;
    }
    if (Object.keys(patch).length === 0) {
      return crmError(400, 'VALIDATION_ERROR', 'Nothing to update');
    }

    const { data, error } = await supabase
      .from('deals')
      .update(patch)
      .eq('id', dealId)
      .eq('organization_id', organizationId)
      .select(DEAL_COLUMNS);

    if (error) {
      return crmWriteError(error);
    }
    const rows = (data ?? []) as DealRow[];
    if (rows.length === 0) {
      return crmError(404, 'DEAL_NOT_FOUND', 'Deal not found');
    }

    return privateJson({ deal: rows[0] });
  } catch (err) {
    defaultLogger.error('CRM deal update failed', err as Error, { requestId });
    return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}
