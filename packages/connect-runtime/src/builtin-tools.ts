import { createCalendarFindAvailabilityTool } from './google-calendar-tool.js';
import { createOutlookFindAvailabilityTool } from './outlook-calendar-tool.js';
import { createCalendarListEventsTool } from './microsoft-calendar-events-tool.js';
import { createMailListMessagesTool, createMailReadMessageTool } from './microsoft-mail-tools.js';
import { createFilesListTool, createFilesReadTool } from './microsoft-files-tools.js';
import {
  createSpreadsheetListSheetsTool,
  createSpreadsheetReadRangeTool,
} from './microsoft-spreadsheet-tools.js';
import {
  createMessagingListChannelsTool,
  createMessagingListTeamsTool,
  createMessagingReadHistoryTool,
} from './microsoft-messaging-tools.js';
import type { MicrosoftToolOptions } from './microsoft-tools-common.js';
import { createGmailTools } from './google-mail-tools.js';
import { createDriveTools } from './google-drive-tools.js';
import { createDocsTools } from './google-docs-tools.js';
import { createSheetsTools } from './google-sheets-tools.js';
import type { GoogleToolOptions } from './google-tools-common.js';
import type { ConnectTool } from './types.js';

/**
 * The built-in calendar tools the chat can register (Google + Outlook). Both
 * share modelName `calendar_find_availability` but differ in provider, so the
 * runtime picks the right one from the user's @-selection.
 */
export function createBuiltInCalendarTools(): ConnectTool<never>[] {
  return [
    createCalendarFindAvailabilityTool() as unknown as ConnectTool<never>,
    createOutlookFindAvailabilityTool() as unknown as ConnectTool<never>,
  ];
}

/**
 * The built-in Microsoft 365 read tools (M365 expansion, read-first):
 * Outlook calendar events + mail, OneDrive files, SharePoint files,
 * Excel workbooks, Teams. Every tool is risk 'read' — the write
 * capabilities in the registry (mail.send, files.upload, …) intentionally
 * have NO tool here; they ship later behind the per-call approval claim.
 *
 * D-M2 (paul, 2026-12-15): the files tools are registered surface-pinned
 * — OneDrive tools under files.* accepting Files.Read only, SharePoint
 * tools under sharepoint.* accepting Sites.Read.All only — so the
 * registered set enforces the same separation as the registry
 * (migration 20261129000039).
 */
/**
 * The built-in Google Workspace read tools beyond Calendar (wave 4
 * scaffolding, roadmap order Gmail, Drive, Docs, Sheets). Registration
 * is not availability: the Google provider stays is_available=false,
 * and the data-plane hosts are not on the CP-2 egress allowlist until
 * the egress extension proposal is approved — executions fail closed
 * in the deployed topology until then.
 */
export function createBuiltInGoogleTools(opts: GoogleToolOptions = {}): ConnectTool<never>[] {
  return [
    ...createGmailTools(opts),
    ...createDriveTools(opts),
    ...createDocsTools(opts),
    ...createSheetsTools(opts),
  ] as unknown as ConnectTool<never>[];
}

export function createBuiltInMicrosoftTools(
  opts: MicrosoftToolOptions = {},
): ConnectTool<never>[] {
  return [
    createCalendarListEventsTool(opts),
    createMailListMessagesTool(opts),
    createMailReadMessageTool(opts),
    createFilesListTool({ ...opts, surface: 'personal' }),
    createFilesReadTool({ ...opts, surface: 'personal' }),
    createFilesListTool({ ...opts, surface: 'site' }),
    createFilesReadTool({ ...opts, surface: 'site' }),
    createSpreadsheetListSheetsTool(opts),
    createSpreadsheetReadRangeTool(opts),
    createMessagingListTeamsTool(opts),
    createMessagingListChannelsTool(opts),
    createMessagingReadHistoryTool(opts),
  ] as unknown as ConnectTool<never>[];
}
