/**
 * Google Drive reads (roadmap order #9; registry wave 4).
 *
 * List accepts the metadata-read scope set (the registry maps
 * files.list to drive.metadata.readonly; a broader Drive grant also
 * lists). Read accepts drive.readonly only: the metadata scope cannot
 * download content and drive.file covers only app-created files, so
 * neither is admitted here — least privilege stated in the tool shape,
 * not just in consent. Read returns text for text-like files and for
 * Google-native documents via export; binary content is refused, never
 * streamed into the conversation.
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

export const DRIVE_METADATA_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.metadata.readonly';
export const DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const DRIVE_LIST_ACCEPTED_SCOPES = [
  DRIVE_METADATA_READONLY_SCOPE,
  DRIVE_READONLY_SCOPE,
  DRIVE_FILE_SCOPE,
] as const;
export const DRIVE_READ_ACCEPTED_SCOPES = [DRIVE_READONLY_SCOPE] as const;

const DRIVE_BASE = 'https://www.googleapis.com/drive/v3/files';
const MAX_LIST_LIMIT = 25;
const GOOGLE_APPS_PREFIX = 'application/vnd.google-apps.';

// --------------------------------------------------------------------- list

export interface DriveListArgs {
  readonly limit: number;
  readonly search: string | null;
}

const LIST_KEYS = new Set(['limit', 'search']);

export function validateDriveList(raw: Readonly<Record<string, unknown>>): ValidationOutcome<DriveListArgs> {
  const bad = rejectUnknownKeys(raw, LIST_KEYS);
  if (bad) return { ok: false, detail: bad };
  const limit = validateLimit(raw, 'limit', 10, MAX_LIST_LIMIT);
  if (!limit.ok) return limit;
  const search = validateSearch(raw, 'search');
  if (!search.ok) return search;
  return { ok: true, value: { limit: limit.value, search: search.value } };
}

export function createDriveListFilesTool(opts: GoogleToolOptions = {}): ConnectTool<DriveListArgs> {
  return {
    capability: 'files.list',
    modelName: 'google_drive_list_files',
    provider: 'google',
    risk: 'read',
    acceptedScopes: [...DRIVE_LIST_ACCEPTED_SCOPES],
    description:
      'List files in Google Drive (name, type, modified time — metadata only, never content), most recently modified first. Optionally filter by name.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT },
        search: { type: 'string', maxLength: 128 },
      },
      additionalProperties: false,
    },
    validate: (raw) => validateDriveList(raw),
    async execute(args: DriveListArgs, deps: ToolHandlerDeps): Promise<ToolOutput> {
      const client = googleClient(deps, opts);
      const query = args.search ? `&q=${encodeURIComponent(`name contains '${args.search}'`)}` : '';
      const url =
        `${DRIVE_BASE}?pageSize=${args.limit}&orderBy=modifiedTime%20desc` +
        `&fields=${encodeURIComponent('files(id,name,mimeType,modifiedTime,size)')}${query}`;
      const res = await client.getJson(url);
      if (!res.ok) return res;
      const files = isRecord(res.body) && Array.isArray(res.body.files) ? res.body.files : [];
      return {
        ok: true,
        data: {
          files: files.filter(isRecord).map((f) => ({
            id: str(f.id),
            name: str(f.name),
            mimeType: str(f.mimeType),
            modifiedTime: str(f.modifiedTime),
            size: typeof f.size === 'string' ? f.size : null,
          })),
        },
      };
    },
  };
}

// --------------------------------------------------------------------- read

export interface DriveReadArgs {
  readonly fileId: string;
}

const READ_KEYS = new Set(['fileId']);

export function validateDriveRead(raw: Readonly<Record<string, unknown>>): ValidationOutcome<DriveReadArgs> {
  const bad = rejectUnknownKeys(raw, READ_KEYS);
  if (bad) return { ok: false, detail: bad };
  const id = validateGoogleId(raw, 'fileId');
  if (!id.ok) return id;
  return { ok: true, value: { fileId: id.value } };
}

function isTextLike(mimeType: string): boolean {
  return (
    mimeType.startsWith('text/') ||
    mimeType === 'application/json' ||
    mimeType === 'application/xml' ||
    mimeType === 'application/csv'
  );
}

export function createDriveReadFileTool(opts: GoogleToolOptions = {}): ConnectTool<DriveReadArgs> {
  return {
    capability: 'files.read',
    modelName: 'google_drive_read_file',
    provider: 'google',
    risk: 'read',
    acceptedScopes: [...DRIVE_READ_ACCEPTED_SCOPES],
    description:
      'Read one Google Drive file as text (hard-capped). Text files download directly; Google Docs/Sheets/Slides export as plain text. Binary files are refused.',
    parameters: {
      type: 'object',
      properties: { fileId: { type: 'string', maxLength: 256 } },
      required: ['fileId'],
      additionalProperties: false,
    },
    validate: (raw) => validateDriveRead(raw),
    async execute(args: DriveReadArgs, deps: ToolHandlerDeps): Promise<ToolOutput> {
      const client = googleClient(deps, opts);
      const meta = await client.getJson(
        `${DRIVE_BASE}/${encodeURIComponent(args.fileId)}?fields=${encodeURIComponent('id,name,mimeType,size')}`,
      );
      if (!meta.ok) return meta;
      const info = isRecord(meta.body) ? meta.body : {};
      const mimeType = str(info.mimeType) ?? '';
      let url: string;
      if (mimeType.startsWith(GOOGLE_APPS_PREFIX)) {
        url = `${DRIVE_BASE}/${encodeURIComponent(args.fileId)}/export?mimeType=${encodeURIComponent('text/plain')}`;
      } else if (isTextLike(mimeType)) {
        url = `${DRIVE_BASE}/${encodeURIComponent(args.fileId)}?alt=media`;
      } else {
        return { ok: false, code: 'INVALID_ARGUMENTS' };
      }
      const res = await client.getText(url);
      if (!res.ok) return res;
      const capped = capText(res.text);
      return {
        ok: true,
        data: {
          id: args.fileId,
          name: str(info.name),
          mimeType,
          text: capped.text,
          truncated: capped.truncated,
        },
      };
    },
  };
}

export function createDriveTools(opts: GoogleToolOptions = {}): ConnectTool[] {
  return [createDriveListFilesTool(opts), createDriveReadFileTool(opts)] as ConnectTool[];
}
