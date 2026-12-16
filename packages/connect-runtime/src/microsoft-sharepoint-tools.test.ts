/**
 * D-M2 surface separation (paul, decided 2026-12-15) — runtime proof.
 *
 * The registry proof lives in pgTAP (sharepoint_capability_separation.
 * test.sql): files.* mappings carry no Sites scope and sharepoint.*
 * mappings carry them explicitly. This suite proves the same separation
 * at execution time: the registered files tools are pinned to the
 * personal drive and accept Files.Read only; the registered SharePoint
 * tools are pinned to site drives and accept Sites.Read.All only; the
 * runtime's ANY-of scope predicate (runtime.ts) therefore admits a
 * OneDrive-only connection to the OneDrive tools and refuses it the
 * SharePoint tools, and vice versa. Graph is stubbed at the
 * @tugpt/microsoft-graph fetch seam; no network.
 */
import { describe, it, expect } from 'vitest';
import type { GraphFetch, GraphFetchResponse } from '@tugpt/microsoft-graph';
import { createBuiltInMicrosoftTools } from './builtin-tools.js';
import {
  createFilesListTool,
  createFilesReadTool,
  FILES_ACCEPTED_SCOPES,
  ONEDRIVE_ACCEPTED_SCOPES,
  SHAREPOINT_ACCEPTED_SCOPES,
} from './microsoft-files-tools.js';
import type { ConnectTool, ToolHandlerDeps } from './types.js';

const UPN = 'owner@contoso.example';
const deps: ToolHandlerDeps = { accessToken: 'tok', now: () => Date.parse('2026-11-20T00:00:00Z'), externalAccountId: UPN };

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

const listing = { value: [{ id: 'f1', name: 'a.txt', size: 3, file: { mimeType: 'text/plain' } }] };

function registered(capability: string): ConnectTool<never> {
  const tool = createBuiltInMicrosoftTools().find((t) => t.capability === capability);
  if (!tool) throw new Error(`tool not registered: ${capability}`);
  return tool;
}

/** The runtime's exact scope predicate (runtime.ts): ANY-of acceptedScopes. */
function admitted(tool: ConnectTool<never>, grantedScopes: readonly string[]): boolean {
  return tool.acceptedScopes.length === 0 || tool.acceptedScopes.some((s) => grantedScopes.includes(s));
}

describe('D-M2 registered scope sets', () => {
  it('OneDrive tools accept Files.Read only; SharePoint tools accept Sites.Read.All only; the sets are disjoint', () => {
    for (const cap of ['files.list', 'files.read']) {
      expect(registered(cap).acceptedScopes).toEqual(['Files.Read']);
    }
    for (const cap of ['sharepoint.list', 'sharepoint.read']) {
      expect(registered(cap).acceptedScopes).toEqual(['Sites.Read.All']);
    }
    const oneDrive = new Set(registered('files.list').acceptedScopes);
    const sharePoint = new Set(registered('sharepoint.list').acceptedScopes);
    expect([...oneDrive].filter((s) => sharePoint.has(s))).toEqual([]);
    expect(ONEDRIVE_ACCEPTED_SCOPES).toEqual(['Files.Read']);
    expect(SHAREPOINT_ACCEPTED_SCOPES).toEqual(['Sites.Read.All']);
  });

  it('a OneDrive-only grant admits the OneDrive tools and refuses the SharePoint tools (and vice versa)', () => {
    const oneDriveGrant = ['Files.Read'];
    const sharePointGrant = ['Files.Read', 'Sites.Read.All'];
    expect(admitted(registered('files.list'), oneDriveGrant)).toBe(true);
    expect(admitted(registered('files.read'), oneDriveGrant)).toBe(true);
    expect(admitted(registered('sharepoint.list'), oneDriveGrant)).toBe(false);
    expect(admitted(registered('sharepoint.read'), oneDriveGrant)).toBe(false);
    // A SharePoint grant is a superset connection: it holds Files.Read
    // too (the registry mapping declares it), so both surfaces open —
    // the separation is that SharePoint is never REQUIRED for OneDrive.
    expect(admitted(registered('sharepoint.list'), sharePointGrant)).toBe(true);
    expect(admitted(registered('files.list'), ['Sites.Read.All'])).toBe(false);
  });
});

describe('D-M2 surface pinning at validation', () => {
  it('the OneDrive list tool refuses a site-drive request before any Graph call', () => {
    const tool = registered('files.list');
    const v = tool.validate({ drive: 'site', siteId: 'site1' }, 0);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.detail).toContain('SharePoint tools');
    expect(tool.validate({}, 0).ok).toBe(true);
    expect(tool.validate({ folderId: 'fld1' }, 0).ok).toBe(true);
  });

  it('the SharePoint list tool requires a site and refuses the personal drive', () => {
    const tool = registered('sharepoint.list');
    expect(tool.validate({}, 0).ok).toBe(false); // no siteId
    expect(tool.validate({ drive: 'personal' }, 0).ok).toBe(false);
    const v = tool.validate({ siteId: 'site1' }, 0);
    expect(v.ok).toBe(true);
    expect(tool.validate({ drive: 'site', siteId: 'site1' }, 0).ok).toBe(true);
  });

  it('the SharePoint read tool requires itemId + siteId; the OneDrive read tool refuses site selectors', () => {
    const sp = registered('sharepoint.read');
    expect(sp.validate({ itemId: 'f1' }, 0).ok).toBe(false);
    expect(sp.validate({ itemId: 'f1', siteId: 'site1' }, 0).ok).toBe(true);
    const od = registered('files.read');
    expect(od.validate({ itemId: 'f1', drive: 'site', siteId: 'site1' }, 0).ok).toBe(false);
    expect(od.validate({ itemId: 'f1' }, 0).ok).toBe(true);
  });
});

describe('D-M2 execution addressing', () => {
  it('the OneDrive list tool addresses the personal drive; the SharePoint list tool addresses the site drive', async () => {
    const seenPersonal: Seen = { urls: [] };
    const personal = createFilesListTool({ surface: 'personal', fetchFn: stubGraph(() => ({ json: listing }), seenPersonal) });
    const outP = await personal.execute({ selector: { drive: 'personal' }, folderId: null, limit: 50 }, deps);
    expect(outP.ok).toBe(true);
    expect(seenPersonal.urls[0]).toContain(`/users/${encodeURIComponent(UPN)}/drive/root/children`);

    const seenSite: Seen = { urls: [] };
    const site = createFilesListTool({ surface: 'site', fetchFn: stubGraph(() => ({ json: listing }), seenSite) });
    const outS = await site.execute({ selector: { drive: 'site', siteId: 'site1' }, folderId: null, limit: 50 }, deps);
    expect(outS.ok).toBe(true);
    expect(seenSite.urls[0]).toContain('/sites/site1/drive/root/children');
  });

  it('the SharePoint read tool fetches item metadata from the site drive', async () => {
    const seen: Seen = { urls: [] };
    const site = createFilesReadTool({
      surface: 'site',
      fetchFn: stubGraph(() => ({ json: { id: 'f1', name: 'a.txt', size: 3, file: { mimeType: 'text/plain' } } }), seen),
    });
    const out = await site.execute({ selector: { drive: 'site', siteId: 'site1' }, itemId: 'f1', includeContent: false }, deps);
    expect(out.ok).toBe(true);
    expect(seen.urls[0]).toContain('/sites/site1/drive/items/f1');
  });
});

describe('unpinned factory (direct consumers)', () => {
  it('keeps the historical combined behaviour: both scopes accepted, both selectors valid', () => {
    const tool = createFilesListTool();
    expect(tool.capability).toBe('files.list');
    expect(tool.acceptedScopes).toEqual(FILES_ACCEPTED_SCOPES);
    expect(tool.validate({ drive: 'site', siteId: 'site1' }, 0).ok).toBe(true);
    expect(tool.validate({}, 0).ok).toBe(true);
  });
});
