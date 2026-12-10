/**
 * Outlook calendar tool + runtime identity wiring (M365 milestone, Task 1).
 *
 * The runtime must hand the connection's external_account_id to the tool via
 * ToolHandlerDeps, and the Outlook tool must address Graph `getSchedule` with
 * that UPN — falling back to 'me' only when identity capture has not
 * populated it. Graph is stubbed at the provider's fetch seam; no network.
 */
import { describe, it, expect } from 'vitest';
import type { OutlookFetch, OutlookFetchInit } from '@tugpt/appointments';
import { ConnectToolRuntime, type ConnectToolRuntimeOptions } from './runtime.js';
import { createOutlookFindAvailabilityTool } from './outlook-calendar-tool.js';
import type { ConnectTool, ToolExecutionContext, ToolHandlerDeps } from './types.js';

const UPN = 'owner@contoso.example';
const ARGS = {
  start: '2026-11-20T09:00:00.000Z',
  end: '2026-11-20T17:00:00.000Z',
  durationMinutes: 60,
  timeZone: 'UTC',
  limit: 20,
};

function capturingFetch(captured: { schedules?: unknown }): OutlookFetch {
  return async (_url: string, init: OutlookFetchInit) => {
    const body = JSON.parse(init.body ?? '{}') as { schedules?: unknown };
    captured.schedules = body.schedules;
    return {
      status: 200,
      json: async () => ({ value: [{ scheduleItems: [] }] }),
    };
  };
}

describe('Outlook find-availability identity addressing', () => {
  it("addresses getSchedule with the connection's UPN when deps carry one", async () => {
    const captured: { schedules?: unknown } = {};
    const tool = createOutlookFindAvailabilityTool({ fetchFn: capturingFetch(captured) });
    const deps: ToolHandlerDeps = { accessToken: 'tok', now: () => Date.now(), externalAccountId: UPN };
    const out = await tool.execute(ARGS, deps);
    expect(out.ok).toBe(true);
    expect(captured.schedules).toEqual([UPN]);
  });

  it("falls back to 'me' when the connection identity is null", async () => {
    const captured: { schedules?: unknown } = {};
    const tool = createOutlookFindAvailabilityTool({ fetchFn: capturingFetch(captured) });
    const deps: ToolHandlerDeps = { accessToken: 'tok', now: () => Date.now(), externalAccountId: null };
    const out = await tool.execute(ARGS, deps);
    expect(out.ok).toBe(true);
    expect(captured.schedules).toEqual(['me']);
  });
});

describe('ConnectToolRuntime deps passthrough', () => {
  const ctx: ToolExecutionContext = {
    organizationId: 'org1',
    actorUserId: 'user1',
    agentId: null,
    connectionId: 'conn1',
    requestId: 'req1',
  };

  function runtimeWith(seen: { deps?: ToolHandlerDeps }, externalAccountId: string | null) {
    const probe = {
      capability: 'calendar.find_availability',
      modelName: 'probe_tool',
      provider: 'microsoft',
      risk: 'read',
      acceptedScopes: [],
      description: 'probe',
      parameters: { type: 'object', properties: {} },
      validate: (raw: Readonly<Record<string, unknown>>) => ({ ok: true, value: raw }),
      execute: async (_args: unknown, deps: ToolHandlerDeps) => {
        seen.deps = deps;
        return { ok: true, data: { done: true } };
      },
    } as unknown as ConnectTool<never>;
    const opts = {
      tools: [probe],
      connections: {
        getConnection: async () => ({
          id: 'conn1', organizationId: 'org1', ownerUserId: null,
          provider: 'microsoft', status: 'connected', grantedScopes: [] as string[],
          externalAccountId,
        }),
      },
      policy: { isCapabilityEnabled: async () => true },
      grants: { isGranted: async () => true },
      tokens: { getAccessToken: async () => ({ ok: true, value: { accessToken: 'tok', expiresAt: 'x' } }) },
      audit: { record: async () => {} },
    } as unknown as ConnectToolRuntimeOptions;
    return new ConnectToolRuntime(opts);
  }

  it("passes the connection's externalAccountId into the tool deps", async () => {
    const seen: { deps?: ToolHandlerDeps } = {};
    const rt = runtimeWith(seen, UPN);
    const [r] = await rt.executeTurn(ctx, [{ id: 'c1', name: 'probe_tool', arguments: {} }]);
    expect(r.ok).toBe(true);
    expect(seen.deps?.externalAccountId).toBe(UPN);
  });

  it('passes null through when the connection has no captured identity', async () => {
    const seen: { deps?: ToolHandlerDeps } = {};
    const rt = runtimeWith(seen, null);
    const [r] = await rt.executeTurn(ctx, [{ id: 'c1', name: 'probe_tool', arguments: {} }]);
    expect(r.ok).toBe(true);
    expect(seen.deps?.externalAccountId).toBeNull();
  });
});
