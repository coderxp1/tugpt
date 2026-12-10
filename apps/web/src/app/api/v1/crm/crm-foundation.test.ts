import { describe, expect, it, vi, beforeEach } from 'vitest';
import { GET as listCompaniesGET, POST as createCompanyPOST } from './companies/route';
import {
  GET as getCompanyGET,
  PATCH as patchCompanyPATCH,
} from './companies/[companyId]/route';
import { GET as companyActivitiesGET } from './companies/[companyId]/activities/route';
import { PATCH as patchContactPATCH } from './contacts/[contactId]/route';
import {
  POST as createActivityPOST,
} from './contacts/[contactId]/activities/route';
import { GET as listDealsGET, POST as createDealPOST } from './deals/route';

// --- Mocks ---
//
// Same chainable PostgREST-shaped fake as crm-routes.test.ts, extended
// with `.in` (the deals stage views use it) and per-table call recording
// (the view tests assert WHICH stages were queried, not just the rows).

const mockFrom = vi.fn();

vi.mock('@/lib/supabase/server', () => ({
  createAuthenticatedServerClient: vi.fn(() => Promise.resolve({ from: mockFrom })),
}));

const mockGetCurrentUser = vi.fn();
const mockResolveTenantContext = vi.fn();

vi.mock('@tugpt/auth', () => ({
  AuthService: vi.fn().mockImplementation(function () {
    return {
      getCurrentUser: mockGetCurrentUser,
      resolveTenantContext: mockResolveTenantContext,
    };
  }),
}));

interface ChainResult {
  data: unknown;
  error: unknown;
}

let tableResults: Record<string, ChainResult[]> = {};
let insertCalls: Record<string, Record<string, unknown>[]> = {};
let updateCalls: Record<string, Record<string, unknown>[]> = {};
let inCalls: Record<string, { column: string; values: unknown[] }[]> = {};

function makeChain(table: string) {
  const result = tableResults[table]?.shift() ?? { data: [], error: null };
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'order', 'limit']) {
    chain[method] = vi.fn().mockReturnValue(chain);
  }
  chain.in = vi.fn((column: string, values: unknown[]) => {
    (inCalls[table] ??= []).push({ column, values });
    return chain;
  });
  chain.insert = vi.fn((row: Record<string, unknown>) => {
    (insertCalls[table] ??= []).push(row);
    return chain;
  });
  chain.update = vi.fn((patch: Record<string, unknown>) => {
    (updateCalls[table] ??= []).push(patch);
    return chain;
  });
  chain.maybeSingle = vi.fn().mockResolvedValue(result);
  chain.single = vi.fn().mockResolvedValue(result);
  chain.then = (
    resolve: (value: ChainResult) => unknown,
    reject?: (reason: unknown) => unknown
  ) => Promise.resolve(result).then(resolve, reject);
  return chain;
}

const ORG = 'aaaaaaaa-0000-0000-0000-0000000000a1';
const COMPANY_ID = '33333333-4444-4444-4444-444444444444';
const CONTACT_ID = '11111111-2222-3333-4444-555555555555';
const DEAL_ID = '22222222-3333-4444-5555-666666666666';

const COMPANY = {
  id: COMPANY_ID,
  organization_id: ORG,
  name: 'Harinas del Sur',
  email: null,
  notes: null,
  created_at: '2026-12-01T10:00:00Z',
  updated_at: '2026-12-01T10:00:00Z',
};

function makeRequest(url: string, options?: RequestInit) {
  return new Request(`http://localhost${url}`, {
    ...options,
    headers: {
      'x-tenant-id': ORG,
      origin: 'https://dashboard.example',
      'x-tugpt-csrf': '1',
      'content-type': 'application/json',
      ...options?.headers,
    },
  });
}

function jsonRequest(url: string, method: string, payload: unknown) {
  return makeRequest(url, { method, body: JSON.stringify(payload) });
}

function params<T extends Record<string, string>>(value: T) {
  return { params: Promise.resolve(value) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('TUGPT_APP_ORIGIN', 'https://dashboard.example');
  tableResults = {};
  insertCalls = {};
  updateCalls = {};
  inCalls = {};
  mockGetCurrentUser.mockResolvedValue({ id: 'user-1' });
  mockResolveTenantContext.mockResolvedValue({ organizationId: ORG });
  mockFrom.mockImplementation((table: string) => makeChain(table));
});

describe('CRM companies', () => {
  it('lists the organization companies', async () => {
    tableResults['companies'] = [{ data: [COMPANY], error: null }];
    const res = await listCompaniesGET(makeRequest('/api/v1/crm/companies'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.companies).toHaveLength(1);
    expect(body.companies[0].name).toBe('Harinas del Sur');
  });

  it('creates a company in the active organization', async () => {
    tableResults['companies'] = [{ data: [COMPANY], error: null }];
    const res = await createCompanyPOST(
      jsonRequest('/api/v1/crm/companies', 'POST', { name: 'Harinas del Sur' })
    );
    expect(res.status).toBe(201);
    expect(insertCalls['companies'][0]).toMatchObject({
      organization_id: ORG,
      name: 'Harinas del Sur',
    });
  });

  it('refuses a company email that is not address-shaped', async () => {
    const res = await createCompanyPOST(
      jsonRequest('/api/v1/crm/companies', 'POST', { name: 'X', email: 'not-an-address' })
    );
    expect(res.status).toBe(400);
    expect(insertCalls['companies']).toBeUndefined();
  });

  it('reads one company and 404s a missing one identically', async () => {
    tableResults['companies'] = [{ data: COMPANY, error: null }];
    const found = await getCompanyGET(
      makeRequest(`/api/v1/crm/companies/${COMPANY_ID}`),
      params({ companyId: COMPANY_ID })
    );
    expect(found.status).toBe(200);

    tableResults['companies'] = [{ data: null, error: null }];
    const missing = await getCompanyGET(
      makeRequest(`/api/v1/crm/companies/${COMPANY_ID}`),
      params({ companyId: COMPANY_ID })
    );
    expect(missing.status).toBe(404);
  });

  it('patches a company name', async () => {
    tableResults['companies'] = [{ data: [{ ...COMPANY, name: 'Harinas del Norte' }], error: null }];
    const res = await patchCompanyPATCH(
      jsonRequest(`/api/v1/crm/companies/${COMPANY_ID}`, 'PATCH', { name: 'Harinas del Norte' }),
      params({ companyId: COMPANY_ID })
    );
    expect(res.status).toBe(200);
    expect(updateCalls['companies'][0]).toEqual({ name: 'Harinas del Norte' });
  });
});

describe('CRM company links', () => {
  it('links a contact to a company through PATCH', async () => {
    tableResults['contacts'] = [{ data: [{ id: CONTACT_ID }], error: null }];
    const res = await patchContactPATCH(
      jsonRequest(`/api/v1/crm/contacts/${CONTACT_ID}`, 'PATCH', { companyId: COMPANY_ID }),
      params({ contactId: CONTACT_ID })
    );
    expect(res.status).toBe(200);
    expect(updateCalls['contacts'][0]).toEqual({ company_id: COMPANY_ID });
  });

  it('clears a contact company link with an explicit null', async () => {
    tableResults['contacts'] = [{ data: [{ id: CONTACT_ID }], error: null }];
    const res = await patchContactPATCH(
      jsonRequest(`/api/v1/crm/contacts/${CONTACT_ID}`, 'PATCH', { companyId: null }),
      params({ contactId: CONTACT_ID })
    );
    expect(res.status).toBe(200);
    expect(updateCalls['contacts'][0]).toEqual({ company_id: null });
  });

  it('opens a deal already linked to a company', async () => {
    tableResults['deals'] = [{ data: [{ id: DEAL_ID }], error: null }];
    const res = await createDealPOST(
      jsonRequest('/api/v1/crm/deals', 'POST', {
        contactId: CONTACT_ID,
        title: 'First order',
        companyId: COMPANY_ID,
      })
    );
    expect(res.status).toBe(201);
    expect(insertCalls['deals'][0]).toMatchObject({ company_id: COMPANY_ID });
  });
});

describe('CRM deal views (leads and opportunities are stages)', () => {
  it('the leads view queries exactly the lead stage', async () => {
    tableResults['deals'] = [{ data: [], error: null }];
    const res = await listDealsGET(makeRequest('/api/v1/crm/deals?view=leads'));
    expect(res.status).toBe(200);
    expect(inCalls['deals']).toEqual([{ column: 'stage', values: ['lead'] }]);
  });

  it('the opportunities view queries qualified and proposal', async () => {
    tableResults['deals'] = [{ data: [], error: null }];
    const res = await listDealsGET(makeRequest('/api/v1/crm/deals?view=opportunities'));
    expect(res.status).toBe(200);
    expect(inCalls['deals']).toEqual([
      { column: 'stage', values: ['qualified', 'proposal'] },
    ]);
  });

  it('view and stage together are a validation error', async () => {
    const res = await listDealsGET(makeRequest('/api/v1/crm/deals?view=leads&stage=won'));
    expect(res.status).toBe(400);
  });

  it('an unknown view is a validation error', async () => {
    const res = await listDealsGET(makeRequest('/api/v1/crm/deals?view=prospects'));
    expect(res.status).toBe(400);
  });
});

describe('CRM activity tags', () => {
  it('appends a note tagged with a deal of this contact', async () => {
    tableResults['contacts'] = [{ data: { id: CONTACT_ID }, error: null }];
    tableResults['deals'] = [{ data: { id: DEAL_ID }, error: null }];
    tableResults['contact_activities'] = [{ data: [{ id: 'act-1' }], error: null }];
    const res = await createActivityPOST(
      jsonRequest(`/api/v1/crm/contacts/${CONTACT_ID}/activities`, 'POST', {
        body: 'Quote sent',
        dealId: DEAL_ID,
      }),
      params({ contactId: CONTACT_ID })
    );
    expect(res.status).toBe(201);
    expect(insertCalls['contact_activities'][0]).toMatchObject({
      contact_id: CONTACT_ID,
      deal_id: DEAL_ID,
      company_id: null,
    });
  });

  it('refuses a deal tag that does not resolve to a deal of this contact', async () => {
    tableResults['contacts'] = [{ data: { id: CONTACT_ID }, error: null }];
    tableResults['deals'] = [{ data: null, error: null }];
    const res = await createActivityPOST(
      jsonRequest(`/api/v1/crm/contacts/${CONTACT_ID}/activities`, 'POST', {
        body: 'Quote sent',
        dealId: DEAL_ID,
      }),
      params({ contactId: CONTACT_ID })
    );
    expect(res.status).toBe(400);
    expect(insertCalls['contact_activities']).toBeUndefined();
  });

  it('refuses a company tag that does not resolve inside the organization', async () => {
    tableResults['contacts'] = [{ data: { id: CONTACT_ID }, error: null }];
    tableResults['companies'] = [{ data: null, error: null }];
    const res = await createActivityPOST(
      jsonRequest(`/api/v1/crm/contacts/${CONTACT_ID}/activities`, 'POST', {
        body: 'Intro call',
        companyId: COMPANY_ID,
      }),
      params({ contactId: CONTACT_ID })
    );
    expect(res.status).toBe(400);
    expect(insertCalls['contact_activities']).toBeUndefined();
  });
});

describe('CRM company activity rollup', () => {
  it('merges tagged rows with the company contacts’ timelines, de-duplicated', async () => {
    const tagged = {
      id: 'act-tagged',
      contact_id: CONTACT_ID,
      company_id: COMPANY_ID,
      created_at: '2026-12-02T10:00:00Z',
    };
    const older = {
      id: 'act-older',
      contact_id: CONTACT_ID,
      company_id: null,
      created_at: '2026-12-01T10:00:00Z',
    };
    tableResults['companies'] = [{ data: { id: COMPANY_ID }, error: null }];
    tableResults['contact_activities'] = [
      { data: [tagged], error: null },
      { data: [tagged, older], error: null },
    ];
    tableResults['contacts'] = [{ data: [{ id: CONTACT_ID }], error: null }];

    const res = await companyActivitiesGET(
      makeRequest(`/api/v1/crm/companies/${COMPANY_ID}/activities`),
      params({ companyId: COMPANY_ID })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.activities.map((a: { id: string }) => a.id)).toEqual(['act-tagged', 'act-older']);
  });

  it('404s the rollup for a company outside the organization', async () => {
    tableResults['companies'] = [{ data: null, error: null }];
    const res = await companyActivitiesGET(
      makeRequest(`/api/v1/crm/companies/${COMPANY_ID}/activities`),
      params({ companyId: COMPANY_ID })
    );
    expect(res.status).toBe(404);
  });
});
