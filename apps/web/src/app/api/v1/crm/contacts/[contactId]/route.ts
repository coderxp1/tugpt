// CRM contact — read and update one contact.
//
// GET   /api/v1/crm/contacts/:contactId — the contact. A
//       cross-organization id returns the same 404 as a missing
//       contact, so ids cannot be probed across tenants.
// PATCH /api/v1/crm/contacts/:contactId — edit display_name, email,
//       notes and/or the company link (companyId; 20261129000012).
//       Partial: omitted fields keep their values, an explicit null
//       clears. Owner/admin only, enforced by the contacts_update RLS
//       policy (20261129000002); a member's attempt comes back 42501
//       and is mapped to 403. A companyId from another organization is
//       refused by the composite foreign key (23503 → 400), so the
//       response does not confirm the company exists elsewhere.
//
// `phone` is not editable here or anywhere: it is the contact's
// identity, and the database refuses the change (contacts.phone is
// immutable, 20260902000002). A body that tries is a validation error,
// not a silent no-op.

import { defaultLogger } from '@tugpt/observability';
import { isSameOriginMutation, readJsonRecord } from '@/lib/http/mutations';
import {
  resolveCrmContext,
  crmError,
  crmWriteError,
  parseUuid,
  parseNullableText,
  parseEmail,
  parseCompanyId,
  privateJson,
  type ContactRow,
} from '@/lib/crm-api/context';

const CONTACT_COLUMNS =
  'id, organization_id, phone, display_name, email, notes, company_id, created_at, updated_at';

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
    const { data, error } = await supabase
      .from('contacts')
      .select(CONTACT_COLUMNS)
      .eq('id', contactId)
      .eq('organization_id', organizationId)
      .maybeSingle();

    if (error) {
      defaultLogger.warn('CRM contact read failed', {
        requestId,
        organizationId,
        sqlstateCode: error.code,
      });
      return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
    }
    if (!data) {
      return crmError(404, 'CONTACT_NOT_FOUND', 'Contact not found');
    }

    return privateJson({ contact: data as ContactRow });
  } catch (err) {
    defaultLogger.error('CRM contact read failed', err as Error, { requestId });
    return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}

export async function PATCH(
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
  const { supabase, organizationId, requestId } = resolved.context;

  try {
    const body = await readJsonRecord(request, [
      'display_name',
      'email',
      'notes',
      'phone',
      'companyId',
    ]).catch(() => null);
    if (!body) {
      return crmError(400, 'VALIDATION_ERROR', 'A JSON body is required');
    }
    if (body.phone !== undefined) {
      return crmError(
        400,
        'VALIDATION_ERROR',
        'phone is the contact\u2019s identity and cannot be changed; a different number is a different contact'
      );
    }

    const patch: {
      display_name?: string | null;
      email?: string | null;
      notes?: string | null;
      company_id?: string | null;
    } = {};
    if (body.display_name !== undefined) {
      const parsed = parseNullableText(body.display_name, 200);
      if ('error' in parsed) {
        return crmError(400, 'VALIDATION_ERROR', `display_name ${parsed.error}`);
      }
      patch.display_name = parsed.value;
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
      .from('contacts')
      .update(patch)
      .eq('id', contactId)
      .eq('organization_id', organizationId)
      .select(CONTACT_COLUMNS);

    if (error) {
      return crmWriteError(error);
    }
    const rows = (data ?? []) as ContactRow[];
    if (rows.length === 0) {
      return crmError(404, 'CONTACT_NOT_FOUND', 'Contact not found');
    }

    return privateJson({ contact: rows[0] });
  } catch (err) {
    defaultLogger.error('CRM contact update failed', err as Error, { requestId });
    return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
}
