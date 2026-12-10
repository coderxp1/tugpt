// CRM API — shared context resolution (ADR-015 D6 thin slice).
//
// Every CRM route runs the same gauntlet as the knowledge routes —
// session → tenant — with one deliberate difference: there is no
// feature-flag gate. Knowledge gates on ai_draft_generation because it
// exists to ground drafts; the CRM is the organization's own contact
// book, it has no flag in the database, and inventing one here would
// ship the slice disabled behind a switch nobody decided on. Access is
// membership, and authorization is RLS:
//
//   contacts            members read; owners/admins update (20261129000002)
//   contact_activities  members read and append; nobody edits or deletes
//   deals               members read; owners/admins write
//   companies           members read; owners/admins write (20261129000012)
//
// Data operations run on the SESSION client, so those policies are the
// enforcement. The organization filter is applied in every query as
// well — defense in depth, and it keeps result shaping deterministic.

import { NextResponse } from 'next/server';
import { getRequestedTenantId } from '@/lib/tenant/request';
import { createAuthenticatedServerClient } from '@/lib/supabase/server';
import { AuthService } from '@tugpt/auth';
import type { ApiError } from '@/lib/draft-api/types';

export interface ContactRow {
  id: string;
  organization_id: string;
  phone: string;
  display_name: string | null;
  email: string | null;
  notes: string | null;
  company_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface CompanyRow {
  id: string;
  organization_id: string;
  name: string;
  email: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface ContactActivityRow {
  id: string;
  organization_id: string;
  contact_id: string;
  kind: string;
  body: string | null;
  actor_user_id: string | null;
  source_ref: string | null;
  company_id: string | null;
  deal_id: string | null;
  created_at: string;
}

export interface DealRow {
  id: string;
  organization_id: string;
  contact_id: string;
  title: string;
  amount_cents: number | null;
  currency: string | null;
  stage: string;
  expected_close_on: string | null;
  owner_user_id: string | null;
  company_id: string | null;
  created_at: string;
  updated_at: string;
}

export const DEAL_STAGES = ['lead', 'qualified', 'proposal', 'won', 'lost'] as const;
export type DealStage = (typeof DEAL_STAGES)[number];

/**
 * Leads and opportunities are stage VIEWS over the one pipeline, not
 * separate entities (migration 20261129000012, decision 1): a lead is a
 * deal at 'lead'; an opportunity is a deal at 'qualified' or 'proposal'.
 * The closed stages belong to neither view.
 */
export const DEAL_VIEWS = {
  leads: ['lead'],
  opportunities: ['qualified', 'proposal'],
} as const satisfies Record<string, readonly DealStage[]>;
export type DealView = keyof typeof DEAL_VIEWS;

export function parseDealView(value: unknown): { value: DealView } | { error: string } {
  if (typeof value !== 'string' || !(value in DEAL_VIEWS)) {
    return { error: `must be one of ${Object.keys(DEAL_VIEWS).join(', ')}` };
  }
  return { value: value as DealView };
}

/** An optional company link: absent keeps, null clears, a UUID sets. */
export function parseCompanyId(
  value: unknown
): { value: string | null } | { error: string } {
  if (value === undefined || value === null) return { value: null };
  if (typeof value !== 'string' || !parseUuid(value)) {
    return { error: 'must be a company ID or null' };
  }
  return { value };
}

export interface CrmContext {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any;
  userId: string;
  organizationId: string;
  requestId: string;
}

export function crmError(status: number, code: string, message: string) {
  const body: ApiError = { error: { code, message } };
  return privateJson(body, { status });
}

export async function resolveCrmContext(
  request: Request
): Promise<{ context: CrmContext } | { response: NextResponse }> {
  const requestId = request.headers.get('x-request-id') || `req-${Date.now()}`;
  const rawTenantId = getRequestedTenantId(request.headers);

  const supabase = await createAuthenticatedServerClient();
  const authService = new AuthService(supabase);
  const user = await authService.getCurrentUser();
  if (!user) {
    return { response: crmError(401, 'UNAUTHENTICATED', 'Authentication required') };
  }

  const activeTenant = await authService.resolveTenantContext(user.id, rawTenantId);
  if (!activeTenant) {
    return { response: crmError(403, 'FORBIDDEN', 'No active organization found') };
  }

  return {
    context: {
      supabase,
      userId: user.id,
      organizationId: activeTenant.organizationId,
      requestId,
    },
  };
}

/** Map a PostgREST error from a CRM write to an API response. */
export function crmWriteError(error: { code?: string }): NextResponse {
  // RLS WITH CHECK / policy refusal.
  if (error.code === '42501') {
    return crmError(403, 'FORBIDDEN', 'Only organization owners and admins can make this change');
  }
  // Composite-FK or CHECK refusal: the request named something the
  // schema does not allow (a contact of another organization, a stage
  // outside the fixed set, a malformed email).
  if (error.code === '23503' || error.code === '23514') {
    return crmError(400, 'VALIDATION_ERROR', 'The request conflicts with the CRM data rules');
  }
  return crmError(500, 'INTERNAL_ERROR', 'An unexpected error occurred');
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseUuid(value: string): string | null {
  return UUID_SHAPE.test(value) ? value : null;
}

/** A nullable text field: absent/null clears, a string sets (trimmed). */
export function parseNullableText(
  value: unknown,
  max: number
): { value: string | null } | { error: string } {
  if (value === undefined || value === null) return { value: null };
  if (typeof value !== 'string') return { error: 'must be a string or null' };
  const text = value.trim();
  if (text.length === 0) return { value: null };
  if (text.length > max) return { error: `must be at most ${max} characters` };
  return { value: text };
}

export function parseRequiredText(
  value: unknown,
  max: number
): { value: string } | { error: string } {
  if (typeof value !== 'string') return { error: 'must be a string' };
  const text = value.trim();
  if (text.length === 0) return { error: 'must not be empty' };
  if (text.length > max) return { error: `must be at most ${max} characters` };
  return { value: text };
}

/** Email mirrors the database check (20261129000002): light shape only. */
export function parseEmail(value: unknown): { value: string | null } | { error: string } {
  const parsed = parseNullableText(value, 320);
  if ('error' in parsed) return parsed;
  if (parsed.value === null) return { value: null };
  const at = parsed.value.indexOf('@');
  if (parsed.value.length < 3 || at <= 1) return { error: 'must look like an email address' };
  return { value: parsed.value };
}

export function parseStage(value: unknown): { value: DealStage } | { error: string } {
  if (typeof value !== 'string' || !(DEAL_STAGES as readonly string[]).includes(value)) {
    return { error: `must be one of ${DEAL_STAGES.join(', ')}` };
  }
  return { value: value as DealStage };
}

export function parseAmountCents(value: unknown): { value: number | null } | { error: string } {
  if (value === undefined || value === null) return { value: null };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    return { error: 'must be a non-negative integer number of cents' };
  }
  return { value };
}

export function parseCurrency(value: unknown): { value: string | null } | { error: string } {
  const parsed = parseNullableText(value, 3);
  if ('error' in parsed) return parsed;
  if (parsed.value === null) return { value: null };
  if (!/^[A-Za-z]{3}$/.test(parsed.value)) return { error: 'must be a 3-letter currency code' };
  return { value: parsed.value.toUpperCase() };
}

export function parseExpectedClose(value: unknown): { value: string | null } | { error: string } {
  const parsed = parseNullableText(value, 10);
  if ('error' in parsed) return parsed;
  if (parsed.value === null) return { value: null };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(parsed.value)) return { error: 'must be a YYYY-MM-DD date' };
  return { value: parsed.value };
}

/**
 * Sanitize a free-text search term for a PostgREST `ilike` `.or()`
 * filter: the characters that are syntax inside the filter string are
 * replaced with spaces, so a customer typing "%" or "a,b" searches for
 * text instead of rewriting the query. Shared by the CRM API list
 * search and the crm.search_contacts agent tool, so the human surface
 * and the agent surface search the same way. Returns '' when nothing
 * searchable remains — callers treat that as "no search".
 */
export function sanitizeSearchPattern(raw: string): string {
  return raw.replace(/[%_,()\\"]/g, ' ').trim().replace(/\s+/g, ' ');
}

/** Personalized/error responses must never enter a shared response cache. */
export function privateJson(body: unknown, init?: ResponseInit) {
  const headers = new Headers(init?.headers);
  headers.set('Cache-Control', 'private, no-store');
  return NextResponse.json(body, { ...init, headers });
}
