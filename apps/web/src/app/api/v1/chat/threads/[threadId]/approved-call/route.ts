/**
 * Run ONE customer MCP call that a person approved in the chat approval card,
 * then stream the answer. NDJSON events as in ../messages/route.ts (no 'user'
 * event): tool_start, tool_result, delta, done | error.
 *
 * Nothing from the browser is trusted:
 *   - thread, capability row, MCP gate, runnable endpoint/tool and model are
 *     re-validated exactly as for a new message;
 *   - the tool must be an MCP tool whose stored permission class is not
 *     'read' (read-only tools never go through this route);
 *   - the argument hash is recomputed here and must equal the one the card
 *     showed (the browser cannot swap arguments under the same card);
 *   - execution goes through the Connect runtime, which atomically claims the
 *     approval for this endpoint + tool + argument hash. No approval, an
 *     expired, revoked or already used one, or different arguments: the call
 *     is refused with APPROVAL_REQUIRED and nothing runs.
 * Audit (20261120000010): the claim is classified in the database
 * (claim_tool_approval_audited, source approved_call). This route records the
 * two denials the database never sees: swapped arguments (409,
 * invalid_arguments) and an unknown or foreign thread (404,
 * authorization_denied, stored in the caller's own organization).
 * The model is offered no tools in this turn.
 */
import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { createSsoControlClient } from '@/lib/supabase/server';
import { isSameOriginMutation, readJsonRecord } from '@/lib/http/mutations';
import { chatContext, isUuid, jsonError, storeErrorResponse, validTimeZone } from '@/lib/chat/request';
import { CAPABILITY_FIELDS, configuredModels, endpointFor, findModel, requestedCapability } from '@/lib/chat/models';
import { ModelCallError, streamCompletion, type WireMessage, turnDeadline } from '@/lib/chat/openai-compatible';
import { runApprovedCall, systemPrompt, type ToolExecution, type TurnEvent } from '@/lib/chat/turn';
import { toolResultFromContent } from '@/lib/chat/tool-result';
import { storedToolContent } from '@/lib/connect-ui/chat-errors';
import { buildChatToolset, toolAvailable } from '@/lib/chat/connect';
import { loadChatToolRegistry, MCP_PROVIDER } from '@/lib/chat/mcp';
import { argumentsSha256, MAX_ARGUMENT_BYTES } from '@/lib/chat/approval.server';
import { appendServerMessage, asChatDb, getThread, listCapabilities, listMessages, touchThread } from '@/lib/chat/store';
import { recordRouteDenial } from '@/lib/chat/approval-audit.server';
import { createUsageMeter } from '@/lib/chat/usage-meter';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const HISTORY = 30;
const CALL_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const CAPABILITY = /^external\.[A-Za-z0-9_.-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export async function POST(request: Request, { params }: { params: Promise<{ threadId: string }> }) {
  if (!isSameOriginMutation(request)) return jsonError(403, 'Invalid origin');
  const { threadId } = await params;
  if (!isUuid(threadId)) return jsonError(404, 'Not found');
  let body: Record<string, unknown>;
  try { body = await readJsonRecord(request, ['callId', ...CAPABILITY_FIELDS, 'connectionId', 'capability', 'arguments', 'argumentsSha256', 'timeZone']); }
  catch { return jsonError(400, 'Invalid request'); }
  const { callId, connectionId, capability, argumentsSha256: shownHash } = body;
  const args = body.arguments;
  if (typeof callId !== 'string' || !CALL_ID.test(callId) || !isUuid(connectionId)
    || typeof capability !== 'string' || !CAPABILITY.test(capability)
    || typeof shownHash !== 'string' || !SHA256.test(shownHash) || !isPlainObject(args)) return jsonError(400, 'Invalid request');
  if (Buffer.byteLength(JSON.stringify(args), 'utf8') > MAX_ARGUMENT_BYTES) return jsonError(400, 'Invalid request');
  const hashMatches = argumentsSha256(args) === shownHash;
  const model = findModel(configuredModels(), requestedCapability(body));
  const endpoint = model ? endpointFor(model) : null;
  if (hashMatches && (!model || !endpoint)) return jsonError(400, 'Unknown model');
  if (hashMatches && !model?.toolCalling) return jsonError(409, 'This model cannot use integrations');

  const ctx = await chatContext(request);
  if (ctx instanceof NextResponse) return ctx;
  const orgId = ctx.tenant.organizationId;
  const denial = { organizationId: orgId, connectionId, capability, argumentsSha256: shownHash, threadId } as const;
  if (!hashMatches) {
    await recordRouteDenial(ctx.db, { ...denial, event: 'invalid_arguments', reason: 'ARGUMENTS_HASH_MISMATCH' });
    return jsonError(409, 'The arguments do not match the approved call');
  }
  if (!model || !endpoint) return jsonError(400, 'Unknown model');

  let toolset: ReturnType<typeof buildChatToolset>;
  let history: Awaited<ReturnType<typeof listMessages>>;
  let toolName: string;
  // Assistant/tool messages are server-authored through sso_control (Q-9c F-3).
  let control: ReturnType<typeof asChatDb>;
  try {
    try { await getThread(ctx.db, orgId, threadId); }
    catch (e) {
      const res = storeErrorResponse(e);
      if (res.status === 404) await recordRouteDenial(ctx.db, { ...denial, event: 'authorization_denied', reason: 'THREAD_NOT_ACCESSIBLE' });
      return res;
    }
    control = asChatDb(await createSsoControlClient());
    const caps = await listCapabilities(ctx.db, orgId);
    const row = caps.find((c) => c.providerKey === MCP_PROVIDER && c.connectionId === connectionId && c.capabilityKey === capability);
    if (!row || row.state !== 'connected') return jsonError(409, 'An attached integration is not connected');
    const registry = await loadChatToolRegistry(ctx.db, orgId, { serviceDb: await createSsoControlClient() });
    if (!toolAvailable(row, registry)) return jsonError(409, 'This integration is not available in chat yet');
    toolset = buildChatToolset(ctx.db, { organizationId: orgId, userId: ctx.userId, threadId, approvalSource: 'approved_call' }, [row], { registry });
    const spec = toolset.specs.length === 1 ? toolset.specs[0] : undefined;
    const target = spec ? toolset.approvalTarget(spec.name) : null;
    if (!spec || !target || target.endpointId !== connectionId || target.capability !== capability) return jsonError(409, 'This tool does not need an approval');
    toolName = spec.name;
    history = await listMessages(ctx.db, orgId, threadId);
  } catch (e) { return storeErrorResponse(e); }

  const wire: WireMessage[] = [
    { role: 'system', content: systemPrompt({ organizationName: ctx.tenant.organizationName, now: new Date(), timeZone: validTimeZone(body.timeZone), attached: toolset.labels, approvedCall: true }) },
    ...history.filter((m) => m.role !== 'tool' && m.status !== 'error').slice(-HISTORY)
      .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
  ];

  // USAGE-1: an approved continuation belongs to no chat turn and holds no turn lease; each
  // request is one real model call, keyed by a per-request id so it is counted exactly once.
  const meter = createUsageMeter({
    control, organizationId: orgId, userId: ctx.userId, threadId, turnId: randomUUID(), attempt: 0, feature: 'chat',
    provider: model.provider, model: model.upstreamModel, signal: request.signal,
  });
  const encoder = new TextEncoder();
  const signal = request.signal;
  const turnDeadlineAt = turnDeadline(); // TIMEOUT-1: whole turn ends before the lease (150 s) can expire
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (e: object) => controller.enqueue(encoder.encode(`${JSON.stringify(e)}\n`));
      let answer = '';
      let status: 'complete' | 'error' | 'stopped' = 'complete';
      let errorCode: string | null = null;
      const executions = new Map<string, ToolExecution>();
      try {
        const gen = runApprovedCall({ messages: wire, call: { id: callId, name: toolName, arguments: args } }, {
          stream: (m) => meter.stream((onUsage) => streamCompletion(endpoint, model.upstreamModel, m, { signal, onUsage, turnDeadlineAt })),
          executeTool: async (call) => { const r = await toolset.execute(call); executions.set(call.id, r); return r; },
        });
        for (;;) {
          const n = await gen.next();
          if (n.done) break;
          const ev: TurnEvent = n.value;
          if (ev.type === 'delta') answer += ev.text;
          send(ev.type === 'tool_start' || ev.type === 'tool_result' ? { ...ev, provider: toolset.describe(ev.tool)?.providerName ?? null } : ev);
          if (ev.type === 'tool_result') {
            const cap = toolset.describe(ev.tool);
            const savedTool = await appendServerMessage(control, {
              organizationId: orgId, userId: ctx.userId, threadId, role: 'tool',
              content: storedToolContent({ providerName: cap?.providerName, ok: ev.ok, code: ev.code, approved: true, mediaJobId: ev.mediaJobId, mediaJobKind: ev.mediaJobKind }),
              toolResult: executions.has(ev.callId) ? toolResultFromContent(executions.get(ev.callId)!.content, { ok: ev.ok, code: ev.code }) : undefined,
              status: ev.ok ? 'complete' : 'error',
            }, ctx.db).catch(() => undefined);
            // The saved row, so the live view files the same persistent tool card a reload shows.
            if (savedTool) send({ type: 'tool_message', message: savedTool });
          }
        }
      } catch (e) {
        if (signal.aborted) status = 'stopped';
        else { status = 'error'; errorCode = e instanceof ModelCallError ? e.code : 'TURN_FAILED'; }
      }
      try {
        const saved = await appendServerMessage(control, {
          organizationId: orgId, userId: ctx.userId, threadId, role: 'assistant', modelKey: model.key, status,
          content: answer || (status === 'error' ? 'The model could not be reached. Try again in a moment.' : ''),
        }, ctx.db);
        await touchThread(ctx.db, orgId, threadId, { modelKey: model.key });
        if (!signal.aborted) send(errorCode ? { type: 'error', code: errorCode, message: saved } : { type: 'done', message: saved });
      } catch {
        if (!signal.aborted) send({ type: 'error', code: 'STORE_UNAVAILABLE' });
      }
      await meter.flush();
      try { controller.close(); } catch { /* client went away */ }
    },
  });
  return new Response(stream, {
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}
