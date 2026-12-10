/**
 * Shared helpers for the Microsoft 365 read tools (M365-MILESTONE-PREP §5).
 *
 * Every Microsoft tool addresses the CONNECTED account only: the mailbox /
 * drive owner is `deps.externalAccountId` (the connection's captured vendor
 * identity) or Graph's `/me` when identity capture has not populated it.
 * Model-supplied identifiers (messageId, itemId, teamId, …) are opaque ids
 * the model can only have obtained from a prior tool result on this same
 * connection; they are charset-validated so they can never become a path or
 * query escape into another resource.
 */
import { GraphError, MicrosoftGraphClient, type GraphFetch } from '@tugpt/microsoft-graph';
import type { ToolErrorCode, ToolHandlerDeps, ToolOutput, ValidationOutcome } from './types.js';

export interface MicrosoftToolOptions {
  readonly fetchFn?: GraphFetch;
  readonly timeoutMs?: number;
}

export function graphClient(deps: ToolHandlerDeps, opts: MicrosoftToolOptions): MicrosoftGraphClient {
  return new MicrosoftGraphClient({
    accessToken: deps.accessToken,
    ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  });
}

/** `/users/{upn}` for a connection with captured identity, else `/me`. */
export function userBase(deps: ToolHandlerDeps): string {
  return deps.externalAccountId ? `/users/${encodeURIComponent(deps.externalAccountId)}` : '/me';
}

export type DriveSelector =
  | { readonly drive: 'personal' }
  | { readonly drive: 'site'; readonly siteId: string };

/** Drive root for the selector: the user's own drive, or a SharePoint site's default drive. */
export function driveBase(deps: ToolHandlerDeps, sel: DriveSelector): string {
  return sel.drive === 'site' ? `/sites/${sel.siteId}/drive` : `${userBase(deps)}/drive`;
}

/** Map the Graph client's classified errors onto runtime tool error codes. */
export function graphFailure(err: unknown): ToolOutput {
  if (err instanceof GraphError) {
    const code: ToolErrorCode =
      err.code === 'REAUTHORIZATION_REQUIRED'
        ? 'REAUTHORIZATION_REQUIRED'
        : err.code === 'NOT_FOUND'
          ? 'INVALID_ARGUMENTS' // not found, or not shared with this connection
          : 'PROVIDER_UNAVAILABLE'; // 403 consent class, 429, network, malformed
    return { ok: false, code };
  }
  return { ok: false, code: 'PROVIDER_UNAVAILABLE' };
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

export const optBool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);

export function valueArray(json: unknown): readonly Record<string, unknown>[] {
  if (!isRecord(json) || !Array.isArray(json.value)) return [];
  return json.value.filter(isRecord);
}

/** Strip HTML to plain text (mail bodies, Teams messages). Conservative: tags out, entities decoded, whitespace collapsed per line. */
export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#3[49];/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Opaque Graph ids (messages, drive items, teams, channels) may contain
 * letters, digits and `-._:=+@` — never a path separator, query marker or
 * quote, so a validated id cannot escape the resource it names.
 */
const OPAQUE_ID = /^[A-Za-z0-9\-._:=+@]{1,512}$/;

export function validateOpaqueId(
  raw: Readonly<Record<string, unknown>>,
  key: string,
): ValidationOutcome<string> {
  const v = raw[key];
  if (typeof v !== 'string' || !OPAQUE_ID.test(v)) {
    return { ok: false, detail: `${key} must be an id returned by a previous Microsoft tool result` };
  }
  return { ok: true, value: v };
}

export function rejectUnknownKeys(
  raw: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
): string | null {
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) return `unexpected argument: ${k.slice(0, 32)}`;
  }
  return null;
}

export function validateLimit(
  raw: Readonly<Record<string, unknown>>,
  key: string,
  fallback: number,
  max: number,
): ValidationOutcome<number> {
  const v = raw[key] ?? fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) {
    return { ok: false, detail: `${key} must be an integer 1..${max}` };
  }
  return { ok: true, value: v };
}

/** The drive selector shared by files/spreadsheet tools: `drive: 'personal' | 'site'`, siteId required for site. */
export function validateDriveSelector(
  raw: Readonly<Record<string, unknown>>,
): ValidationOutcome<DriveSelector> {
  const drive = raw.drive ?? 'personal';
  if (drive !== 'personal' && drive !== 'site') {
    return { ok: false, detail: "drive must be 'personal' or 'site'" };
  }
  if (drive === 'personal') {
    if (raw.siteId !== undefined) return { ok: false, detail: 'siteId is only valid with drive=site' };
    return { ok: true, value: { drive: 'personal' } };
  }
  const site = validateOpaqueId(raw, 'siteId');
  if (!site.ok) return site;
  return { ok: true, value: { drive: 'site', siteId: site.value } };
}

/** Generic output guard: a tool result must stay model-digestible. */
export const MAX_TOOL_OUTPUT_CHARS = 60_000;

export function sized(data: unknown): ToolOutput {
  if (JSON.stringify(data).length > MAX_TOOL_OUTPUT_CHARS) {
    return { ok: false, code: 'OUTPUT_TOO_LARGE' };
  }
  return { ok: true, data };
}
