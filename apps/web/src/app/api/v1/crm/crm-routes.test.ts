import { describe, expect, it, vi, beforeEach } from 'vitest';
import { GET as listContactsGET } from './contacts/route';
import { GET as getContactGET, PATCH as patchContactPATCH } from './contacts/[contactId]/route';
import {
  GET as listActivitiesGET,
  POST as createActivityPOST,
} from './contacts/[contactId]/activities/route';
import { GET as listDealsGET, POST as createDealPOST } from './deals/route';
import { PATCH as patchDealPATCH } from './deals/[dealId]/route';

// --- Mocks ---
//
// The session client is a chainable PostgREST-shaped fake in the shape of
// knowledge-routes.test.ts: every builder method returns the chain, the
// chain is thenable with a configured terminal result, and
// .maybeSingle() resolves the same result. Results are queued per table
// (tableResults) because several handlers look the contact up before
// touching its activities.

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

function makeChain(table: string) {
  const result = tableResults[table]?.shift() ?? { data: [], error: null };
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'order', 'limit']) {
    chain[method] = vi.fn().mockReturnValue(chain);
  }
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
const CONTACT_ID = '11111111-2222-3333-4444-555555555555';
const DEAL_ID = '22222222-3333-4444-5555-666666666666';

const CONTACT = {
  id: CONTACT_ID,
  organization_id: ORG,
  phone: '34611223344',
  display_name: 'María García',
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
  // isSameOriginMutation compares the Origin header against this.
  vi.stubEnv('TUGPT_APP_ORIGIN', 'https://dashboard.example');
  tableResults = {};
  insertCalls = {};
  updateCalls = {};
  mockGetCurrentUser.mockResolvedValue({ id: 'user-1' });
  mockResolveTenantContext.mockResolvedValue({ organizationId: ORG });
  mockFrom.mockImplementation((table: string) => makeChain(table));
});

describe('CRM contacts', () => {
  it('lists the organization contacts', async () => {
    tableResults['contacts'] = [{ data: [CONTACT], error: null }];
    const res = await listContactsGET(makeRequest('/api/v1/crm/contacts'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.contacts).toHaveLength(1);
    expect(body.contacts[0].phone).toBe('34611223344');
  });

  it('rejects an unauthenticated caller', async () => {
    mockGetCurrentUser.mockResolvedValue(null);
    const res = await listContactsGET(makeRequest('/api/v1/crm/contacts'));
    expect(res.status).toBe(401);
  });

  it('reads one contact', async () => {
    tableResults['contacts'] = [{ data: CONTACT, error: null }];
    const res = await getContactGET(
      makeRequest(`/api/v1/crm/contacts/${CONTACT_ID}`),
      params({ contactId: CONTACT_ID })
    );
    expect(res.status).toBe(200);
    expect((await res.json()).contact.id).toBe(CONTACT_ID);
  });

  it('answers 404 for a contact outside the organization, same as a missing one', async () => {
    tableResults['contacts'] = [{ data: null, error: null }];
    const res = await getContactGET(
      makeRequest(`/api/v1/crm/contacts/${CONTACT_ID}`),
      params({ contactId: CONTACT_ID })
    );
    expect(res.status).toBe(404);
  });

  it('rejects a malformed contact id', async () => {
    const res = await getContactGET(
      makeRequest('/api/v1/crm/contacts/not-a-uuid'),
      params({ contactId: 'not-a-uuid' })
    );
    expect(res.status).toBe(400);
  });

  it('updates email and notes', async () => {
    tableResults['contacts'] = [
      { data: [{ ...CONTACT, email: 'maria@example.com', notes: 'Prefers mornings' }], error: null },
    ];
    const res = await patchContactPATCH(
      jsonRequest(`/api/v1/crm/contacts/${CONTACT_ID}`, 'PATCH', {
        email: 'maria@example.com',
        notes: 'Prefers mornings',
      }),
      params({ contactId: CONTACT_ID })
    );
    expect(res.status).toBe(200);
    expect(updateCalls['contacts'][0]).toEqual({
      email: 'maria@example.com',
      notes: 'Prefers mornings',
    });
  });

  it('refuses to change the phone — it is the contact identity', async () => {
    const res = await patchContactPATCH(
      jsonRequest(`/api/v1/crm/contacts/${CONTACT_ID}`, 'PATCH', { phone: '34999999999' }),
      params({ contactId: CONTACT_ID })
    );
    expect(res.status).toBe(400);
    expect(updateCalls['contacts']).toBeUndefined();
  });

  it('maps an RLS refusal on update to 403', async () => {
    tableResults['contacts'] = [{ data: null, error: { code: '42501' } }];
    const res = await patchContactPATCH(
      jsonRequest(`/api/v1/crm/contacts/${CONTACT_ID}`, 'PATCH', { notes: 'x' }),
      params({ contactId: CONTACT_ID })
    );
    expect(res.status).toBe(403);
  });

  it('rejects an update with nothing in it', async () => {
    const res = await patchContactPATCH(
      jsonRequest(`/api/v1/crm/contacts/${CONTACT_ID}`, 'PATCH', {}),
      params({ contactId: CONTACT_ID })
    );
    expect(res.status).toBe(400);
  });
});

describe('CRM contact activities', () => {
  it('lists the log for an existing contact', async () => {
    tableResults['contacts'] = [{ data: { id: CONTACT_ID }, error: null }];
    tableResults['contact_activities'] = [
      {
        data: [
          {
            id: 'act-1',
            organization_id: ORG,
            contact_id: CONTACT_ID,
            kind: 'note',
            body: 'Called about the quote',
            actor_user_id: 'user-1',
            source_ref: null,
            created_at: '2026-12-02T09:00:00Z',
          },
        ],
        error: null,
      },
    ];
    const res = await listActivitiesGET(
      makeRequest(`/api/v1/crm/contacts/${CONTACT_ID}/activities`),
      params({ contactId: CONTACT_ID })
    );
    expect(res.status).toBe(200);
    expect((await res.json()).activities).toHaveLength(1);
  });

  it('answers 404 when the contact is not in the organization', async () => {
    tableResults['contacts'] = [{ data: null, error: null }];
    const res = await listActivitiesGET(
      makeRequest(`/api/v1/crm/contacts/${CONTACT_ID}/activities`),
      params({ contactId: CONTACT_ID })
    );
    expect(res.status).toBe(404);
  });

  it('appends a note with the caller as actor', async () => {
    tableResults['contacts'] = [{ data: { id: CONTACT_ID }, error: null }];
    tableResults['contact_activities'] = [
      { data: [{ id: 'act-2', kind: 'note', body: 'Sent the revised quote' }], error: null },
    ];
    const res = await createActivityPOST(
      jsonRequest(`/api/v1/crm/contacts/${CONTACT_ID}/activities`, 'POST', {
        body: 'Sent the revised quote',
      }),
      params({ contactId: CONTACT_ID })
    );
    expect(res.status).toBe(201);
    expect(insertCalls['contact_activities'][0]).toMatchObject({
      organization_id: ORG,
      contact_id: CONTACT_ID,
      kind: 'note',
      body: 'Sent the revised quote',
      actor_user_id: 'user-1',
    });
  });

  it('refuses to let a human mint a system activity kind', async () => {
    const res = await createActivityPOST(
      jsonRequest(`/api/v1/crm/contacts/${CONTACT_ID}/activities`, 'POST', {
        kind: 'message',
        body: 'fake inbound message',
      }),
      params({ contactId: CONTACT_ID })
    );
    expect(res.status).toBe(400);
    expect(insertCalls['contact_activities']).toBeUndefined();
  });
});

describe('CRM deals', () => {
  const DEAL = {
    id: DEAL_ID,
    organization_id: ORG,
    contact_id: CONTACT_ID,
    title: 'Annual maintenance',
    amount_cents: 120000,
    currency: 'EUR',
    stage: 'lead',
    expected_close_on: null,
    owner_user_id: 'user-1',
    created_at: '2026-12-02T10:00:00Z',
    updated_at: '2026-12-02T10:00:00Z',
  };

  it('lists deals', async () => {
    tableResults['deals'] = [{ data: [DEAL], error: null }];
    const res = await listDealsGET(makeRequest('/api/v1/crm/deals'));
    expect(res.status).toBe(200);
    expect((await res.json()).deals).toHaveLength(1);
  });

  it('rejects an unknown stage filter', async () => {
    const res = await listDealsGET(makeRequest('/api/v1/crm/deals?stage=negotiating'));
    expect(res.status).toBe(400);
  });

  it('creates a deal owned by the caller, defaulting to lead', async () => {
    tableResults['deals'] = [{ data: [DEAL], error: null }];
    const res = await createDealPOST(
      jsonRequest('/api/v1/crm/deals', 'POST', {
        contactId: CONTACT_ID,
        title: 'Annual maintenance',
        amountCents: 120000,
        currency: 'eur',
      })
    );
    expect(res.status).toBe(201);
    expect(insertCalls['deals'][0]).toMatchObject({
      organization_id: ORG,
      contact_id: CONTACT_ID,
      title: 'Annual maintenance',
      amount_cents: 120000,
      currency: 'EUR',
      stage: 'lead',
      owner_user_id: 'user-1',
    });
  });

  it('maps a cross-organization contact refusal to 400 without confirming it exists', async () => {
    tableResults['deals'] = [{ data: null, error: { code: '23503' } }];
    const res = await createDealPOST(
      jsonRequest('/api/v1/crm/deals', 'POST', { contactId: CONTACT_ID, title: 'Nope' })
    );
    expect(res.status).toBe(400);
  });

  it('maps an RLS refusal on create to 403', async () => {
    tableResults['deals'] = [{ data: null, error: { code: '42501' } }];
    const res = await createDealPOST(
      jsonRequest('/api/v1/crm/deals', 'POST', { contactId: CONTACT_ID, title: 'Nope' })
    );
    expect(res.status).toBe(403);
  });

  it('moves a deal through the pipeline by stage', async () => {
    tableResults['deals'] = [{ data: [{ ...DEAL, stage: 'won' }], error: null }];
    const res = await patchDealPATCH(
      jsonRequest(`/api/v1/crm/deals/${DEAL_ID}`, 'PATCH', { stage: 'won' }),
      params({ dealId: DEAL_ID })
    );
    expect(res.status).toBe(200);
    expect(updateCalls['deals'][0]).toEqual({ stage: 'won' });
  });

  it('rejects a stage outside the fixed set', async () => {
    const res = await patchDealPATCH(
      jsonRequest(`/api/v1/crm/deals/${DEAL_ID}`, 'PATCH', { stage: 'negotiating' }),
      params({ dealId: DEAL_ID })
    );
    expect(res.status).toBe(400);
  });

  it('answers 404 for a deal outside the organization', async () => {
    tableResults['deals'] = [{ data: [], error: null }];
    const res = await patchDealPATCH(
      jsonRequest(`/api/v1/crm/deals/${DEAL_ID}`, 'PATCH', { stage: 'lost' }),
      params({ dealId: DEAL_ID })
    );
    expect(res.status).toBe(404);
  });
});
