/**
 * ConnectToolRuntime — executes model-proposed tool calls safely.
 *
 * Check order (each step fails closed, cheapest/most-specific first, and no
 * credential is fetched until every authorization check has passed):
 *
 *   1. tool is in THIS runtime's registry           → UNKNOWN_TOOL
 *      (the admin MCP bridge is never registered here — ADR-020 A1.3)
 *   2. connection exists in the caller's org        → CONNECTION_NOT_FOUND
 *   3. connection provider matches the tool         → PROVIDER_MISMATCH
 *   4. org policy enables the capability            → POLICY_DISABLED
 *   5. personal connection used only by its owner   → NOT_GRANTED
 *   6. explicit grant for actor/agent + capability  → NOT_GRANTED
 *   7. connection status is connected               → REAUTHORIZATION_REQUIRED / CONNECTION_NOT_ACTIVE
 *   8. connection holds an accepted scope           → SCOPE_MISSING
 *   9. arguments validate                           → INVALID_ARGUMENTS
 *      (before step 10, so a call that can never run is never shown for
 *      approval and never consumes one; the hash is over the original args)
 *  10. write tools claim a single-use approval      → APPROVAL_REQUIRED
 *  11. broker issues a token                        → REAUTHORIZATION_REQUIRED / PROVIDER_UNAVAILABLE
 *  12. handler runs; output size-capped             → OUTPUT_TOO_LARGE / TOOL_ERROR
 *
 * Deadline: when the execution context carries a turn deadline / abort
 * signal, stages 2–12 are raced against it; expiry or abort at any point
 * refuses the call as DEADLINE_EXCEEDED (audited) and the late stage's
 * result is discarded, so tool execution cannot outlive the caller's
 * turn lease.
 *
 * Every call, allowed or refused, produces exactly one audit event. The
 * runtime never throws to the model loop; it returns a tool message.
 */
import { createHash } from 'node:crypto';
import type { ProposedToolCall, ToolDefinition, ToolLoopMessage } from '@tugpt/ai-providers';
import type {
  AccessTokenSource,
  ApprovalChecker,
  ConnectionDirectory,
  ConnectionRecord,
  ConnectTool,
  GrantChecker,
  IntegrationPolicy,
  ToolAuditSink,
  ToolErrorCode,
  ToolExecutionContext,
  ToolExecutionResult,
  ToolOutput,
} from './types.js';

export const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024;
export const DEFAULT_MAX_CALLS_PER_TURN = 8;

/** Static, model-safe explanations. Provider details never reach the model. */
const MESSAGES: Readonly<Record<ToolErrorCode, string>> = {
  UNKNOWN_TOOL: 'This tool is not available.',
  POLICY_DISABLED: 'Your organization has not enabled this capability.',
  CONNECTION_NOT_FOUND: 'The selected connection was not found.',
  PROVIDER_MISMATCH: 'The selected connection cannot be used with this tool.',
  CONNECTION_NOT_ACTIVE: 'The selected connection is not active.',
  REAUTHORIZATION_REQUIRED: 'The connection needs to be re-authorized by the user.',
  SCOPE_MISSING: 'The connection lacks the permission this tool needs; reconnect with the required access.',
  NOT_GRANTED: 'You or this agent are not permitted to use this connection for this tool.',
  APPROVAL_REQUIRED: 'This action needs explicit user approval.',
  INVALID_ARGUMENTS: 'The tool arguments were invalid. Nothing was run; fix the listed arguments and call the tool again.',
  PROVIDER_UNAVAILABLE: 'The external service is unavailable. Try again later.',
  TOOL_ERROR: 'The tool ran but reported an error for this request. Check the arguments against the tool description before trying again.',
  DEADLINE_EXCEEDED: 'The tool did not finish within the time allowed for this turn, so the call was stopped before it completed. Try again, or narrow the request.',
  OUTPUT_TOO_LARGE: 'The result was too large; narrow the request.',
  CALL_BUDGET_EXCEEDED: 'Too many tool calls in one turn.',
  INTERNAL: 'The tool failed unexpectedly.',
};

export interface ConnectToolRuntimeOptions {
  readonly tools: readonly ConnectTool<never>[];
  readonly connections: ConnectionDirectory;
  readonly policy: IntegrationPolicy;
  readonly grants: GrantChecker;
  readonly tokens: AccessTokenSource;
  readonly audit: ToolAuditSink;
  readonly approvals?: ApprovalChecker;
  readonly now?: () => number;
  readonly maxOutputBytes?: number;
  readonly maxCallsPerTurn?: number;
}

/** Internal sentinel: the turn deadline passed or the caller aborted. */
class DeadlineExceededError extends Error {
  constructor() {
    super('the turn deadline passed or the caller aborted during tool execution');
    this.name = 'DeadlineExceededError';
  }
}

/**
 * Per-call deadline machinery: a combined AbortController that fires when
 * the caller's signal aborts OR the turn deadline passes, plus a `race`
 * helper that settles a promise with DeadlineExceededError at that point
 * even when the underlying work ignores cancellation (the same philosophy
 * as the chat model client's Deadline class). A stage that loses the race
 * may still complete in the background; its result is discarded and the
 * refusal is what gets audited — the caller never waits for it.
 */
interface CallDeadline {
  /** Combined signal handed to tool handlers so cooperative tools can cancel. */
  readonly signal: AbortSignal | undefined;
  readonly exceeded: () => boolean;
  race<T>(promise: Promise<T>): Promise<T>;
  dispose(): void;
}

function createCallDeadline(ctx: ToolExecutionContext, now: () => number): CallDeadline {
  const hasDeadline = typeof ctx.deadlineAt === 'number';
  const hasSignal = ctx.signal !== undefined;
  if (!hasDeadline && !hasSignal) {
    return {
      signal: undefined,
      exceeded: () => false,
      race: (p) => p,
      dispose: () => {},
    };
  }
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort();
  if (ctx.signal) {
    if (ctx.signal.aborted) controller.abort();
    else ctx.signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (hasDeadline) {
    const remaining = (ctx.deadlineAt as number) - now();
    if (remaining <= 0) controller.abort();
    else {
      timer = setTimeout(() => controller.abort(), remaining);
      (timer as unknown as { unref?: () => void }).unref?.();
    }
  }
  const exceeded = () =>
    controller.signal.aborted || (hasDeadline && now() >= (ctx.deadlineAt as number));
  return {
    signal: controller.signal,
    exceeded,
    race<T>(promise: Promise<T>): Promise<T> {
      if (controller.signal.aborted) {
        // Keep the loser's eventual rejection handled, then refuse at once.
        promise.catch(() => {});
        return Promise.reject(new DeadlineExceededError());
      }
      return Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          controller.signal.addEventListener('abort', () => reject(new DeadlineExceededError()), { once: true });
        }),
      ]);
    },
    dispose() {
      if (timer !== undefined) clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(',')}}`;
}

export class ConnectToolRuntime {
  private readonly byModelName: ReadonlyMap<string, ConnectTool<unknown>>;
  private readonly opts: ConnectToolRuntimeOptions;
  private readonly now: () => number;
  private readonly maxOutputBytes: number;
  private readonly maxCallsPerTurn: number;

  constructor(opts: ConnectToolRuntimeOptions) {
    const map = new Map<string, ConnectTool<unknown>>();
    for (const t of opts.tools as readonly ConnectTool<unknown>[]) {
      if (map.has(t.modelName)) throw new Error(`duplicate tool modelName: ${t.modelName}`);
      map.set(t.modelName, t);
    }
    this.byModelName = map;
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.maxCallsPerTurn = opts.maxCallsPerTurn ?? DEFAULT_MAX_CALLS_PER_TURN;
  }

  /** Definitions to offer the model — only registered tools, nothing else. */
  modelToolDefinitions(): ToolDefinition[] {
    return [...this.byModelName.values()].map((t) => ({
      name: t.modelName,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  /** Execute a turn's calls SERIALLY (Langdock cannot disable parallel calls). */
  async executeTurn(ctx: ToolExecutionContext, calls: readonly ProposedToolCall[]): Promise<ToolExecutionResult[]> {
    const results: ToolExecutionResult[] = [];
    for (const [i, call] of calls.entries()) {
      if (i >= this.maxCallsPerTurn) {
        results.push(await this.refuse(ctx, call, this.byModelName.get(call.name)?.capability ?? null, 'CALL_BUDGET_EXCEEDED', this.now()));
        continue;
      }
      results.push(await this.executeCall(ctx, call));
    }
    return results;
  }

  /** Calls started through executeBudgetedCall on this instance (one instance = one turn). */
  private budgetedCallsUsed = 0;

  /**
   * Execute ONE call against this instance's per-turn budget (maxCallsPerTurn), for callers that run
   * calls one at a time (the chat turn loop) rather than as one executeTurn batch. Budget-exceeding
   * calls are refused with CALL_BUDGET_EXCEEDED (audited) and never reach the tool. A runtime instance
   * is one turn: construct a new one per request. executeCall stays unbudgeted for single-shot callers.
   */
  async executeBudgetedCall(ctx: ToolExecutionContext, call: ProposedToolCall): Promise<ToolExecutionResult> {
    this.budgetedCallsUsed += 1;
    if (this.budgetedCallsUsed > this.maxCallsPerTurn) {
      return this.refuse(ctx, call, this.byModelName.get(call.name)?.capability ?? null, 'CALL_BUDGET_EXCEEDED', this.now());
    }
    return this.executeCall(ctx, call);
  }

  static toToolMessages(results: readonly ToolExecutionResult[]): ToolLoopMessage[] {
    return results.map((r) => ({ role: 'tool', toolCallId: r.toolCallId, content: r.content }));
  }

  async executeCall(ctx: ToolExecutionContext, call: ProposedToolCall): Promise<ToolExecutionResult> {
    const started = this.now();
    const tool = this.byModelName.get(call.name);
    if (!tool) return this.refuse(ctx, call, null, 'UNKNOWN_TOOL', started);
    // Deadline coupling (BACKEND-RUNTIME-REVIEW R1): when the context
    // carries a turn deadline / abort signal, every long stage is raced
    // against it and a call that starts (or is still running) past the
    // deadline is refused — audited as DEADLINE_EXCEEDED (migration
    // 20261129000010 added it to the database audit vocabulary) — instead
    // of holding the turn past its lease. Without deadline/signal in ctx
    // this is a no-op and behaviour is exactly as before.
    const deadline = createCallDeadline(ctx, this.now);
    try {
      if (deadline.exceeded()) return this.refuse(ctx, call, tool.capability, 'DEADLINE_EXCEEDED', started);
      const argumentsSha256 = createHash('sha256').update(canonicalJson(call.arguments)).digest('hex');
      const auth = await deadline.race(this.authorize(ctx, tool));
      if ('refusal' in auth) return this.refuse(ctx, call, tool.capability, auth.refusal, started);
      const conn = auth.conn;

      const validated = tool.validate(call.arguments, this.now());
      if (!validated.ok) return this.refuse(ctx, call, tool.capability, 'INVALID_ARGUMENTS', started, validated.detail);

      if (!(await deadline.race(this.claimApprovalIfWrite(ctx, tool, argumentsSha256)))) {
        return this.refuse(ctx, call, tool.capability, 'APPROVAL_REQUIRED', started);
      }

      const token = await deadline.race(this.opts.tokens.getAccessToken({ organizationId: ctx.organizationId, connectionId: ctx.connectionId }));
      if (!token.ok) {
        // C1-G4: a transient REFRESH_FAILED (vendor outage, network, vault
        // read failure) is NOT a reauthorization problem — the credential
        // is not known to be invalid and reconnecting would not fix it. It
        // maps to PROVIDER_UNAVAILABLE ("try again later"); only failures
        // that actually mean the grant is gone map to
        // REAUTHORIZATION_REQUIRED. Permanent rejections never reach this
        // mapping as REFRESH_FAILED: the broker turns them into
        // REQUIRES_AUTHORIZATION at the source.
        const code: ToolErrorCode =
          token.code === 'NOT_CONNECTED' || token.code === 'REQUIRES_AUTHORIZATION'
            ? 'REAUTHORIZATION_REQUIRED'
            : token.code === 'NOT_FOUND'
              ? 'CONNECTION_NOT_FOUND'
              : 'PROVIDER_UNAVAILABLE';
        return this.refuse(ctx, call, tool.capability, code, started);
      }

      const output: ToolOutput = await deadline.race(
        tool.execute(validated.value, {
          accessToken: token.value.accessToken,
          now: this.now,
          signal: deadline.signal,
          externalAccountId: conn.externalAccountId,
        }),
      );
      if (!output.ok) return this.refuse(ctx, call, tool.capability, output.code, started);

      const content = JSON.stringify({ ok: true, data: output.data });
      if (Buffer.byteLength(content, 'utf8') > this.maxOutputBytes) {
        return this.refuse(ctx, call, tool.capability, 'OUTPUT_TOO_LARGE', started);
      }
      await this.audit(ctx, call, tool.capability, 'ok', started);
      return { toolCallId: call.id, capability: tool.capability, ok: true, content };
    } catch (err) {
      if (err instanceof DeadlineExceededError) {
        return this.refuse(ctx, call, tool.capability, 'DEADLINE_EXCEEDED', started);
      }
      return this.refuse(ctx, call, tool.capability, 'INTERNAL', started);
    } finally {
      deadline.dispose();
    }
  }

  private async authorize(
    ctx: ToolExecutionContext,
    tool: ConnectTool<unknown>,
  ): Promise<{ conn: ConnectionRecord } | { refusal: ToolErrorCode }> {
    const conn = await this.opts.connections.getConnection(ctx.organizationId, ctx.connectionId);
    // Defence in depth: even if a directory implementation ignored the org
    // filter, a foreign-org row is treated as not found.
    if (!conn || conn.organizationId !== ctx.organizationId || conn.id !== ctx.connectionId) return { refusal: 'CONNECTION_NOT_FOUND' };
    if (conn.provider !== tool.provider) return { refusal: 'PROVIDER_MISMATCH' };
    if (!(await this.opts.policy.isCapabilityEnabled(ctx.organizationId, tool.provider, tool.capability))) return { refusal: 'POLICY_DISABLED' };
    if (conn.ownerUserId !== null && conn.ownerUserId !== ctx.actorUserId) return { refusal: 'NOT_GRANTED' };
    const granted = await this.opts.grants.isGranted({
      organizationId: ctx.organizationId,
      connectionId: ctx.connectionId,
      capability: tool.capability,
      actorUserId: ctx.actorUserId,
      agentId: ctx.agentId,
    });
    if (!granted) return { refusal: 'NOT_GRANTED' };
    if (conn.status === 'requires_authorization' || conn.status === 'expired') return { refusal: 'REAUTHORIZATION_REQUIRED' };
    if (conn.status !== 'connected') return { refusal: 'CONNECTION_NOT_ACTIVE' };
    if (tool.acceptedScopes.length > 0 && !tool.acceptedScopes.some((s) => conn.grantedScopes.includes(s))) return { refusal: 'SCOPE_MISSING' };
    return { conn };
  }

  /** Step 10: read tools pass; write tools need an atomically claimed, single-use approval (no checker = refused). */
  private async claimApprovalIfWrite(ctx: ToolExecutionContext, tool: ConnectTool<unknown>, argumentsSha256: string): Promise<boolean> {
    if (tool.risk === 'read') return true;
    return (await this.opts.approvals?.claimApproval({
      organizationId: ctx.organizationId,
      connectionId: ctx.connectionId,
      capability: tool.capability,
      actorUserId: ctx.actorUserId,
      argumentsSha256,
    })) === true;
  }

  private async refuse(
    ctx: ToolExecutionContext,
    call: ProposedToolCall,
    capability: string | null,
    code: ToolErrorCode,
    started: number,
    /** Only for INVALID_ARGUMENTS: our validator's bounded description of what to fix (never provider text). */
    detail?: string
  ): Promise<ToolExecutionResult> {
    await this.audit(ctx, call, capability, code, started);
    const body = detail === undefined ? { ok: false, error: code, message: MESSAGES[code] } : { ok: false, error: code, message: MESSAGES[code], detail };
    return {
      toolCallId: call.id,
      capability,
      ok: false,
      code,
      content: JSON.stringify(body),
    };
  }

  private async audit(
    ctx: ToolExecutionContext,
    call: ProposedToolCall,
    capability: string | null,
    outcome: 'ok' | ToolErrorCode,
    started: number
  ): Promise<void> {
    const end = this.now();
    try {
      await this.opts.audit.record({
        at: new Date(end).toISOString(),
        requestId: ctx.requestId,
        organizationId: ctx.organizationId,
        actorUserId: ctx.actorUserId,
        agentId: ctx.agentId,
        connectionId: ctx.connectionId,
        toolCallId: call.id,
        capability,
        outcome,
        durationMs: Math.max(0, end - started),
        argumentsSha256: createHash('sha256').update(canonicalJson(call.arguments)).digest('hex'),
      });
    } catch {
      // Audit-sink failure must not leak into the model loop; the sink
      // implementation is responsible for alerting (see threat model T-AU).
    }
  }
}
