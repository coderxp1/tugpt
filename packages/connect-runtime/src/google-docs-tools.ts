/**
 * Google Docs read (roadmap order #10; registry wave 4).
 *
 * Extracts the document's text from the Docs API structural elements
 * (paragraph text runs, in order) and hard-caps it. Read-only; accepts
 * documents.readonly (the registry mapping for document.read) or
 * drive.readonly, both of which authorize Docs reads in Google's model.
 */
import type { ConnectTool, ToolHandlerDeps, ToolOutput, ValidationOutcome } from './types.js';
import {
  capText,
  googleClient,
  isRecord,
  rejectUnknownKeys,
  str,
  validateGoogleId,
  type GoogleToolOptions,
} from './google-tools-common.js';

export const DOCS_READONLY_SCOPE = 'https://www.googleapis.com/auth/documents.readonly';
export const DOCS_READ_ACCEPTED_SCOPES = [
  DOCS_READONLY_SCOPE,
  'https://www.googleapis.com/auth/drive.readonly',
] as const;

const DOCS_BASE = 'https://docs.googleapis.com/v1/documents';

export interface DocsReadArgs {
  readonly documentId: string;
}

const READ_KEYS = new Set(['documentId']);

export function validateDocsRead(raw: Readonly<Record<string, unknown>>): ValidationOutcome<DocsReadArgs> {
  const bad = rejectUnknownKeys(raw, READ_KEYS);
  if (bad) return { ok: false, detail: bad };
  const id = validateGoogleId(raw, 'documentId');
  if (!id.ok) return id;
  return { ok: true, value: { documentId: id.value } };
}

/** Concatenate paragraph text runs from the document body, in order. */
function extractText(body: unknown): string {
  if (!isRecord(body) || !Array.isArray(body.content)) return '';
  const chunks: string[] = [];
  for (const element of body.content) {
    if (!isRecord(element) || !isRecord(element.paragraph) || !Array.isArray(element.paragraph.elements)) {
      continue;
    }
    for (const el of element.paragraph.elements) {
      if (isRecord(el) && isRecord(el.textRun) && typeof el.textRun.content === 'string') {
        chunks.push(el.textRun.content);
      }
    }
  }
  return chunks.join('');
}

export function createDocsReadDocumentTool(opts: GoogleToolOptions = {}): ConnectTool<DocsReadArgs> {
  return {
    capability: 'document.read',
    modelName: 'google_docs_read_document',
    provider: 'google',
    risk: 'read',
    acceptedScopes: [...DOCS_READ_ACCEPTED_SCOPES],
    description:
      'Read a Google Doc as plain text (paragraphs in order, hard-capped). Find the document id with google_drive_list_files.',
    parameters: {
      type: 'object',
      properties: { documentId: { type: 'string', maxLength: 256 } },
      required: ['documentId'],
      additionalProperties: false,
    },
    validate: (raw) => validateDocsRead(raw),
    async execute(args: DocsReadArgs, deps: ToolHandlerDeps): Promise<ToolOutput> {
      const client = googleClient(deps, opts);
      const res = await client.getJson(`${DOCS_BASE}/${encodeURIComponent(args.documentId)}`);
      if (!res.ok) return res;
      const doc = isRecord(res.body) ? res.body : {};
      const capped = capText(extractText(doc.body));
      return {
        ok: true,
        data: {
          documentId: args.documentId,
          title: str(doc.title),
          text: capped.text,
          truncated: capped.truncated,
        },
      };
    },
  };
}

export function createDocsTools(opts: GoogleToolOptions = {}): ConnectTool[] {
  return [createDocsReadDocumentTool(opts)] as ConnectTool[];
}
