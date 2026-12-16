/**
 * Google Workspace tools (wave 4): registration shape, least-privilege
 * scope sets, validation, and execution against a stub fetch (no
 * network). The tools are scaffolding — the provider stays unavailable
 * and the data-plane hosts are not egress-allowlisted yet — so what is
 * proven here is the tool contract, exactly like the Microsoft tools'
 * own suites.
 */
import { describe, expect, it } from 'vitest';
import { createBuiltInGoogleTools } from './builtin-tools.js';
import {
  DOCS_READ_ACCEPTED_SCOPES,
  DRIVE_LIST_ACCEPTED_SCOPES,
  DRIVE_READ_ACCEPTED_SCOPES,
  GMAIL_ACCEPTED_SCOPES,
  SHEETS_READ_ACCEPTED_SCOPES,
  validateGmailList,
  validateGmailRead,
  validateSheetsReadRange,
} from './index.js';
import type { GoogleFetch, GoogleFetchResponse } from './google-tools-common.js';
import type { ConnectTool, ToolHandlerDeps } from './types.js';

const deps: ToolHandlerDeps = { accessToken: 'token-1', now: () => 0, externalAccountId: null };

function jsonResponse(status: number, body: unknown): GoogleFetchResponse {
  return { status, text: async () => JSON.stringify(body) };
}

function textResponse(status: number, body: string): GoogleFetchResponse {
  return { status, text: async () => body };
}

/** Fetch stub: routes by URL substring, records every URL called. */
function stubFetch(routes: Array<[string, GoogleFetchResponse]>): { fetchFn: GoogleFetch; urls: string[] } {
  const urls: string[] = [];
  const fetchFn: GoogleFetch = async (url) => {
    urls.push(url);
    for (const [needle, res] of routes) {
      if (url.includes(needle)) return res;
    }
    return jsonResponse(404, { error: 'not found' });
  };
  return { fetchFn, urls };
}

function tool(modelName: string, fetchFn?: GoogleFetch) {
  const tools = createBuiltInGoogleTools(fetchFn ? { fetchFn } : {});
  const found = tools.find((t) => t.modelName === modelName);
  if (!found) throw new Error(`tool ${modelName} not registered`);
  // The registry erases argument types by design (ConnectTool<never>:
  // the runtime validates raw model arguments before execute). This
  // suite calls execute directly with each tool's known argument shape,
  // so the lookup re-widens to the untyped-arguments view; validation
  // itself is covered separately through the validate* functions above.
  return found as unknown as ConnectTool<Record<string, unknown>>;
}

describe('google tools — registration', () => {
  it('registers the seven Workspace read tools with exact scope sets', () => {
    const tools = createBuiltInGoogleTools();
    expect(tools.map((t) => t.modelName).sort()).toEqual([
      'gmail_list_messages',
      'gmail_read_message',
      'google_docs_read_document',
      'google_drive_list_files',
      'google_drive_read_file',
      'google_sheets_list_sheets',
      'google_sheets_read_range',
    ]);
    for (const t of tools) {
      expect(t.provider).toBe('google');
      expect(t.risk).toBe('read');
    }
    const byName = new Map(tools.map((t) => [t.modelName, t]));
    expect(byName.get('gmail_list_messages')?.acceptedScopes).toEqual([...GMAIL_ACCEPTED_SCOPES]);
    expect(byName.get('gmail_read_message')?.acceptedScopes).toEqual([...GMAIL_ACCEPTED_SCOPES]);
    expect(byName.get('google_drive_list_files')?.acceptedScopes).toEqual([...DRIVE_LIST_ACCEPTED_SCOPES]);
    expect(byName.get('google_drive_read_file')?.acceptedScopes).toEqual([...DRIVE_READ_ACCEPTED_SCOPES]);
    expect(byName.get('google_docs_read_document')?.acceptedScopes).toEqual([...DOCS_READ_ACCEPTED_SCOPES]);
    expect(byName.get('google_sheets_read_range')?.acceptedScopes).toEqual([...SHEETS_READ_ACCEPTED_SCOPES]);
  });

  it('least privilege in the tool shape: drive read refuses the metadata scope; gmail tools take no drive scope', () => {
    expect(DRIVE_READ_ACCEPTED_SCOPES).not.toContain('https://www.googleapis.com/auth/drive.metadata.readonly');
    expect(DRIVE_READ_ACCEPTED_SCOPES).not.toContain('https://www.googleapis.com/auth/drive.file');
    for (const scope of GMAIL_ACCEPTED_SCOPES) {
      expect(scope).not.toContain('drive');
      expect(scope).not.toContain('spreadsheets');
    }
  });
});

describe('google tools — validation', () => {
  it('gmail list refuses unknown keys and out-of-range limits', () => {
    expect(validateGmailList({ limit: 5 }).ok).toBe(true);
    expect(validateGmailList({ limit: 26 }).ok).toBe(false);
    expect(validateGmailList({ folder: 'inbox' }).ok).toBe(false);
    expect(validateGmailList({ search: 'has "quote"' }).ok).toBe(false);
  });

  it('gmail read refuses non-id message ids', () => {
    expect(validateGmailRead({ messageId: 'abc-123_X' }).ok).toBe(true);
    expect(validateGmailRead({ messageId: 'a/b' }).ok).toBe(false);
    expect(validateGmailRead({}).ok).toBe(false);
  });

  it('sheets range accepts A1 forms and refuses separators and injection shapes', () => {
    const id = { spreadsheetId: 'sheet-1' };
    expect(validateSheetsReadRange({ ...id, range: 'A1:B2' }).ok).toBe(true);
    expect(validateSheetsReadRange({ ...id, range: 'Sheet1!A1:D20' }).ok).toBe(true);
    expect(validateSheetsReadRange({ ...id, range: "'My Sheet'!A1:B2" }).ok).toBe(true);
    expect(validateSheetsReadRange({ ...id, range: 'Sheet1' }).ok).toBe(true);
    expect(validateSheetsReadRange({ ...id, range: 'A1/B2' }).ok).toBe(false);
    expect(validateSheetsReadRange({ ...id, range: 'A1;DROP' }).ok).toBe(false);
    expect(validateSheetsReadRange({ ...id, range: '../secrets' }).ok).toBe(false);
  });
});

describe('google tools — execution (stub fetch)', () => {
  it('gmail list returns header summaries + snippets, never bodies', async () => {
    const { fetchFn, urls } = stubFetch([
      ['format=metadata', jsonResponse(200, {
        payload: {
          headers: [
            { name: 'Subject', value: 'Hola' },
            { name: 'From', value: 'a@example.com' },
            { name: 'Date', value: 'Mon, 15 Dec 2026 10:00:00 +0100' },
          ],
        },
        snippet: 'preview text',
      })],
      ['messages?maxResults=2', jsonResponse(200, { messages: [{ id: 'm1' }, { id: 'm2' }] })],
    ]);
    const t = tool('gmail_list_messages', fetchFn);
    const out = await t.execute({ limit: 2, search: null }, deps);
    expect(out.ok).toBe(true);
    if (out.ok) {
      const data = out.data as { messages: Array<Record<string, unknown>> };
      expect(data.messages).toHaveLength(2);
      expect(data.messages[0]).toMatchObject({ id: 'm1', subject: 'Hola', from: 'a@example.com', snippet: 'preview text' });
      expect(JSON.stringify(data)).not.toContain('bodyText');
    }
    expect(urls[0]).toContain('https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=2');
  });

  it('gmail read extracts the text/plain part from a nested MIME tree', async () => {
    const encoded = Buffer.from('cuerpo del mensaje', 'utf8').toString('base64url');
    const { fetchFn } = stubFetch([
      ['format=full', jsonResponse(200, {
        payload: {
          mimeType: 'multipart/alternative',
          headers: [{ name: 'Subject', value: 'S' }],
          parts: [
            { mimeType: 'text/html', body: { data: Buffer.from('<p>x</p>').toString('base64url') } },
            { mimeType: 'text/plain', body: { data: encoded } },
          ],
        },
        snippet: 'snip',
      })],
    ]);
    const t = tool('gmail_read_message', fetchFn);
    const out = await t.execute({ messageId: 'm1' }, deps);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.data).toMatchObject({ bodyText: 'cuerpo del mensaje', truncated: false });
    }
  });

  it('drive list maps metadata; drive read downloads text and refuses binaries without a download', async () => {
    const list = stubFetch([
      ['drive/v3/files?', jsonResponse(200, {
        files: [{ id: 'f1', name: 'notas.txt', mimeType: 'text/plain', modifiedTime: '2026-12-15T00:00:00Z', size: '12' }],
      })],
    ]);
    const listTool = tool('google_drive_list_files', list.fetchFn);
    const listOut = await listTool.execute({ limit: 10, search: null }, deps);
    expect(listOut.ok).toBe(true);
    if (listOut.ok) {
      expect((listOut.data as { files: unknown[] }).files).toHaveLength(1);
    }

    const read = stubFetch([
      ['alt=media', textResponse(200, 'contenido')],
      ['fields=', jsonResponse(200, { id: 'f1', name: 'notas.txt', mimeType: 'text/plain' })],
    ]);
    const readTool = tool('google_drive_read_file', read.fetchFn);
    const readOut = await readTool.execute({ fileId: 'f1' }, deps);
    expect(readOut.ok).toBe(true);
    if (readOut.ok) expect(readOut.data).toMatchObject({ text: 'contenido' });

    const bin = stubFetch([
      ['fields=', jsonResponse(200, { id: 'f2', name: 'foto.png', mimeType: 'image/png' })],
    ]);
    const binTool = tool('google_drive_read_file', bin.fetchFn);
    const binOut = await binTool.execute({ fileId: 'f2' }, deps);
    expect(binOut).toEqual({ ok: false, code: 'INVALID_ARGUMENTS' });
    expect(bin.urls).toHaveLength(1); // metadata only, no media download attempted
  });

  it('docs read concatenates paragraph text runs in order', async () => {
    const { fetchFn } = stubFetch([
      ['docs.googleapis.com', jsonResponse(200, {
        title: 'Acta',
        body: {
          content: [
            { paragraph: { elements: [{ textRun: { content: 'Primera línea.\n' } }] } },
            { paragraph: { elements: [{ textRun: { content: 'Segunda.' } }] } },
          ],
        },
      })],
    ]);
    const t = tool('google_docs_read_document', fetchFn);
    const out = await t.execute({ documentId: 'doc-1' }, deps);
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.data).toMatchObject({ title: 'Acta', text: 'Primera línea.\nSegunda.' });
  });

  it('sheets list + read_range return values and report truncation honestly', async () => {
    const bigValues = Array.from({ length: 250 }, (_, i) => [`row-${i}`]);
    const { fetchFn } = stubFetch([
      ['fields=', jsonResponse(200, { sheets: [{ properties: { title: 'Hoja1' } }, { properties: { title: 'Datos' } }] })],
      ['/values/', jsonResponse(200, { values: bigValues })],
    ]);
    const listTool = tool('google_sheets_list_sheets', fetchFn);
    const listOut = await listTool.execute({ spreadsheetId: 's1' }, deps);
    expect(listOut.ok).toBe(true);
    if (listOut.ok) expect(listOut.data).toEqual({ sheets: ['Hoja1', 'Datos'] });

    const rangeTool = tool('google_sheets_read_range', fetchFn);
    const rangeOut = await rangeTool.execute({ spreadsheetId: 's1', range: 'Hoja1!A1:A300' }, deps);
    expect(rangeOut.ok).toBe(true);
    if (rangeOut.ok) {
      const data = rangeOut.data as { values: unknown[]; truncated: boolean };
      expect(data.values).toHaveLength(200);
      expect(data.truncated).toBe(true);
    }
  });

  it('provider failures classify into the closed vocabulary', async () => {
    const forbidden = stubFetch([['gmail.googleapis.com', jsonResponse(403, { error: 'forbidden' })]]);
    const t1 = tool('gmail_list_messages', forbidden.fetchFn);
    expect(await t1.execute({ limit: 1, search: null }, deps)).toEqual({ ok: false, code: 'REAUTHORIZATION_REQUIRED' });

    const down = stubFetch([['gmail.googleapis.com', jsonResponse(503, {})]]);
    const t2 = tool('gmail_list_messages', down.fetchFn);
    expect(await t2.execute({ limit: 1, search: null }, deps)).toEqual({ ok: false, code: 'PROVIDER_UNAVAILABLE' });
  });
});
