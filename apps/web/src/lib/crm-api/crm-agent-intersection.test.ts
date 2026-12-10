import { describe, expect, it } from 'vitest';
import { createBuiltInCalendarTools } from '@tugpt/connect-runtime';
import { builtinRegistry, type ChatToolRegistry } from '@/lib/chat/mcp';
import type { CapabilityRow } from '@/lib/chat/store';
import {
  attachAgentTools,
  partitionAgentTools,
} from '@/lib/workspace-data/agent-tools';
import type { AgentTool } from '@/lib/workspace-data/agents';
import {
  createCrmTools,
  CRM_LIST_DEALS,
  CRM_PROVIDER_KEY,
  CRM_SEARCH_CONTACTS,
  type CrmContactHit,
  type CrmDealHit,
  type CrmToolReader,
} from './tools';

// The caller-intersection property, proven for the CRM tools with the
// PRODUCTION intersection code (lib/workspace-data/agent-tools.ts — the
// exact functions agent-turn.ts composes) and the production registry
// lookup (builtinRegistry().toolFor):
//
//   An agent's configured tools are an upper bound, never a grant.
//   Whether a CRM tool reaches the model is decided by the CALLER's
//   capability rows — their organization, their policy state — and
//   when it does run, it reads through a reader bound to the CALLER's
//   organization, so the data is the caller's org's and no one else's.
//
// Shipped state today: migration 20261129000013 maps the crm.*
// capabilities to the first-party provider tugpt_crm, whose
// is_available stays FALSE — so list_chat_capabilities returns every
// crm row with state 'not_available' for every organization.
// Scenario 2 feeds exactly those rows: it is the live behavior, and
// the other scenarios pin the semantics a future availability flip
// (plus the org's synthetic connection) will inherit.

const ORG_A = 'aaaaaaaa-0000-0000-0000-0000000000a1';
const ORG_B = 'bbbbbbbb-0000-0000-0000-0000000000b1';

const CONTACTS: Record<string, CrmContactHit[]> = {
  [ORG_A]: [
    { id: 'a-maria', displayName: 'María García', phone: '34611223344', email: null },
    { id: 'a-jorge', displayName: 'Jorge Ruiz', phone: '34622334455', email: 'jorge@example.com' },
  ],
  [ORG_B]: [
    { id: 'b-maria', displayName: 'María Proveedora', phone: '34699887766', email: null },
  ],
};

const DEALS: Record<string, CrmDealHit[]> = {
  [ORG_A]: [
    {
      id: 'a-deal-1',
      title: 'First order',
      stage: 'lead',
      amountCents: null,
      currency: null,
      contactId: 'a-maria',
      companyId: null,
    },
  ],
  [ORG_B]: [
    {
      id: 'b-deal-1',
      title: 'Other org deal',
      stage: 'lead',
      amountCents: 5000,
      currency: 'EUR',
      contactId: 'b-maria',
      companyId: null,
    },
  ],
};

/** A reader bound to one organization, as crmToolReaderFor binds it. */
function readerFor(organizationId: string): CrmToolReader {
  return {
    async searchContacts(query, limit) {
      const q = query.toLowerCase();
      return CONTACTS[organizationId]
        .filter(
          (c) =>
            (c.displayName?.toLowerCase().includes(q) ?? false) ||
            c.phone.includes(q) ||
            (c.email?.toLowerCase().includes(q) ?? false)
        )
        .slice(0, limit);
    },
    async listDeals(stage, limit) {
      return DEALS[organizationId]
        .filter((d) => stage === null || d.stage === stage)
        .slice(0, limit);
    },
    async getCompany() {
      return null;
    },
    async listActivities() {
      return [];
    },
    async pipelineSummary() {
      return [];
    },
  };
}

function capRow(partial: Partial<CapabilityRow> & Pick<CapabilityRow, 'capabilityKey' | 'providerKey' | 'state'>): CapabilityRow {
  return {
    providerName: 'TuGPT CRM',
    description: '',
    permissionClass: 'read',
    connectionId: null,
    ...partial,
  };
}

function crmRow(state: CapabilityRow['state'], connectionId: string | null = null): CapabilityRow {
  return capRow({
    capabilityKey: CRM_SEARCH_CONTACTS,
    providerKey: CRM_PROVIDER_KEY,
    state,
    connectionId,
  });
}

const AGENT_TOOLS: AgentTool[] = [
  { capability: CRM_SEARCH_CONTACTS, provider: CRM_PROVIDER_KEY },
  { capability: CRM_LIST_DEALS, provider: CRM_PROVIDER_KEY },
];

function registryWithCrm(organizationId: string): ChatToolRegistry {
  return builtinRegistry([
    ...createBuiltInCalendarTools(),
    ...createCrmTools(readerFor(organizationId)),
  ]);
}

describe('custom agents × CRM — the caller intersection', () => {
  it('attaches the CRM tools when the CALLER has them connected, and execution reads only the caller’s org', async () => {
    const caps = [
      crmRow('connected', 'conn-a'),
      capRow({ capabilityKey: CRM_LIST_DEALS, providerKey: CRM_PROVIDER_KEY, state: 'connected', connectionId: 'conn-a' }),
    ];
    const { candidates, unavailable } = partitionAgentTools(AGENT_TOOLS, caps, []);
    expect(unavailable).toEqual([]);
    expect(candidates).toHaveLength(2);

    const registry = registryWithCrm(ORG_A);
    const { attached, unavailable: attachUnavailable } = attachAgentTools(candidates, registry, true);
    expect(attachUnavailable).toEqual([]);
    expect(attached).toHaveLength(2);

    // The attached row resolves to the CRM tool, and running it through
    // the caller-bound reader returns org A's data — org B's María and
    // org B's deal are unreachable from this instance.
    const tool = registry.toolFor(attached[0]);
    expect(tool?.capability).toBe(CRM_SEARCH_CONTACTS);
    const validated = tool!.validate({ query: 'maría' }, Date.now());
    if (!validated.ok) throw new Error('expected valid');
    const result = await tool!.execute(validated.value, { accessToken: '', now: () => 0, externalAccountId: null });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const data = result.data as { contacts: CrmContactHit[] };
      expect(data.contacts.map((c) => c.id)).toEqual(['a-maria']);
    }
  });

  it('the shipped state: no capability row for the caller means not_available, for every organization', () => {
    for (const caps of [[], [capRow({ capabilityKey: 'calendar.find_availability', providerKey: 'google', state: 'connected', connectionId: 'g1' })]]) {
      const { candidates, unavailable } = partitionAgentTools(AGENT_TOOLS, caps, []);
      expect(candidates).toEqual([]);
      expect(unavailable.map((u) => u.reason)).toEqual(['not_available', 'not_available']);
    }
  });

  it('the post-20261129000013 stock state: mapped rows reported not_available attach nothing, for every tool', () => {
    // What list_chat_capabilities actually returns for a stock org
    // after the first-party enablement migration: one row per crm
    // capability, provider tugpt_crm, state 'not_available' (the
    // provider's is_available is false), no connection. All five
    // tools — the original two and the three added with the mapping —
    // resolve unavailable with that exact reason.
    const allTools: AgentTool[] = [
      { capability: CRM_SEARCH_CONTACTS, provider: CRM_PROVIDER_KEY },
      { capability: CRM_LIST_DEALS, provider: CRM_PROVIDER_KEY },
      { capability: 'crm.get_company', provider: CRM_PROVIDER_KEY },
      { capability: 'crm.list_activities', provider: CRM_PROVIDER_KEY },
      { capability: 'crm.pipeline_summary', provider: CRM_PROVIDER_KEY },
    ];
    const caps = allTools.map((t) =>
      capRow({ capabilityKey: t.capability, providerKey: CRM_PROVIDER_KEY, state: 'not_available' })
    );
    const { candidates, unavailable } = partitionAgentTools(allTools, caps, []);
    expect(candidates).toEqual([]);
    expect(unavailable.map((u) => u.reason)).toEqual([
      'not_available', 'not_available', 'not_available', 'not_available', 'not_available',
    ]);
  });

  it('a policy-disabled row keeps the tool off even for an agent that asks for it', () => {
    const caps = [crmRow('disabled_by_policy')];
    const { candidates, unavailable } = partitionAgentTools([AGENT_TOOLS[0]], caps, []);
    expect(candidates).toEqual([]);
    expect(unavailable).toEqual([
      { capability: CRM_SEARCH_CONTACTS, provider: CRM_PROVIDER_KEY, reason: 'disabled_by_policy' },
    ]);
  });

  it('the same agent configuration attaches for org A’s caller and not for org B’s caller', () => {
    const capsA = [crmRow('connected', 'conn-a')];
    const capsB: CapabilityRow[] = []; // org B never enabled it; its list has no row
    const a = partitionAgentTools([AGENT_TOOLS[0]], capsA, []);
    const b = partitionAgentTools([AGENT_TOOLS[0]], capsB, []);
    expect(a.candidates).toHaveLength(1);
    expect(b.candidates).toEqual([]);
    expect(b.unavailable[0].reason).toBe('not_available');
  });

  it('the lightweight builtin registry alone cannot run a connected CRM row — the per-request registry is the wiring', () => {
    const caps = [crmRow('connected', 'conn-a')];
    const { candidates } = partitionAgentTools([AGENT_TOOLS[0]], caps, []);
    // builtinRegistry() holds the static calendar builtins only; CRM
    // tools need the caller's data port, so they exist solely in the
    // per-request registry loadChatToolRegistry builds (proven in
    // enablement.test.ts). A path that never upgrades its registry
    // therefore still cannot run them.
    const lightweightRegistry = builtinRegistry();
    const { attached, unavailable } = attachAgentTools(candidates, lightweightRegistry, true);
    expect(attached).toEqual([]);
    expect(unavailable[0].reason).toBe('not_available_in_chat');
  });

  it('a model without tool calling attaches nothing', () => {
    const caps = [crmRow('connected', 'conn-a')];
    const { candidates } = partitionAgentTools([AGENT_TOOLS[0]], caps, []);
    const { attached, unavailable } = attachAgentTools(candidates, registryWithCrm(ORG_A), false);
    expect(attached).toEqual([]);
    expect(unavailable[0].reason).toBe('model_without_tools');
  });

  it('capability and provider are matched as a pair — the same key under another provider does not attach', () => {
    const caps = [crmRow('connected', 'conn-a')];
    const foreign: AgentTool[] = [{ capability: CRM_SEARCH_CONTACTS, provider: 'google' }];
    const { candidates, unavailable } = partitionAgentTools(foreign, caps, []);
    expect(candidates).toEqual([]);
    expect(unavailable[0].reason).toBe('not_available');
  });

  it('data level: a reader bound to org B cannot see org A’s contacts or deals, by construction', async () => {
    const readerB = readerFor(ORG_B);
    await expect(readerB.searchContacts('María García', 10)).resolves.toEqual([]);
    await expect(readerB.searchContacts('maría', 10)).resolves.toEqual([
      expect.objectContaining({ id: 'b-maria' }),
    ]);
    const deals = await readerB.listDeals(null, 10);
    expect(deals.map((d) => d.id)).toEqual(['b-deal-1']);
  });
});
