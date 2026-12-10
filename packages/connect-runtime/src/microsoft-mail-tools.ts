/**
 * Outlook mail reads — Microsoft 365 (M365-MILESTONE-PREP §5.1 tools 2–3).
 *
 * mail.list_messages returns SNIPPETS ONLY (Graph bodyPreview) — never a
 * body. The full body of one message is available only through
 * mail.read_message, which strips HTML to text and hard-caps the size.
 * Both are read-only, addressed to the connected mailbox via deps
 * (external_account_id UPN, or /me), and accept only the Mail.Read scope —
 * the minimum delegated permission for both operations.
 */
import type { ConnectTool, ValidationOutcome } from './types.js';
import {
  graphClient,
  graphFailure,
  isRecord,
  optBool,
  rejectUnknownKeys,
  sized,
  str,
  stripHtml,
  userBase,
  validateLimit,
  validateOpaqueId,
  valueArray,
  type MicrosoftToolOptions,
} from './microsoft-tools-common.js';

export const MAIL_LIST_MESSAGES = 'mail.list_messages';
export const MAIL_READ_MESSAGE = 'mail.read_message';
export const MAIL_ACCEPTED_SCOPES = ['Mail.Read'] as const;

const MAX_LIST_LIMIT = 25;
const MAX_BODY_CHARS = 32_768;
const LIST_SELECT = 'id,subject,from,receivedDateTime,isRead,hasAttachments,bodyPreview';

// ---------------------------------------------------------------- list

export interface MailListArgs {
  readonly limit: number;
  readonly search: string | null;
}

const LIST_KEYS = new Set(['limit', 'search']);

export function validateMailList(raw: Readonly<Record<string, unknown>>): ValidationOutcome<MailListArgs> {
  const bad = rejectUnknownKeys(raw, LIST_KEYS);
  if (bad) return { ok: false, detail: bad };
  const limit = validateLimit(raw, 'limit', 10, MAX_LIST_LIMIT);
  if (!limit.ok) return limit;
  let search: string | null = null;
  if (raw.search !== undefined) {
    if (typeof raw.search !== 'string' || raw.search.trim().length === 0 || raw.search.length > 128 || /["\r\n]/.test(raw.search)) {
      return { ok: false, detail: 'search must be 1..128 characters without quotes or line breaks' };
    }
    search = raw.search.trim();
  }
  return { ok: true, value: { limit: limit.value, search } };
}

interface MailSummary {
  readonly id: string;
  readonly subject: string | null;
  readonly from: string | null;
  readonly receivedDateTime: string | null;
  readonly isRead: boolean | null;
  readonly hasAttachments: boolean | null;
  readonly bodyPreview: string | null;
}

function toSummary(m: Record<string, unknown>): MailSummary | null {
  const id = str(m.id);
  if (!id) return null;
  const from = isRecord(m.from) && isRecord(m.from.emailAddress) ? str(m.from.emailAddress.address) : null;
  return {
    id,
    subject: str(m.subject),
    from,
    receivedDateTime: str(m.receivedDateTime),
    isRead: optBool(m.isRead),
    hasAttachments: optBool(m.hasAttachments),
    bodyPreview: str(m.bodyPreview),
  };
}

export function createMailListMessagesTool(opts: MicrosoftToolOptions = {}): ConnectTool<MailListArgs> {
  return {
    capability: MAIL_LIST_MESSAGES,
    modelName: 'mail_list_messages',
    provider: 'microsoft',
    risk: 'read',
    acceptedScopes: MAIL_ACCEPTED_SCOPES,
    description:
      "List recent messages in the connected Microsoft 365 mailbox (subject, sender, snippet only — never message bodies). Read-only. Use mail_read_message for one message's full text.",
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT, description: 'How many messages, newest first (default 10)' },
        search: { type: 'string', description: 'Optional full-text search over the mailbox' },
      },
      additionalProperties: false,
    },
    validate: (raw) => validateMailList(raw),
    async execute(args, deps) {
      const client = graphClient(deps, opts);
      const q = new URLSearchParams({
        $select: LIST_SELECT,
        $top: String(args.limit),
        $orderby: 'receivedDateTime desc',
      });
      if (args.search) q.set('$search', `"${args.search}"`);
      try {
        const json = await client.getJson(`${userBase(deps)}/messages?${q.toString()}`);
        const messages = valueArray(json).map(toSummary).filter((m) => m !== null);
        return sized({ messages });
      } catch (err) {
        return graphFailure(err);
      }
    },
  };
}

// ---------------------------------------------------------------- read

export interface MailReadArgs {
  readonly messageId: string;
}

const READ_KEYS = new Set(['messageId']);
const READ_SELECT = 'id,subject,from,toRecipients,receivedDateTime,body';

function recipientAddresses(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const r of v) {
    if (isRecord(r) && isRecord(r.emailAddress)) {
      const addr = str(r.emailAddress.address);
      if (addr) out.push(addr);
    }
  }
  return out;
}

export function createMailReadMessageTool(opts: MicrosoftToolOptions = {}): ConnectTool<MailReadArgs> {
  return {
    capability: MAIL_READ_MESSAGE,
    modelName: 'mail_read_message',
    provider: 'microsoft',
    risk: 'read',
    acceptedScopes: MAIL_ACCEPTED_SCOPES,
    description:
      "Read the full text of one message in the connected Microsoft 365 mailbox, by the id from mail_list_messages. Read-only; HTML is stripped to plain text.",
    parameters: {
      type: 'object',
      properties: {
        messageId: { type: 'string', description: 'Message id from mail_list_messages' },
      },
      required: ['messageId'],
      additionalProperties: false,
    },
    validate: (raw) => {
      const bad = rejectUnknownKeys(raw, READ_KEYS);
      if (bad) return { ok: false, detail: bad };
      const id = validateOpaqueId(raw, 'messageId');
      return id.ok ? { ok: true, value: { messageId: id.value } } : id;
    },
    async execute(args, deps) {
      const client = graphClient(deps, opts);
      const q = new URLSearchParams({ $select: READ_SELECT });
      try {
        const json = await client.getJson(
          `${userBase(deps)}/messages/${encodeURIComponent(args.messageId)}?${q.toString()}`,
        );
        if (!isRecord(json)) return { ok: false, code: 'PROVIDER_UNAVAILABLE' as const };
        const body = isRecord(json.body) ? json.body : {};
        const content = str(body.content) ?? '';
        const bodyText = body.contentType === 'html' ? stripHtml(content) : content.trim();
        if (bodyText.length > MAX_BODY_CHARS) return { ok: false, code: 'OUTPUT_TOO_LARGE' as const };
        const from = isRecord(json.from) && isRecord(json.from.emailAddress) ? str(json.from.emailAddress.address) : null;
        return sized({
          id: str(json.id) ?? args.messageId,
          subject: str(json.subject),
          from,
          to: recipientAddresses(json.toRecipients),
          receivedDateTime: str(json.receivedDateTime),
          bodyText,
        });
      } catch (err) {
        return graphFailure(err);
      }
    },
  };
}
