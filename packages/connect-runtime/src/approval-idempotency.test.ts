/**
 * @file approval-idempotency.test.ts
 * @description Idempotency of approved write execution across turn
 * retries (BACKEND-RUNTIME-REVIEW follow-up): a retried turn must never
 * re-execute a tool call whose single-use approval was already claimed.
 *
 * Enforcement already exists end-to-end; this suite proves the runtime
 * half of the chain against a claim store that mirrors the production
 * claim's semantics:
 *
 *   - the database claim (claim_tool_approval_audited, migration
 *     20261120000010) is an atomic
 *     UPDATE ... SET used_at WHERE used_at IS NULL ... FOR UPDATE SKIP
 *     LOCKED ... RETURNING — exactly one claim can ever succeed per
 *     approval row, and it additionally binds thread + requesting user;
 *   - the chat layer's dbApprovals returns true only for claimed=true;
 *   - the runtime claims BEFORE fetching a token or executing, exactly
 *     once per executeCall, and refuses APPROVAL_REQUIRED when the claim
 *     fails.
 *
 * Consequences proven below: a retry after a successful execution is
 * refused without executing; a retry after a POST-CLAIM failure (token
 * fetch) is also refused — an approval is spent by the claim, not by
 * success, which is the conservative direction; an approval is bound to
 * the exact arguments hash, so different arguments neither consume it
 * nor are authorized by it; and a refusal leaves the runtime usable for
 * the rest of the conversation.
 */

import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { ConnectToolRuntime, type ConnectToolRuntimeOptions } from './runtime.js';
import type {
  AccessTokenSource,
  ApprovalChecker,
  ConnectTool,
  ToolAuditEvent,
  ToolExecutionContext,
} from './types.js';

const ORG = 'org-1';
const CONN = 'conn-1';
const USER = 'user-1';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
/** The runtime hashes canonical JSON of the arguments; flat fixtures keep that computable here. */
const argsHash = (args: Record<string, unknown>) => sha256(JSON.stringify(args));

type ClaimInput = Parameters<ApprovalChecker['claimApproval']>[0];
const claimKey = (i: ClaimInput) =>
  `${i.organizationId}|${i.connectionId}|${i.capability}|${i.actorUserId}|${i.argumentsSha256}`;

/** Mirrors claim_tool_approval_audited: one successful claim per granted approval, ever. */
class SingleUseApprovals implements ApprovalChecker {
  private readonly unused = new Set<string>();
  private readonly spent = new Set<string>();
  readonly attempts: ClaimInput[] = [];

  grant(input: ClaimInput): void {
    this.unused.add(claimKey(input));
  }

  async claimApproval(input: ClaimInput): Promise<boolean> {
    this.attempts.push(input);
    const key = claimKey(input);
    if (!this.unused.has(key)) return false;
    this.unused.delete(key);
    this.spent.add(key);
    return true;
  }

  wasSpent(input: ClaimInput): boolean {
    return this.spent.has(claimKey(input));
  }
}

interface Harness {
  runtime: ConnectToolRuntime;
  audit: ToolAuditEvent[];
  executions: number;
}

function harness(over: { approvals: ApprovalChecker; tokens?: AccessTokenSource }): Harness {
  const h: Harness = { runtime: undefined as never, audit: [], executions: 0 };
  const writeTool: ConnectTool<Record<string, unknown>> = {
    capability: 'external.write',
    modelName: 'external_write',
    provider: 'mcp',
    risk: 'write',
    acceptedScopes: [],
    description: 'write tool',
    parameters: { type: 'object' },
    validate: (raw) => ({ ok: true, value: raw }),
    execute: async () => {
      h.executions += 1;
      return { ok: true, data: { done: true } };
    },
  };
  const readTool: ConnectTool<Record<string, unknown>> = {
    capability: 'external.read',
    modelName: 'external_read',
    provider: 'mcp',
    risk: 'read',
    acceptedScopes: [],
    description: 'read tool',
    parameters: { type: 'object' },
    validate: (raw) => ({ ok: true, value: raw }),
    execute: async () => ({ ok: true, data: { read: true } }),
  };
  h.runtime = new ConnectToolRuntime({
    tools: [writeTool as ConnectTool<never>, readTool as ConnectTool<never>],
    connections: {
      getConnection: async (organizationId, connectionId) => ({
        id: connectionId,
        organizationId,
        ownerUserId: null,
        provider: 'mcp',
        status: 'connected',
        grantedScopes: [],
        externalAccountId: null,
      }),
    },
    policy: { isCapabilityEnabled: async () => true },
    grants: { isGranted: async () => true },
    tokens: over.tokens ?? {
      getAccessToken: async () => ({
        ok: true,
        value: { accessToken: 'tok', expiresAt: '2099-01-01T00:00:00Z', credentialVersion: 1 },
      }),
    },
    approvals: over.approvals,
    audit: {
      record: async (event) => {
        h.audit.push(event);
      },
    },
  } as ConnectToolRuntimeOptions);
  return h;
}

const ctx: ToolExecutionContext = {
  organizationId: ORG,
  actorUserId: USER,
  agentId: null,
  connectionId: CONN,
  requestId: 'req-1',
};
const writeCall = { id: 'call-1', name: 'external_write', arguments: { x: 'y' } };
const approvalFor = (args: Record<string, unknown>): ClaimInput => ({
  organizationId: ORG,
  connectionId: CONN,
  capability: 'external.write',
  actorUserId: USER,
  argumentsSha256: argsHash(args),
});

describe('approved write execution — retry idempotency', () => {
  it('a retried turn cannot re-execute a call whose approval was already claimed and used', async () => {
    const approvals = new SingleUseApprovals();
    approvals.grant(approvalFor({ x: 'y' }));

    // First turn: claim succeeds, the write executes exactly once.
    const first = harness({ approvals });
    const r1 = await first.runtime.executeCall(ctx, writeCall);
    expect(r1.ok).toBe(true);
    expect(first.executions).toBe(1);
    expect(approvals.wasSpent(approvalFor({ x: 'y' }))).toBe(true);

    // Retried turn: a NEW runtime instance (the chat layer builds one per
    // request) over the SAME approval store re-proposes the identical
    // call. The claim now fails — the approval is spent — and the tool
    // never runs again.
    const retry = harness({ approvals });
    const r2 = await retry.runtime.executeCall(ctx, { ...writeCall, id: 'call-1-retry' });
    expect(r2.ok).toBe(false);
    expect(r2.code).toBe('APPROVAL_REQUIRED');
    expect(retry.executions).toBe(0);
    expect(retry.audit.map((a) => a.outcome)).toEqual(['APPROVAL_REQUIRED']);
    // Both attempts were audited under the same org/user/connection binding.
    expect(retry.audit[0]).toMatchObject({ organizationId: ORG, actorUserId: USER, connectionId: CONN });
  });

  it('an approval spent by a claim whose execution then failed still cannot drive a second attempt', async () => {
    const approvals = new SingleUseApprovals();
    approvals.grant(approvalFor({ x: 'y' }));

    // First attempt: claim succeeds, then the token fetch fails — the
    // write never executes, but the approval is already spent.
    const failingTokens: AccessTokenSource = {
      getAccessToken: async () => ({ ok: false, code: 'UNAVAILABLE' }),
    };
    const first = harness({ approvals, tokens: failingTokens });
    const r1 = await first.runtime.executeCall(ctx, writeCall);
    expect(r1.ok).toBe(false);
    expect(r1.code).toBe('PROVIDER_UNAVAILABLE');
    expect(first.executions).toBe(0);
    expect(approvals.wasSpent(approvalFor({ x: 'y' }))).toBe(true);

    // Retry with a healthy token source: still refused at the claim.
    // The user must approve again — the safe direction for a write.
    const retry = harness({ approvals });
    const r2 = await retry.runtime.executeCall(ctx, { ...writeCall, id: 'call-1-retry' });
    expect(r2.code).toBe('APPROVAL_REQUIRED');
    expect(retry.executions).toBe(0);
  });

  it('an approval is bound to the exact arguments: different arguments neither consume nor are authorized by it', async () => {
    const approvals = new SingleUseApprovals();
    approvals.grant(approvalFor({ x: 'y' }));
    const h = harness({ approvals });

    const wrong = await h.runtime.executeCall(ctx, { id: 'c-bad', name: 'external_write', arguments: { x: 'z' } });
    expect(wrong.code).toBe('APPROVAL_REQUIRED');
    expect(h.executions).toBe(0);
    expect(approvals.wasSpent(approvalFor({ x: 'y' }))).toBe(false);

    const right = await h.runtime.executeCall(ctx, { id: 'c-good', name: 'external_write', arguments: { x: 'y' } });
    expect(right.ok).toBe(true);
    expect(h.executions).toBe(1);
  });

  it('a refused retry does not corrupt the conversation: later calls on the same runtime still run and audit cleanly', async () => {
    const approvals = new SingleUseApprovals();
    approvals.grant(approvalFor({ x: 'y' }));
    const h = harness({ approvals });

    await h.runtime.executeCall(ctx, writeCall);
    const refused = await h.runtime.executeCall(ctx, { ...writeCall, id: 'call-2' });
    expect(refused.code).toBe('APPROVAL_REQUIRED');

    const read = await h.runtime.executeCall(ctx, { id: 'call-3', name: 'external_read', arguments: {} });
    expect(read.ok).toBe(true);
    expect(h.audit.map((a) => a.outcome)).toEqual(['ok', 'APPROVAL_REQUIRED', 'ok']);
    expect(h.executions).toBe(1);
  });
});
