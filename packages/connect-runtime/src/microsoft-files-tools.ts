/**
 * OneDrive + SharePoint file reads — Microsoft 365 (M365-MILESTONE-PREP
 * §5.1 tools 4–5).
 *
 * files.list returns metadata only. files.read returns metadata always and
 * content only on explicit request, only for text-like MIME types, and
 * size-capped — base64 is never returned to the model.
 *
 * Scope note (audit, M365 round 3): acceptedScopes is ANY-of at runtime —
 * Files.Read alone serves the personal drive; Sites.Read.All is what Graph
 * requires for site drives (there is no narrower delegated scope for
 * SharePoint reads; see the least-privilege audit in the follow-up
 * migration 20261129000011 and the D-M2 decision note).
 */
import type { ConnectTool, ValidationOutcome } from './types.js';
import {
  driveBase,
  graphClient,
  graphFailure,
  isRecord,
  rejectUnknownKeys,
  sized,
  str,
  validateDriveSelector,
  validateLimit,
  validateOpaqueId,
  valueArray,
  type DriveSelector,
  type MicrosoftToolOptions,
} from './microsoft-tools-common.js';

export const FILES_LIST = 'files.list';
export const FILES_READ = 'files.read';
export const FILES_ACCEPTED_SCOPES = ['Files.Read', 'Sites.Read.All'] as const;

const MAX_LIST_LIMIT = 100;
const MAX_CONTENT_CHARS = 262_144;

const TEXTUAL_MIME = /^(text\/|application\/(json|xml|x-yaml|yaml|javascript|typescript)|image\/svg\+xml)/i;

export function isTextualMime(mime: string | null): boolean {
  return mime !== null && TEXTUAL_MIME.test(mime);
}

// ---------------------------------------------------------------- list

export interface FilesListArgs {
  readonly selector: DriveSelector;
  readonly folderId: string | null;
  readonly limit: number;
}

const LIST_KEYS = new Set(['drive', 'siteId', 'folderId', 'limit']);

export function validateFilesList(raw: Readonly<Record<string, unknown>>): ValidationOutcome<FilesListArgs> {
  const bad = rejectUnknownKeys(raw, LIST_KEYS);
  if (bad) return { ok: false, detail: bad };
  const selector = validateDriveSelector(raw);
  if (!selector.ok) return selector;
  const limit = validateLimit(raw, 'limit', 50, MAX_LIST_LIMIT);
  if (!limit.ok) return limit;
  let folderId: string | null = null;
  if (raw.folderId !== undefined) {
    const f = validateOpaqueId(raw, 'folderId');
    if (!f.ok) return f;
    folderId = f.value;
  }
  return { ok: true, value: { selector: selector.value, folderId, limit: limit.value } };
}

interface FileItem {
  readonly id: string;
  readonly name: string | null;
  readonly kind: 'file' | 'folder';
  readonly size: number | null;
  readonly lastModifiedDateTime: string | null;
  readonly mimeType: string | null;
}

function toItem(m: Record<string, unknown>): FileItem | null {
  const id = str(m.id);
  if (!id) return null;
  const isFolder = isRecord(m.folder);
  const file = isRecord(m.file) ? m.file : {};
  return {
    id,
    name: str(m.name),
    kind: isFolder ? 'folder' : 'file',
    size: typeof m.size === 'number' ? m.size : null,
    lastModifiedDateTime: str(m.lastModifiedDateTime),
    mimeType: isFolder ? null : str(file.mimeType),
  };
}

export function createFilesListTool(opts: MicrosoftToolOptions = {}): ConnectTool<FilesListArgs> {
  return {
    capability: FILES_LIST,
    modelName: 'files_list',
    provider: 'microsoft',
    risk: 'read',
    acceptedScopes: FILES_ACCEPTED_SCOPES,
    description:
      "List files and folders (metadata only) in the connected OneDrive, or in a SharePoint site's drive with drive='site'. Read-only.",
    parameters: {
      type: 'object',
      properties: {
        drive: { type: 'string', enum: ['personal', 'site'], description: "Which drive: the user's OneDrive (default) or a SharePoint site drive" },
        siteId: { type: 'string', description: "SharePoint site id; required when drive='site'" },
        folderId: { type: 'string', description: 'Folder id from a previous files_list result; omit for the drive root' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT },
      },
      additionalProperties: false,
    },
    validate: (raw) => validateFilesList(raw),
    async execute(args, deps) {
      const client = graphClient(deps, opts);
      const base = driveBase(deps, args.selector);
      const path = args.folderId
        ? `${base}/items/${encodeURIComponent(args.folderId)}/children`
        : `${base}/root/children`;
      const q = new URLSearchParams({
        $select: 'id,name,size,lastModifiedDateTime,folder,file',
        $top: String(args.limit),
      });
      try {
        const json = await client.getJson(`${path}?${q.toString()}`);
        const items = valueArray(json).map(toItem).filter((i) => i !== null);
        return sized({ items });
      } catch (err) {
        return graphFailure(err);
      }
    },
  };
}

// ---------------------------------------------------------------- read

export interface FilesReadArgs {
  readonly selector: DriveSelector;
  readonly itemId: string;
  readonly includeContent: boolean;
}

const READ_KEYS = new Set(['drive', 'siteId', 'itemId', 'includeContent']);

export function validateFilesRead(raw: Readonly<Record<string, unknown>>): ValidationOutcome<FilesReadArgs> {
  const bad = rejectUnknownKeys(raw, READ_KEYS);
  if (bad) return { ok: false, detail: bad };
  const selector = validateDriveSelector(raw);
  if (!selector.ok) return selector;
  const item = validateOpaqueId(raw, 'itemId');
  if (!item.ok) return item;
  if (raw.includeContent !== undefined && typeof raw.includeContent !== 'boolean') {
    return { ok: false, detail: 'includeContent must be a boolean' };
  }
  return {
    ok: true,
    value: { selector: selector.value, itemId: item.value, includeContent: raw.includeContent === true },
  };
}

export function createFilesReadTool(opts: MicrosoftToolOptions = {}): ConnectTool<FilesReadArgs> {
  return {
    capability: FILES_READ,
    modelName: 'files_read',
    provider: 'microsoft',
    risk: 'read',
    acceptedScopes: FILES_ACCEPTED_SCOPES,
    description:
      'Read metadata for one file in the connected OneDrive or a SharePoint site drive. With includeContent=true, also returns the content of text-like files (never binary, never base64). Read-only.',
    parameters: {
      type: 'object',
      properties: {
        drive: { type: 'string', enum: ['personal', 'site'], description: "Which drive: the user's OneDrive (default) or a SharePoint site drive" },
        siteId: { type: 'string', description: "SharePoint site id; required when drive='site'" },
        itemId: { type: 'string', description: 'File id from files_list' },
        includeContent: { type: 'boolean', description: 'Also fetch text content for text-like files (default false)' },
      },
      required: ['itemId'],
      additionalProperties: false,
    },
    validate: (raw) => validateFilesRead(raw),
    async execute(args, deps) {
      const client = graphClient(deps, opts);
      const base = driveBase(deps, args.selector);
      const q = new URLSearchParams({ $select: 'id,name,size,lastModifiedDateTime,file,webUrl' });
      try {
        const json = await client.getJson(`${base}/items/${encodeURIComponent(args.itemId)}?${q.toString()}`);
        if (!isRecord(json)) return { ok: false, code: 'PROVIDER_UNAVAILABLE' as const };
        const file = isRecord(json.file) ? json.file : {};
        const mimeType = str(file.mimeType);
        const size = typeof json.size === 'number' ? json.size : null;
        const meta = {
          id: str(json.id) ?? args.itemId,
          name: str(json.name),
          size,
          lastModifiedDateTime: str(json.lastModifiedDateTime),
          mimeType,
          webUrl: str(json.webUrl),
        };
        if (!args.includeContent) return sized(meta);
        if (!isTextualMime(mimeType)) {
          return sized({ ...meta, content: null, contentNote: 'Content is only returned for text-like files.' });
        }
        if (size !== null && size > MAX_CONTENT_CHARS) return { ok: false, code: 'OUTPUT_TOO_LARGE' as const };
        const content = await client.getText(`${base}/items/${encodeURIComponent(args.itemId)}/content`);
        if (content.length > MAX_CONTENT_CHARS) return { ok: false, code: 'OUTPUT_TOO_LARGE' as const };
        return sized({ ...meta, content });
      } catch (err) {
        return graphFailure(err);
      }
    },
  };
}
