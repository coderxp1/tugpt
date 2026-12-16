// @vitest-environment jsdom
/** M4 Chat: @ button, picker search/grouping/count, stored tool results, readable chips, Spanish. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
// A1-M4 resolved (2026-12-10): ChatWorkspace was removed in RC2; these scenarios now render the
// Workspace ChatView (inside ThreadsProvider, thread opened via the /workspace/c/<id> route),
// which is where the @ picker, stored tool results and mention chips actually live.
const nav = vi.hoisted(() => ({ path: '/workspace', search: '' }));
vi.mock('next/navigation', () => ({ usePathname: () => nav.path, useSearchParams: () => new URLSearchParams(nav.search) }));
import { ChatView } from './ChatView';
import { ThreadsProvider } from '@/components/workspace/ThreadsProvider';
import type { PublicModel, Thread } from './types';
import { matchCapabilities, type Capability } from './MentionPicker';
import { ToolResult } from './ToolResult';
import { I18nProvider } from '@/i18n/provider';
import { parseStoredToolResult } from '@/lib/connect-ui/chat-errors';

const ok = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
const cap = (over: Partial<Capability>): Capability => ({ capabilityKey: 'calendar.find_availability', providerKey: 'google', providerName: 'Google Calendar', description: 'Find free time', permissionClass: 'read', state: 'connected', toolAvailable: true, ...over });
const CAPS: Capability[] = [
  cap({ providerKey: 'microsoft', providerName: 'Outlook', description: 'Find free time in Outlook', state: 'requires_connection' }),
  cap({}),
  cap({ providerKey: 'mcp', providerName: 'Ticket server', capabilityKey: 'mcp.create_ticket', description: 'Create a support ticket', toolAvailable: false, unavailableReason: 'MCP_CHAT_EXECUTION_OFF' }),
];
const verified: PublicModel[] = [{ key: 'scout', label: 'TuGPT Scout', description: 'Private model', private: true, toolCalling: true }];

let messagesBody: unknown = null;
const THREAD_ID = 'a0000000-0000-4000-8000-000000000001';
const renderChat = (threads: Thread[] = []) =>
  render(<ThreadsProvider initialThreads={threads}><ChatView models={verified} uploadScope="test-owner" /></ThreadsProvider>);
beforeEach(() => {
  nav.path = '/workspace'; nav.search = ''; sessionStorage.clear(); localStorage.clear();
  Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo;
  messagesBody = null;
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => { f(0); return 0; });
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    const u = String(url);
    if (u.endsWith('/capabilities')) return ok({ capabilities: CAPS });
    if (messagesBody && /^\/api\/v1\/chat\/threads\/[^/]+$/.test(u)) return ok(messagesBody);
    return ok({ threads: [] });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('matchCapabilities', () => {
  it('matches provider name, description and key, every word, ignoring case and accents; ready apps first', () => {
    expect(matchCapabilities(CAPS, 'ticket', true).map((c) => c.providerName)).toEqual(['Ticket server']);
    expect(matchCapabilities(CAPS, 'free outlook', true).map((c) => c.providerName)).toEqual(['Outlook']);
    expect(matchCapabilities(CAPS, 'availability', true).map((c) => c.providerName)).toEqual(['Google Calendar', 'Outlook']);
    expect(matchCapabilities([cap({ description: 'Calendario de reuniónes' })], 'REUNIONES', true)).toHaveLength(1);
    expect(matchCapabilities(CAPS, '', true)[0].providerName).toBe('Google Calendar');
  });
});

describe('Chat @ picker', () => {
  it('opens from the @ button (mouse/touch), groups ready vs unavailable, and announces the count', async () => {
    renderChat();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Use an app (@)' }));
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('@');
    const list = await screen.findByRole('listbox', { name: 'Apps you can use' });
    const opts = await within(list).findAllByRole('option');
    expect(opts).toHaveLength(3);
    expect(list.textContent).toMatch(/Ready to use.*Google Calendar.*Not available right now/);
    expect(opts[0].getAttribute('aria-disabled')).toBe('false');
    expect(opts.slice(1).every((o) => o.getAttribute('aria-disabled') === 'true')).toBe(true);
    expect(list.textContent).toContain('running custom tools from chat is switched off');
    expect(screen.getByTestId('picker-count').textContent).toBe('3 apps found; ready to use: 1.');
  });

  it('filters while typing and says what had no match', async () => {
    renderChat();
    await settle();
    const box = screen.getByLabelText('Message');
    fireEvent.change(box, { target: { value: 'hi @tick' } });
    expect(within(await screen.findByRole('listbox')).getAllByRole('option')).toHaveLength(1);
    fireEvent.change(box, { target: { value: 'hi @zzz' } });
    expect(screen.getByTestId('picker-empty').textContent).toContain('No apps match “zzz”.');
    expect(screen.getByTestId('picker-count').textContent).toBe('No apps found.');
  });

  it('attaches with the keyboard and shows the app by name and purpose', async () => {
    renderChat();
    await settle();
    const box = screen.getByLabelText('Message');
    fireEvent.change(box, { target: { value: '@' } });
    await screen.findByRole('listbox');
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(screen.getByLabelText('Attached apps').textContent).toContain('Google Calendar · Find free time');
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});

describe('Stored tool results', () => {
  it('parses exactly what the server writes', () => {
    expect(parseStoredToolResult('Google Calendar responded', 'complete')).toEqual({ provider: 'Google Calendar', ok: true, code: null, approved: false, videoJobId: null, imageJobId: null });
    expect(parseStoredToolResult('Outlook failed: SCOPE_MISSING', 'error')).toEqual({ provider: 'Outlook', ok: false, code: 'SCOPE_MISSING', approved: false, videoJobId: null, imageJobId: null });
    expect(parseStoredToolResult('Integration failed: ERROR', 'error')).toEqual({ provider: null, ok: false, code: 'ERROR', approved: false, videoJobId: null, imageJobId: null });
    expect(parseStoredToolResult('Acme Docs responded (approved call)', 'complete')).toEqual({ provider: 'Acme Docs', ok: true, code: null, approved: true, videoJobId: null, imageJobId: null });
    expect(parseStoredToolResult('TuGPT responded (video job c1111111-1111-4111-8111-111111111111)', 'complete')).toEqual({ provider: 'TuGPT', ok: true, code: null, approved: false, videoJobId: 'c1111111-1111-4111-8111-111111111111', imageJobId: null });
    expect(parseStoredToolResult('TuGPT responded (video job soon)', 'complete').videoJobId).toBeNull();
    expect(parseStoredToolResult('TuGPT responded (image job c2222222-2222-4222-8222-222222222222)', 'complete')).toEqual({ provider: 'TuGPT', ok: true, code: null, approved: false, videoJobId: null, imageJobId: 'c2222222-2222-4222-8222-222222222222' });
    expect(parseStoredToolResult('TuGPT responded (image job soon)', 'complete').imageJobId).toBeNull();
    expect(parseStoredToolResult('something else', 'error').ok).toBe(false);
  });

  it('a failure shows the fix in words, a Connect link when relevant, and the code only in details', () => {
    render(<ToolResult content="Outlook failed: SCOPE_MISSING" status="error" capabilityKey="calendar.find_availability" />);
    const block = screen.getByRole('region', { name: 'Tool result: Outlook' });
    expect(block.getAttribute('data-tool-state')).toBe('failed');
    expect(block.textContent).toContain('Failed');
    expect(block.textContent).not.toContain('Completed');
    expect(block.textContent).toContain('missing a permission');
    expect(within(block).getByRole('link', { name: 'Open Connect' }).getAttribute('href')).toBe('/dashboard/connect');
    expect(block.querySelector('details')?.textContent).toContain('SCOPE_MISSING');
    expect(block.querySelector('details')?.textContent).toContain('No output was used');
  });

  it('a stopped run is reported as not run, never as failed, and offers no fix', () => {
    render(<ToolResult content="Google Calendar failed: TIMEOUT" status="stopped" capabilityKey="calendar.find_availability" />);
    const block = screen.getByRole('region', { name: 'Tool result: Google Calendar' });
    expect(block.getAttribute('data-tool-state')).toBe('not_run');
    expect(block.textContent).toContain('was stopped');
    expect(block.textContent).not.toContain('did not complete');
    // The persisted facts stay visible in the details even so.
    expect(block.querySelector('details')?.textContent).toContain('TIMEOUT');
  });

  it('an approved call says it was approved before it ran', () => {
    render(<ToolResult content="Acme Docs responded (approved call)" status="complete" capabilityKey={null} />);
    const block = screen.getByRole('region', { name: 'Tool result: Acme Docs' });
    expect(block.getAttribute('data-tool-state')).toBe('completed');
    expect(block.querySelector('details')?.textContent).toContain('Approved before it ran');
  });

  it('a success never claims to show output it does not have', () => {
    render(<ToolResult content="Google Calendar responded" status="complete" capabilityKey={null} />);
    const block = screen.getByRole('region', { name: 'Tool result: Google Calendar' });
    expect(block.textContent).toContain('Completed');
    expect(block.textContent).toContain('returned a result');
    expect(block.querySelector('details')?.textContent).toContain('does not keep the raw tool output');
    expect(block.querySelector('details')?.textContent).toContain('Custom tool (MCP)');
  });

  it('a reloaded chat shows tool blocks and readable mention chips', async () => {
    messagesBody = { thread: { id: THREAD_ID, title: 'Plan', modelKey: 'scout', updatedAt: '2026-11-15T09:00:00Z' }, messages: [
      { id: 'm1', role: 'user', content: 'When am I free?', status: 'complete', mentions: [{ capability: 'calendar.find_availability', provider: 'google' }], capabilityKey: null },
      { id: 'm2', role: 'tool', content: 'Google Calendar failed: PROVIDER_UNAVAILABLE', status: 'error', mentions: [], capabilityKey: 'calendar.find_availability' },
    ] };
    nav.path = `/workspace/c/${THREAD_ID}`;
    renderChat([{ id: THREAD_ID, title: 'Plan', modelKey: 'scout', updatedAt: '2026-11-15T09:00:00Z' }]);
    const block = await screen.findByRole('region', { name: 'Tool result: Google Calendar' });
    expect(block.textContent).toContain('could not be reached');
    expect(block.textContent).not.toContain('Outlook');
    expect(block.querySelector('details')?.textContent).toContain('Find free time');
    expect(screen.getByRole('article', { name: 'You' }).textContent).toContain('@Google Calendar · Find free time');
  });
});

describe('Chat in Spanish', () => {
  it('renders the workspace, picker and tool result with no English UI text', async () => {
    render(<I18nProvider locale="es"><ThreadsProvider initialThreads={[]}><ChatView models={verified} uploadScope="test-owner" /></ThreadsProvider></I18nProvider>);
    await settle();
    expect(screen.getByRole('heading', { level: 1, name: 'Nuevo chat' })).toBeTruthy();
    expect(screen.getByRole('heading', { level: 2, name: /^(Buenos días|Buenas tardes|Buenas noches)$/ })).toBeTruthy();
    expect(screen.getByText('¿En qué trabajamos hoy?')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Enviar' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Usar una app (@)' }));
    const list = await screen.findByRole('listbox', { name: 'Apps que puede usar' });
    expect(list.textContent).toContain('Listas para usar');
    expect(list.textContent).toContain('Conéctela primero');
    expect(screen.getByTestId('picker-count').textContent).toBe('3 apps encontradas; listas para usar: 1.');
    const ui = document.body.textContent ?? '';
    for (const en of ['Send', 'Ready to use', 'Connect first', 'Your chats', 'Enter to send', 'New chat', 'Good morning', 'Good afternoon', 'Good evening']) expect(ui).not.toContain(en);
    expect(ui).not.toMatch(/\bModel\b/);
    cleanup();
    render(<I18nProvider locale="es"><ToolResult content="Outlook failed: SCOPE_MISSING" status="error" capabilityKey={null} /></I18nProvider>);
    const block = screen.getByRole('region', { name: 'Resultado de herramienta: Outlook' });
    expect(block.textContent).toContain('Fallida');
    expect(block.textContent).toContain('Vuelva a conectar la cuenta');
  });
});
