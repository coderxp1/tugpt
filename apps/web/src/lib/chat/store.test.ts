import { describe, expect, it } from 'vitest';
import {
  appendMessage, appendServerMessage, authorizeCitations, ChatStoreError, getThread, listMessages, MAX_CITATION_SNIPPET, parseCitations,
  type ChatDb, type DbQuery, type DbResult, type MessageCitation, type StoredMessage,
} from './store';

const ORG = 'a4a00000-0000-4000-8000-00000000000a';
const THREAD = 'a4700000-0000-4000-8000-0000000000a2';
const AGENT = 'a4900000-0000-4000-8000-000000000009';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DOC1 = id(1), DOC2 = id(2), COL = id(10), COL_OTHER = id(11), FILE1 = id(21), FILE2 = id(22);

const cite = (n: number, documentId: string, fileId: string, collectionId = COL): MessageCitation =>
  ({ n, documentId, collectionId, fileId, title: `doc ${n}.md`, ordinal: n - 1, snippet: `excerpt ${n}` });

type Call = { table: string; op: string; cols?: string; values?: Record<string, unknown>; eq: Record<string, unknown>; in: Record<string, readonly unknown[]>; args?: Record<string, unknown> };

/**
 * Stand-in for chat_message_citations: the stored citations of the requested
 * messages that have any (document filtering is the database's job and is
 * covered by pgTAP; here only the merge is tested).
 */
function citationRpc(tables: Record<string, unknown>, args: Record<string, unknown>): DbResult {
  const wanted = new Set(args.p_message_ids as string[]);
  const msgs = (Array.isArray(tables.chat_messages) ? tables.chat_messages : []) as Record<string, unknown>[];
  return { data: msgs.filter((m) => wanted.has(m.id as string) && Array.isArray(m.citations) && (m.citations as unknown[]).length > 0)
    .map((m) => ({ message_id: m.id, citations: m.citations })), error: null };
}

/** Records every query and RPC; `tables` answers selects, `rpcs` answers RPCs, `fail` makes a table or RPC error out. */
function fakeDb(tables: Record<string, unknown>, fail: Set<string> = new Set(), rpcs: Record<string, (args: Record<string, unknown>) => DbResult> = {}) {
  const calls: Call[] = [];
  const db: ChatDb = {
    from(table: string) {
      const start = (op: string, values?: Record<string, unknown>) => {
        const c: Call = { table, op, values, eq: {}, in: {} }; calls.push(c);
        let desc = false; let limit = Infinity;
        // Like PostgREST: order and limit apply to the table's rows (stored oldest first here).
        const shape = (v: unknown) => (Array.isArray(v) ? (desc ? [...v].reverse() : v).slice(0, limit) : v);
        const result = (): DbResult => (fail.has(table) ? { data: null, error: { message: 'down' } }
          : { data: op === 'insert' ? { ...values, id: id(99), created_at: '2026-11-20T10:00:00Z' } : shape(table in tables ? tables[table] : []), error: null });
        const q: DbQuery = {
          select: (cols) => { c.cols = cols; return q; }, eq: (k, v) => { c.eq[k] = v; return q; }, is: (k, v) => { c.eq[k] = v; return q; },
          in: (k, vs) => { c.in[k] = vs; return q; }, order: (_k, o) => { desc = o.ascending === false; return q; }, limit: (n) => { limit = n; return q; },
          single: () => Promise.resolve(result()), maybeSingle: () => Promise.resolve(result()),
          then: (ok, ko) => Promise.resolve(result()).then(ok, ko),
        };
        return q;
      };
      return { select: (cols: string) => start('select').select(cols), insert: (v: object) => start('insert', v as Record<string, unknown>), update: (v: object) => start('update', v as Record<string, unknown>) };
    },
    rpc: (fn: string, args?: object) => {
      const a = (args ?? {}) as Record<string, unknown>;
      calls.push({ table: `rpc:${fn}`, op: 'rpc', eq: {}, in: {}, args: a });
      if (fail.has(`rpc:${fn}`)) return Promise.resolve({ data: null, error: { message: 'down' } });
      if (fn in rpcs) return Promise.resolve(rpcs[fn](a));
      if (fn === 'chat_message_citations') return Promise.resolve(citationRpc(tables, a));
      return Promise.resolve({ data: null, error: null });
    },
  };
  return { db, calls };
}

const row = (over: Record<string, unknown>) => ({
  id: id(50), role: 'assistant', content: 'Answer [1]', created_at: '2026-11-20T10:00:00Z', status: 'complete', mentions: [], capability_key: null,
  citations: [], knowledge_unavailable: false, ...over,
});

describe('chat store: thread agent identity (Q-9)', () => {
  it('returns agentId from the saved thread and null for plain chat', async () => {
    // CONF-1: the stored routing key is mapped to the opaque capability id; it never leaves the server.
    const t = { id: THREAD, title: 'T', model_key: 'tugpt-scout', updated_at: '2026-11-20T10:00:00Z' };
    const a = fakeDb({ chat_threads: { ...t, agent_id: AGENT } });
    expect(await getThread(a.db, ORG, THREAD)).toEqual({ id: THREAD, title: 'T', modelKey: 'assistant', capabilityId: 'assistant', updatedAt: '2026-11-20T10:00:00Z', agentId: AGENT });
    // A key no longer configured gets a stable opaque id, not the raw key.
    const old = await getThread(fakeDb({ chat_threads: { ...t, model_key: 'it-model', agent_id: null } }).db, ORG, THREAD);
    expect(old.capabilityId).toMatch(/^retired-[0-9a-f]{8}$/);
    expect(JSON.stringify(old)).not.toContain('it-model');
    expect(a.calls[0].cols).toContain('agent_id');
    expect(a.calls[0].eq).toMatchObject({ id: THREAD, organization_id: ORG, archived_at: null });
    expect((await getThread(fakeDb({ chat_threads: { ...t, agent_id: null } }).db, ORG, THREAD)).agentId).toBeNull();
    await expect(getThread(fakeDb({ chat_threads: null }).db, ORG, THREAD)).rejects.toEqual(new ChatStoreError('NOT_FOUND'));
  });
});

describe('chat store: citations (Q-9)', () => {
  it('parses exactly the contract fields and drops malformed entries', () => {
    const good = cite(1, DOC1, FILE1);
    expect(parseCitations([good, { ...good, extra: 'x' }])).toEqual([good, good]); // extra keys never leave the store
    expect(parseCitations([{ ...good, n: 0 }, { ...good, ordinal: -1 }, { ...good, documentId: 'nope' }, { ...good, title: 1 }, null, 'x'])).toEqual([]);
    expect(parseCitations('not-an-array')).toEqual([]);
    expect(parseCitations(Array.from({ length: 30 }, (_, i) => cite(i + 1, DOC1, FILE1)))).toHaveLength(20);
  });

  it('restores citations and knowledgeUnavailable on assistant messages; user/tool messages and plain chat have none', async () => {
    const { db, calls } = fakeDb({
      chat_messages: [
        row({ id: id(51), role: 'user', content: 'Q', citations: [cite(1, DOC1, FILE1)], knowledge_unavailable: true }), // impossible in the DB; ignored anyway
        row({ id: id(52), citations: [cite(1, DOC1, FILE1), cite(2, DOC2, FILE2)] }),
        row({ id: id(53), citations: [], knowledge_unavailable: true }),
      ],
      knowledge_documents: [{ id: DOC1, collection_id: COL, file_id: FILE1 }, { id: DOC2, collection_id: COL, file_id: FILE2 }],
    });
    const m = await listMessages(db, ORG, THREAD);
    expect(m.map((x) => [x.role, x.citations.length, x.knowledgeUnavailable])).toEqual([['user', 0, false], ['assistant', 2, false], ['assistant', 0, true]]);
    expect(m[1].citations).toEqual([cite(1, DOC1, FILE1), cite(2, DOC2, FILE2)]);
    // Q-9c F-2: the column itself is never selected; citations come only from the filtering RPC, for assistant messages.
    expect(calls[0].cols?.split(',')).not.toContain('citations');
    expect(calls[0].cols).toContain('knowledge_unavailable');
    expect(calls[1]).toMatchObject({ table: 'rpc:chat_message_citations', args: { p_organization_id: ORG, p_thread_id: THREAD, p_message_ids: [id(52), id(53)] } });
    // The app-side re-check still runs under the same (caller's) client, scoped to the tenant.
    expect(calls[2]).toMatchObject({ table: 'knowledge_documents', eq: { organization_id: ORG }, in: { id: [DOC1, DOC2] } });

    const plain = fakeDb({ chat_messages: [row({ role: 'user' }), row({})] });
    const p = await listMessages(plain.db, ORG, THREAD);
    expect(p.every((x) => x.citations.length === 0 && x.knowledgeUnavailable === false)).toBe(true);
    expect(plain.calls.map((c) => c.table)).toEqual(['chat_messages', 'rpc:chat_message_citations']); // no document query without citations
    const userOnly = fakeDb({ chat_messages: [row({ role: 'user' })] });
    await listMessages(userOnly.db, ORG, THREAD);
    expect(userOnly.calls.map((c) => c.table)).toEqual(['chat_messages']); // no RPC without assistant messages
  });

  it('shows only what the citation RPC returns, and fails closed when it fails', async () => {
    const stored = [cite(1, DOC1, FILE1), cite(2, DOC2, FILE2)];
    const docs = [{ id: DOC1, collection_id: COL, file_id: FILE1 }, { id: DOC2, collection_id: COL, file_id: FILE2 }];
    // The database dropped [2] (revoked): the app must not resurrect it from anywhere else.
    const { db } = fakeDb({ chat_messages: [row({ id: id(52), citations: stored })], knowledge_documents: docs }, new Set(),
      { chat_message_citations: () => ({ data: [{ message_id: id(52), citations: [stored[0]] }], error: null }) });
    expect((await listMessages(db, ORG, THREAD))[0].citations).toEqual([stored[0]]);
    const down = fakeDb({ chat_messages: [row({ id: id(52), citations: stored })], knowledge_documents: docs }, new Set(['rpc:chat_message_citations']));
    await expect(listMessages(down.db, ORG, THREAD)).rejects.toEqual(new ChatStoreError('STORE_UNAVAILABLE'));
    const denied = fakeDb({ chat_messages: [row({})] }, new Set(), { chat_message_citations: () => ({ data: null, error: { message: 'x', code: '42501' } }) });
    await expect(listMessages(denied.db, ORG, THREAD)).rejects.toEqual(new ChatStoreError('FORBIDDEN'));
  });

  it('omits citations whose document the reader can no longer read, or that moved; the rest keep their n', async () => {
    const msg = (citations: MessageCitation[]): StoredMessage => ({
      id: id(60), role: 'assistant', content: 'a [1] b [2] c [3]', createdAt: 'x', status: 'complete', mentions: [], capabilityKey: null, citations, knowledgeUnavailable: false, toolResult: null,
    });
    const DOC3 = id(3);
    const { db } = fakeDb({ knowledge_documents: [{ id: DOC1, collection_id: COL, file_id: FILE1 }, { id: DOC3, collection_id: COL_OTHER, file_id: FILE2 }] });
    const [out] = await authorizeCitations(db, ORG, [msg([cite(1, DOC1, FILE1), cite(2, DOC2, FILE2), cite(3, DOC3, FILE2)])]);
    expect(out.citations).toEqual([cite(1, DOC1, FILE1)]); // DOC2 unreadable; DOC3 now in another collection
    const none = await authorizeCitations(fakeDb({ knowledge_documents: [] }).db, ORG, [msg([cite(1, DOC1, FILE1)])]);
    expect(none[0].citations).toEqual([]);
  });

  it('checks documents in batches of 100 and fails closed when the check fails', async () => {
    const many = Array.from({ length: 250 }, (_, i) => id(1000 + i));
    const msgs: StoredMessage[] = Array.from({ length: 13 }, (_, k) => ({
      id: id(70 + k), role: 'assistant', content: '', createdAt: 'x', status: 'complete', mentions: [], capabilityKey: null, knowledgeUnavailable: false, toolResult: null,
      citations: many.slice(k * 20, k * 20 + 20).map((d, j) => cite(j + 1, d, FILE1)),
    }));
    const { db, calls } = fakeDb({ knowledge_documents: [] });
    await authorizeCitations(db, ORG, msgs);
    expect(calls.map((c) => (c.in.id ?? []).length)).toEqual([100, 100, 50]);
    await expect(authorizeCitations(fakeDb({}, new Set(['knowledge_documents'])).db, ORG, msgs)).rejects.toEqual(new ChatStoreError('STORE_UNAVAILABLE'));
  });

  it('server messages: stores only contract keys, bounded, and only on assistant messages (Q-9c F-3)', async () => {
    const USER = id(7);
    const echo = (a: Record<string, unknown>): DbResult => ({ data: {
      id: id(99), role: a.p_role, content: a.p_content, created_at: '2026-11-20T10:00:00Z', status: a.p_status, mentions: a.p_mentions,
      capability_key: a.p_capability_key, citations: a.p_citations, knowledge_unavailable: a.p_knowledge_unavailable }, error: null });
    const long = { ...cite(1, DOC1, FILE1), snippet: 'x'.repeat(MAX_CITATION_SNIPPET + 50), extra: 'drop me' } as MessageCitation;
    const a = fakeDb({}, new Set(), { append_chat_message_server: echo });
    const saved = await appendServerMessage(a.db, { organizationId: ORG, userId: USER, threadId: THREAD, role: 'assistant', content: 'A', modelKey: 'm', citations: [long], knowledgeUnavailable: true });
    expect(a.calls).toHaveLength(1);
    const v = a.calls[0].args!;
    expect(a.calls[0].table).toBe('rpc:append_chat_message_server');
    expect(v).toMatchObject({ p_organization_id: ORG, p_user_id: USER, p_thread_id: THREAD, p_role: 'assistant', p_status: 'complete', p_model_key: 'm', p_capability_key: null, p_knowledge_unavailable: true });
    expect(v.p_citations).toEqual([{ ...cite(1, DOC1, FILE1), snippet: 'x'.repeat(MAX_CITATION_SNIPPET) }]);
    expect(saved.citations).toEqual(v.p_citations);
    expect(saved.knowledgeUnavailable).toBe(true);

    const t = fakeDb({}, new Set(), { append_chat_message_server: echo });
    await appendServerMessage(t.db, { organizationId: ORG, userId: USER, threadId: THREAD, role: 'tool', content: 'T', capabilityKey: 'cal', citations: [cite(1, DOC1, FILE1)], knowledgeUnavailable: true });
    expect(t.calls[0].args).toMatchObject({ p_role: 'tool', p_capability_key: 'cal', p_citations: [], p_knowledge_unavailable: false });

    const gone = fakeDb({}, new Set(), { append_chat_message_server: () => ({ data: null, error: { message: 'x', code: 'P0002' } }) });
    await expect(appendServerMessage(gone.db, { organizationId: ORG, userId: USER, threadId: THREAD, role: 'assistant', content: 'A' })).rejects.toEqual(new ChatStoreError('NOT_FOUND'));
    const down = fakeDb({}, new Set(['rpc:append_chat_message_server']));
    await expect(appendServerMessage(down.db, { organizationId: ORG, userId: USER, threadId: THREAD, role: 'assistant', content: 'A' })).rejects.toEqual(new ChatStoreError('STORE_UNAVAILABLE'));
  });

  it('user messages insert exactly the columns authenticated may write (Q-9c F-3)', async () => {
    const u = fakeDb({});
    await appendMessage(u.db, { organizationId: ORG, threadId: THREAD, role: 'user', content: 'Q', mentions: [{ capability: 'c', provider: 'p' }] });
    expect(u.calls).toHaveLength(1);
    expect(u.calls[0].op).toBe('insert');
    expect(Object.keys(u.calls[0].values!).sort()).toEqual(['content', 'mentions', 'model_key', 'organization_id', 'role', 'status', 'thread_id']);
    expect(u.calls[0].values!.role).toBe('user');
    expect(u.calls[0].cols?.split(',')).not.toContain('citations');
  });
});

describe('chat store: pre-Q-9c schema compatibility (expand/contract, Q-10)', () => {
  const MISSING = { message: 'Could not find the function', code: 'PGRST202' };
  const USER = id(7);
  const docs = [{ id: DOC1, collection_id: COL, file_id: FILE1 }];

  it('reads citations from the column only when the RPC does not exist, still authorizing each document', async () => {
    const stored = [cite(1, DOC1, FILE1), cite(2, DOC2, FILE2)];
    const { db, calls } = fakeDb({ chat_messages: [row({ id: id(52), citations: stored })], knowledge_documents: docs }, new Set(),
      { chat_message_citations: () => ({ data: null, error: MISSING }) });
    const [m] = await listMessages(db, ORG, THREAD);
    expect(m.citations).toEqual([stored[0]]); // DOC2 is not readable: still dropped
    expect(calls.map((c) => c.table)).toEqual(['chat_messages', 'rpc:chat_message_citations', 'chat_messages', 'knowledge_documents']);
    expect(calls[2]).toMatchObject({ cols: 'id,citations', eq: { thread_id: THREAD, organization_id: ORG }, in: { id: [id(52)] } });
  });

  it('never falls back on permission denied or any other error (fail closed)', async () => {
    for (const [error, code] of [[{ message: 'x', code: '42501' }, 'FORBIDDEN'], [{ message: 'x', code: 'PGRST301' }, 'STORE_UNAVAILABLE'], [{ message: 'x' }, 'STORE_UNAVAILABLE']] as const) {
      const { db, calls } = fakeDb({ chat_messages: [row({ id: id(52), citations: [cite(1, DOC1, FILE1)] })], knowledge_documents: docs }, new Set(),
        { chat_message_citations: () => ({ data: null, error }) });
      await expect(listMessages(db, ORG, THREAD)).rejects.toEqual(new ChatStoreError(code));
      expect(calls.filter((c) => c.cols === 'id,citations')).toHaveLength(0);
    }
  });

  it('server messages use the legacy writer only when the RPC does not exist', async () => {
    const control = fakeDb({}, new Set(), { append_chat_message_server: () => ({ data: null, error: MISSING }) });
    const legacy = fakeDb({});
    const saved = await appendServerMessage(control.db, { organizationId: ORG, userId: USER, threadId: THREAD, role: 'assistant', content: 'A', modelKey: 'm',
      citations: [{ ...cite(1, DOC1, FILE1), extra: 'drop me' } as MessageCitation], knowledgeUnavailable: true }, legacy.db);
    expect(legacy.calls).toHaveLength(1);
    expect(legacy.calls[0]).toMatchObject({ table: 'chat_messages', op: 'insert' });
    expect(legacy.calls[0].values).toMatchObject({ organization_id: ORG, thread_id: THREAD, role: 'assistant', content: 'A', model_key: 'm', status: 'complete',
      capability_key: null, citations: [cite(1, DOC1, FILE1)], knowledge_unavailable: true });
    expect(legacy.calls[0].cols?.split(',')).toContain('citations');
    expect(saved.citations).toEqual([cite(1, DOC1, FILE1)]);

    const tool = fakeDb({});
    await appendServerMessage(control.db, { organizationId: ORG, userId: USER, threadId: THREAD, role: 'tool', content: 'T', capabilityKey: 'cal', citations: [cite(1, DOC1, FILE1)] }, tool.db);
    expect(tool.calls[0].values).toMatchObject({ role: 'tool', capability_key: 'cal', citations: [], knowledge_unavailable: false });

    // No legacy writer: fail closed.
    await expect(appendServerMessage(control.db, { organizationId: ORG, userId: USER, threadId: THREAD, role: 'assistant', content: 'A' })).rejects.toEqual(new ChatStoreError('STORE_UNAVAILABLE'));
    // Other errors never reach the legacy writer.
    for (const [error, code] of [[{ message: 'x', code: '42501' }, 'FORBIDDEN'], [{ message: 'x', code: 'P0002' }, 'NOT_FOUND'], [{ message: 'x' }, 'STORE_UNAVAILABLE']] as const) {
      const c = fakeDb({}, new Set(), { append_chat_message_server: () => ({ data: null, error }) });
      const l = fakeDb({});
      await expect(appendServerMessage(c.db, { organizationId: ORG, userId: USER, threadId: THREAD, role: 'assistant', content: 'A' }, l.db)).rejects.toEqual(new ChatStoreError(code));
      expect(l.calls).toHaveLength(0);
    }
  });
});

describe('chat store: long threads (Q-13)', () => {
  it('returns the LATEST 400 messages, oldest first (not the first 400)', async () => {
    const all = Array.from({ length: 450 }, (_, i) => ({
      id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: `c${i}`, created_at: new Date(Date.UTC(2026, 10, 1, 0, 0, i)).toISOString(),
      status: 'complete', mentions: [], capability_key: null, knowledge_unavailable: false, citations: [],
    }));
    const f = fakeDb({ chat_messages: all });
    const msgs = await listMessages(f.db, ORG, THREAD);
    expect(msgs).toHaveLength(400);
    expect(msgs[0].content).toBe('c50');
    expect(msgs[399].content).toBe('c449');
  });
});
