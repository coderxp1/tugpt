// Shared client-side shapes and helpers for the Dashboard CRM section.
//
// The row types mirror the CRM API responses (lib/crm-api/context.ts).
// Notes ARE part of these shapes on purpose: the output-minimization
// rule (notes never leave) binds the AGENT tools, not the human
// surface — a person in the Dashboard sees and edits their own
// organization's notes, exactly as the API returns them.

export interface CrmContact {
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

export interface CrmCompany {
  id: string;
  organization_id: string;
  name: string;
  email: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface CrmDeal {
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

export interface CrmActivity {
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

export const DEAL_STAGES = ['lead', 'qualified', 'proposal', 'won', 'lost'] as const;
export type DealStage = (typeof DEAL_STAGES)[number];

import type { MessageKey } from '@/i18n/types';

/** Dictionary key per stage — the stage names are product copy, in both locales. */
export const STAGE_KEYS: Readonly<Record<DealStage, MessageKey>> = {
  lead: 'crm.stage.lead',
  qualified: 'crm.stage.qualified',
  proposal: 'crm.stage.proposal',
  won: 'crm.stage.won',
  lost: 'crm.stage.lost',
};

/** The stage views: leads and opportunities are pipeline stages, not entities. */
export const DEAL_VIEWS = {
  leads: ['lead'],
  opportunities: ['qualified', 'proposal'],
} as const satisfies Record<string, readonly DealStage[]>;
export type DealView = keyof typeof DEAL_VIEWS;

export function contactLabel(contact: CrmContact): string {
  return contact.display_name ?? contact.phone;
}

/**
 * Money is integer cents end to end. A null currency stays its own
 * group — amounts in different currencies are never added together.
 */
export function formatMoney(cents: number, currency: string | null, locale: string): string {
  const value = cents / 100;
  if (currency) {
    try {
      return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(value);
    } catch {
      return `${value.toFixed(2)} ${currency}`;
    }
  }
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

/** Per-currency totals for a set of deals: one entry per currency, null included. */
export function totalsByCurrency(
  deals: readonly CrmDeal[]
): Array<{ currency: string | null; cents: number }> {
  const by = new Map<string | null, number>();
  for (const deal of deals) {
    if (deal.amount_cents === null) continue;
    by.set(deal.currency, (by.get(deal.currency) ?? 0) + deal.amount_cents);
  }
  return [...by.entries()].map(([currency, cents]) => ({ currency, cents }));
}

import type { ApiError } from '@/lib/draft-api/types';

/**
 * A mutation against the CRM API (same-origin + CSRF header, as every
 * Dashboard mutation sends). The body is typed for the error path —
 * callers pass it to apiErrorText; success bodies are re-read by
 * reloading from the API rather than trusting the response shape.
 */
export async function sendJson(
  method: 'POST' | 'PATCH',
  url: string,
  payload: unknown
): Promise<{ ok: boolean; status: number; body: ApiError | undefined }> {
  const res = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', 'x-tugpt-csrf': '1' },
    body: JSON.stringify(payload),
  });
  const body = (await res.json().catch(() => undefined)) as ApiError | undefined;
  return { ok: res.ok, status: res.status, body };
}

/**
 * The outcome of one fanned-out sub-list read on the detail and board
 * screens, where a primary record and several secondary lists load
 * together:
 *
 * - `loaded` — the response was ok and its body parsed into rows.
 * - `unavailable` — the response was not ok. Callers leave the
 *   matching state untouched (the long-standing partial-failure
 *   semantics: a failed sub-list never clears what is already shown,
 *   and on a first load the section simply renders empty).
 * - `malformed` — the response was ok but its body could not be
 *   parsed into rows. Callers still leave the matching state
 *   untouched, but they also flag the section as failed, so the
 *   screen keeps the primary data that loaded fine and shows an
 *   error inside the affected section instead of discarding
 *   everything for one bad secondary body.
 */
export type SubListResult<T> =
  | { status: 'loaded'; rows: T[] }
  | { status: 'unavailable' }
  | { status: 'malformed' };

/**
 * Reads one sub-list response into a SubListResult. `pick` extracts
 * (and may filter) the rows from the parsed body; any throw from
 * `res.json()` or from `pick` — an unparseable body, or a body whose
 * shape is not the expected list — is the `malformed` outcome.
 */
export async function readSubList<T>(
  res: Response,
  pick: (body: unknown) => T[]
): Promise<SubListResult<T>> {
  if (!res.ok) return { status: 'unavailable' };
  try {
    return { status: 'loaded', rows: pick(await res.json()) };
  } catch {
    return { status: 'malformed' };
  }
}
