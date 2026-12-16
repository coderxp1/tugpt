/**
 * Gmail reads (roadmap order #8; registry wave 4).
 *
 * Same snippet discipline as Outlook mail: list returns metadata +
 * snippet only, never a body; the full body of one message is available
 * only through read, extracted as text/plain and hard-capped. Both are
 * read-only and accept only the gmail.readonly scope — the minimum for
 * both operations (the registry maps mail.list_messages and
 * mail.read_message to exactly that scope).
 */
import type { ConnectTool, ToolHandlerDeps, ToolOutput, ValidationOutcome } from './types.js';
import {
  capText,
  googleClient,
  isRecord,
  rejectUnknownKeys,
  str,
  validateGoogleId,
  validateLimit,
  validateSearch,
  type GoogleToolOptions,
} from './google-tools-common.js';

export const GMAIL_READONLY_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const GMAIL_ACCEPTED_SCOPES = [GMAIL_READONLY_SCOPE] as const;

const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';
const MAX_LIST_LIMIT = 25;

// --------------------------------------------------------------------- list

export interface GmailListArgs {
  readonly limit: number;
  readonly search: string | null;
}

const LIST_KEYS = new Set(['limit', 'search']);

export function validateGmailList(raw: Readonly<Record<string, unknown>>): ValidationOutcome<GmailListArgs> {
  const bad = rejectUnknownKeys(raw, LIST_KEYS);
  if (bad) return { ok: false, detail: bad };
  const limit = validateLimit(raw, 'limit', 10, MAX_LIST_LIMIT);
  if (!limit.ok) return limit;
  const search = validateSearch(raw, 'search');
  if (!search.ok) return search;
  return { ok: true, value: { limit: limit.value, search: search.value } };
}

interface GmailSummary {
  readonly id: string;
  readonly subject: string | null;
  readonly from: string | null;
  readonly date: string | null;
  readonly snippet: string | null;
}

function headerValue(payload: unknown, name: string): string | null {
  if (!isRecord(payload) || !Array.isArray(payload.headers)) return null;
  for (const h of payload.headers) {
    if (isRecord(h) && typeof h.name === 'string' && h.name.toLowerCase() === name) {
      return str(h.value);
    }
  }
  return null;
}

export function createGmailListMessagesTool(opts: GoogleToolOptions = {}): ConnectTool<GmailListArgs> {
  return {
    capability: 'mail.list_messages',
    modelName: 'gmail_list_messages',
    provider: 'google',
    risk: 'read',
    acceptedScopes: [...GMAIL_ACCEPTED_SCOPES],
    description:
      'List recent Gmail messages (subject, sender, date, snippet only — never bodies). Optionally filter with a Gmail search query.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT },
        search: { type: 'string', maxLength: 128 },
      },
      additionalProperties: false,
    },
    validate: (raw) => validateGmailList(raw),
    async execute(args: GmailListArgs, deps: ToolHandlerDeps): Promise<ToolOutput> {
      const client = googleClient(deps, opts);
      const listUrl =
        `${GMAIL_BASE}?maxResults=${args.limit}` +
        (args.search ? `&q=${encodeURIComponent(args.search)}` : '');
      const list = await client.getJson(listUrl);
      if (!list.ok) return list;
      const refs = isRecord(list.body) && Array.isArray(list.body.messages) ? list.body.messages : [];
      const summaries: GmailSummary[] = [];
      for (const ref of refs) {
        const id = isRecord(ref) ? str(ref.id) : null;
        if (!id) continue;
        const meta = await client.getJson(
          `${GMAIL_BASE}/${encodeURIComponent(id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
        );
        if (!meta.ok) return meta;
        const body = isRecord(meta.body) ? meta.body : {};
        summaries.push({
          id,
          subject: headerValue(body.payload, 'subject'),
          from: headerValue(body.payload, 'from'),
          date: headerValue(body.payload, 'date'),
          snippet: str(body.snippet),
        });
      }
      return { ok: true, data: { messages: summaries } };
    },
  };
}

// --------------------------------------------------------------------- read

export interface GmailReadArgs {
  readonly messageId: string;
}

const READ_KEYS = new Set(['messageId']);

export function validateGmailRead(raw: Readonly<Record<string, unknown>>): ValidationOutcome<GmailReadArgs> {
  const bad = rejectUnknownKeys(raw, READ_KEYS);
  if (bad) return { ok: false, detail: bad };
  const id = validateGoogleId(raw, 'messageId');
  if (!id.ok) return id;
  return { ok: true, value: { messageId: id.value } };
}

function decodeBase64Url(data: string): string {
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

/** First text/plain part in the MIME tree (the message body discipline). */
function findPlainText(part: unknown): string | null {
  if (!isRecord(part)) return null;
  const body = isRecord(part.body) ? part.body : null;
  if (part.mimeType === 'text/plain' && body && typeof body.data === 'string') {
    return decodeBase64Url(body.data);
  }
  if (Array.isArray(part.parts)) {
    for (const child of part.parts) {
      const found = findPlainText(child);
      if (found !== null) return found;
    }
  }
  return null;
}

export function createGmailReadMessageTool(opts: GoogleToolOptions = {}): ConnectTool<GmailReadArgs> {
  return {
    capability: 'mail.read_message',
    modelName: 'gmail_read_message',
    provider: 'google',
    risk: 'read',
    acceptedScopes: [...GMAIL_ACCEPTED_SCOPES],
    description:
      'Read one Gmail message body as plain text (hard-capped). Use gmail_list_messages first to find the message id.',
    parameters: {
      type: 'object',
      properties: { messageId: { type: 'string', maxLength: 256 } },
      required: ['messageId'],
      additionalProperties: false,
    },
    validate: (raw) => validateGmailRead(raw),
    async execute(args: GmailReadArgs, deps: ToolHandlerDeps): Promise<ToolOutput> {
      const client = googleClient(deps, opts);
      const res = await client.getJson(`${GMAIL_BASE}/${encodeURIComponent(args.messageId)}?format=full`);
      if (!res.ok) return res;
      const body = isRecord(res.body) ? res.body : {};
      const plain = findPlainText(body.payload) ?? str(body.snippet) ?? '';
      const capped = capText(plain);
      return {
        ok: true,
        data: {
          id: args.messageId,
          subject: headerValue(body.payload, 'subject'),
          from: headerValue(body.payload, 'from'),
          date: headerValue(body.payload, 'date'),
          bodyText: capped.text,
          truncated: capped.truncated,
        },
      };
    },
  };
}

export function createGmailTools(opts: GoogleToolOptions = {}): ConnectTool[] {
  return [createGmailListMessagesTool(opts), createGmailReadMessageTool(opts)] as ConnectTool[];
}
