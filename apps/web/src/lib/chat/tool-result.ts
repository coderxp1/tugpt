/**
 * Structured tool results (rich tool results, backend half).
 *
 * Until now a tool call's actual output lived only inside the turn that ran
 * it: the stored tool message carried a one-line summary ("<provider>
 * responded" / "<provider> failed: CODE") and the structured output was lost
 * on reload. This module defines the persisted shape that rides alongside
 * that summary line:
 *
 *   StoredMessage.toolResult  (tool messages only; null everywhere else)
 *
 * The summary line in `content` is UNCHANGED, so every existing client keeps
 * rendering exactly what it renders today; `toolResult` is an additive field
 * for clients that can render structured data (tables, event lists, records).
 *
 * Tool output is untrusted data from external systems (the same rule the
 * system prompt states for the model). It is stored and returned verbatim as
 * JSON data; renderers must treat it as data, never as markup or code.
 *
 * Bounds: a result is capped at MAX_TOOL_RESULT_CHARS of JSON. Anything
 * larger is stored truncated (text form) with `truncated: true`, so a single
 * pathological tool response cannot bloat a thread read (400 messages).
 *
 * Persistence: the value lives in chat_messages.tool_result (JSONB), written
 * only by the server-authored-message RPCs and read only through the caller's
 * own RLS-bound client — the same tenant boundary as the message itself. On a
 * database without that column/RPC parameter (pre-migration), the store
 * layer degrades to today's behaviour (summary line only, toolResult null);
 * see store.ts and the migration spec in AGENT4-RUNTIME-REPORT.md.
 */

export const TOOL_RESULT_VERSION = 1;
/** Serialized-JSON cap for one stored tool result. */
export const MAX_TOOL_RESULT_CHARS = 32_768;

export interface ToolResultData {
  readonly v: typeof TOOL_RESULT_VERSION;
  /** Whether the tool call succeeded (mirrors the stored message status). */
  readonly ok: boolean;
  /** Closed error code when the call failed (e.g. 'APPROVAL_REQUIRED'); absent on success. */
  readonly code?: string;
  /** 'json' when the tool returned parseable JSON, 'text' otherwise. */
  readonly kind: 'json' | 'text';
  /** The parsed JSON value (kind 'json') or the raw text (kind 'text'). */
  readonly data: unknown;
  /** True when the original output exceeded the cap and `data` was cut down. */
  readonly truncated?: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** JSON-serializes a value; null when it cannot be represented (cycles, BigInt, undefined). */
function serialize(value: unknown): string | null {
  try {
    const s = JSON.stringify(value);
    return typeof s === 'string' ? s : null;
  } catch { return null; }
}

/**
 * The longest head of `content` whose containing ToolResultData still
 * serializes within the cap (JSON string escaping can inflate the raw
 * length, so this is measured on the serialized form, not the slice).
 */
function fitTextHead(base: { v: typeof TOOL_RESULT_VERSION; ok: boolean; code?: string }, content: string): ToolResultData {
  let n = Math.min(content.length, MAX_TOOL_RESULT_CHARS);
  for (;;) {
    const candidate: ToolResultData = { ...base, kind: 'text', data: content.slice(0, n), truncated: true };
    const serialized = serialize(toolResultForStorage(candidate));
    if (serialized !== null && serialized.length <= MAX_TOOL_RESULT_CHARS) return candidate;
    if (n === 0) return { ...base, kind: 'text', data: '', truncated: true };
    n = Math.floor(n * 0.9);
  }
}

/**
 * Builds the stored shape from one tool execution's raw output.
 * `content` is what the executor returned for the model (usually a JSON
 * string, sometimes plain text). Never throws: an unserializable or empty
 * output becomes an empty text result.
 */
export function toolResultFromContent(content: string, outcome: { ok: boolean; code?: string }): ToolResultData {
  const base = { v: TOOL_RESULT_VERSION, ok: outcome.ok, ...(outcome.code ? { code: outcome.code } : {}) } as const;
  let parsed: unknown;
  let isJson = false;
  try { parsed = JSON.parse(content); isJson = true; } catch { /* plain-text output */ }
  if (isJson) {
    const full = serialize({ ...base, kind: 'json', data: parsed });
    if (full !== null && full.length <= MAX_TOOL_RESULT_CHARS) return { ...base, kind: 'json', data: parsed };
    // Too large to store whole: keep the head of the raw text so the card
    // still shows something true, and say it was cut.
    return fitTextHead(base, content);
  }
  if (content.length <= MAX_TOOL_RESULT_CHARS) {
    const candidate: ToolResultData = { ...base, kind: 'text', data: content };
    const serialized = serialize(toolResultForStorage(candidate));
    if (serialized !== null && serialized.length <= MAX_TOOL_RESULT_CHARS) return candidate;
  }
  return fitTextHead(base, content);
}

/** The value handed to the append RPC (p_tool_result); a plain JSON object. */
export function toolResultForStorage(result: ToolResultData): Record<string, unknown> {
  return {
    v: result.v, ok: result.ok, ...(result.code ? { code: result.code } : {}),
    kind: result.kind, data: result.data, ...(result.truncated ? { truncated: true } : {}),
  };
}

/**
 * Validates a value read back from the database, field by field (the same
 * discipline as parseCitations in store.ts). Anything malformed, oversized
 * or from a newer version becomes null — the message then renders exactly
 * as it did before this field existed.
 */
export function parseToolResult(v: unknown): ToolResultData | null {
  if (!isRecord(v)) return null;
  if (v.v !== TOOL_RESULT_VERSION || typeof v.ok !== 'boolean') return null;
  if (v.kind !== 'json' && v.kind !== 'text') return null;
  if (!('data' in v)) return null;
  if (v.code !== undefined && typeof v.code !== 'string') return null;
  if (v.truncated !== undefined && typeof v.truncated !== 'boolean') return null;
  if (v.kind === 'text' && typeof v.data !== 'string') return null;
  const serialized = serialize(v);
  if (serialized === null || serialized.length > MAX_TOOL_RESULT_CHARS + 1024) return null;
  return {
    v: TOOL_RESULT_VERSION, ok: v.ok, ...(typeof v.code === 'string' ? { code: v.code } : {}),
    kind: v.kind, data: v.data, ...(v.truncated === true ? { truncated: true } : {}),
  };
}
