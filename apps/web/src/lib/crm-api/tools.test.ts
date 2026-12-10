import { describe, expect, it, vi } from 'vitest';

// The API context module (imported below only for the DEAL_STAGES
// drift guard) pulls the auth/supabase server modules; stub them the
// same way crm-routes.test.ts does — this worktree's workspace
// packages resolve to unbuilt dist entries otherwise.
vi.mock('@/lib/supabase/server', () => ({
  createAuthenticatedServerClient: vi.fn(() => Promise.resolve({ from: vi.fn() })),
}));
vi.mock('@tugpt/auth', () => ({
  AuthService: vi.fn().mockImplementation(function () {
    return { getCurrentUser: vi.fn(), resolveTenantContext: vi.fn() };
  }),
}));

import { DEAL_STAGES } from './context';
import {
  createCrmTools,
  crmToolReaderFor,
  validateGetCompany,
  validateListActivities,
  validateListDeals,
  validatePipelineSummary,
  validateSearchContacts,
  CRM_GET_COMPANY,
  CRM_LIST_ACTIVITIES,
  CRM_LIST_DEALS,
  CRM_PIPELINE_SUMMARY,
  CRM_PROVIDER_KEY,
  CRM_SEARCH_CONTACTS,
  type CrmToolReader,
} from './tools';

// The CRM agent tools (migration 20261129000012 registers the
// capabilities; these tests guard the tool layer): strict argument
// validation in the calendar tools' shape, and a reader port that is
// bound to one organization at construction — its methods take no
// organization argument, so there is no parameter to lie about.

const ORG = 'aaaaaaaa-0000-0000-0000-0000000000a1';

function toolByCapability(tools: ReturnType<typeof createCrmTools>, capability: string) {
  const tool = tools.find((t) => t.capability === capability);
  if (!tool) throw new Error(`missing tool ${capability}`);
  return tool;
}

function stubReader(over: Partial<CrmToolReader> = {}): CrmToolReader {
  return {
    searchContacts: vi.fn(async () => []),
    listDeals: vi.fn(async () => []),
    getCompany: vi.fn(async () => null),
    listActivities: vi.fn(async () => []),
    pipelineSummary: vi.fn(async () => []),
    ...over,
  };
}

describe('CRM tool registration shape', () => {
  it('exposes exactly the five registered read capabilities under the first-party provider', () => {
    const tools = createCrmTools(stubReader());
    expect(tools.map((t) => [t.capability, t.provider, t.risk])).toEqual([
      [CRM_SEARCH_CONTACTS, CRM_PROVIDER_KEY, 'read'],
      [CRM_LIST_DEALS, CRM_PROVIDER_KEY, 'read'],
      [CRM_GET_COMPANY, CRM_PROVIDER_KEY, 'read'],
      [CRM_LIST_ACTIVITIES, CRM_PROVIDER_KEY, 'read'],
      [CRM_PIPELINE_SUMMARY, CRM_PROVIDER_KEY, 'read'],
    ]);
  });
});

describe('CRM tool validation', () => {
  it('accepts a plain search and applies the default limit', () => {
    const v = validateSearchContacts({ query: ' maría ' });
    expect(v).toEqual({ ok: true, value: { query: 'maría', limit: 10 } });
  });

  it('refuses unknown arguments, empty queries and out-of-range limits', () => {
    expect(validateSearchContacts({ query: 'x', organizationId: 'other' }).ok).toBe(false);
    expect(validateSearchContacts({ query: '   ' }).ok).toBe(false);
    expect(validateSearchContacts({ query: 'x', limit: 21 }).ok).toBe(false);
    expect(validateSearchContacts({ query: 'x', limit: 0 }).ok).toBe(false);
  });

  it('refuses a deal stage outside the fixed pipeline', () => {
    expect(validateListDeals({ stage: 'negotiating' }).ok).toBe(false);
    expect(validateListDeals({ stage: 'lead' })).toEqual({
      ok: true,
      value: { stage: 'lead', limit: 20 },
    });
    expect(validateListDeals({})).toEqual({ ok: true, value: { stage: null, limit: 20 } });
  });

  it('accepts exactly the pipeline stages the API layer defines (drift guard)', () => {
    for (const stage of DEAL_STAGES) {
      expect(validateListDeals({ stage }).ok).toBe(true);
    }
  });

  it('get_company requires a UUID-shaped companyId and nothing else', () => {
    const id = 'eeeeeeee-0000-0000-0000-000000000001';
    expect(validateGetCompany({ companyId: id })).toEqual({ ok: true, value: { companyId: id } });
    expect(validateGetCompany({ companyId: 'Harinas del Sur' }).ok).toBe(false);
    expect(validateGetCompany({ companyId: id, organizationId: ORG }).ok).toBe(false);
    expect(validateGetCompany({}).ok).toBe(false);
  });

  it('list_activities requires a known scope, a UUID id, and a bounded limit', () => {
    const id = 'cccccccc-0000-0000-0000-000000000001';
    expect(validateListActivities({ scope: 'company', id })).toEqual({
      ok: true,
      value: { scope: 'company', id, limit: 20 },
    });
    expect(validateListActivities({ scope: 'pipeline', id }).ok).toBe(false);
    expect(validateListActivities({ scope: 'deal', id: 'd1' }).ok).toBe(false);
    expect(validateListActivities({ scope: 'contact', id, limit: 51 }).ok).toBe(false);
  });

  it('pipeline_summary takes no arguments at all', () => {
    expect(validatePipelineSummary({})).toEqual({ ok: true, value: {} });
    expect(validatePipelineSummary({ stage: 'lead' }).ok).toBe(false);
  });
});

describe('CRM tool execution over the reader port', () => {
  it('returns what the bound reader returns and maps reader failure to TOOL_ERROR', async () => {
    const hit = { id: 'c1', displayName: 'María García', phone: '34611223344', email: null };
    const okTools = createCrmTools(stubReader({ searchContacts: vi.fn(async () => [hit]) }));
    const search = toolByCapability(okTools, CRM_SEARCH_CONTACTS);
    const validated = search.validate({ query: 'maría' }, Date.now());
    if (!validated.ok) throw new Error('expected valid');
    await expect(
      search.execute(validated.value, { accessToken: '', now: () => 0, externalAccountId: null })
    ).resolves.toEqual({ ok: true, data: { contacts: [hit] } });

    const failingTools = createCrmTools(
      stubReader({
        searchContacts: vi.fn(async () => {
          throw new Error('db down');
        }),
      })
    );
    const failing = toolByCapability(failingTools, CRM_SEARCH_CONTACTS);
    await expect(
      failing.execute(validated.value, { accessToken: '', now: () => 0, externalAccountId: null })
    ).resolves.toEqual({ ok: false, code: 'TOOL_ERROR' });
  });

  it('the new tools pass their validated arguments to the bound reader unchanged', async () => {
    const reader = stubReader({
      getCompany: vi.fn(async () => ({ id: 'co1', name: 'Harinas del Sur', email: null })),
      listActivities: vi.fn(async () => []),
      pipelineSummary: vi.fn(async () => []),
    });
    const tools = createCrmTools(reader);
    const companyId = 'eeeeeeee-0000-0000-0000-000000000001';

    const getCompany = toolByCapability(tools, CRM_GET_COMPANY);
    const v1 = getCompany.validate({ companyId }, Date.now());
    if (!v1.ok) throw new Error('expected valid');
    await expect(getCompany.execute(v1.value, { accessToken: '', now: () => 0, externalAccountId: null })).resolves.toEqual({
      ok: true,
      data: { company: { id: 'co1', name: 'Harinas del Sur', email: null } },
    });
    expect(reader.getCompany).toHaveBeenCalledWith(companyId);

    const listActivities = toolByCapability(tools, CRM_LIST_ACTIVITIES);
    const v2 = listActivities.validate({ scope: 'deal', id: companyId, limit: 5 }, Date.now());
    if (!v2.ok) throw new Error('expected valid');
    await listActivities.execute(v2.value, { accessToken: '', now: () => 0, externalAccountId: null });
    expect(reader.listActivities).toHaveBeenCalledWith('deal', companyId, 5);

    const summary = toolByCapability(tools, CRM_PIPELINE_SUMMARY);
    const v3 = summary.validate({}, Date.now());
    if (!v3.ok) throw new Error('expected valid');
    await summary.execute(v3.value, { accessToken: '', now: () => 0, externalAccountId: null });
    expect(reader.pipelineSummary).toHaveBeenCalledWith();
  });
});

// --- The production reader binding -------------------------------------------
//
// A chainable fake that records every filter, so the tests can assert
// the organization scope is applied on EVERY query the reader makes —
// the property the whole design rests on.

interface RecordedCall {
  method: string;
  args: unknown[];
}

type FakeResult = { data: unknown; error: unknown; single?: unknown };
type FakeResultSource = FakeResult | ((chainCalls: readonly RecordedCall[]) => FakeResult);

function makeFakeDb(results: Record<string, FakeResultSource>) {
  const calls: Record<string, RecordedCall[]> = {};
  const from = (table: string) => {
    const source = results[table] ?? { data: [], error: null };
    const chainCalls: RecordedCall[] = [];
    const chain: Record<string, unknown> = {};
    const record =
      (method: string) =>
      (...args: unknown[]) => {
        const call = { method, args };
        chainCalls.push(call);
        (calls[table] ??= []).push(call);
        return chain;
      };
    for (const method of ['select', 'eq', 'or', 'order', 'limit', 'in']) {
      chain[method] = record(method);
    }
    const resolveResult = (): FakeResult =>
      typeof source === 'function' ? source(chainCalls) : source;
    chain.maybeSingle = () => {
      const result = resolveResult();
      return Promise.resolve({ data: result.single ?? null, error: result.error });
    };
    chain.then = (
      resolve: (value: { data: unknown; error: unknown }) => unknown,
      reject?: (reason: unknown) => unknown
    ) => Promise.resolve(resolveResult()).then(resolve, reject);
    return chain;
  };
  return { db: { from }, calls };
}

describe('crmToolReaderFor — the production binding', () => {
  it('scopes every query to the bound organization and sanitizes the search pattern', async () => {
    const { db, calls } = makeFakeDb({
      contacts: {
        data: [
          {
            id: 'c1',
            display_name: 'María García',
            phone: '34611223344',
            email: null,
          },
        ],
        error: null,
      },
    });
    const reader = crmToolReaderFor(db, ORG);
    const hits = await reader.searchContacts('maría%,(x)', 5);

    expect(hits).toEqual([
      { id: 'c1', displayName: 'María García', phone: '34611223344', email: null },
    ]);
    const eqCalls = calls['contacts'].filter((c) => c.method === 'eq');
    expect(eqCalls).toContainEqual({ method: 'eq', args: ['organization_id', ORG] });
    const orCall = calls['contacts'].find((c) => c.method === 'or');
    // The filter grammar characters in the raw query are stripped, so a
    // query can never widen its own filter: the raw input 'maría%,(x)'
    // must not survive into the filter string in any form.
    expect(String(orCall?.args[0])).not.toContain('maría%,(x)');
    expect(String(orCall?.args[0])).not.toContain('(');
    expect(String(orCall?.args[0])).toContain('maría x');
  });

  it('scopes deal listing too, with the stage as a second filter', async () => {
    const { db, calls } = makeFakeDb({ deals: { data: [], error: null } });
    const reader = crmToolReaderFor(db, ORG);
    await reader.listDeals('lead', 10);
    const eqArgs = calls['deals'].filter((c) => c.method === 'eq').map((c) => c.args);
    expect(eqArgs).toContainEqual(['organization_id', ORG]);
    expect(eqArgs).toContainEqual(['stage', 'lead']);
  });

  it('a query that sanitizes to nothing returns nothing without querying', async () => {
    const { db, calls } = makeFakeDb({});
    const reader = crmToolReaderFor(db, ORG);
    await expect(reader.searchContacts('%%%', 5)).resolves.toEqual([]);
    expect(calls['contacts']).toBeUndefined();
  });

  it('getCompany reads one company of the bound org — and never the notes column', async () => {
    const { db, calls } = makeFakeDb({
      companies: {
        data: [],
        error: null,
        single: { id: 'co1', name: 'Harinas del Sur', email: 'hola@example.com', notes: 'scratchpad' },
      },
    });
    const reader = crmToolReaderFor(db, ORG);
    const company = await reader.getCompany('eeeeeeee-0000-0000-0000-000000000001');
    // The fake returns the notes field in the row; the reader's column
    // list never asks for it and its mapping never forwards it.
    expect(company).toEqual({ id: 'co1', name: 'Harinas del Sur', email: 'hola@example.com' });
    const selectCall = calls['companies'].find((c) => c.method === 'select');
    expect(String(selectCall?.args[0])).not.toContain('notes');
    const eqArgs = calls['companies'].filter((c) => c.method === 'eq').map((c) => c.args);
    expect(eqArgs).toContainEqual(['organization_id', ORG]);
    expect(eqArgs).toContainEqual(['id', 'eeeeeeee-0000-0000-0000-000000000001']);
  });

  it('getCompany resolves null when the bound org has no such company', async () => {
    const { db } = makeFakeDb({ companies: { data: [], error: null, single: null } });
    const reader = crmToolReaderFor(db, ORG);
    await expect(reader.getCompany('eeeeeeee-0000-0000-0000-000000000099')).resolves.toBeNull();
  });

  it('listActivities reads a contact timeline org-scoped, bodies truncated, actor never selected', async () => {
    const longBody = 'x'.repeat(900);
    const { db, calls } = makeFakeDb({
      contact_activities: {
        data: [
          {
            id: 'a1', kind: 'note', body: longBody, contact_id: 'c1', company_id: null,
            deal_id: null, created_at: '2026-11-30T10:00:00Z', actor_user_id: 'u-secret',
          },
        ],
        error: null,
      },
    });
    const reader = crmToolReaderFor(db, ORG);
    const hits = await reader.listActivities('contact', 'cccccccc-0000-0000-0000-000000000001', 10);
    expect(hits).toHaveLength(1);
    expect(hits[0].body).toHaveLength(500);
    expect(hits[0]).not.toHaveProperty('actorUserId');
    const selectCall = calls['contact_activities'].find((c) => c.method === 'select');
    expect(String(selectCall?.args[0])).not.toContain('actor_user_id');
    const eqArgs = calls['contact_activities'].filter((c) => c.method === 'eq').map((c) => c.args);
    expect(eqArgs).toContainEqual(['organization_id', ORG]);
    expect(eqArgs).toContainEqual(['contact_id', 'cccccccc-0000-0000-0000-000000000001']);
  });

  it('listActivities for a company merges the tagged rows with its contacts’ timelines, de-duplicated', async () => {
    const row = (id: string, created_at: string) => ({
      id, kind: 'note', body: id, contact_id: 'c1', company_id: 'co1', deal_id: null, created_at,
    });
    const { db, calls } = makeFakeDb({
      contacts: { data: [{ id: 'c1' }, { id: 'c2' }], error: null },
      contact_activities: (chainCalls) => {
        // The tagged read filters on company_id; the contacts read uses IN.
        if (chainCalls.some((c) => c.method === 'in')) {
          return { data: [row('a2', '2026-11-29T09:00:00Z'), row('a1', '2026-11-30T10:00:00Z')], error: null };
        }
        return { data: [row('a1', '2026-11-30T10:00:00Z')], error: null };
      },
    });
    const reader = crmToolReaderFor(db, ORG);
    const hits = await reader.listActivities('company', 'eeeeeeee-0000-0000-0000-000000000001', 10);
    // a1 appears in both sets and is returned once; newest first.
    expect(hits.map((h) => h.id)).toEqual(['a1', 'a2']);
    // Every query the rollup made was scoped to the bound organization.
    for (const table of ['contacts', 'contact_activities']) {
      const eqArgs = calls[table].filter((c) => c.method === 'eq').map((c) => c.args);
      expect(eqArgs).toContainEqual(['organization_id', ORG]);
    }
    const inCall = calls['contact_activities'].find((c) => c.method === 'in');
    expect(inCall?.args).toEqual(['contact_id', ['c1', 'c2']]);
  });

  it('pipelineSummary counts and sums integer cents per stage, grouped by currency, org-scoped', async () => {
    const { db, calls } = makeFakeDb({
      deals: {
        data: [
          { stage: 'lead', amount_cents: 10000, currency: 'EUR' },
          { stage: 'lead', amount_cents: 2500, currency: 'EUR' },
          { stage: 'lead', amount_cents: null, currency: null },
          { stage: 'won', amount_cents: 500, currency: 'USD' },
          { stage: 'won', amount_cents: 700, currency: null },
        ],
        error: null,
      },
    });
    const reader = crmToolReaderFor(db, ORG);
    const summary = await reader.pipelineSummary();
    expect(summary.map((s) => s.stage)).toEqual(['lead', 'qualified', 'proposal', 'won', 'lost']);
    expect(summary[0]).toEqual({
      stage: 'lead', dealCount: 3, valuedDealCount: 2,
      totalsByCurrency: [{ currency: 'EUR', totalCents: 12500 }],
    });
    // Currencies are never merged into one sum; a currency-less valued
    // deal is its own group, not silently folded into another.
    expect(summary[3]).toEqual({
      stage: 'won', dealCount: 2, valuedDealCount: 2,
      totalsByCurrency: [
        { currency: 'USD', totalCents: 500 },
        { currency: null, totalCents: 700 },
      ],
    });
    expect(summary[1]).toEqual({ stage: 'qualified', dealCount: 0, valuedDealCount: 0, totalsByCurrency: [] });
    const eqArgs = calls['deals'].filter((c) => c.method === 'eq').map((c) => c.args);
    expect(eqArgs).toContainEqual(['organization_id', ORG]);
  });
});
