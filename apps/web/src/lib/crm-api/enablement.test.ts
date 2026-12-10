import { describe, expect, it, vi } from 'vitest';
import { createBuiltInCalendarTools } from '@tugpt/connect-runtime';
import { buildChatToolset } from '@/lib/chat/connect';
import { loadChatToolRegistry } from '@/lib/chat/mcp';
import type { CapabilityRow, ChatDb } from '@/lib/chat/store';
import {
  createCrmTools,
  CRM_GET_COMPANY,
  CRM_LIST_ACTIVITIES,
  CRM_LIST_DEALS,
  CRM_PIPELINE_SUMMARY,
  CRM_PROVIDER_KEY,
  CRM_SEARCH_CONTACTS,
  type CrmToolReader,
} from './tools';

// The first-party enablement wiring (migration 20261129000013, parts
// 3–4), proven at the two seams the chat layer owns:
//
//   REGISTRY — loadChatToolRegistry, the per-request registry, now
//   builds the CRM tools next to the calendar builtins, each with a
//   reader bound to the request's organization. Presence is not
//   reachability: the capability state gates that, and the pgTAP
//   suite proves a stock org's rows are all 'not_available'.
//
//   TOKEN STEP — the runtime asks for an access token before running
//   any tool. A first-party connection holds no broker credential, so
//   buildChatToolset answers that step itself for tugpt_crm
//   connections (after authorization has passed) and never touches
//   the broker; any other provider still goes to the broker and fails
//   there when the broker cannot serve it.

const ORG = 'aaaaaaaa-0000-0000-0000-0000000000a1';
const CONN = '22222222-2222-4222-8222-222222222222';

// --- Registry -----------------------------------------------------------------

function makeReaderDb() {
  const chain: Record<string, unknown> = {};
  const record = () => () => chain;
  for (const method of ['select', 'eq', 'or', 'order', 'limit', 'in']) chain[method] = record();
  chain.then = (
    resolve: (value: { data: unknown; error: unknown }) => unknown,
    reject?: (reason: unknown) => unknown
  ) =>
    Promise.resolve({
      data: [
        { id: 'c1', display_name: 'María García', phone: '34611223344', email: null },
      ],
      error: null,
    }).then(resolve, reject);
  return { from: () => chain, rpc: vi.fn(async () => ({ data: null, error: null })) };
}

describe('loadChatToolRegistry — the per-request registry carries the CRM tools', () => {
  it('resolves all five crm.* capabilities to runnable tools', async () => {
    const registry = await loadChatToolRegistry(makeReaderDb() as unknown as ChatDb, ORG, {
      audit: null,
      env: {},
    });
    for (const capabilityKey of [
      CRM_SEARCH_CONTACTS,
      CRM_LIST_DEALS,
      CRM_GET_COMPANY,
      CRM_LIST_ACTIVITIES,
      CRM_PIPELINE_SUMMARY,
    ]) {
      const tool = registry.toolFor({
        capabilityKey,
        providerKey: CRM_PROVIDER_KEY,
        connectionId: CONN,
        permissionClass: 'read',
      });
      expect(tool, capabilityKey).toBeDefined();
      expect(tool?.provider).toBe(CRM_PROVIDER_KEY);
      expect(tool?.risk).toBe('read');
    }
    // The calendar builtins are untouched by the addition.
    expect(
      registry.toolFor({
        capabilityKey: 'calendar.find_availability',
        providerKey: 'google',
        connectionId: CONN,
        permissionClass: 'read',
      })
    ).toBeDefined();
  });

  it('a registry CRM tool reads through the reader bound to the request’s organization', async () => {
    const registry = await loadChatToolRegistry(makeReaderDb() as unknown as ChatDb, ORG, {
      audit: null,
      env: {},
    });
    const tool = registry.toolFor({
      capabilityKey: CRM_SEARCH_CONTACTS,
      providerKey: CRM_PROVIDER_KEY,
      connectionId: CONN,
      permissionClass: 'read',
    });
    if (!tool) throw new Error('expected the CRM search tool');
    const validated = tool.validate({ query: 'maría' }, Date.now());
    if (!validated.ok) throw new Error('expected valid');
    const result = await tool.execute(validated.value, { accessToken: '', now: () => 0, externalAccountId: null });
    expect(result).toEqual({
      ok: true,
      data: {
        contacts: [{ id: 'c1', displayName: 'María García', phone: '34611223344', email: null }],
      },
    });
  });
});

// --- Token step -----------------------------------------------------------------

const reader: CrmToolReader = {
  searchContacts: vi.fn(async () => [
    { id: 'c1', displayName: 'María García', phone: '34611223344', email: null },
  ]),
  listDeals: vi.fn(async () => []),
  getCompany: vi.fn(async () => null),
  listActivities: vi.fn(async () => []),
  pipelineSummary: vi.fn(async () => []),
};

function toolsetDb(providerKey: string, capabilityKey: string, scopes: string[] = []) {
  const accounts = {
    id: CONN,
    organization_id: 'org-1',
    owner_type: 'organization',
    owner_user_id: null,
    provider_key: providerKey,
    status: 'connected',
    scopes,
  };
  const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: accounts, error: null }) };
  const rpc = vi.fn(async (fn: string) =>
    fn === 'list_chat_capabilities'
      ? {
          data: [
            {
              capability_key: capabilityKey,
              provider_key: providerKey,
              provider_name: 'Provider',
              description: 'd',
              permission_class: 'read',
              state: 'connected',
              connection_id: CONN,
            },
          ],
          error: null,
        }
      : { data: null, error: null }
  );
  return { db: { from: () => q, rpc } as unknown as ChatDb, rpc };
}

const crmRow: CapabilityRow = {
  capabilityKey: CRM_SEARCH_CONTACTS,
  providerKey: CRM_PROVIDER_KEY,
  providerName: 'TuGPT CRM',
  description: 'd',
  permissionClass: 'read',
  state: 'connected',
  connectionId: CONN,
} as CapabilityRow;

const ctx = { organizationId: 'org-1', userId: 'u-1', threadId: 't-1' };

describe('buildChatToolset — the first-party token answer', () => {
  it('runs a CRM tool without the broker: the inner token source is never called', async () => {
    const inner = {
      getAccessToken: vi.fn(async () => ({ ok: false as const, code: 'UNAVAILABLE' as const })),
    };
    const { db, rpc } = toolsetDb(CRM_PROVIDER_KEY, CRM_SEARCH_CONTACTS);
    const ts = buildChatToolset(db, ctx, [crmRow], {
      tools: createCrmTools(reader),
      tokens: inner,
    });
    const r = await ts.execute({ id: 'c1', name: 'crm_search_contacts', arguments: { query: 'maría' } });
    expect(r.ok).toBe(true);
    expect(r.content).toContain('María García');
    expect(inner.getAccessToken).not.toHaveBeenCalled();
    // The call is audited like any other tool call.
    expect(rpc).toHaveBeenCalledWith('record_connect_tool_call', expect.anything());
  });

  it('any other provider still goes to the token source and fails there', async () => {
    const inner = {
      getAccessToken: vi.fn(async () => ({ ok: false as const, code: 'UNAVAILABLE' as const })),
    };
    const { db } = toolsetDb('google', 'calendar.find_availability', [
      'https://www.googleapis.com/auth/calendar.freebusy',
    ]);
    const googleRow: CapabilityRow = {
      capabilityKey: 'calendar.find_availability',
      providerKey: 'google',
      providerName: 'Google',
      description: 'd',
      permissionClass: 'read',
      state: 'connected',
      connectionId: CONN,
    } as CapabilityRow;
    const ts = buildChatToolset(db, ctx, [googleRow], {
      tools: createBuiltInCalendarTools(),
      tokens: inner,
    });
    const r = await ts.execute({
      id: 'c2',
      name: 'calendar_find_availability',
      arguments: { start: '2027-01-01T00:00:00Z', end: '2027-01-01T01:00:00Z', durationMinutes: 30, timeZone: 'UTC' },
    });
    // The control: a broker-backed provider with an unservable token
    // source is refused at the token step — the first-party answer is
    // scoped to tugpt_crm connections, not a general bypass.
    expect(r.ok).toBe(false);
    expect(inner.getAccessToken).toHaveBeenCalledTimes(1);
  });
});
