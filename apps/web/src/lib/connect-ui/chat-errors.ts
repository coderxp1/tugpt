/**
 * Human wording for every way an integration can fail in chat. Codes come
 * from @tugpt/connect-runtime (ToolErrorCode) and the messages route's 409s.
 * `connect: true` means the fix is on the Connect page, so the UI links there.
 * Every function takes the reader's translator; the default is English.
 */
import { createTranslator } from '@/i18n';
import type { MessageKey, Translator } from '@/i18n/types';

const EN = createTranslator('en');

export interface ChatProblem { readonly text: string; readonly connect: boolean }

/** Tool error codes the dictionary knows, and whether the fix lives in Connect. */
const TOOL_CONNECT: Record<string, boolean> = {
  NOT_GRANTED: false, POLICY_DISABLED: false, SCOPE_MISSING: true, APPROVAL_REQUIRED: false,
  PROVIDER_MISMATCH: true, CONNECTION_NOT_FOUND: true, CONNECTION_NOT_ACTIVE: true, REAUTHORIZATION_REQUIRED: true,
  PROVIDER_UNAVAILABLE: false, UNKNOWN_TOOL: false, AUDIT_UNAVAILABLE: false, INVALID_ARGUMENTS: false,
  TOOL_ERROR: false, DEADLINE_EXCEEDED: false, OUTPUT_TOO_LARGE: false, CALL_BUDGET_EXCEEDED: false, INTERNAL: false,
};

export function toolProblem(code: string | undefined, t: Translator = EN): ChatProblem {
  if (code && code in TOOL_CONNECT) return { text: t(`chat.tool.${code}` as MessageKey), connect: TOOL_CONNECT[code] };
  return { text: t('chat.tool.default'), connect: false };
}

/** The messages route answers with English sentences; each known one maps to a key. */
const REQUEST: Record<string, { key: MessageKey; connect: boolean }> = {
  'An attached integration is not connected': { key: 'chat.req.notConnected', connect: true },
  'This model cannot use integrations': { key: 'chat.req.cannotUseTools', connect: false },
  'This integration is not available in chat yet': { key: 'chat.req.notInChat', connect: false },
  'Unknown model': { key: 'chat.req.unknownModel', connect: false },
  'Two attached integrations offer the same tool. Attach one of them per message': { key: 'chat.req.duplicateTool', connect: false },
  'Attach one calendar per message': { key: 'chat.req.oneCalendar', connect: false },
};

/** Maps a server `error` string (or nothing) to what the person should read. Unknown text maps to a generic message. */
export function requestProblem(serverError: string | undefined, t: Translator = EN): ChatProblem {
  const known = serverError ? REQUEST[serverError] : undefined;
  if (known) return { text: t(known.key), connect: known.connect };
  // RC4 integration: unknown server text is not shown to customers (could carry internal detail); generic message instead.
  return { text: t('chat.req.default'), connect: false };
}

export interface PickerCapability { state: 'connected' | 'requires_connection' | 'disabled_by_policy' | 'not_available'; toolAvailable?: boolean; unavailableReason?: string }

/** Why a customer MCP tool is off in chat (codes from lib/chat/mcp.ts mcpUnavailableReason). */
const MCP_UNAVAILABLE = new Set(['MCP_FEATURE_OFF', 'MCP_CHAT_EXECUTION_OFF', 'MCP_EGRESS_NOT_CONFIGURED', 'MCP_AUDIT_UNAVAILABLE', 'MCP_NOT_RUNNABLE']);

/** null = selectable; otherwise the reason shown next to the app. */
export function pickerBlock(c: PickerCapability, modelCanUseTools: boolean, t: Translator = EN): string | null {
  if (c.state === 'disabled_by_policy') return t('chat.block.policy');
  if (c.state === 'not_available') return t('chat.block.notAvailable');
  if (c.toolAvailable === false) return c.unavailableReason && MCP_UNAVAILABLE.has(c.unavailableReason) ? t(`chat.mcp.${c.unavailableReason}` as MessageKey) : t('chat.block.notInChat');
  if (c.state === 'requires_connection') return t('chat.block.connectFirst');
  if (!modelCanUseTools) return t('chat.block.modelNoTools');
  return null;
}

const TURN = new Set(['MODEL_UNAVAILABLE', 'MODEL_BAD_RESPONSE', 'TURN_FAILED', 'STORE_UNAVAILABLE', 'INTERRUPTED']);

/** Wording for a failed turn: an `error` stream event code, or INTERRUPTED when the stream ended without done/error. */
export function turnProblem(code: string | undefined, t: Translator = EN): string {
  return t(`chat.turn.${code && TURN.has(code) ? code : 'TURN_FAILED'}` as MessageKey);
}

/** Label for a live tool step, naming the account it uses (provider comes from the server, not the model). */
export function toolLabel(tool: string, provider?: string | null, t: Translator = EN): string {
  const base = tool === 'calendar_find_availability' ? t('chat.label.calendar') : t('chat.label.using', { tool });
  return provider ? t('chat.label.in', { base, provider }) : base;
}

/**
 * A stored tool message is written by the server as "<Provider> responded" or
 * "<Provider> failed: <CODE>" (messages and approved-call routes). The raw tool
 * output is not stored, so this is all a reloaded chat can know about the call. The
 * approved-call route adds an approved-call marker to a success it ran after
 * approval; the parser reports it so the card can say the call was approved.
 * A platform media submission's line also carries the media job it created,
 * kind-aware: " (video job <uuid>)" or " (image job <uuid>)"; the parser
 * reports the matching id field so the conversation can render the job's card
 * instead of the generic result block. Lines written before the kind-aware
 * contract (video-only suffix, or no suffix at all) parse exactly as before:
 * the new imageJobId field is simply null for them.
 */
export interface StoredToolResult { readonly provider: string | null; readonly ok: boolean; readonly code: string | null; readonly approved: boolean; readonly videoJobId: string | null; readonly imageJobId: string | null }

/** The two media job kinds a stored line can reference. */
export type StoredMediaJobKind = 'image' | 'video';

/** The kind-aware suffix a stored line ends with when the call created a media job: " (<kind> job <uuid>)". */
export function mediaJobSuffix(kind: StoredMediaJobKind, jobId: string): string {
  return ` (${kind} job ${jobId})`;
}

export interface StoredToolLineInput {
  readonly providerName?: string | null;
  readonly ok: boolean;
  readonly code?: string | null;
  readonly approved?: boolean;
  readonly mediaJobId?: string | null;
  /** Kind of the created media job; absent means 'video' (the only kind early writers could produce). */
  readonly mediaJobKind?: StoredMediaJobKind | null;
}

/**
 * The ONE builder for a stored tool line, used by all three writers (messages
 * route, approved-call route, agent-turn) so every writer emits the exact same
 * format: "<Provider> responded[ (approved call)][ (<kind> job <uuid>)]" or
 * "<Provider> failed: <CODE>[ (<kind> job <uuid>)]". parseStoredToolResult is
 * its inverse.
 */
export function storedToolContent(input: StoredToolLineInput): string {
  const provider = input.providerName ?? 'Integration';
  const suffix = input.mediaJobId ? mediaJobSuffix(input.mediaJobKind ?? 'video', input.mediaJobId) : '';
  if (!input.ok) return `${provider} failed: ${input.code ?? 'ERROR'}${suffix}`;
  return `${provider} responded${input.approved ? ' (approved call)' : ''}${suffix}`;
}

const MEDIA_JOB_SUFFIX = / \((image|video) job ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)$/i;

export function parseStoredToolResult(content: string, status: 'complete' | 'error' | 'stopped'): StoredToolResult {
  let videoJobId: string | null = null;
  let imageJobId: string | null = null;
  let line = content;
  const suffix = MEDIA_JOB_SUFFIX.exec(content);
  if (suffix) {
    if (suffix[1].toLowerCase() === 'image') imageJobId = suffix[2]; else videoJobId = suffix[2];
    line = content.slice(0, suffix.index);
  }
  const failed = /^(.+?) failed: ([A-Z0-9_]+)$/.exec(line);
  if (failed) return { provider: failed[1] === 'Integration' ? null : failed[1], ok: false, code: failed[2], approved: false, videoJobId, imageJobId };
  const ok = /^(.+?) responded( \(approved call\))?$/.exec(line);
  if (ok) return { provider: ok[1] === 'Integration' ? null : ok[1], ok: status !== 'error', code: null, approved: ok[2] !== undefined, videoJobId, imageJobId };
  return { provider: null, ok: status === 'complete', code: null, approved: false, videoJobId, imageJobId };
}
