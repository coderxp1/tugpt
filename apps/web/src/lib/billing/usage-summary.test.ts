import { describe, expect, it } from 'vitest';
import {
  loadOrgUsageSummary,
  mediaLaneOf,
  type BillingRpcClient,
  type BillingTableClient,
} from './usage-summary';

const WINDOW = { from: '2026-11-13T00:00:00Z', to: '2026-12-13T00:00:00Z' };

const REPORT = {
  scope: 'organization',
  bucket: 'day',
  time_zone: 'UTC',
  window: { from: WINDOW.from, to: WINDOW.to },
  totals: {
    requests: 10, succeeded: 9, failed: 1, cancelled: 0,
    input_tokens: 1000, output_tokens: 500, audio_seconds: 0,
    unmetered_requests: 2, estimated_usage_requests: 1,
  },
  by_feature: [
    { feature: 'chat', requests: 10, failed: 1, input_tokens: 1000, output_tokens: 500, audio_seconds: 0 },
  ],
  series: [],
  by_user: [],
  unattributed_requests: 0,
};

/** A chainable fake PostgREST chain resolving to one fixed result. */
function chain(result: { data?: unknown; error?: unknown; count?: number | null }) {
  const resolved = {
    data: (result.data ?? null) as Record<string, unknown>[] | null,
    error: result.error ?? null,
    count: result.count ?? null,
  };
  const self: Record<string, unknown> = {
    eq: () => self,
    gte: () => self,
    lt: () => self,
    limit: () => self,
    then: (onFulfilled: (v: typeof resolved) => unknown) => Promise.resolve(resolved).then(onFulfilled),
  };
  return self;
}

function fakeClient(overrides: {
  rpcData?: unknown;
  rpcError?: unknown;
  mediaRows?: Record<string, unknown>[] | null;
  mediaError?: unknown;
  counts?: Record<string, number | null>;
} = {}): BillingRpcClient & BillingTableClient {
  const counts = overrides.counts ?? {
    'connect_tool_calls|': 7,
    'connect_tool_calls|succeeded': 6,
    'mcp_tool_calls|': 3,
    'mcp_tool_calls|succeeded': 3,
  };
  return {
    rpc: async () => ({
      data: overrides.rpcError ? null : (overrides.rpcData ?? REPORT),
      error: overrides.rpcError ?? null,
    }),
    from: (table: string) => ({
      select: (_columns: string, options?: { count?: 'exact'; head?: boolean }) => {
        if (options?.head) {
          // Count query: the outcome filter arrives through .eq('outcome', …).
          let outcome = '';
          const self: Record<string, unknown> = {
            eq: (column: string, value: unknown) => {
              if (column === 'outcome') outcome = String(value);
              return self;
            },
            gte: () => self,
            lt: () => self,
            limit: () => self,
            then: (onFulfilled: (v: { data: null; error: unknown; count: number | null }) => unknown) =>
              Promise.resolve({
                data: null,
                error: null,
                count: counts[`${table}|${outcome}`] ?? null,
              }).then(onFulfilled),
          };
          return self as never;
        }
        return chain({
          data: overrides.mediaError ? null : (overrides.mediaRows ?? []),
          error: overrides.mediaError ?? null,
        }) as never;
      },
    }),
  };
}

describe('mediaLaneOf', () => {
  it('derives the lane exactly like the database submission path', () => {
    expect(mediaLaneOf('image', {})).toBe('image');
    expect(mediaLaneOf('image', { lane: 'quality' })).toBe('image');
    expect(mediaLaneOf('video', {})).toBe('lightning');
    expect(mediaLaneOf('video', { lane: 'quality' })).toBe('quality');
    expect(mediaLaneOf('video', { lane: 'bogus' })).toBe('lightning');
    expect(mediaLaneOf('audio', {})).toBeNull();
  });
});

describe('loadOrgUsageSummary', () => {
  it('joins the three real ledgers into one summary', async () => {
    const client = fakeClient({
      mediaRows: [
        { kind: 'image', params: {}, status: 'completed' },
        { kind: 'video', params: {}, status: 'completed' },
        { kind: 'video', params: { lane: 'quality' }, status: 'dead_lettered' },
        { kind: 'video', params: { lane: 'quality' }, status: 'cancelled' },
      ],
    });
    const summary = await loadOrgUsageSummary(client, 'org-1', WINDOW);
    expect(summary.model?.totals.requests).toBe(10);
    expect(summary.model?.byFeature).toHaveLength(1);
    expect(summary.media).toMatchObject({
      images: 1,
      videos: 3,
      byLane: { image: 1, lightning: 1, quality: 2 },
      failed: 2,
      // 10 (image) + 100 (lightning) + 500 + 500 (quality) reference seconds.
      referenceGpuSeconds: 1110,
    });
    expect(summary.integrations).toEqual({
      connectCalls: 7, connectSucceeded: 6, mcpCalls: 3, mcpSucceeded: 3,
    });
  });

  it('fails each section independently to null — never to zero', async () => {
    const client = fakeClient({ rpcError: { code: 'P3S02' }, mediaError: { message: 'boom' } });
    const summary = await loadOrgUsageSummary(client, 'org-1', WINDOW);
    expect(summary.model).toBeNull();
    expect(summary.media).toBeNull();
    expect(summary.integrations).not.toBeNull();
  });

  it('marks the integration section null when any one count fails', async () => {
    const client = fakeClient({
      counts: { 'connect_tool_calls|': 7, 'connect_tool_calls|succeeded': 6, 'mcp_tool_calls|': null, 'mcp_tool_calls|succeeded': 3 },
    });
    const summary = await loadOrgUsageSummary(client, 'org-1', WINDOW);
    expect(summary.integrations).toBeNull();
  });

  it('refuses to present a partial GPU-seconds sum as a total', async () => {
    const rows = Array.from({ length: 10_001 }, () => ({ kind: 'image', params: {}, status: 'completed' }));
    const summary = await loadOrgUsageSummary(fakeClient({ mediaRows: rows }), 'org-1', WINDOW);
    expect(summary.media?.images).toBe(10_001);
    expect(summary.media?.referenceGpuSeconds).toBeNull();
  });
});
