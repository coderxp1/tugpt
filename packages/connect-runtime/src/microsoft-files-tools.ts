/**
 * OneDrive + SharePoint file reads — Microsoft 365 (M365-MILESTONE-PREP
 * §5.1 tools 4–5).
 *
 * files.list returns metadata only. files.read returns metadata always and
 * content only on explicit request, only for text-like MIME types, and
 * size-capped — base64 is never returned to the model.
 *
 * D-M2 (paul, decided 2026-12-15; registry separation in migration
 * 20261129000039): OneDrive and SharePoint are separate capability keys,
 * and the tools are surface-pinned to match. The factories take a
 * `surface` option:
 *   - 'personal' (capabilities files.list / files.read): personal drive
 *     only, acceptedScopes ['Files.Read'] — a connection that granted
 *     only OneDrive scopes can serve these, and a site-drive request is
 *     refused at validation, before any Graph call.
 *   - 'site' (capabilities sharepoint.list / sharepoint.read): site
 *     drives only, acceptedScopes ['Sites.Read.All'] — SharePoint access
 *     is unlocked only by the SharePoint scope, never as a side effect
 *     of a OneDrive grant.
 *   - no surface: the historical combined behaviour (either selector,
 *     ANY-of both scopes), kept for direct factory consumers; the
 *     registered built-in set (builtin-tools.ts) always pins a surface.
 * acceptedScopes is ANY-of at runtime, so the pinned sets are what make
 * the separation real at execution time, not only at connect time: the
 * OneDrive set and the SharePoint set share no scope.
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
/** D-M2 surface-pinned scope sets: disjoint by construction. */
export const ONEDRIVE_ACCEPTED_SCOPES = ['Files.Read'] as const;
export const SHAREPOINT_LIST = 'sharepoint.list';
export const SHAREPOINT_READ = 'sharepoint.read';
export const SHAREPOINT_ACCEPTED_SCOPES = ['Sites.Read.All'] as const;

/** Which drive surface a files tool instance serves (D-M2). */
export type FilesToolSurface = 'personal' | 'site';

export interface FilesToolOptions extends MicrosoftToolOptions {
  readonly surface?: FilesToolSurface;
}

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

/**
 * Surface pinning (D-M2): wrap a base validator so a pinned tool refuses
 * the other surface's selector at validation time — before any token is
 * spent or Graph is called. The site surface defaults an omitted `drive`
 * to 'site' (the tool exists only for site drives); the personal surface
 * has no defaulting to do because the base validator already defaults an
 * omitted `drive` to 'personal'.
 */
function pinListSurface(
  surface: FilesToolSurface | undefined,
  raw: Readonly<Record<string, unknown>>,
): ValidationOutcome<FilesListArgs> {
  if (surface === 'site') {
    if (raw.drive === 'personal') {
      return { ok: false, detail: "drive='personal' is served by the OneDrive tools (files_list), not the SharePoint tools" };
    }
    return validateFilesList(raw.drive === undefined ? { ...raw, drive: 'site' } : raw);
  }
  const v = validateFilesList(raw);
  if (surface === 'personal' && v.ok && v.value.selector.drive !== 'personal') {
    return { ok: false, detail: "drive='site' is served by the SharePoint tools (sharepoint_list), not the OneDrive tools" };
  }
  return v;
}

function pinReadSurface(
  surface: FilesToolSurface | undefined,
  raw: Readonly<Record<string, unknown>>,
): ValidationOutcome<FilesReadArgs> {
  if (surface === 'site') {
    if (raw.drive === 'personal') {
      return { ok: false, detail: "drive='personal' is served by the OneDrive tools (files_read), not the SharePoint tools" };
    }
    return validateFilesRead(raw.drive === undefined ? { ...raw, drive: 'site' } : raw);
  }
  const v = validateFilesRead(raw);
  if (surface === 'personal' && v.ok && v.value.selector.drive !== 'personal') {
    return { ok: false, detail: "drive='site' is served by the SharePoint tools (sharepoint_read), not the OneDrive tools" };
  }
  return v;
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

export function createFilesListTool(opts: FilesToolOptions = {}): ConnectTool<FilesListArgs> {
  const surface = opts.surface;
  return {
    capability: surface === 'site' ? SHAREPOINT_LIST : FILES_LIST,
    modelName: surface === 'site' ? 'sharepoint_list' : 'files_list',
    provider: 'microsoft',
    risk: 'read',
    acceptedScopes:
      surface === 'site'
        ? SHAREPOINT_ACCEPTED_SCOPES
        : surface === 'personal'
          ? ONEDRIVE_ACCEPTED_SCOPES
          : FILES_ACCEPTED_SCOPES,
    description:
      surface === 'site'
        ? "List files and folders (metadata only) in a SharePoint site's drive. Read-only."
        : surface === 'personal'
          ? 'List files and folders (metadata only) in the connected OneDrive. Read-only.'
          : "List files and folders (metadata only) in the connected OneDrive, or in a SharePoint site's drive with drive='site'. Read-only.",
    parameters: {
      type: 'object',
      properties: {
        ...(surface === undefined
          ? {
              drive: { type: 'string', enum: ['personal', 'site'], description: "Which drive: the user's OneDrive (default) or a SharePoint site drive" },
              siteId: { type: 'string', description: "SharePoint site id; required when drive='site'" },
            }
          : surface === 'site'
            ? {
                siteId: { type: 'string', description: 'SharePoint site id' },
              }
            : {}),
        folderId: { type: 'string', description: 'Folder id from a previous files_list result; omit for the drive root' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT },
      },
      ...(surface === 'site' ? { required: ['siteId'] } : {}),
      additionalProperties: false,
    },
    validate: (raw) => pinListSurface(surface, raw),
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

export function createFilesReadTool(opts: FilesToolOptions = {}): ConnectTool<FilesReadArgs> {
  const surface = opts.surface;
  return {
    capability: surface === 'site' ? SHAREPOINT_READ : FILES_READ,
    modelName: surface === 'site' ? 'sharepoint_read' : 'files_read',
    provider: 'microsoft',
    risk: 'read',
    acceptedScopes:
      surface === 'site'
        ? SHAREPOINT_ACCEPTED_SCOPES
        : surface === 'personal'
          ? ONEDRIVE_ACCEPTED_SCOPES
          : FILES_ACCEPTED_SCOPES,
    description:
      surface === 'site'
        ? 'Read metadata for one file in a SharePoint site drive. With includeContent=true, also returns the content of text-like files (never binary, never base64). Read-only.'
        : surface === 'personal'
          ? 'Read metadata for one file in the connected OneDrive. With includeContent=true, also returns the content of text-like files (never binary, never base64). Read-only.'
          : 'Read metadata for one file in the connected OneDrive or a SharePoint site drive. With includeContent=true, also returns the content of text-like files (never binary, never base64). Read-only.',
    parameters: {
      type: 'object',
      properties: {
        ...(surface === undefined
          ? {
              drive: { type: 'string', enum: ['personal', 'site'], description: "Which drive: the user's OneDrive (default) or a SharePoint site drive" },
              siteId: { type: 'string', description: "SharePoint site id; required when drive='site'" },
            }
          : surface === 'site'
            ? {
                siteId: { type: 'string', description: 'SharePoint site id' },
              }
            : {}),
        itemId: { type: 'string', description: 'File id from files_list' },
        includeContent: { type: 'boolean', description: 'Also fetch text content for text-like files (default false)' },
      },
      required: surface === 'site' ? ['itemId', 'siteId'] : ['itemId'],
      additionalProperties: false,
    },
    validate: (raw) => pinReadSurface(surface, raw),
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
