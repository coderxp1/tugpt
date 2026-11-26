/**
 * listRecentToolCalls: the customer-facing activity read over mcp_tool_calls.
 * The stand-in client mirrors the supabase-js chainable builder (thenable);
 * RLS itself is proven by the pgTAP suites — here we pin the query shape
 * (org scope, newest first, bounded), the label resolution and the
 * fail-closed error behaviour.
 */
import { describe, expect, it } from 'vitest';
import { createExternalMcpRepository } from './external-mcp-repo';

type Result = { data?: unknown; error?: { code: string; message?: string } | null };

function activityClient(tables: Record<string, Result>) {
  const calls: { table: string; method: string; args: unknown[] }[] = [];
  const from = (table: string) => {
    const result = tables[table] ?? { data: [], error: null };
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'order', 'limit', 'in']) {
      chain[m] = (...args: unknown[]) => { calls.push({ table, method: m, args }); return chain; };
    }
    chain.then = (resolve: (v: Result & { data: unknown; error: unknown }) => void) =>
      resolve({ data: result.data ?? null, error: result.error ?? null });
    return chain;
  };
  return { client: { from }, calls };
}

const ORG = '11111111-1111-4111-8111-111111111111';
const EP = '22222222-2222-4222-8222-222222222222';
const GONE = '33333333-3333-4333-8333-333333333333';

describe('listRecentToolCalls', () => {
  it('reads the org feed newest-first with a bound, resolves app labels and strips the external. prefix', async () => {
    const { client, calls } = activityClient({
      mcp_tool_calls: {
        data: [
          { capability: 'external.echo', outcome: 'ok', endpoint_id: EP, created_at: '2026-11-25T17:00:00Z' },
          { capability: 'external.get-sum', outcome: 'TOOL_ERROR', endpoint_id: EP, created_at: '2026-11-25T16:00:00Z' },
        ],
      },
      external_tool_endpoints: { data: [{ id: EP, display_name: 'Everything' }] },
    });
    const rows = await createExternalMcpRepository(client as never).listRecentToolCalls(ORG, 10);
    expect(rows).toEqual([
      { appLabel: 'Everything', toolName: 'echo', outcome: 'ok', createdAt: '2026-11-25T17:00:00Z' },
      { appLabel: 'Everything', toolName: 'get-sum', outcome: 'TOOL_ERROR', createdAt: '2026-11-25T16:00:00Z' },
    ]);
    const feed = calls.filter((c) => c.table === 'mcp_tool_calls');
    expect(feed).toContainEqual({ table: 'mcp_tool_calls', method: 'eq', args: ['organization_id', ORG] });
    expect(feed).toContainEqual({ table: 'mcp_tool_calls', method: 'order', args: ['created_at', { ascending: false }] });
    expect(feed).toContainEqual({ table: 'mcp_tool_calls', method: 'limit', args: [10] });
  });

  it('keeps a call whose endpoint was deleted, without an app label', async () => {
    const { client } = activityClient({
      mcp_tool_calls: { data: [{ capability: 'external.echo', outcome: 'ok', endpoint_id: GONE, created_at: '2026-11-25T17:00:00Z' }] },
      external_tool_endpoints: { data: [] },
    });
    const rows = await createExternalMcpRepository(client as never).listRecentToolCalls(ORG, 10);
    expect(rows).toEqual([{ appLabel: null, toolName: 'echo', outcome: 'ok', createdAt: '2026-11-25T17:00:00Z' }]);
  });

  it('an empty feed resolves empty and never queries the endpoint registry', async () => {
    const { client, calls } = activityClient({ mcp_tool_calls: { data: [] } });
    await expect(createExternalMcpRepository(client as never).listRecentToolCalls(ORG, 10)).resolves.toEqual([]);
    expect(calls.some((c) => c.table === 'external_tool_endpoints')).toBe(false);
  });

  it('a failed feed read throws — it is never reported as an empty feed', async () => {
    const { client } = activityClient({ mcp_tool_calls: { error: { code: '42501', message: 'denied' } } });
    await expect(createExternalMcpRepository(client as never).listRecentToolCalls(ORG, 10))
      .rejects.toThrow('failed to read recent tool activity');
  });

  it('a failed label read throws as well', async () => {
    const { client } = activityClient({
      mcp_tool_calls: { data: [{ capability: 'external.echo', outcome: 'ok', endpoint_id: EP, created_at: '2026-11-25T17:00:00Z' }] },
      external_tool_endpoints: { error: { code: '500', message: 'boom' } },
    });
    await expect(createExternalMcpRepository(client as never).listRecentToolCalls(ORG, 10))
      .rejects.toThrow('failed to read recent tool activity');
  });

  it('rejects a non-positive limit before touching the database', async () => {
    const { client, calls } = activityClient({});
    await expect(createExternalMcpRepository(client as never).listRecentToolCalls(ORG, 0))
      .rejects.toThrow('invalid tool activity limit');
    expect(calls).toEqual([]);
  });
});
