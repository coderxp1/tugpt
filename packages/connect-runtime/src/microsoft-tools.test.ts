/**
 * Microsoft 365 read tools (M365 expansion) — Graph is stubbed at the
 * @tugpt/microsoft-graph fetch seam; no network. Covers: UPN vs /me
 * addressing from deps.externalAccountId, output contracts (snippets-only
 * mail list, HTML stripping, cell/body caps), strict argument validation,
 * and the Graph error -> tool error mapping.
 */
import { describe, it, expect } from 'vitest';
import type { GraphFetch, GraphFetchResponse } from '@tugpt/microsoft-graph';
import { createBuiltInMicrosoftTools } from './builtin-tools.js';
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
import type { ToolHandlerDeps } from './types.js';

const UPN = 'owner@contoso.example';
const deps: ToolHandlerDeps = { accessToken: 'tok', now: () => Date.parse('2026-11-20T00:00:00Z'), externalAccountId: UPN };
const depsNoIdentity: ToolHandlerDeps = { ...deps, externalAccountId: null };

interface Seen {
  urls: string[];
}

function stubGraph(routes: (url: string) => { status?: number; json?: unknown; text?: string }, seen: Seen): GraphFetch {
  return async (url: string) => {
    seen.urls.push(url);
    const r = routes(url);
    const res: GraphFetchResponse = {
      status: r.status ?? 200,
      json: async () => r.json ?? {},
      text: async () => r.text ?? (typeof r.json === 'string' ? r.json : JSON.stringify(r.json ?? {})),
      headers: { get: () => null },
    };
    return res;
  };
}

const ok = (json: unknown) => () => ({ json });

describe('factory', () => {
  it('registers exactly the 12 read tools, all read-risk microsoft', () => {
    const tools = createBuiltInMicrosoftTools();
    expect(tools).toHaveLength(12);
    expect(tools.every((t) => t.provider === 'microsoft' && t.risk === 'read')).toBe(true);
    expect(new Set(tools.map((t) => t.modelName)).size).toBe(12);
    expect(new Set(tools.map((t) => t.capability))).toEqual(
      new Set([
        'calendar.list_events',
        'mail.list_messages',
        'mail.read_message',
        'files.list',
        'files.read',
        'sharepoint.list',
        'sharepoint.read',
        'spreadsheet.list_sheets',
        'spreadsheet.read_range',
        'messaging.list_teams',
        'messaging.list_channels',
        'messaging.read_history',
      ]),
    );
  });
});

describe('calendar_list_events', () => {
  it('queries calendarView for the connection UPN and shapes the output', async () => {
    const seen: Seen = { urls: [] };
    const tool = createCalendarListEventsTool({
      fetchFn: stubGraph(
        ok({
          value: [
            {
              id: 'ev1',
              subject: 'Standup',
              start: { dateTime: '2026-11-20T09:00:00', timeZone: 'UTC' },
              end: { dateTime: '2026-11-20T09:30:00', timeZone: 'UTC' },
              isAllDay: false,
              organizer: { emailAddress: { address: 'lead@contoso.example' } },
              location: { displayName: 'Room 1' },
              body: { content: 'MUST NOT LEAK' },
            },
          ],
        }),
        seen,
      ),
    });
    const out = await tool.execute(
      { start: '2026-11-20T00:00:00Z', end: '2026-11-21T00:00:00Z', limit: 25 },
      deps,
    );
    expect(seen.urls[0]).toContain(`/users/${encodeURIComponent(UPN)}/calendarView`);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(JSON.stringify(out.data)).not.toContain('MUST NOT LEAK');
      const ev = (out.data as { events: { subject: string }[] }).events[0];
      expect(ev.subject).toBe('Standup');
    }
  });

  it('rejects a window over 62 days and unknown arguments', () => {
    const tool = createCalendarListEventsTool();
    expect(tool.validate({ start: '2026-11-20T00:00:00Z', end: '2027-02-01T00:00:00Z' }, 0).ok).toBe(false);
    expect(
      tool.validate({ start: '2026-11-20T00:00:00Z', end: '2026-11-21T00:00:00Z', mailbox: 'x' }, 0).ok,
    ).toBe(false);
  });
});

describe('mail_list_messages', () => {
  it('returns snippets only, addressed to the UPN mailbox', async () => {
    const seen: Seen = { urls: [] };
    const tool = createMailListMessagesTool({
      fetchFn: stubGraph(
        ok({
          value: [
            {
              id: 'm1',
              subject: 'Hello',
              from: { emailAddress: { address: 'a@b.example' } },
              receivedDateTime: '2026-11-20T08:00:00Z',
              isRead: false,
              hasAttachments: true,
              bodyPreview: 'snippet…',
              body: { content: 'FULL BODY MUST NOT APPEAR' },
            },
          ],
        }),
        seen,
      ),
    });
    const out = await tool.execute({ limit: 5, search: null }, deps);
    expect(seen.urls[0]).toContain(`/users/${encodeURIComponent(UPN)}/messages`);
    expect(seen.urls[0]).toContain('bodyPreview');
    expect(out.ok).toBe(true);
    if (out.ok) expect(JSON.stringify(out.data)).not.toContain('FULL BODY');
  });

  it('quotes the search term and rejects quote-bearing search input', async () => {
    const seen: Seen = { urls: [] };
    const tool = createMailListMessagesTool({ fetchFn: stubGraph(ok({ value: [] }), seen) });
    await tool.execute({ limit: 5, search: 'invoice' }, depsNoIdentity);
    expect(seen.urls[0]).toContain('/me/messages');
    expect(decodeURIComponent(seen.urls[0])).toContain('$search="invoice"');
    expect(tool.validate({ search: 'a"b' }, 0).ok).toBe(false);
  });
});

describe('mail_read_message', () => {
  it('strips HTML bodies to text', async () => {
    const tool = createMailReadMessageTool({
      fetchFn: stubGraph(
        ok({
          id: 'm1',
          subject: 'Hi',
          from: { emailAddress: { address: 'a@b.example' } },
          toRecipients: [{ emailAddress: { address: UPN } }],
          receivedDateTime: '2026-11-20T08:00:00Z',
          body: { contentType: 'html', content: '<p>Hello <b>world</b></p><p>Second &amp; final</p>' },
        }),
        { urls: [] },
      ),
    });
    const out = await tool.execute({ messageId: 'm1' }, deps);
    expect(out.ok).toBe(true);
    if (out.ok) {
      const data = out.data as { bodyText: string; to: string[] };
      expect(data.bodyText).toBe('Hello world\nSecond & final');
      expect(data.to).toEqual([UPN]);
    }
  });

  it('caps an oversized body as OUTPUT_TOO_LARGE', async () => {
    const tool = createMailReadMessageTool({
      fetchFn: stubGraph(ok({ id: 'm1', body: { contentType: 'text', content: 'x'.repeat(40_000) } }), { urls: [] }),
    });
    const out = await tool.execute({ messageId: 'm1' }, deps);
    expect(out).toEqual({ ok: false, code: 'OUTPUT_TOO_LARGE' });
  });

  it('rejects path-escaping message ids at validation', () => {
    const tool = createMailReadMessageTool();
    expect(tool.validate({ messageId: '../admin' }, 0).ok).toBe(false);
    expect(tool.validate({ messageId: 'a/b' }, 0).ok).toBe(false);
  });
});

describe('files_list / files_read', () => {
  const listing = {
    value: [
      { id: 'f1', name: 'Notes.txt', size: 12, lastModifiedDateTime: '2026-11-19T10:00:00Z', file: { mimeType: 'text/plain' } },
      { id: 'd1', name: 'Docs', folder: { childCount: 3 } },
    ],
  };

  it('lists the personal drive root via the UPN and classifies folders', async () => {
    const seen: Seen = { urls: [] };
    const tool = createFilesListTool({ fetchFn: stubGraph(ok(listing), seen) });
    const out = await tool.execute({ selector: { drive: 'personal' }, folderId: null, limit: 50 }, deps);
    expect(seen.urls[0]).toContain(`/users/${encodeURIComponent(UPN)}/drive/root/children`);
    expect(out.ok).toBe(true);
    if (out.ok) {
      const items = (out.data as { items: { kind: string }[] }).items;
      expect(items.map((i) => i.kind)).toEqual(['file', 'folder']);
    }
  });

  it('lists a SharePoint site drive root', async () => {
    const seen: Seen = { urls: [] };
    const tool = createFilesListTool({ fetchFn: stubGraph(ok({ value: [] }), seen) });
    await tool.execute({ selector: { drive: 'site', siteId: 'site-1' }, folderId: null, limit: 10 }, deps);
    expect(seen.urls[0]).toContain('/sites/site-1/drive/root/children');
  });

  it('returns metadata only by default; content only for text-like files when asked', async () => {
    const seen: Seen = { urls: [] };
    const fetchFn = stubGraph((url) => {
      if (url.endsWith('/content')) return { text: 'plain content' };
      return { json: { id: 'f1', name: 'Notes.txt', size: 13, file: { mimeType: 'text/plain' } } };
    }, seen);
    const tool = createFilesReadTool({ fetchFn });
    const metaOnly = await tool.execute(
      { selector: { drive: 'personal' }, itemId: 'f1', includeContent: false },
      deps,
    );
    expect(metaOnly.ok).toBe(true);
    if (metaOnly.ok) expect((metaOnly.data as { content?: string }).content).toBeUndefined();
    expect(seen.urls.some((u) => u.endsWith('/content'))).toBe(false);

    const withContent = await tool.execute(
      { selector: { drive: 'personal' }, itemId: 'f1', includeContent: true },
      deps,
    );
    expect(withContent.ok).toBe(true);
    if (withContent.ok) expect((withContent.data as { content?: string }).content).toBe('plain content');
  });

  it('never returns binary content', async () => {
    const tool = createFilesReadTool({
      fetchFn: stubGraph(ok({ id: 'f2', name: 'img.png', size: 99, file: { mimeType: 'image/png' } }), { urls: [] }),
    });
    const out = await tool.execute({ selector: { drive: 'personal' }, itemId: 'f2', includeContent: true }, deps);
    expect(out.ok).toBe(true);
    if (out.ok) expect((out.data as { content: string | null }).content).toBeNull();
  });
});

describe('spreadsheet tools', () => {
  it('lists worksheets of a workbook item', async () => {
    const seen: Seen = { urls: [] };
    const tool = createSpreadsheetListSheetsTool({
      fetchFn: stubGraph(ok({ value: [{ name: 'Data', position: 0, visibility: 'Visible' }] }), seen),
    });
    const out = await tool.execute({ selector: { drive: 'personal' }, itemId: 'wb1' }, deps);
    expect(seen.urls[0]).toContain('/drive/items/wb1/workbook/worksheets');
    expect(out.ok).toBe(true);
    if (out.ok) expect((out.data as { sheets: { name: string }[] }).sheets[0].name).toBe('Data');
  });

  it('reads the used range as display strings', async () => {
    const tool = createSpreadsheetReadRangeTool({
      fetchFn: stubGraph(ok({ address: 'Data!A1:B2', text: [['Name', 'Qty'], ['Apples', '42']] }), { urls: [] }),
    });
    const out = await tool.execute(
      { selector: { drive: 'personal' }, itemId: 'wb1', sheet: 'Data', address: null },
      deps,
    );
    expect(out.ok).toBe(true);
    if (out.ok) expect((out.data as { values: string[][] }).values).toEqual([['Name', 'Qty'], ['Apples', '42']]);
  });

  it('addresses an explicit range and rejects malformed addresses / sheet names', async () => {
    const seen: Seen = { urls: [] };
    const tool = createSpreadsheetReadRangeTool({
      fetchFn: stubGraph(ok({ address: 'Data!B2:D9', values: [[1]] }), seen),
    });
    await tool.execute({ selector: { drive: 'personal' }, itemId: 'wb1', sheet: 'Data', address: 'B2:D9' }, deps);
    expect(decodeURIComponent(seen.urls[0])).toContain("range(address='B2:D9')");
    expect(tool.validate({ itemId: 'wb1', sheet: 'Data', address: 'not-a-range' }, 0).ok).toBe(false);
    expect(tool.validate({ itemId: 'wb1', sheet: 'Evil/Name' }, 0).ok).toBe(false);
  });

  it('caps ranges over 5,000 cells as OUTPUT_TOO_LARGE', async () => {
    const big = Array.from({ length: 100 }, () => Array.from({ length: 60 }, () => 'x'));
    const tool = createSpreadsheetReadRangeTool({
      fetchFn: stubGraph(ok({ address: 'Data!A1:XFD100', values: big }), { urls: [] }),
    });
    const out = await tool.execute(
      { selector: { drive: 'personal' }, itemId: 'wb1', sheet: 'Data', address: null },
      deps,
    );
    expect(out).toEqual({ ok: false, code: 'OUTPUT_TOO_LARGE' });
  });
});

describe('messaging tools', () => {
  it('lists joined teams from /me', async () => {
    const seen: Seen = { urls: [] };
    const tool = createMessagingListTeamsTool({
      fetchFn: stubGraph(ok({ value: [{ id: 't1', displayName: 'Engineering' }] }), seen),
    });
    const out = await tool.execute({}, deps);
    expect(seen.urls[0]).toContain('/me/joinedTeams');
    expect(out.ok).toBe(true);
    if (out.ok) expect((out.data as { teams: { displayName: string }[] }).teams[0].displayName).toBe('Engineering');
    expect(tool.validate({ teamId: 'x' }, 0).ok).toBe(false);
  });

  it('lists channels and reads history with HTML stripped and author resolved', async () => {
    const seen: Seen = { urls: [] };
    const fetchFn = stubGraph((url) => {
      if (url.includes('/messages')) {
        return {
          json: {
            value: [
              {
                id: 'msg1',
                createdDateTime: '2026-11-20T09:00:00Z',
                from: { user: { displayName: 'Ada' } },
                body: { contentType: 'html', content: '<p>Ship <b>it</b></p>' },
              },
            ],
          },
        };
      }
      return { json: { value: [{ id: '19:chan@thread.example', displayName: 'general', membershipType: 'standard' }] } };
    }, seen);
    const channels = createMessagingListChannelsTool({ fetchFn });
    const cout = await channels.execute({ teamId: 't1' }, deps);
    expect(cout.ok).toBe(true);
    if (cout.ok) {
      expect((cout.data as { channels: { id: string }[] }).channels[0].id).toBe('19:chan@thread.example');
    }
    const history = createMessagingReadHistoryTool({ fetchFn });
    const hout = await history.execute({ teamId: 't1', channelId: '19:chan@thread.example', limit: 20 }, deps);
    expect(hout.ok).toBe(true);
    if (hout.ok) {
      const m = (hout.data as { messages: { author: string; bodyText: string }[] }).messages[0];
      expect(m.author).toBe('Ada');
      expect(m.bodyText).toBe('Ship it');
    }
    expect(history.validate({ teamId: 't1', channelId: 'a/b' }, 0).ok).toBe(false);
  });
});

describe('graph error mapping', () => {
  it('401 -> REAUTHORIZATION_REQUIRED, 404 -> INVALID_ARGUMENTS, 429 -> PROVIDER_UNAVAILABLE', async () => {
    const mk = (status: number) =>
      createMailListMessagesTool({ fetchFn: stubGraph(() => ({ status, json: {} }), { urls: [] }) });
    expect(await mk(401).execute({ limit: 1, search: null }, deps)).toEqual({ ok: false, code: 'REAUTHORIZATION_REQUIRED' });
    expect(await mk(404).execute({ limit: 1, search: null }, deps)).toEqual({ ok: false, code: 'INVALID_ARGUMENTS' });
    expect(await mk(429).execute({ limit: 1, search: null }, deps)).toEqual({ ok: false, code: 'PROVIDER_UNAVAILABLE' });
    expect(await mk(403).execute({ limit: 1, search: null }, deps)).toEqual({ ok: false, code: 'PROVIDER_UNAVAILABLE' });
  });
});
