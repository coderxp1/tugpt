/**
 * The complete custom-agent journey, plus ChatGPT's permission-regression
 * battery, against a stateful in-memory store that emulates the database
 * semantics the service layer relies on (RLS visibility per caller, the
 * save_custom_agent RPC's owner-only writes and version bumps, the
 * server-only run-instructions RPC, and SECURITY INVOKER knowledge search
 * under the caller's current readability).
 *
 * The emulation is deliberately faithful where the battery bites:
 *  - an agent's saved tools/collections are configuration, never a grant:
 *    every run-time read (capability partition input, retrieval) is taken
 *    from the CALLER's CURRENT state, so revoking a connection or a
 *    collection after creation changes the next run, not the saved row;
 *  - a disabled agent (20261129000052) is refused by loadAgentForThread and
 *    loadAgentForRun with the same 404 as an unreadable or missing one,
 *    while remaining visible to its owner for management;
 *  - another organization's agent is indistinguishable from a missing id
 *    at every step of the journey.
 *
 * The streamed turn itself (runAgentTurn) and its message persistence are
 * covered against a real stack by workspace-api.integration.test.ts; this
 * file verifies the governance the turn applies before anything streams:
 * loadAgentForRun (config + instructions), partitionAgentTools (the
 * execution-time tool intersection agent-turn.ts composes) and
 * retrieveForAgent (caller-scoped knowledge).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantContext } from '@tugpt/auth';
import type { CapabilityRow } from '@/lib/chat/store';
import {
  agentCollectionIds, createAgent, deleteAgent, getAgent, listAgents, loadAgentForRun, loadAgentForThread,
  parseAgentInput, retrieveForAgent, updateAgent,
} from './agents';
import { partitionAgentTools } from './agent-tools';
import type { DbResult, WorkspaceDb } from './db';
import { WorkspaceError } from './errors';

afterEach(() => vi.unstubAllEnvs());

const ORG_A = 'c1000000-0000-4000-8000-00000000000a';
const ORG_B = 'c1000000-0000-4000-8000-00000000000b';
const OWNER = 'c1100000-0000-4000-8000-000000000001'; // org A owner
const MEMBER = 'c1100000-0000-4000-8000-000000000002'; // org A member (role 'agent')
const OWNER_B = 'c1100000-0000-4000-8000-000000000003'; // org B owner
const COL_SHARED = 'c1200000-0000-4000-8000-000000000001'; // org A, OWNER's, organization-visible
const COL_OWNER = 'c1200000-0000-4000-8000-000000000002'; // org A, OWNER's, private
const MISSING = 'c1900000-0000-4000-8000-000000000099';

const CAL = { capability: 'calendar.read', provider: 'google' };
const CRM = { capability: 'crm.search', provider: 'tugpt_crm' };

interface AgentRow {
  id: string; organization_id: string; owner_user_id: string; name: string; description: string | null;
  instructions: string; model_key: string | null; visibility: string; tools: unknown; conversation_starters: string[];
  version: number; created_at: string; updated_at: string; disabled_at: string | null;
}
interface CollectionRow { id: string; organization_id: string; owner_user_id: string; name: string; visibility: string }
interface DocRow { collection_id: string; chunk_id: string; document_id: string; file_id: string; title: string; ordinal: number; snippet: string }

interface Store {
  agents: AgentRow[];
  links: { agent_id: string; collection_id: string; organization_id: string }[];
  collections: CollectionRow[];
  members: Map<string, string>;
  docs: DocRow[];
  seq: number;
}

const stamp = (s: Store) => new Date(Date.UTC(2026, 0, 1) + ++s.seq * 1000).toISOString();
const newId = (s: Store) => `c1300000-0000-4000-8000-${String(++s.seq).padStart(12, '0')}`;

function makeStore(): Store {
  const s: Store = { agents: [], links: [], collections: [], members: new Map(), docs: [], seq: 0 };
  s.members.set(`${ORG_A}:${OWNER}`, 'owner');
  s.members.set(`${ORG_A}:${MEMBER}`, 'agent');
  s.members.set(`${ORG_B}:${OWNER_B}`, 'owner');
  s.collections.push(
    { id: COL_SHARED, organization_id: ORG_A, owner_user_id: OWNER, name: 'Company policies', visibility: 'organization' },
    { id: COL_OWNER, organization_id: ORG_A, owner_user_id: OWNER, name: 'Board notes', visibility: 'private' },
  );
  s.docs.push(
    { collection_id: COL_SHARED, chunk_id: 'k1', document_id: 'd1', file_id: 'f1', title: 'roadmap.md', ordinal: 0, snippet: 'The quantum ledger migration ships in Q3.' },
    { collection_id: COL_OWNER, chunk_id: 'k2', document_id: 'd2', file_id: 'f2', title: 'board.md', ordinal: 0, snippet: 'Confidential: the Contoso acquisition closes in March.' },
  );
  return s;
}

const isMember = (s: Store, org: string, user: string) => s.members.has(`${org}:${user}`);
const roleOf = (s: Store, org: string, user: string) => s.members.get(`${org}:${user}`) ?? 'viewer';
const canReadAgent = (s: Store, user: string, a: AgentRow) =>
  isMember(s, a.organization_id, user) && (a.owner_user_id === user || a.visibility === 'organization');
const canReadCollection = (s: Store, user: string, c: CollectionRow) =>
  isMember(s, c.organization_id, user) && (c.owner_user_id === user || c.visibility === 'organization');
const CONTENT_FIELDS = ['name', 'description', 'instructions', 'model_key', 'visibility', 'tools', 'conversation_starters', 'disabled_at'] as const;

/** One caller's RLS-bound session over the shared store (the WorkspaceDb subset agents.ts uses). */
function sessionDb(s: Store, caller: string): WorkspaceDb {
  const visible = (table: string): Record<string, unknown>[] => {
    if (table === 'custom_agents') return s.agents.filter((a) => canReadAgent(s, caller, a)) as unknown as Record<string, unknown>[];
    if (table === 'knowledge_collections') return s.collections.filter((c) => canReadCollection(s, caller, c)) as unknown as Record<string, unknown>[];
    if (table === 'custom_agent_collections') {
      return s.links.filter((l) => {
        const a = s.agents.find((x) => x.id === l.agent_id);
        return a !== undefined && canReadAgent(s, caller, a);
      }) as unknown as Record<string, unknown>[];
    }
    return [];
  };
  const deletable = (table: string, row: Record<string, unknown>): boolean => {
    if (table === 'custom_agents') {
      const a = row as unknown as AgentRow;
      const role = roleOf(s, a.organization_id, caller);
      return role !== 'viewer' && (a.owner_user_id === caller || (a.visibility === 'organization' && (role === 'owner' || role === 'admin')));
    }
    if (table === 'custom_agent_collections') {
      const a = s.agents.find((x) => x.id === row.agent_id);
      return a !== undefined && a.owner_user_id === caller && roleOf(s, a.organization_id, caller) !== 'viewer';
    }
    return false;
  };
  const from = (table: string) => ({
    select: () => query(table, 'select'),
    insert: () => { throw new Error('insert not emulated'); },
    update: () => { throw new Error('update not emulated'); },
    delete: () => query(table, 'delete'),
  });
  function query(table: string, mode: 'select' | 'delete') {
    const filters: { col: string; op: 'eq' | 'in'; v: unknown }[] = [];
    const orders: { col: string; asc: boolean }[] = [];
    let limitN: number | null = null;
    const run = (): DbResult => {
      let rows = visible(table).filter((r) => filters.every((f) =>
        f.op === 'eq' ? r[f.col] === f.v : (f.v as unknown[]).includes(r[f.col])));
      for (const o of [...orders].reverse()) {
        rows = [...rows].sort((x, y) => (String(x[o.col]) < String(y[o.col]) ? -1 : String(x[o.col]) > String(y[o.col]) ? 1 : 0) * (o.asc ? 1 : -1));
      }
      if (limitN !== null) rows = rows.slice(0, limitN);
      if (mode === 'delete') {
        const gone = rows.filter((r) => deletable(table, r));
        if (table === 'custom_agents') s.agents = s.agents.filter((a) => !gone.includes(a as unknown as Record<string, unknown>));
        if (table === 'custom_agent_collections') s.links = s.links.filter((l) => !gone.includes(l as unknown as Record<string, unknown>));
        return { data: gone, error: null };
      }
      return { data: rows.map((r) => ({ ...r })), error: null };
    };
    const q: Record<string, unknown> = {
      select: () => q, eq: (c: string, v: unknown) => { filters.push({ col: c, op: 'eq', v }); return q; },
      is: () => q, in: (c: string, v: readonly unknown[]) => { filters.push({ col: c, op: 'in', v }); return q; },
      lt: () => q, order: (c: string, o: { ascending: boolean }) => { orders.push({ col: c, asc: o.ascending }); return q; },
      limit: (n: number) => { limitN = n; return q; },
      single: async () => { const r = run(); const d = r.data as unknown[]; return d.length === 1 ? { data: d[0], error: null } : { data: null, error: { message: 'PGRST116', code: 'PGRST116' } }; },
      maybeSingle: async () => { const r = run(); const d = r.data as unknown[]; return { data: d[0] ?? null, error: null }; },
      then: (ok: (v: DbResult) => unknown, ko: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, ko),
    };
    return q;
  }
  const rpc = async (fn: string, args: Record<string, unknown>): Promise<DbResult> => {
    if (fn === 'save_custom_agent') return saveRpc(s, caller, args);
    if (fn === 'custom_agent_instructions') {
      const rows = (args.p_agent_ids as string[])
        .map((id) => s.agents.find((a) => a.id === id))
        .filter((a): a is AgentRow => a !== undefined && a.owner_user_id === caller && roleOf(s, a.organization_id, caller) !== 'viewer')
        .map((a) => ({ agent_id: a.id, instructions: a.instructions }));
      return { data: rows, error: null };
    }
    if (fn === 'link_custom_agent_collection') {
      const agent = s.agents.find((a) => a.id === args.p_agent_id);
      if (!agent) return { data: null, error: { message: 'AGENT_NOT_FOUND', code: '22023' } };
      const col = s.collections.find((c) => c.id === args.p_collection_id);
      if (!col || !canReadCollection(s, caller, col)) return { data: null, error: { message: 'COLLECTION_NOT_FOUND', code: '22023' } };
      if (s.links.some((l) => l.agent_id === agent.id && l.collection_id === col.id)) return { data: false, error: null };
      s.links.push({ agent_id: agent.id, collection_id: col.id, organization_id: agent.organization_id });
      return { data: true, error: null };
    }
    if (fn === 'search_knowledge_hybrid') {
      const ids = (args.p_collection_ids as string[] | null) ?? [];
      const terms = String(args.p_query).split(' or ').map((t) => t.toLowerCase());
      const hits = s.docs
        .filter((d) => ids.includes(d.collection_id))
        .filter((d) => { const c = s.collections.find((x) => x.id === d.collection_id); return c !== undefined && canReadCollection(s, caller, c); })
        .filter((d) => terms.some((t) => `${d.title} ${d.snippet}`.toLowerCase().includes(t)))
        .map((d) => ({ chunk_id: d.chunk_id, document_id: d.document_id, collection_id: d.collection_id, file_id: d.file_id, title: d.title, ordinal: d.ordinal, snippet: d.snippet, rank: 1, fts_score: 1, semantic_score: null, match: 'keyword' }));
      return { data: hits, error: null };
    }
    return { data: null, error: { message: `unemulated rpc ${fn}` } };
  };
  return { from, rpc } as unknown as WorkspaceDb;
}

/** save_custom_agent (20261120100008 + 20261120200001 + 20261129000052), emulated. */
function saveRpc(s: Store, caller: string, args: Record<string, unknown>): DbResult {
  const org = args.p_organization_id as string;
  const values = (args.p_values ?? {}) as Record<string, unknown>;
  const wanted = (args.p_collection_ids as string[] | null) ?? null;
  if (wanted !== null) {
    if (wanted.length > 10) return { data: null, error: { message: 'TOO_MANY_COLLECTIONS', code: '22023' } };
    const okAll = wanted.every((id) => { const c = s.collections.find((x) => x.id === id && x.organization_id === org); return c !== undefined && canReadCollection(s, caller, c); });
    if (!okAll) return { data: null, error: { message: 'INVALID_COLLECTION', code: '22023' } };
  }
  const applyLinks = (agent: AgentRow) => {
    if (wanted === null) return;
    s.links = s.links.filter((l) => {
      if (l.agent_id !== agent.id || wanted.includes(l.collection_id)) return true;
      const c = s.collections.find((x) => x.id === l.collection_id);
      return !(c !== undefined && canReadCollection(s, caller, c)); // invisible links stay, as in SQL
    });
    for (const id of wanted) {
      if (!s.links.some((l) => l.agent_id === agent.id && l.collection_id === id)) {
        s.links.push({ agent_id: agent.id, collection_id: id, organization_id: org });
      }
    }
  };
  if (args.p_agent_id === null || args.p_agent_id === undefined) {
    const t = stamp(s);
    const agent: AgentRow = {
      id: newId(s), organization_id: org, owner_user_id: caller,
      name: String(values.name ?? ''), description: (values.description as string | null) ?? null,
      instructions: String(values.instructions ?? ''), model_key: (values.model_key as string | null) ?? null,
      visibility: String(values.visibility ?? 'private'), tools: values.tools ?? [], conversation_starters: (values.conversation_starters as string[]) ?? [],
      version: 1, created_at: t, updated_at: t, disabled_at: null, // create ignores `disabled`, as in SQL
    };
    s.agents.push(agent);
    applyLinks(agent);
    return { data: agent.id, error: null };
  }
  const agent = s.agents.find((a) => a.id === args.p_agent_id && a.organization_id === org && a.owner_user_id === caller);
  if (!agent) return { data: null, error: { message: 'NOT_FOUND', code: 'P0002' } };
  const before = JSON.stringify(CONTENT_FIELDS.map((f) => agent[f]));
  if ('name' in values) agent.name = String(values.name);
  if ('description' in values) agent.description = values.description as string | null;
  if ('instructions' in values) agent.instructions = String(values.instructions);
  if ('model_key' in values) agent.model_key = values.model_key as string | null;
  if ('visibility' in values) agent.visibility = String(values.visibility);
  if ('tools' in values) agent.tools = values.tools;
  if ('conversation_starters' in values) agent.conversation_starters = values.conversation_starters as string[];
  if ('disabled' in values) agent.disabled_at = values.disabled === true ? stamp(s) : null;
  if (JSON.stringify(CONTENT_FIELDS.map((f) => agent[f])) !== before) { agent.version += 1; agent.updated_at = stamp(s); }
  applyLinks(agent);
  return { data: agent.id, error: null };
}

/** The sso_control-side client: only custom_agent_run_instructions lives there. */
function controlDb(s: Store): WorkspaceDb {
  return {
    rpc: async (fn: string, args: Record<string, unknown>): Promise<DbResult> => {
      if (fn !== 'custom_agent_run_instructions') return { data: null, error: { message: `unemulated rpc ${fn}` } };
      const a = s.agents.find((x) => x.id === args.p_agent_id && x.organization_id === args.p_organization_id);
      const user = args.p_user_id as string;
      return { data: a !== undefined && a.disabled_at === null && canReadAgent(s, user, a) ? a.instructions : null, error: null };
    },
  } as unknown as WorkspaceDb;
}

const tenant = (org: string, role: string) => ({ organizationId: org, role }) as unknown as TenantContext;
const shape = (e: unknown) => ({ status: (e as { status?: number }).status, code: (e as { code?: string }).code });
const thrown = async (p: Promise<unknown>) => p.then(() => 'no error', (e: unknown) => shape(e));
const cap = (capabilityKey: string, providerKey: string, state: CapabilityRow['state']): CapabilityRow =>
  ({ capabilityKey, providerKey, providerName: providerKey, state }) as CapabilityRow;

let store: Store;
beforeEach(() => {
  vi.stubEnv('TUGPT_PRIVATE_LLM_URL', 'http://127.0.0.1:9/v1'); // catalogue: one tier, capability id 'assistant'
  store = makeStore();
});

async function createShippingAgent(db: WorkspaceDb, who: string, t: TenantContext) {
  return createAgent(db, t, who, parseAgentInput({
    name: 'Shipping helper', instructions: 'Answer shipping questions from the policy.',
    modelKey: 'assistant', visibility: 'organization', tools: [CAL, CRM], collectionIds: [COL_SHARED, COL_OWNER],
  }, 'create'));
}

describe('the complete custom-agent journey', () => {
  it('create, configure, save, select, run-govern, edit, disable, re-enable', async () => {
    const ownerDb = sessionDb(store, OWNER);
    const memberDb = sessionDb(store, MEMBER);
    const ctl = controlDb(store);

    // Create + configure (instructions, authorized tier, knowledge, tools) and save.
    const created = await createShippingAgent(ownerDb, OWNER, tenant(ORG_A, 'owner'));
    expect(created).toMatchObject({
      name: 'Shipping helper', instructions: 'Answer shipping questions from the policy.', modelKey: 'assistant',
      visibility: 'organization', tools: [CAL, CRM], disabled: false, version: 1, ownedByMe: true, canEdit: true,
    });
    expect([...created.collectionIds].sort()).toEqual([COL_OWNER, COL_SHARED].sort());
    const id = created.id;

    // A member sees the shared agent without its instructions and without the owner's private collection.
    const memberView = await getAgent(memberDb, tenant(ORG_A, 'agent'), MEMBER, id);
    expect(memberView).toMatchObject({ instructions: '', canEdit: false, collectionIds: [COL_SHARED], disabled: false });

    // Select it in Workspace (the thread-start read).
    await expect(loadAgentForThread(memberDb, ORG_A, id)).resolves.toMatchObject({ id, name: 'Shipping helper', disabled: false });

    // Execute: the run load serves instructions server-side, and the turn's governance applies.
    const run = await loadAgentForRun(memberDb, ctl, ORG_A, MEMBER, id);
    expect(run.instructions).toBe('Answer shipping questions from the policy.');
    expect(run.tools).toEqual([CAL, CRM]);
    // Knowledge at run time: the member retrieves the shared collection, never the owner's private one.
    const hits = await retrieveForAgent(memberDb, ORG_A, id, 'quantum ledger migration', null);
    expect(hits.map((h) => h.collectionId)).toEqual([COL_SHARED]);
    expect(await retrieveForAgent(memberDb, ORG_A, id, 'Contoso acquisition', null)).toEqual([]);
    // The owner, running the same agent, does retrieve their own collection.
    const ownerHits = await retrieveForAgent(ownerDb, ORG_A, id, 'Contoso acquisition', null);
    expect(ownerHits.map((h) => h.collectionId)).toEqual([COL_OWNER]);

    // Edit: new instructions, narrower tools; the version moves once.
    const edited = await updateAgent(ownerDb, tenant(ORG_A, 'owner'), OWNER, id,
      parseAgentInput({ instructions: 'Answer in bullet points.', tools: [CAL] }, 'update', id));
    expect(edited).toMatchObject({ instructions: 'Answer in bullet points.', tools: [CAL], version: 2, disabled: false });

    // Disable: still manageable by the owner, but nobody can select or run it.
    const disabledAgent = await updateAgent(ownerDb, tenant(ORG_A, 'owner'), OWNER, id, parseAgentInput({ disabled: true }, 'update', id));
    expect(disabledAgent).toMatchObject({ disabled: true, version: 3 });
    expect((await getAgent(ownerDb, tenant(ORG_A, 'owner'), OWNER, id)).disabled).toBe(true);
    expect(await thrown(loadAgentForThread(memberDb, ORG_A, id))).toEqual({ status: 404, code: 'NOT_FOUND' });
    expect(await thrown(loadAgentForThread(ownerDb, ORG_A, id))).toEqual({ status: 404, code: 'NOT_FOUND' });
    expect(await thrown(loadAgentForRun(memberDb, ctl, ORG_A, MEMBER, id))).toEqual({ status: 404, code: 'NOT_FOUND' });

    // Re-enable: the journey works again end to end.
    const enabled = await updateAgent(ownerDb, tenant(ORG_A, 'owner'), OWNER, id, parseAgentInput({ disabled: false }, 'update', id));
    expect(enabled).toMatchObject({ disabled: false, version: 4 });
    await expect(loadAgentForThread(memberDb, ORG_A, id)).resolves.toMatchObject({ id, disabled: false });
    await expect(loadAgentForRun(memberDb, ctl, ORG_A, MEMBER, id)).resolves.toMatchObject({ instructions: 'Answer in bullet points.' });
  });
});

describe('permission-regression battery', () => {
  it('(a) effective tools never exceed the caller\u2019s current capabilities', async () => {
    const ownerDb = sessionDb(store, OWNER);
    const memberDb = sessionDb(store, MEMBER);
    const agent = await createShippingAgent(ownerDb, OWNER, tenant(ORG_A, 'owner'));
    const run = await loadAgentForRun(memberDb, controlDb(store), ORG_A, MEMBER, agent.id);
    // The member has calendar connected but no CRM capability row at all.
    const p = partitionAgentTools(run.tools, [cap(CAL.capability, CAL.provider, 'connected')], []);
    expect(p.candidates.map((c) => c.capabilityKey)).toEqual([CAL.capability]);
    expect(p.unavailable).toEqual([{ ...CRM, reason: 'not_available' }]);
    // Org policy disabling a connected app is honored the same way.
    const p2 = partitionAgentTools(run.tools, [cap(CAL.capability, CAL.provider, 'connected'), cap(CRM.capability, CRM.provider, 'disabled_by_policy')], []);
    expect(p2.candidates.map((c) => c.capabilityKey)).toEqual([CAL.capability]);
    expect(p2.unavailable).toEqual([{ ...CRM, reason: 'disabled_by_policy' }]);
  });

  it('(b) a tool connection lost after creation is lost at execution; the saved config is unchanged', async () => {
    const ownerDb = sessionDb(store, OWNER);
    const memberDb = sessionDb(store, MEMBER);
    const agent = await createShippingAgent(ownerDb, OWNER, tenant(ORG_A, 'owner'));
    const run = await loadAgentForRun(memberDb, controlDb(store), ORG_A, MEMBER, agent.id);
    const both = [cap(CAL.capability, CAL.provider, 'connected'), cap(CRM.capability, CRM.provider, 'connected')];
    expect(partitionAgentTools(run.tools, both, []).candidates.map((c) => c.capabilityKey).sort()).toEqual([CAL.capability, CRM.capability].sort());
    // The member disconnects CRM after the agent was saved with it.
    const after = [cap(CAL.capability, CAL.provider, 'connected'), cap(CRM.capability, CRM.provider, 'requires_connection')];
    const p = partitionAgentTools(run.tools, after, []);
    expect(p.candidates.map((c) => c.capabilityKey)).toEqual([CAL.capability]);
    expect(p.unavailable).toEqual([{ ...CRM, reason: 'requires_connection' }]);
    // The saved configuration still lists the tool: configuration is not a grant, in either direction.
    expect((await getAgent(ownerDb, tenant(ORG_A, 'owner'), OWNER, agent.id)).tools).toEqual([CAL, CRM]);
  });

  it('(b) knowledge access lost after linking is lost at retrieval; the link itself survives', async () => {
    const memberDb = sessionDb(store, MEMBER);
    const ownerDb = sessionDb(store, OWNER);
    // An organization agent linked to the organization-visible collection.
    const agent = await createAgent(ownerDb, tenant(ORG_A, 'owner'), OWNER, parseAgentInput({
      name: 'Policy desk', instructions: 'Use the shared policies.', visibility: 'organization', collectionIds: [COL_SHARED],
    }, 'create'));
    expect((await retrieveForAgent(memberDb, ORG_A, agent.id, 'quantum ledger migration', null)).map((h) => h.collectionId)).toEqual([COL_SHARED]);
    // The collection's owner makes it private: the saved agent must not retain access for the member.
    store.collections.find((c) => c.id === COL_SHARED)!.visibility = 'private';
    expect(await retrieveForAgent(memberDb, ORG_A, agent.id, 'quantum ledger migration', null)).toEqual([]);
    expect(await agentCollectionIds(memberDb, ORG_A, agent.id)).toEqual([COL_SHARED]); // the link survives; access does not
    // The collection owner still retrieves through the same agent configuration.
    expect((await retrieveForAgent(ownerDb, ORG_A, agent.id, 'quantum ledger migration', null)).map((h) => h.collectionId)).toEqual([COL_SHARED]);
  });

  it('(c) a disabled agent cannot be selected or executed by anyone, and the refusal is the missing-agent refusal', async () => {
    const ownerDb = sessionDb(store, OWNER);
    const memberDb = sessionDb(store, MEMBER);
    const ctl = controlDb(store);
    const agent = await createShippingAgent(ownerDb, OWNER, tenant(ORG_A, 'owner'));
    await updateAgent(ownerDb, tenant(ORG_A, 'owner'), OWNER, agent.id, parseAgentInput({ disabled: true }, 'update', agent.id));
    const missing = await thrown(loadAgentForThread(memberDb, ORG_A, MISSING));
    expect(await thrown(loadAgentForThread(memberDb, ORG_A, agent.id))).toEqual(missing);
    expect(await thrown(loadAgentForThread(ownerDb, ORG_A, agent.id))).toEqual(missing);
    expect(await thrown(loadAgentForRun(memberDb, ctl, ORG_A, MEMBER, agent.id))).toEqual(missing);
    expect(await thrown(loadAgentForRun(ownerDb, ctl, ORG_A, OWNER, agent.id))).toEqual(missing);
  });

  it('(d) another organization\u2019s agent is indistinguishable from missing at every journey step', async () => {
    const ownerDb = sessionDb(store, OWNER);
    const bDb = sessionDb(store, OWNER_B);
    const ctl = controlDb(store);
    const agent = await createShippingAgent(ownerDb, OWNER, tenant(ORG_A, 'owner'));
    const tB = tenant(ORG_B, 'owner');
    const missingGet = await thrown(getAgent(bDb, tB, OWNER_B, MISSING));
    expect(await thrown(getAgent(bDb, tB, OWNER_B, agent.id))).toEqual(missingGet);
    expect(await thrown(updateAgent(bDb, tB, OWNER_B, agent.id, { name: 'hijack' }))).toEqual(missingGet);
    expect(await thrown(deleteAgent(bDb, ORG_B, agent.id))).toEqual(missingGet);
    expect(await thrown(loadAgentForThread(bDb, ORG_B, agent.id))).toEqual(missingGet);
    expect(await thrown(loadAgentForRun(bDb, ctl, ORG_B, OWNER_B, agent.id))).toEqual(missingGet);
    expect(await listAgents(bDb, tB, OWNER_B)).toEqual([]);
    // And the agent itself is untouched by the foreign attempts.
    expect((await getAgent(ownerDb, tenant(ORG_A, 'owner'), OWNER, agent.id)).name).toBe('Shipping helper');
  });

  it('parse-level: disabled must be a boolean, and create ignores it', async () => {
    expect(() => parseAgentInput({ disabled: 'yes' }, 'update', MISSING)).toThrowError(WorkspaceError);
    const ownerDb = sessionDb(store, OWNER);
    const agent = await createAgent(ownerDb, tenant(ORG_A, 'owner'), OWNER,
      parseAgentInput({ name: 'Fresh', instructions: 'x', disabled: true }, 'create'));
    expect(agent.disabled).toBe(false);
  });
});
