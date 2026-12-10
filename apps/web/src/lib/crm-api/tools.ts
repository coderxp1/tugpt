// CRM read tools for custom agents — registered, wired, NOT enabled.
//
// Five read-only ConnectTools over the organization's own CRM data:
//
//   crm.search_contacts   (model: crm_search_contacts)
//   crm.list_deals        (model: crm_list_deals)
//   crm.get_company       (model: crm_get_company)
//   crm.list_activities   (model: crm_list_activities)
//   crm.pipeline_summary  (model: crm_pipeline_summary)
//
// Their capability keys are seeded in integration_capabilities by
// migrations 20261129000012 (the first two) and 20261129000013 (the
// remaining three). Enablement was specced in four parts; parts 1–3
// landed in migration 20261129000013 and part 4 in the chat layer:
//
//   1. integration_providers.auth_kind widened with 'first_party';
//      provider 'tugpt_crm' seeded — with is_available = FALSE.
//   2. All five capabilities mapped to the provider with
//      required_scopes = '{}' (a first-party provider holds no
//      scopes; there is nothing to grant).
//   3. The synthetic org-level connection an organization needs for
//      list_chat_capabilities to report 'connected': an owner/admin
//      acquires it through the set_crm_agent_access RPC (default:
//      no organization has one).
//   4. loadChatToolRegistry builds these tools per request next to
//      the calendar builtins (the calendar tools are static because
//      they need only a broker token; a CRM tool needs the CALLER's
//      data port, so its instances come from createCrmTools(reader)
//      with the reader already bound to the caller's organization),
//      and buildChatToolset answers the runtime's token step for
//      first-party connections directly — a first-party connection
//      holds no broker credential, because its data never leaves
//      the database.
//
// What still keeps every organization out, deliberately: the
// provider's is_available stays false, so list_chat_capabilities
// reports every crm.* row 'not_available' and the caller-intersection
// (lib/workspace-data/agent-tools.ts) refuses them for every agent
// and every @-mention. Flipping availability is a platform decision
// (an owner-visible one, still pending); after it, an organization
// additionally needs the part-3 connection and a policy that does
// not exclude the provider. The shipped state is proven by
// crm-agent-intersection.test.ts and enablement.test.ts, and at the
// database level by the pgTAP suite for migration 20261129000013.
//
// The security property this module owns: a reader is bound to ONE
// organization at construction and its methods take no organization
// argument, so a tool instance cannot be talked into another org's
// data — there is no parameter to lie about. The production binding
// (crmToolReaderFor) reads on the caller's session client, so RLS
// applies, AND filters organization_id explicitly, mirroring the CRM
// API's defense in depth. Output is minimized for model context:
// contacts and companies expose their attribute fields but NEVER
// their notes columns — the org's free-text scratchpad stays
// human-facing. Activity bodies are different by kind: the activity
// log is a shared organizational record (every member can read it),
// so a timeline tool returns the body — truncated to 500 characters
// — alongside kind and timestamp; the actor's user id and source_ref
// stay out. The pipeline summary aggregates the deals table's own
// columns only (counts and integer-cent sums grouped by currency);
// it computes nothing the schema does not already state.

import type { ConnectTool, ValidationOutcome } from '@tugpt/connect-runtime';
import { sanitizeSearchPattern, type DealStage } from './context';

// The fixed pipeline, mirrored from DEAL_STAGES in ./context (and the
// deals stage CHECK in migration 20261129000002). A tool-definition
// module must stay dependency-light — it is imported by the chat
// registry, far from the API layer — so it carries the list itself;
// tools.test.ts asserts the two never drift apart.
const TOOL_DEAL_STAGES: readonly DealStage[] = ['lead', 'qualified', 'proposal', 'won', 'lost'];

export const CRM_PROVIDER_KEY = 'tugpt_crm';
export const CRM_SEARCH_CONTACTS = 'crm.search_contacts';
export const CRM_LIST_DEALS = 'crm.list_deals';
export const CRM_GET_COMPANY = 'crm.get_company';
export const CRM_LIST_ACTIVITIES = 'crm.list_activities';
export const CRM_PIPELINE_SUMMARY = 'crm.pipeline_summary';

export interface CrmContactHit {
  readonly id: string;
  readonly displayName: string | null;
  readonly phone: string;
  readonly email: string | null;
}

export interface CrmDealHit {
  readonly id: string;
  readonly title: string;
  readonly stage: string;
  readonly amountCents: number | null;
  readonly currency: string | null;
  readonly contactId: string;
  readonly companyId: string | null;
}

export interface CrmCompanyHit {
  readonly id: string;
  readonly name: string;
  readonly email: string | null;
}

/** Which timeline a list_activities call reads. */
export type CrmActivityScope = 'contact' | 'company' | 'deal';

export interface CrmActivityHit {
  readonly id: string;
  readonly kind: string;
  /** The log entry's text, truncated to 500 characters; null for body-less kinds. */
  readonly body: string | null;
  readonly contactId: string;
  readonly companyId: string | null;
  readonly dealId: string | null;
  readonly createdAt: string;
}

export interface CrmCurrencyTotal {
  /** ISO code as stored; null for valued deals that carry no currency. */
  readonly currency: string | null;
  readonly totalCents: number;
}

export interface CrmPipelineStageSummary {
  readonly stage: DealStage;
  readonly dealCount: number;
  /** Deals in this stage whose amount_cents is set. */
  readonly valuedDealCount: number;
  /** Integer-cent sums of the valued deals, grouped by currency — never merged across currencies. */
  readonly totalsByCurrency: readonly CrmCurrencyTotal[];
}

/**
 * The data port, bound to one organization by whoever constructs it.
 * Implementations must return only that organization's rows.
 */
export interface CrmToolReader {
  searchContacts(query: string, limit: number): Promise<readonly CrmContactHit[]>;
  listDeals(stage: DealStage | null, limit: number): Promise<readonly CrmDealHit[]>;
  getCompany(companyId: string): Promise<CrmCompanyHit | null>;
  listActivities(
    scope: CrmActivityScope,
    id: string,
    limit: number
  ): Promise<readonly CrmActivityHit[]>;
  pipelineSummary(): Promise<readonly CrmPipelineStageSummary[]>;
}

const CONTACT_COLUMNS = 'id, display_name, phone, email';
const DEAL_TOOL_COLUMNS =
  'id, title, stage, amount_cents, currency, contact_id, company_id';
const COMPANY_TOOL_COLUMNS = 'id, name, email';
const ACTIVITY_TOOL_COLUMNS =
  'id, kind, body, contact_id, company_id, deal_id, created_at';
const ACTIVITY_BODY_MAX = 500;
/** Safety cap for the summary's single aggregate read; CRM orgs are far below it. */
const PIPELINE_SUMMARY_ROW_CAP = 10000;

/**
 * The production reader: the caller's session client (RLS applies)
 * plus the explicit organization filter every CRM query carries.
 * `db` is the same session-bound client the CRM API uses.
 */
export function crmToolReaderFor(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  organizationId: string
): CrmToolReader {
  return {
    async searchContacts(query, limit) {
      const pattern = sanitizeSearchPattern(query);
      if (pattern.length === 0) return [];
      const { data, error } = await db
        .from('contacts')
        .select(CONTACT_COLUMNS)
        .eq('organization_id', organizationId)
        .or(
          `display_name.ilike.%${pattern}%,phone.ilike.%${pattern}%,email.ilike.%${pattern}%`
        )
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) throw error;
      return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
        id: String(r.id),
        displayName: typeof r.display_name === 'string' ? r.display_name : null,
        phone: String(r.phone),
        email: typeof r.email === 'string' ? r.email : null,
      }));
    },
    async listDeals(stage, limit) {
      let query = db
        .from('deals')
        .select(DEAL_TOOL_COLUMNS)
        .eq('organization_id', organizationId)
        .order('updated_at', { ascending: false })
        .limit(limit);
      if (stage !== null) query = query.eq('stage', stage);
      const { data, error } = await query;
      if (error) throw error;
      return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
        id: String(r.id),
        title: String(r.title),
        stage: String(r.stage),
        amountCents: typeof r.amount_cents === 'number' ? r.amount_cents : null,
        currency: typeof r.currency === 'string' ? r.currency : null,
        contactId: String(r.contact_id),
        companyId: typeof r.company_id === 'string' ? r.company_id : null,
      }));
    },
    async getCompany(companyId) {
      const { data, error } = await db
        .from('companies')
        .select(COMPANY_TOOL_COLUMNS)
        .eq('organization_id', organizationId)
        .eq('id', companyId)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      const r = data as Record<string, unknown>;
      return {
        id: String(r.id),
        name: String(r.name),
        email: typeof r.email === 'string' ? r.email : null,
      };
    },
    async listActivities(scope, id, limit) {
      const mapRows = (rows: readonly Record<string, unknown>[]): CrmActivityHit[] =>
        rows.map((r) => ({
          id: String(r.id),
          kind: String(r.kind),
          body: typeof r.body === 'string' ? r.body.slice(0, ACTIVITY_BODY_MAX) : null,
          contactId: String(r.contact_id),
          companyId: typeof r.company_id === 'string' ? r.company_id : null,
          dealId: typeof r.deal_id === 'string' ? r.deal_id : null,
          createdAt: String(r.created_at),
        }));
      const readTimeline = async (
        column: 'contact_id' | 'company_id' | 'deal_id',
        value: string
      ): Promise<CrmActivityHit[]> => {
        const { data, error } = await db
          .from('contact_activities')
          .select(ACTIVITY_TOOL_COLUMNS)
          .eq('organization_id', organizationId)
          .eq(column, value)
          .order('created_at', { ascending: false })
          .limit(limit);
        if (error) throw error;
        return mapRows((data ?? []) as Record<string, unknown>[]);
      };
      if (scope === 'contact') return readTimeline('contact_id', id);
      if (scope === 'deal') return readTimeline('deal_id', id);
      // Company: the rollup, mirroring the companies API route — rows
      // tagged with the company plus rows on its contacts' timelines,
      // merged and de-duplicated. Each side is read at the same limit;
      // the merged top-`limit` is exact because any row in it ranks
      // within its own side's newest `limit`.
      const { data: companyContacts, error: contactsError } = await db
        .from('contacts')
        .select('id')
        .eq('organization_id', organizationId)
        .eq('company_id', id)
        .limit(1000);
      if (contactsError) throw contactsError;
      const tagged = await readTimeline('company_id', id);
      const contactIds = ((companyContacts ?? []) as Record<string, unknown>[]).map((c) =>
        String(c.id)
      );
      let onContacts: CrmActivityHit[] = [];
      if (contactIds.length > 0) {
        const { data, error } = await db
          .from('contact_activities')
          .select(ACTIVITY_TOOL_COLUMNS)
          .eq('organization_id', organizationId)
          .in('contact_id', contactIds)
          .order('created_at', { ascending: false })
          .limit(limit);
        if (error) throw error;
        onContacts = mapRows((data ?? []) as Record<string, unknown>[]);
      }
      const byId = new Map<string, CrmActivityHit>();
      for (const row of [...tagged, ...onContacts]) {
        if (!byId.has(row.id)) byId.set(row.id, row);
      }
      return [...byId.values()]
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
        .slice(0, limit);
    },
    async pipelineSummary() {
      const { data, error } = await db
        .from('deals')
        .select('stage, amount_cents, currency')
        .eq('organization_id', organizationId)
        .limit(PIPELINE_SUMMARY_ROW_CAP);
      if (error) throw error;
      const rows = (data ?? []) as Record<string, unknown>[];
      return TOOL_DEAL_STAGES.map((stage) => {
        const inStage = rows.filter((r) => r.stage === stage);
        const totals = new Map<string | null, number>();
        let valuedDealCount = 0;
        for (const r of inStage) {
          if (typeof r.amount_cents !== 'number') continue;
          valuedDealCount += 1;
          const currency = typeof r.currency === 'string' ? r.currency : null;
          totals.set(currency, (totals.get(currency) ?? 0) + r.amount_cents);
        }
        return {
          stage,
          dealCount: inStage.length,
          valuedDealCount,
          totalsByCurrency: [...totals.entries()].map(([currency, totalCents]) => ({
            currency,
            totalCents,
          })),
        };
      });
    },
  };
}

// --- Tool definitions, in the calendar tools' shape -------------------------

export interface SearchContactsArgs {
  readonly query: string;
  readonly limit: number;
}

export interface ListDealsArgs {
  readonly stage: DealStage | null;
  readonly limit: number;
}

const SEARCH_KEYS = new Set(['query', 'limit']);
const LIST_KEYS = new Set(['stage', 'limit']);

function validateLimit(raw: unknown, max: number, fallback: number): number | null {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > max) return null;
  return raw;
}

export function validateSearchContacts(
  raw: Readonly<Record<string, unknown>>
): ValidationOutcome<SearchContactsArgs> {
  for (const k of Object.keys(raw)) {
    if (!SEARCH_KEYS.has(k)) return { ok: false, detail: `unexpected argument: ${k.slice(0, 32)}` };
  }
  if (typeof raw.query !== 'string' || raw.query.trim().length === 0 || raw.query.length > 100) {
    return { ok: false, detail: 'query must be a non-empty string of at most 100 characters' };
  }
  const limit = validateLimit(raw.limit, 20, 10);
  if (limit === null) return { ok: false, detail: 'limit must be an integer 1..20' };
  return { ok: true, value: { query: raw.query.trim(), limit } };
}

export function validateListDeals(
  raw: Readonly<Record<string, unknown>>
): ValidationOutcome<ListDealsArgs> {
  for (const k of Object.keys(raw)) {
    if (!LIST_KEYS.has(k)) return { ok: false, detail: `unexpected argument: ${k.slice(0, 32)}` };
  }
  let stage: DealStage | null = null;
  if (raw.stage !== undefined && raw.stage !== null) {
    if (typeof raw.stage !== 'string' || !(TOOL_DEAL_STAGES as readonly string[]).includes(raw.stage)) {
      return { ok: false, detail: `stage must be one of ${TOOL_DEAL_STAGES.join(', ')}` };
    }
    stage = raw.stage as DealStage;
  }
  const limit = validateLimit(raw.limit, 50, 20);
  if (limit === null) return { ok: false, detail: 'limit must be an integer 1..50' };
  return { ok: true, value: { stage, limit } };
}

// Mirrors parseUuid in ./context; duplicated because this module must
// stay dependency-light (see the note on TOOL_DEAL_STAGES above).
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface GetCompanyArgs {
  readonly companyId: string;
}

const GET_COMPANY_KEYS = new Set(['companyId']);

export function validateGetCompany(
  raw: Readonly<Record<string, unknown>>
): ValidationOutcome<GetCompanyArgs> {
  for (const k of Object.keys(raw)) {
    if (!GET_COMPANY_KEYS.has(k)) return { ok: false, detail: `unexpected argument: ${k.slice(0, 32)}` };
  }
  if (typeof raw.companyId !== 'string' || !UUID_SHAPE.test(raw.companyId)) {
    return { ok: false, detail: 'companyId must be a company ID' };
  }
  return { ok: true, value: { companyId: raw.companyId } };
}

export interface ListActivitiesArgs {
  readonly scope: CrmActivityScope;
  readonly id: string;
  readonly limit: number;
}

const ACTIVITY_SCOPES: readonly CrmActivityScope[] = ['contact', 'company', 'deal'];
const LIST_ACTIVITIES_KEYS = new Set(['scope', 'id', 'limit']);

export function validateListActivities(
  raw: Readonly<Record<string, unknown>>
): ValidationOutcome<ListActivitiesArgs> {
  for (const k of Object.keys(raw)) {
    if (!LIST_ACTIVITIES_KEYS.has(k)) return { ok: false, detail: `unexpected argument: ${k.slice(0, 32)}` };
  }
  if (typeof raw.scope !== 'string' || !(ACTIVITY_SCOPES as readonly string[]).includes(raw.scope)) {
    return { ok: false, detail: `scope must be one of ${ACTIVITY_SCOPES.join(', ')}` };
  }
  if (typeof raw.id !== 'string' || !UUID_SHAPE.test(raw.id)) {
    return { ok: false, detail: 'id must be the ID of the contact, company or deal' };
  }
  const limit = validateLimit(raw.limit, 50, 20);
  if (limit === null) return { ok: false, detail: 'limit must be an integer 1..50' };
  return { ok: true, value: { scope: raw.scope as CrmActivityScope, id: raw.id, limit } };
}

export type PipelineSummaryArgs = Record<string, never>;

export function validatePipelineSummary(
  raw: Readonly<Record<string, unknown>>
): ValidationOutcome<PipelineSummaryArgs> {
  const keys = Object.keys(raw);
  if (keys.length > 0) return { ok: false, detail: `unexpected argument: ${keys[0].slice(0, 32)}` };
  return { ok: true, value: {} };
}

/**
 * The five CRM tools over a reader bound to the caller's organization.
 * Per-request construction is the point: the reader IS the scope.
 */
export function createCrmTools(reader: CrmToolReader): ConnectTool<never>[] {
  const searchContacts: ConnectTool<SearchContactsArgs> = {
    capability: CRM_SEARCH_CONTACTS,
    modelName: 'crm_search_contacts',
    provider: CRM_PROVIDER_KEY,
    risk: 'read',
    acceptedScopes: [],
    description:
      "Search the organization's CRM contacts by name, phone or email. Read-only; returns matching contacts of this organization only.",
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Name, phone number or email fragment to search for' },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    validate: (raw) => validateSearchContacts(raw),
    async execute(args) {
      try {
        const contacts = await reader.searchContacts(args.query, args.limit);
        return { ok: true, data: { contacts } };
      } catch {
        return { ok: false, code: 'TOOL_ERROR' };
      }
    },
  };

  const listDeals: ConnectTool<ListDealsArgs> = {
    capability: CRM_LIST_DEALS,
    modelName: 'crm_list_deals',
    provider: CRM_PROVIDER_KEY,
    risk: 'read',
    acceptedScopes: [],
    description:
      "List the organization's CRM deals in the pipeline, optionally filtered to one stage (lead, qualified, proposal, won, lost). Read-only.",
    parameters: {
      type: 'object',
      properties: {
        stage: { type: 'string', description: 'Optional pipeline stage filter' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: [],
      additionalProperties: false,
    },
    validate: (raw) => validateListDeals(raw),
    async execute(args) {
      try {
        const deals = await reader.listDeals(args.stage, args.limit);
        return { ok: true, data: { deals } };
      } catch {
        return { ok: false, code: 'TOOL_ERROR' };
      }
    },
  };

  const getCompany: ConnectTool<GetCompanyArgs> = {
    capability: CRM_GET_COMPANY,
    modelName: 'crm_get_company',
    provider: CRM_PROVIDER_KEY,
    risk: 'read',
    acceptedScopes: [],
    description:
      "Fetch one of the organization's CRM companies by ID (name and email only). Read-only; an ID from another organization resolves to not found.",
    parameters: {
      type: 'object',
      properties: {
        companyId: { type: 'string', description: 'The company ID, as returned by other CRM tools' },
      },
      required: ['companyId'],
      additionalProperties: false,
    },
    validate: (raw) => validateGetCompany(raw),
    async execute(args) {
      try {
        const company = await reader.getCompany(args.companyId);
        return { ok: true, data: { company } };
      } catch {
        return { ok: false, code: 'TOOL_ERROR' };
      }
    },
  };

  const listActivities: ConnectTool<ListActivitiesArgs> = {
    capability: CRM_LIST_ACTIVITIES,
    modelName: 'crm_list_activities',
    provider: CRM_PROVIDER_KEY,
    risk: 'read',
    acceptedScopes: [],
    description:
      "Read the CRM activity timeline for one contact, one deal, or one company (a company's timeline is the rollup of its tagged activities and its contacts' activities), newest first. Read-only.",
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', description: 'Which timeline: contact, company or deal' },
        id: { type: 'string', description: 'The ID of the contact, company or deal' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['scope', 'id'],
      additionalProperties: false,
    },
    validate: (raw) => validateListActivities(raw),
    async execute(args) {
      try {
        const activities = await reader.listActivities(args.scope, args.id, args.limit);
        return { ok: true, data: { activities } };
      } catch {
        return { ok: false, code: 'TOOL_ERROR' };
      }
    },
  };

  const pipelineSummary: ConnectTool<PipelineSummaryArgs> = {
    capability: CRM_PIPELINE_SUMMARY,
    modelName: 'crm_pipeline_summary',
    provider: CRM_PROVIDER_KEY,
    risk: 'read',
    acceptedScopes: [],
    description:
      "Summarize the organization's CRM pipeline: for each stage, the deal count and the total deal value in integer cents, grouped by currency. Read-only.",
    parameters: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    validate: (raw) => validatePipelineSummary(raw),
    async execute() {
      try {
        const stages = await reader.pipelineSummary();
        return { ok: true, data: { stages } };
      } catch {
        return { ok: false, code: 'TOOL_ERROR' };
      }
    },
  };

  return [searchContacts, listDeals, getCompany, listActivities, pipelineSummary] as unknown as ConnectTool<never>[];
}
