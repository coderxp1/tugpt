/**
 * Google Sheets reads (roadmap order #11; registry wave 4).
 *
 * list_sheets returns the workbook's sheet titles; read_range returns a
 * bounded A1 range (rows and cells capped, truncation reported — never
 * a silent partial read). Both are read-only and accept the readonly
 * scope (the registry mapping) or the full spreadsheets scope, which
 * also authorizes reads.
 */
import type { ConnectTool, ToolHandlerDeps, ToolOutput, ValidationOutcome } from './types.js';
import {
  googleClient,
  isRecord,
  rejectUnknownKeys,
  str,
  validateGoogleId,
  type GoogleToolOptions,
} from './google-tools-common.js';

export const SHEETS_READONLY_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';
export const SHEETS_FULL_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
export const SHEETS_READ_ACCEPTED_SCOPES = [SHEETS_READONLY_SCOPE, SHEETS_FULL_SCOPE] as const;

const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const MAX_ROWS = 200;
const MAX_CELLS = 5_000;

// ---------------------------------------------------------------- list sheets

export interface SheetsListArgs {
  readonly spreadsheetId: string;
}

const LIST_KEYS = new Set(['spreadsheetId']);

export function validateSheetsList(raw: Readonly<Record<string, unknown>>): ValidationOutcome<SheetsListArgs> {
  const bad = rejectUnknownKeys(raw, LIST_KEYS);
  if (bad) return { ok: false, detail: bad };
  const id = validateGoogleId(raw, 'spreadsheetId');
  if (!id.ok) return id;
  return { ok: true, value: { spreadsheetId: id.value } };
}

export function createSheetsListSheetsTool(opts: GoogleToolOptions = {}): ConnectTool<SheetsListArgs> {
  return {
    capability: 'spreadsheet.list_sheets',
    modelName: 'google_sheets_list_sheets',
    provider: 'google',
    risk: 'read',
    acceptedScopes: [...SHEETS_READ_ACCEPTED_SCOPES],
    description: 'List the sheets (tabs) in a Google Sheets workbook by title.',
    parameters: {
      type: 'object',
      properties: { spreadsheetId: { type: 'string', maxLength: 256 } },
      required: ['spreadsheetId'],
      additionalProperties: false,
    },
    validate: (raw) => validateSheetsList(raw),
    async execute(args: SheetsListArgs, deps: ToolHandlerDeps): Promise<ToolOutput> {
      const client = googleClient(deps, opts);
      const res = await client.getJson(
        `${SHEETS_BASE}/${encodeURIComponent(args.spreadsheetId)}?fields=${encodeURIComponent('sheets.properties')}`,
      );
      if (!res.ok) return res;
      const sheets = isRecord(res.body) && Array.isArray(res.body.sheets) ? res.body.sheets : [];
      const titles: string[] = [];
      for (const s of sheets) {
        if (isRecord(s) && isRecord(s.properties)) {
          const title = str(s.properties.title);
          if (title) titles.push(title);
        }
      }
      return { ok: true, data: { sheets: titles } };
    },
  };
}

// ----------------------------------------------------------------- read range

export interface SheetsReadRangeArgs {
  readonly spreadsheetId: string;
  readonly range: string;
}

const RANGE_KEYS = new Set(['spreadsheetId', 'range']);
// A1 notation: optional sheet prefix (quoted or bare, then "!"), then a
// cell range or a bare sheet name. Bounded charset — anything else
// (URL separators, stray quotes) is refused before encoding.
const RANGE_RE = /^((('[^']{1,64}')|([A-Za-z0-9_ .]{1,64}))!)?[A-Za-z$0-9:]{1,32}$/;

export function validateSheetsReadRange(
  raw: Readonly<Record<string, unknown>>,
): ValidationOutcome<SheetsReadRangeArgs> {
  const bad = rejectUnknownKeys(raw, RANGE_KEYS);
  if (bad) return { ok: false, detail: bad };
  const id = validateGoogleId(raw, 'spreadsheetId');
  if (!id.ok) return id;
  const range = raw.range;
  if (typeof range !== 'string' || range.length === 0 || range.length > 100 || !RANGE_RE.test(range)) {
    return { ok: false, detail: 'range must be A1 notation (e.g. Sheet1!A1:D20), at most 100 characters' };
  }
  return { ok: true, value: { spreadsheetId: id.value, range } };
}

export function createSheetsReadRangeTool(opts: GoogleToolOptions = {}): ConnectTool<SheetsReadRangeArgs> {
  return {
    capability: 'spreadsheet.read_range',
    modelName: 'google_sheets_read_range',
    provider: 'google',
    risk: 'read',
    acceptedScopes: [...SHEETS_READ_ACCEPTED_SCOPES],
    description:
      'Read a range of cell values from a Google Sheet (A1 notation). Output is capped; truncation is reported, never silent.',
    parameters: {
      type: 'object',
      properties: {
        spreadsheetId: { type: 'string', maxLength: 256 },
        range: { type: 'string', maxLength: 100 },
      },
      required: ['spreadsheetId', 'range'],
      additionalProperties: false,
    },
    validate: (raw) => validateSheetsReadRange(raw),
    async execute(args: SheetsReadRangeArgs, deps: ToolHandlerDeps): Promise<ToolOutput> {
      const client = googleClient(deps, opts);
      const res = await client.getJson(
        `${SHEETS_BASE}/${encodeURIComponent(args.spreadsheetId)}/values/${encodeURIComponent(args.range)}`,
      );
      if (!res.ok) return res;
      const values = isRecord(res.body) && Array.isArray(res.body.values) ? res.body.values : [];
      const rows: unknown[][] = [];
      let cells = 0;
      let truncated = false;
      for (const row of values) {
        if (!Array.isArray(row)) continue;
        if (rows.length >= MAX_ROWS || cells + row.length > MAX_CELLS) {
          truncated = true;
          break;
        }
        cells += row.length;
        rows.push(row);
      }
      if (values.length > rows.length) truncated = true;
      return { ok: true, data: { range: args.range, values: rows, truncated } };
    },
  };
}

export function createSheetsTools(opts: GoogleToolOptions = {}): ConnectTool[] {
  return [createSheetsListSheetsTool(opts), createSheetsReadRangeTool(opts)] as ConnectTool[];
}
