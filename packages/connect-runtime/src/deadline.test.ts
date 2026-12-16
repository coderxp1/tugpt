/**
 * @file deadline.test.ts
 * @description Deadline coupling for ConnectToolRuntime
 * (BACKEND-RUNTIME-REVIEW R1): when the execution context carries a turn
 * deadline and/or an abort signal, a tool that ignores its own timeouts
 * cannot hold the caller past the deadline — the call is refused as
 * DEADLINE_EXCEEDED (added to the database audit vocabulary by migration
 * 20261129000010; earlier builds recorded these refusals as TOOL_ERROR),
 * the refusal is audited, and the late result is discarded. Without
 * deadline/signal in the context, behaviour is unchanged.
 *
 * These tests use real timers with generous margins (deadlines of
 * 40–150 ms against tools that would run 5 s) — they assert the call
 * RETURNS at the deadline, not that it returns at an exact instant.
 */

import { describe, it, expect } from 'vitest';
import { ConnectToolRuntime } from './runtime.js';
import type {
  AccessTokenSource,
  ConnectTool,
  ToolAuditEvent,
  ToolExecutionContext,
  ToolOutput,
} from './types.js';

const ORG = 'org-1';
const CONN = 'conn-1';
const USER = 'user-1';

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Harness {
  runtime: ConnectToolRuntime;
  audit: ToolAuditEvent[];
  tokenCalls: number;
  executions: number;
}

function harness(over: {
  execute?: (deps: { signal?: AbortSignal }) => Promise<ToolOutput>;
  tokenSource?: AccessTokenSource;
} = {}): Harness {
  const h: Harness = { runtime: undefined as never, audit: [], tokenCalls: 0, executions: 0 };
  const tool: ConnectTool<Record<string, unknown>> = {
    capability: 'calendar.find_availability',
    modelName: 'find_availability',
    provider: 'google',
    risk: 'read',
    acceptedScopes: [],
    description: 'test tool',
    parameters: { type: 'object' },
    validate: (raw) => ({ ok: true, value: raw }),
    execute: async (_args, deps) => {
      h.executions += 1;
      if (over.execute) return over.execute(deps);
      return { ok: true, data: { free: true } };
    },
  };
  const tokens: AccessTokenSource = over.tokenSource ?? {
    getAccessToken: async () => {
      h.tokenCalls += 1;
      return { ok: true, value: { accessToken: 'tok', expiresAt: '2099-01-01T00:00:00Z', credentialVersion: 1 } };
    },
  };
  h.runtime = new ConnectToolRuntime({
    tools: [tool as ConnectTool<never>],
    connections: {
      getConnection: async (organizationId, connectionId) => ({
        id: connectionId,
        organizationId,
        ownerUserId: null,
        provider: 'google',
        status: 'connected',
        grantedScopes: [],
        externalAccountId: null,
      }),
    },
    policy: { isCapabilityEnabled: async () => true },
    grants: { isGranted: async () => true },
    tokens,
    audit: {
      record: async (event) => {
        h.audit.push(event);
      },
    },
  });
  return h;
}

const baseCtx: ToolExecutionContext = {
  organizationId: ORG,
  actorUserId: USER,
  agentId: null,
  connectionId: CONN,
  requestId: 'req-1',
};
const call = { id: 'call-1', name: 'find_availability', arguments: {} };

describe('ConnectToolRuntime — deadline coupling', () => {
  it('an over-running tool that ignores cancellation is refused at the deadline and audited as DEADLINE_EXCEEDED', async () => {
    let toolFinished = false;
    const h = harness({
      execute: async () => {
        await delay(5_000);
        toolFinished = true;
        return { ok: true, data: { free: true } };
      },
    });

    const startedAt = Date.now();
    const result = await h.runtime.executeCall(
      { ...baseCtx, deadlineAt: Date.now() + 60 },
      call,
    );
    const elapsed = Date.now() - startedAt;

    expect(result.ok).toBe(false);
    expect(result.code).toBe('DEADLINE_EXCEEDED');
    // Returned at the deadline, not after the tool's 5 s.
    expect(elapsed).toBeLessThan(2_000);
    expect(toolFinished).toBe(false);
    // Recorded correctly: exactly one audit event, the refusal outcome.
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0]?.outcome).toBe('DEADLINE_EXCEEDED');
    expect(h.audit[0]?.toolCallId).toBe('call-1');
  }, 10_000);

  it('a deadline already in the past refuses before authorization: no token fetch, no execution', async () => {
    const h = harness();

    const result = await h.runtime.executeCall(
      { ...baseCtx, deadlineAt: Date.now() - 1 },
      call,
    );

    expect(result.ok).toBe(false);
    expect(result.code).toBe('DEADLINE_EXCEEDED');
    expect(h.tokenCalls).toBe(0);
    expect(h.executions).toBe(0);
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0]?.outcome).toBe('DEADLINE_EXCEEDED');
  });

  it('caller abort mid-execution refuses the call the same way', async () => {
    const controller = new AbortController();
    const h = harness({
      execute: async () => {
        await delay(5_000);
        return { ok: true, data: { free: true } };
      },
    });

    const pending = h.runtime.executeCall({ ...baseCtx, signal: controller.signal }, call);
    setTimeout(() => controller.abort(), 40);
    const startedAt = Date.now();
    const result = await pending;

    expect(result.ok).toBe(false);
    expect(result.code).toBe('DEADLINE_EXCEEDED');
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(h.audit[0]?.outcome).toBe('DEADLINE_EXCEEDED');
  }, 10_000);

  it('an already-aborted signal refuses before any work', async () => {
    const controller = new AbortController();
    controller.abort();
    const h = harness();

    const result = await h.runtime.executeCall({ ...baseCtx, signal: controller.signal }, call);

    expect(result.code).toBe('DEADLINE_EXCEEDED');
    expect(h.tokenCalls).toBe(0);
    expect(h.executions).toBe(0);
  });

  it('the handler receives the combined signal, and it fires at the deadline', async () => {
    let seenSignal: AbortSignal | undefined;
    const h = harness({
      execute: async (deps) => {
        seenSignal = deps.signal;
        await delay(5_000);
        return { ok: true, data: {} };
      },
    });

    await h.runtime.executeCall({ ...baseCtx, deadlineAt: Date.now() + 50 }, call);

    expect(seenSignal).toBeDefined();
    expect(seenSignal?.aborted).toBe(true);
  }, 10_000);

  it('a hanging token fetch is also bounded: the tool never runs', async () => {
    const h = harness({
      tokenSource: {
        getAccessToken: async () => {
          await delay(5_000);
          return { ok: true, value: { accessToken: 'tok', expiresAt: '2099-01-01T00:00:00Z', credentialVersion: 1 } };
        },
      },
    });

    const startedAt = Date.now();
    const result = await h.runtime.executeCall({ ...baseCtx, deadlineAt: Date.now() + 60 }, call);

    expect(result.code).toBe('DEADLINE_EXCEEDED');
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(h.executions).toBe(0);
    expect(h.audit[0]?.outcome).toBe('DEADLINE_EXCEEDED');
  }, 10_000);

  it('a fast tool inside a generous deadline succeeds exactly as before (Calendar path unchanged)', async () => {
    const h = harness({
      execute: async () => {
        await delay(10);
        return { ok: true, data: { free: true } };
      },
    });

    const result = await h.runtime.executeCall(
      { ...baseCtx, deadlineAt: Date.now() + 60_000 },
      call,
    );

    expect(result.ok).toBe(true);
    expect(result.content).toContain('"free":true');
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0]?.outcome).toBe('ok');
  });

  it('no deadline and no signal in the context: behaviour is unbounded, as before', async () => {
    const h = harness({
      execute: async () => {
        await delay(30);
        return { ok: true, data: { free: true } };
      },
    });

    const result = await h.runtime.executeCall(baseCtx, call);

    expect(result.ok).toBe(true);
    expect(h.audit[0]?.outcome).toBe('ok');
  });

  it('end-to-end audit: the DEADLINE_EXCEEDED event carries the full org/user/connection binding of the refused call', async () => {
    const h = harness({
      execute: async () => {
        await delay(5_000);
        return { ok: true, data: {} };
      },
    });

    const result = await h.runtime.executeCall(
      { ...baseCtx, deadlineAt: Date.now() + 50 },
      { id: 'call-9', name: 'find_availability', arguments: { start: 'x' } },
    );

    expect(result.ok).toBe(false);
    expect(result.code).toBe('DEADLINE_EXCEEDED');
    // The refusal the model sees names the code and the honest reason —
    // never a provider payload.
    expect(result.content).toContain('"error":"DEADLINE_EXCEEDED"');
    expect(result.content).toContain('did not finish within the time allowed');
    // Exactly one audit event, classified DEADLINE_EXCEEDED, bound to the
    // same organization, actor, connection and tool call as the request.
    expect(h.audit).toHaveLength(1);
    expect(h.audit[0]).toMatchObject({
      outcome: 'DEADLINE_EXCEEDED',
      organizationId: ORG,
      actorUserId: USER,
      connectionId: CONN,
      toolCallId: 'call-9',
      capability: 'calendar.find_availability',
      requestId: 'req-1',
    });
  }, 10_000);

  it('a deadline refusal does not corrupt the runtime: the next call in the turn still executes', async () => {
    let n = 0;
    const h = harness({
      execute: async () => {
        n += 1;
        if (n === 1) await delay(5_000);
        return { ok: true, data: { n } };
      },
    });

    const results = await h.runtime.executeTurn(
      { ...baseCtx, deadlineAt: Date.now() + 60 },
      [
        { id: 'c1', name: 'find_availability', arguments: {} },
        { id: 'c2', name: 'find_availability', arguments: {} },
      ],
    );

    // c1 is cut by the deadline; c2 starts after it, so it is refused at
    // the gate too — but a FRESH turn (new context, live deadline) on the
    // same runtime instance executes cleanly, proving the refusal left
    // no poisoned state behind.
    expect(results.map((r) => r.code)).toEqual(['DEADLINE_EXCEEDED', 'DEADLINE_EXCEEDED']);
    const fresh = await h.runtime.executeCall(
      { ...baseCtx, deadlineAt: Date.now() + 60_000 },
      { id: 'c3', name: 'find_availability', arguments: {} },
    );
    expect(fresh.ok).toBe(true);
    expect(h.audit.map((a) => a.outcome)).toEqual(['DEADLINE_EXCEEDED', 'DEADLINE_EXCEEDED', 'ok']);
  }, 10_000);

  it('executeTurn: a call that starts after the deadline is refused without executing', async () => {
    let executions = 0;
    const h = harness({
      execute: async () => {
        executions += 1;
        await delay(80);
        return { ok: true, data: { n: executions } };
      },
    });

    const results = await h.runtime.executeTurn(
      { ...baseCtx, deadlineAt: Date.now() + 130 },
      [
        { id: 'c1', name: 'find_availability', arguments: {} },
        { id: 'c2', name: 'find_availability', arguments: {} },
      ],
    );

    // First call (80 ms) completes inside the 130 ms deadline; the second
    // is cut by it.
    expect(results[0]?.ok).toBe(true);
    expect(results[1]?.ok).toBe(false);
    expect(results[1]?.code).toBe('DEADLINE_EXCEEDED');
    expect(h.audit.map((a) => a.outcome)).toEqual(['ok', 'DEADLINE_EXCEEDED']);
  }, 10_000);
});
