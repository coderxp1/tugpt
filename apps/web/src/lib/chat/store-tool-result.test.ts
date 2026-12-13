import { describe, expect, it } from 'vitest';
import {
  appendServerMessage, listMessages, loadTurn,
  type ChatDb, type DbQuery, type DbResult,
} from './store';
import { toolResultFromContent } from './tool-result';

/**
 * Rich tool results at the store boundary: the structured output is written
 * through the server-authored-message RPC as p_tool_result, read back through
 * the caller's org-scoped RLS reads, and degrades to today's summary-only
 * behaviour on a database without the tool_result migration.
 */
const ORG = 'a4a00000-0000-4000-8000-00000000000a';
const ORG_OTHER = 'a4b00000-0000-4000-8000-00000000000b';
const THREAD = 'a4700000-0000-4000-8000-0000000000a2';
const USER = '00000000-0000-4000-8000-000000000007';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

type Call = { table: string; op: string; cols?: string; eq: Record<string, unknown>; args?: Record<string, unknown> };

/** Minimal fake: `rows` answers chat_messages selects; `noToolResultColumn` makes any select naming tool_result fail 42703. */
function fakeDb(opts: {
  rows?: Record<string, unknown>[];
  noToolResultColumn?: boolean;
  rpcs?: Record<string, (args: Record<string, unknown>) => DbResult>;
} = {}) {
  const calls: Call[] = [];
  const db: ChatDb = {
    from(table: string) {
      const start = (op: string, values?: Record<string, unknown>) => {
        const c: Call = { table, op, eq: {} };
        calls.push(c);
        let desc = false; let limit = Infinity;
        const result = (): DbResult => {
          if (table === 'chat_turn_runs') return { data: null, error: null };
          if (opts.noToolResultColumn && typeof c.cols === 'string' && c.cols.includes('tool_result')) {
            return { data: null, error: { message: 'column chat_messages.tool_result does not exist', code: '42703' } };
          }
          const all = opts.rows ?? [];
          const shaped = (desc ? [...all].reverse() : all).slice(0, limit);
          return { data: op === 'insert' ? { ...values, id: id(99), created_at: '2026-12-12T10:00:00Z' } : shaped, error: null };
        };
        const q: DbQuery = {
          select: (cols) => { c.cols = cols; return q; },
          eq: (k, v) => { c.eq[k] = v; return q; },
          is: (k, v) => { c.eq[k] = v; return q; },
          in: () => q,
          order: (_k, o) => { desc = o.ascending === false; return q; },
          limit: (n) => { limit = n; return q; },
          single: () => Promise.resolve(result()),
          maybeSingle: () => { const r = result(); return Promise.resolve(r.error || table === 'chat_turn_runs' ? r : { ...r, data: (opts.rows ?? [])[0] ?? null }); },
          then: (ok, ko) => Promise.resolve(result()).then(ok, ko),
        } as DbQuery;
        return q;
      };
      return {
        select: (cols: string) => start('select').select(cols),
        insert: (v: object) => start('insert', v as Record<string, unknown>),
        update: (v: object) => start('update', v as Record<string, unknown>),
      };
    },
    rpc: (fn: string, args?: object) => {
      const a = (args ?? {}) as Record<string, unknown>;
      calls.push({ table: `rpc:${fn}`, op: 'rpc', eq: {}, args: a });
      if (opts.rpcs && fn in opts.rpcs) return Promise.resolve(opts.rpcs[fn](a));
      return Promise.resolve({ data: null, error: null });
    },
  };
  return { db, calls };
}

const toolRow = (over: Record<string, unknown> = {}) => ({
  id: id(50), role: 'tool', content: 'Google Calendar responded', created_at: '2026-12-12T10:00:00Z',
  status: 'complete', mentions: [], capability_key: 'calendar.find_availability', citations: [],
  knowledge_unavailable: false, turn_id: null, ...over,
});

const EVENTS = { events: [{ title: 'Standup', start: '2026-12-12T09:00:00Z' }] };

describe('rich tool results: write path', () => {
  it('sends p_tool_result to the append RPC and returns it parsed on the saved message', async () => {
    const echo = (a: Record<string, unknown>): DbResult => ({
      data: {
        id: id(99), role: a.p_role, content: a.p_content, created_at: '2026-12-12T10:00:00Z', status: a.p_status,
        mentions: a.p_mentions, capability_key: a.p_capability_key, citations: [], knowledge_unavailable: false,
        tool_result: a.p_tool_result ?? null,
      },
      error: null,
    });
    const { db, calls } = fakeDb({ rpcs: { append_chat_message_server: echo } });
    const result = toolResultFromContent(JSON.stringify(EVENTS), { ok: true });
    const saved = await appendServerMessage(db, {
      organizationId: ORG, userId: USER, threadId: THREAD, role: 'tool',
      content: 'Google Calendar responded', capabilityKey: 'calendar.find_availability', toolResult: result,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].args!.p_tool_result).toEqual({ v: 1, ok: true, kind: 'json', data: EVENTS });
    expect(saved.toolResult).toEqual({ v: 1, ok: true, kind: 'json', data: EVENTS });
    expect(saved.content).toBe('Google Calendar responded'); // summary line unchanged
  });

  it('falls back to the summary-only call when the database has no p_tool_result (PGRST202)', async () => {
    const seen: Record<string, unknown>[] = [];
    const picky = (a: Record<string, unknown>): DbResult => {
      seen.push(a);
      if ('p_tool_result' in a) return { data: null, error: { message: 'Could not find the function', code: 'PGRST202' } };
      return {
        data: {
          id: id(99), role: a.p_role, content: a.p_content, created_at: '2026-12-12T10:00:00Z', status: a.p_status,
          mentions: a.p_mentions, capability_key: a.p_capability_key, citations: [], knowledge_unavailable: false,
        },
        error: null,
      };
    };
    const { db } = fakeDb({ rpcs: { append_chat_message_server: picky } });
    const saved = await appendServerMessage(db, {
      organizationId: ORG, userId: USER, threadId: THREAD, role: 'tool',
      content: 'Google Calendar responded', toolResult: toolResultFromContent('{"x":1}', { ok: true }),
    });
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toHaveProperty('p_tool_result');
    expect(saved.content).toBe('Google Calendar responded');
    expect(saved.toolResult).toBeNull();
  });

  it('never sends p_tool_result for assistant or user-shaped writes', async () => {
    const echo = (a: Record<string, unknown>): DbResult => ({
      data: {
        id: id(99), role: a.p_role, content: a.p_content, created_at: '2026-12-12T10:00:00Z', status: a.p_status,
        mentions: a.p_mentions, capability_key: a.p_capability_key, citations: a.p_citations, knowledge_unavailable: false,
      },
      error: null,
    });
    const { db, calls } = fakeDb({ rpcs: { append_chat_message_server: echo } });
    await appendServerMessage(db, {
      organizationId: ORG, userId: USER, threadId: THREAD, role: 'assistant', content: 'A',
      toolResult: toolResultFromContent('{"x":1}', { ok: true }),
    });
    expect(calls[0].args).not.toHaveProperty('p_tool_result');
  });
});

describe('rich tool results: read path', () => {
  it('round-trips the structured output through listMessages; other roles stay null', async () => {
    const stored = { v: 1, ok: true, kind: 'json', data: EVENTS };
    const { db, calls } = fakeDb({
      rows: [
        toolRow({ id: id(50), tool_result: stored }),
        toolRow({ id: id(51), role: 'user', content: 'when am I free?', capability_key: null, tool_result: stored }),
        toolRow({ id: id(52), role: 'assistant', content: 'You are free after 10.', capability_key: null, tool_result: stored }),
        toolRow({ id: id(53), content: 'Google Calendar failed: DENIED', status: 'error', tool_result: { v: 1, ok: false, code: 'DENIED', kind: 'text', data: 'denied' } }),
        toolRow({ id: id(54), tool_result: { v: 99, ok: true, kind: 'json', data: {} } }), // foreign version -> null
        toolRow({ id: id(55), tool_result: null }), // pre-migration row -> null
      ],
    });
    const msgs = await listMessages(db, ORG, THREAD);
    const byId = new Map(msgs.map((m) => [m.id, m]));
    expect(byId.get(id(50))!.toolResult).toEqual({ v: 1, ok: true, kind: 'json', data: EVENTS });
    expect(byId.get(id(51))!.toolResult).toBeNull(); // user rows never expose it
    expect(byId.get(id(52))!.toolResult).toBeNull(); // assistant rows never expose it
    expect(byId.get(id(53))!.toolResult).toEqual({ v: 1, ok: false, code: 'DENIED', kind: 'text', data: 'denied' });
    expect(byId.get(id(54))!.toolResult).toBeNull();
    expect(byId.get(id(55))!.toolResult).toBeNull();
    // The read that carried the field was scoped to this organization and thread (the tenant boundary).
    const read = calls.find((c) => c.table === 'chat_messages' && c.op === 'select')!;
    expect(read.eq).toMatchObject({ organization_id: ORG, thread_id: THREAD });
    expect(read.cols).toContain('tool_result');
  });

  it('degrades to summary-only reads on a database without the tool_result column', async () => {
    const { db, calls } = fakeDb({ rows: [toolRow()], noToolResultColumn: true });
    const msgs = await listMessages(db, ORG, THREAD);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toBe('Google Calendar responded');
    expect(msgs[0].toolResult).toBeNull();
    const selects = calls.filter((c) => c.op === 'select').map((c) => c.cols);
    expect(selects[0]).toContain('tool_result');
    expect(selects.at(-1)).not.toContain('tool_result'); // fell back, still answered
  });

  it('a different organization reads through its own scope and never receives this org\u2019s rows from the query shape', async () => {
    // The store issues exactly one org-scoped select per read; RLS enforces it in the
    // database. Assert the scope is the CALLER's org, not the row's org.
    const { db, calls } = fakeDb({ rows: [toolRow({ tool_result: { v: 1, ok: true, kind: 'json', data: EVENTS } })] });
    await listMessages(db, ORG_OTHER, THREAD);
    const read = calls.find((c) => c.table === 'chat_messages' && c.op === 'select')!;
    expect(read.eq.organization_id).toBe(ORG_OTHER);
  });

  it('loadTurn still resolves on a database without the tool_result column', async () => {
    const userRow = toolRow({ id: id(60), role: 'user', content: 'q', capability_key: null, turn_id: '11111111-1111-4111-8111-111111111111' });
    const { db } = fakeDb({ rows: [userRow], noToolResultColumn: true });
    const parts = await loadTurn(db, ORG, THREAD, '11111111-1111-4111-8111-111111111111');
    expect(parts?.userMessage.content).toBe('q');
    expect(parts?.userMessage.toolResult).toBeNull();
  });
});
