// CRM auth contract — independent verification (2026-12-10).
//
// /api/v1/crm sits in the proxy's PUBLIC_PREFIXES, so the proxy is NOT
// the gate: every handler must authenticate for itself through
// resolveCrmContext (lib/crm-api/context.ts). This suite proves the
// contract uniformly for EVERY handler under the prefix:
//
//   1. No session (unauthenticated, expired or invalid — the session
//      layer collapses all three to "no current user") → 401 JSON,
//      error code UNAUTHENTICATED, and the database is never touched.
//   2. Authenticated but not a member of the requested organization
//      (tenant resolution returns null) → 403 JSON, error code
//      FORBIDDEN, and the database is never touched.
//   3. The list handlers apply the organization filter in the query
//      itself (defense in depth on top of RLS).
//   4. The proxy classification itself: /api/v1/crm/** is 'public'
//      (pass-through), and look-alike prefixes are NOT.
//
// The expired/invalid-session mechanics of the real session layer
// (loadSession rejects expires_at <= now; the bridge refuses expired
// sessions) are proven in lib/sso/core.test.ts; at the route boundary
// they are indistinguishable from "no session", which is what the
// getCurrentUser → null mock models here. Cross-tenant by-id 404s and
// RLS-refusal → 403 mappings are covered in crm-routes.test.ts and
// crm-foundation.test.ts; the RLS policies themselves are pgTAP-gated
// at staging (20261129000002 / 20261129000012).

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { GET as listContactsGET } from './contacts/route';
import { GET as getContactGET, PATCH as patchContactPATCH } from './contacts/[contactId]/route';
import {
  GET as listContactActivitiesGET,
  POST as createActivityPOST,
} from './contacts/[contactId]/activities/route';
import { GET as listCompaniesGET, POST as createCompanyPOST } from './companies/route';
import { GET as getCompanyGET, PATCH as patchCompanyPATCH } from './companies/[companyId]/route';
import { GET as listCompanyActivitiesGET } from './companies/[companyId]/activities/route';
import { GET as listDealsGET, POST as createDealPOST } from './deals/route';
import { PATCH as patchDealPATCH } from './deals/[dealId]/route';
import { classifyRoute } from '@/proxy';

// --- Mocks (same chainable PostgREST fake shape as crm-routes.test.ts,
// extended with eq() call recording) ---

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
let eqCalls: Record<string, [string, unknown][]> = {};

function makeChain(table: string) {
  const result = tableResults[table]?.shift() ?? { data: [], error: null };
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'order', 'limit', 'in']) {
    chain[method] = vi.fn().mockReturnValue(chain);
  }
  chain.eq = vi.fn((column: string, value: unknown) => {
    (eqCalls[table] ??= []).push([column, value]);
    return chain;
  });
  chain.insert = vi.fn().mockReturnValue(chain);
  chain.update = vi.fn().mockReturnValue(chain);
  chain.maybeSingle = vi.fn().mockResolvedValue(result);
  chain.single = vi.fn().mockResolvedValue(result);
  chain.then = (
    resolve: (value: ChainResult) => unknown,
    reject?: (reason: unknown) => unknown
  ) => Promise.resolve(result).then(resolve, reject);
  return chain;
}

const ORG = 'aaaaaaaa-0000-0000-0000-0000000000a1';
const CONTACT_ID = '11111111-2222-3333-4444-555555555555';
const COMPANY_ID = '33333333-4444-5555-6666-777777777777';
const DEAL_ID = '22222222-3333-4444-5555-666666666666';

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

// Every handler under /api/v1/crm, with a representative invocation.
const HANDLERS: { name: string; invoke: () => Promise<Response> }[] = [
  {
    name: 'GET /crm/contacts',
    invoke: () => listContactsGET(makeRequest('/api/v1/crm/contacts')),
  },
  {
    name: 'GET /crm/contacts/[contactId]',
    invoke: () =>
      getContactGET(
        makeRequest(`/api/v1/crm/contacts/${CONTACT_ID}`),
        params({ contactId: CONTACT_ID })
      ),
  },
  {
    name: 'PATCH /crm/contacts/[contactId]',
    invoke: () =>
      patchContactPATCH(
        jsonRequest(`/api/v1/crm/contacts/${CONTACT_ID}`, 'PATCH', { email: 'ab@example.com' }),
        params({ contactId: CONTACT_ID })
      ),
  },
  {
    name: 'GET /crm/contacts/[contactId]/activities',
    invoke: () =>
      listContactActivitiesGET(
        makeRequest(`/api/v1/crm/contacts/${CONTACT_ID}/activities`),
        params({ contactId: CONTACT_ID })
      ),
  },
  {
    name: 'POST /crm/contacts/[contactId]/activities',
    invoke: () =>
      createActivityPOST(
        jsonRequest(`/api/v1/crm/contacts/${CONTACT_ID}/activities`, 'POST', {
          body: 'Called the customer',
        }),
        params({ contactId: CONTACT_ID })
      ),
  },
  {
    name: 'GET /crm/companies',
    invoke: () => listCompaniesGET(makeRequest('/api/v1/crm/companies')),
  },
  {
    name: 'POST /crm/companies',
    invoke: () =>
      createCompanyPOST(jsonRequest('/api/v1/crm/companies', 'POST', { name: 'Acme' })),
  },
  {
    name: 'GET /crm/companies/[companyId]',
    invoke: () =>
      getCompanyGET(
        makeRequest(`/api/v1/crm/companies/${COMPANY_ID}`),
        params({ companyId: COMPANY_ID })
      ),
  },
  {
    name: 'PATCH /crm/companies/[companyId]',
    invoke: () =>
      patchCompanyPATCH(
        jsonRequest(`/api/v1/crm/companies/${COMPANY_ID}`, 'PATCH', { name: 'Acme 2' }),
        params({ companyId: COMPANY_ID })
      ),
  },
  {
    name: 'GET /crm/companies/[companyId]/activities',
    invoke: () =>
      listCompanyActivitiesGET(
        makeRequest(`/api/v1/crm/companies/${COMPANY_ID}/activities`),
        params({ companyId: COMPANY_ID })
      ),
  },
  {
    name: 'GET /crm/deals',
    invoke: () => listDealsGET(makeRequest('/api/v1/crm/deals')),
  },
  {
    name: 'POST /crm/deals',
    invoke: () =>
      createDealPOST(
        jsonRequest('/api/v1/crm/deals', 'POST', { contactId: CONTACT_ID, title: 'Deal' })
      ),
  },
  {
    name: 'PATCH /crm/deals/[dealId]',
    invoke: () =>
      patchDealPATCH(
        jsonRequest(`/api/v1/crm/deals/${DEAL_ID}`, 'PATCH', { stage: 'won' }),
        params({ dealId: DEAL_ID })
      ),
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('TUGPT_APP_ORIGIN', 'https://dashboard.example');
  tableResults = {};
  eqCalls = {};
  mockGetCurrentUser.mockResolvedValue({ id: 'user-1' });
  mockResolveTenantContext.mockResolvedValue({ organizationId: ORG });
  mockFrom.mockImplementation((table: string) => makeChain(table));
});

describe('CRM auth contract — unauthenticated (no / expired / invalid session)', () => {
  beforeEach(() => {
    // The session layer returns no user for a missing, expired or
    // invalid session alike; the handler must refuse before any query.
    mockGetCurrentUser.mockResolvedValue(null);
  });

  for (const handler of HANDLERS) {
    it(`${handler.name} → 401 JSON, database untouched`, async () => {
      const res = await handler.invoke();
      expect(res.status).toBe(401);
      expect(res.headers.get('content-type')).toContain('application/json');
      const body = await res.json();
      expect(body.error.code).toBe('UNAUTHENTICATED');
      expect(body.contacts ?? body.contact ?? body.companies ?? body.company ??
        body.deals ?? body.deal ?? body.activities ?? body.activity).toBeUndefined();
      expect(mockFrom).not.toHaveBeenCalled();
    });
  }
});

describe('CRM auth contract — authenticated non-member of the organization', () => {
  beforeEach(() => {
    // Membership resolution finds no organization for this caller:
    // resolveTenantContext returns null for non-members and for a
    // requested tenant the caller does not belong to.
    mockResolveTenantContext.mockResolvedValue(null);
  });

  for (const handler of HANDLERS) {
    it(`${handler.name} → 403 JSON, database untouched`, async () => {
      const res = await handler.invoke();
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error.code).toBe('FORBIDDEN');
      expect(mockFrom).not.toHaveBeenCalled();
    });
  }
});

describe('CRM auth contract — organization filter in every list query', () => {
  it('contacts list filters by the resolved organization', async () => {
    tableResults['contacts'] = [{ data: [], error: null }];
    const res = await listContactsGET(makeRequest('/api/v1/crm/contacts'));
    expect(res.status).toBe(200);
    expect(eqCalls['contacts']).toContainEqual(['organization_id', ORG]);
  });

  it('companies list filters by the resolved organization', async () => {
    tableResults['companies'] = [{ data: [], error: null }];
    const res = await listCompaniesGET(makeRequest('/api/v1/crm/companies'));
    expect(res.status).toBe(200);
    expect(eqCalls['companies']).toContainEqual(['organization_id', ORG]);
  });

  it('deals list filters by the resolved organization', async () => {
    tableResults['deals'] = [{ data: [], error: null }];
    const res = await listDealsGET(makeRequest('/api/v1/crm/deals'));
    expect(res.status).toBe(200);
    expect(eqCalls['deals']).toContainEqual(['organization_id', ORG]);
  });
});

describe('CRM auth contract — proxy classification', () => {
  it('classifies the CRM prefix as public (handler-gated pass-through)', () => {
    expect(classifyRoute('/api/v1/crm')).toBe('public');
    expect(classifyRoute('/api/v1/crm/contacts')).toBe('public');
    expect(classifyRoute(`/api/v1/crm/contacts/${CONTACT_ID}/activities`)).toBe('public');
    expect(classifyRoute('/api/v1/crm/deals')).toBe('public');
  });

  it('does not extend the public classification to look-alike prefixes', () => {
    expect(classifyRoute('/api/v1/crmx')).toBe('protected');
    expect(classifyRoute('/api/v1/crm-internal')).toBe('protected');
  });
});
