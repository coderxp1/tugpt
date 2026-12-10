/**
 * Excel workbook reads — Microsoft 365 (M365-MILESTONE-PREP §5.1 tools
 * 6–7). A workbook is a drive item: these tools take the itemId produced
 * by files_list / files_read, on the same drive selector (personal
 * OneDrive or a SharePoint site drive). Excel rides the drive scopes —
 * Graph has no Excel-specific delegated scopes — so acceptedScopes is
 * Files.Read only.
 *
 * Range reads return display strings (Graph's `text` grid when present),
 * never formulas or styles, and are cell-capped: a range over the cap is
 * OUTPUT_TOO_LARGE, not a silent truncation.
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
  validateOpaqueId,
  valueArray,
  type DriveSelector,
  type MicrosoftToolOptions,
} from './microsoft-tools-common.js';

export const SPREADSHEET_LIST_SHEETS = 'spreadsheet.list_sheets';
export const SPREADSHEET_READ_RANGE = 'spreadsheet.read_range';
export const SPREADSHEET_ACCEPTED_SCOPES = ['Files.Read'] as const;

const MAX_CELLS = 5_000;
const A1_RANGE = /^[A-Za-z]{1,3}\d{1,7}(:[A-Za-z]{1,3}\d{1,7})?$/;
// Excel forbids these in sheet names; rejecting them also keeps the name a
// single safe path segment.
const SHEET_NAME_FORBIDDEN = /[\\/?*[\]:]/;

function validateWorkbook(
  raw: Readonly<Record<string, unknown>>,
): ValidationOutcome<{ selector: DriveSelector; itemId: string }> {
  const selector = validateDriveSelector(raw);
  if (!selector.ok) return selector;
  const item = validateOpaqueId(raw, 'itemId');
  if (!item.ok) return item;
  return { ok: true, value: { selector: selector.value, itemId: item.value } };
}

function validateSheetName(v: unknown): ValidationOutcome<string> {
  if (typeof v !== 'string' || v.length < 1 || v.length > 128 || SHEET_NAME_FORBIDDEN.test(v)) {
    return { ok: false, detail: 'sheet must be a worksheet name from spreadsheet_list_sheets' };
  }
  return { ok: true, value: v };
}

// ---------------------------------------------------------------- sheets

export interface ListSheetsArgs {
  readonly selector: DriveSelector;
  readonly itemId: string;
}

const SHEETS_KEYS = new Set(['drive', 'siteId', 'itemId']);

export function createSpreadsheetListSheetsTool(
  opts: MicrosoftToolOptions = {},
): ConnectTool<ListSheetsArgs> {
  return {
    capability: SPREADSHEET_LIST_SHEETS,
    modelName: 'spreadsheet_list_sheets',
    provider: 'microsoft',
    risk: 'read',
    acceptedScopes: SPREADSHEET_ACCEPTED_SCOPES,
    description:
      'List the worksheets of an Excel workbook in the connected OneDrive or a SharePoint site drive, by the itemId from files_list. Read-only.',
    parameters: {
      type: 'object',
      properties: {
        drive: { type: 'string', enum: ['personal', 'site'], description: "Which drive: the user's OneDrive (default) or a SharePoint site drive" },
        siteId: { type: 'string', description: "SharePoint site id; required when drive='site'" },
        itemId: { type: 'string', description: 'Workbook file id from files_list' },
      },
      required: ['itemId'],
      additionalProperties: false,
    },
    validate: (raw) => {
      const bad = rejectUnknownKeys(raw, SHEETS_KEYS);
      if (bad) return { ok: false, detail: bad };
      return validateWorkbook(raw);
    },
    async execute(args, deps) {
      const client = graphClient(deps, opts);
      const base = driveBase(deps, args.selector);
      try {
        const json = await client.getJson(
          `${base}/items/${encodeURIComponent(args.itemId)}/workbook/worksheets?$select=name,position,visibility`,
        );
        const sheets = valueArray(json)
          .map((s) => ({
            name: str(s.name),
            position: typeof s.position === 'number' ? s.position : null,
            visibility: str(s.visibility),
          }))
          .filter((s) => s.name !== null);
        return sized({ sheets });
      } catch (err) {
        return graphFailure(err);
      }
    },
  };
}

// ---------------------------------------------------------------- range

export interface ReadRangeArgs {
  readonly selector: DriveSelector;
  readonly itemId: string;
  readonly sheet: string;
  readonly address: string | null;
}

const RANGE_KEYS = new Set(['drive', 'siteId', 'itemId', 'sheet', 'address']);

export function validateReadRange(raw: Readonly<Record<string, unknown>>): ValidationOutcome<ReadRangeArgs> {
  const bad = rejectUnknownKeys(raw, RANGE_KEYS);
  if (bad) return { ok: false, detail: bad };
  const wb = validateWorkbook(raw);
  if (!wb.ok) return wb;
  const sheet = validateSheetName(raw.sheet);
  if (!sheet.ok) return sheet;
  let address: string | null = null;
  if (raw.address !== undefined) {
    if (typeof raw.address !== 'string' || !A1_RANGE.test(raw.address)) {
      return { ok: false, detail: "address must be A1 notation, e.g. 'A1' or 'B2:D9'" };
    }
    address = raw.address.toUpperCase();
  }
  return { ok: true, value: { ...wb.value, sheet: sheet.value, address } };
}

function toDisplayGrid(range: Record<string, unknown>): { address: string | null; values: string[][] } {
  const text = Array.isArray(range.text) ? range.text : null;
  const rawValues = Array.isArray(range.values) ? range.values : [];
  const grid = (text ?? rawValues).map((row) =>
    (Array.isArray(row) ? row : [row]).map((cell) => (cell === null || cell === undefined ? '' : String(cell))),
  );
  return { address: str(range.address), values: grid };
}

export function createSpreadsheetReadRangeTool(
  opts: MicrosoftToolOptions = {},
): ConnectTool<ReadRangeArgs> {
  return {
    capability: SPREADSHEET_READ_RANGE,
    modelName: 'spreadsheet_read_range',
    provider: 'microsoft',
    risk: 'read',
    acceptedScopes: SPREADSHEET_ACCEPTED_SCOPES,
    description:
      "Read cell values (display text only, no formulas) from one worksheet of an Excel workbook in the connected drive. Omit address for the sheet's used range. Read-only.",
    parameters: {
      type: 'object',
      properties: {
        drive: { type: 'string', enum: ['personal', 'site'], description: "Which drive: the user's OneDrive (default) or a SharePoint site drive" },
        siteId: { type: 'string', description: "SharePoint site id; required when drive='site'" },
        itemId: { type: 'string', description: 'Workbook file id from files_list' },
        sheet: { type: 'string', description: 'Worksheet name from spreadsheet_list_sheets' },
        address: { type: 'string', description: "A1 range, e.g. 'B2:D9'; omit for the used range" },
      },
      required: ['itemId', 'sheet'],
      additionalProperties: false,
    },
    validate: (raw) => validateReadRange(raw),
    async execute(args, deps) {
      const client = graphClient(deps, opts);
      const base = driveBase(deps, args.selector);
      const sheetPath = `${base}/items/${encodeURIComponent(args.itemId)}/workbook/worksheets/${encodeURIComponent(args.sheet)}`;
      const path = args.address
        ? `${sheetPath}/range(address='${encodeURIComponent(args.address)}')`
        : `${sheetPath}/usedRange`;
      try {
        const json = await client.getJson(path);
        if (!isRecord(json)) return { ok: false, code: 'PROVIDER_UNAVAILABLE' as const };
        const grid = toDisplayGrid(json);
        const cells = grid.values.reduce((n, row) => n + row.length, 0);
        if (cells > MAX_CELLS) return { ok: false, code: 'OUTPUT_TOO_LARGE' as const };
        return sized({ address: grid.address ?? args.address, values: grid.values });
      } catch (err) {
        return graphFailure(err);
      }
    },
  };
}
