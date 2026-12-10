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
 * Outlook calendar events + mail, OneDrive/SharePoint files, Excel
 * workbooks, Teams. Every tool is risk 'read' — the write capabilities in
 * the registry (mail.send, files.upload, …) intentionally have NO tool
 * here; they ship later behind the per-call approval claim.
 */
export function createBuiltInMicrosoftTools(
  opts: MicrosoftToolOptions = {},
): ConnectTool<never>[] {
  return [
    createCalendarListEventsTool(opts),
    createMailListMessagesTool(opts),
    createMailReadMessageTool(opts),
    createFilesListTool(opts),
    createFilesReadTool(opts),
    createSpreadsheetListSheetsTool(opts),
    createSpreadsheetReadRangeTool(opts),
    createMessagingListTeamsTool(opts),
    createMessagingListChannelsTool(opts),
    createMessagingReadHistoryTool(opts),
  ] as unknown as ConnectTool<never>[];
}
