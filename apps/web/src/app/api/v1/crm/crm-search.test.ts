import { describe, expect, it, vi, beforeEach } from 'vitest';
import { GET as listContactsGET } from './contacts/route';
import { GET as listCompaniesGET } from './companies/route';
import { sanitizeSearchPattern } from '@/lib/crm-api/context';

// --- Mocks ---
//
// Same session-client fake shape as crm-routes.test.ts, extended with
// the two chain methods list search uses: .or() (recorded, so the test
// can assert the exact filter the handler built) and .in().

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
let orCalls: Record<string, string[]> = {};
let eqCalls: Record<string, Array<[string, unknown]>> = {};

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
  chain.or = vi.fn((filter: string) => {
    (orCalls[table] ??= []).push(filter);
    return chain;
  });
  chain.maybeSingle = vi.fn().mockResolvedValue(result);
  chain.then = (
    resolve: (value: ChainResult) => unknown,
    reject?: (reason: unknown) => unknown
  ) => Promise.resolve(result).then(resolve, reject);
  return chain;
}

const ORG = 'aaaaaaaa-0000-0000-0000-0000000000a1';
const OTHER_ORG = 'bbbbbbbb-0000-0000-0000-0000000000b2';

function makeRequest(url: string) {
  return new Request(`http://localhost${url}`, {
    headers: { 'x-tenant-id': ORG },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  tableResults = {};
  orCalls = {};
  eqCalls = {};
  mockGetCurrentUser.mockResolvedValue({ id: 'user-1' });
  mockResolveTenantContext.mockResolvedValue({ organizationId: ORG });
  mockFrom.mockImplementation((table: string) => makeChain(table));
});

describe('sanitizeSearchPattern', () => {
  it('strips PostgREST filter syntax and collapses whitespace', () => {
    expect(sanitizeSearchPattern('  garcía, %(x) "y" ')).toBe('garcía x y');
    expect(sanitizeSearchPattern('%,_')).toBe('');
    expect(sanitizeSearchPattern('María')).toBe('María');
  });
});

describe('CRM list search', () => {
  it('searches contacts over name, phone and email, scoped to the caller organization', async () => {
    tableResults['contacts'] = [{ data: [], error: null }];
    const res = await listContactsGET(makeRequest('/api/v1/crm/contacts?q=garcia'));
    expect(res.status).toBe(200);
    // Tenant scoping: the organization filter is applied with the
    // SESSION's organization, never a caller-supplied one.
    expect(eqCalls['contacts']).toContainEqual(['organization_id', ORG]);
    expect(eqCalls['contacts']).not.toContainEqual(['organization_id', OTHER_ORG]);
    expect(orCalls['contacts']).toEqual([
      'display_name.ilike.%garcia%,phone.ilike.%garcia%,email.ilike.%garcia%',
    ]);
  });

  it('does not add a search filter when q is absent or sanitizes to nothing', async () => {
    tableResults['contacts'] = [{ data: [], error: null }, { data: [], error: null }];
    await listContactsGET(makeRequest('/api/v1/crm/contacts'));
    await listContactsGET(makeRequest('/api/v1/crm/contacts?q=%25%2C_'));
    expect(orCalls['contacts']).toBeUndefined();
  });

  it('a search term cannot break out of the ilike pattern', async () => {
    tableResults['contacts'] = [{ data: [], error: null }];
    await listContactsGET(
      makeRequest(`/api/v1/crm/contacts?q=${encodeURIComponent('a%,phone.ilike.%x')}`)
    );
    const filter = orCalls['contacts']?.[0] ?? '';
    // The injected comma/percent syntax was neutralized to spaces: the
    // filter still has exactly the three intended ilike clauses.
    expect(filter.split('%,').length - 1).toBe(2);
    expect(filter).not.toContain('a%,');
  });

  it('searches companies over name and email, scoped to the caller organization', async () => {
    tableResults['companies'] = [{ data: [], error: null }];
    const res = await listCompaniesGET(makeRequest('/api/v1/crm/companies?q=acme'));
    expect(res.status).toBe(200);
    expect(eqCalls['companies']).toContainEqual(['organization_id', ORG]);
    expect(orCalls['companies']).toEqual(['name.ilike.%acme%,email.ilike.%acme%']);
  });

  it('rejects an unauthenticated search', async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    const res = await listContactsGET(makeRequest('/api/v1/crm/contacts?q=garcia'));
    expect(res.status).toBe(401);
    expect(orCalls['contacts']).toBeUndefined();
  });
});
