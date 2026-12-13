// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ChatKnowledge } from './ChatKnowledge';

const THREAD = 'a0000000-0000-4000-8000-000000000001';
const col = (id: string, name: string) => ({
  id, name, description: null, visibility: 'private', ownedByMe: true,
  createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
});
const CARRIER = col('c0000000-0000-4000-8000-000000000001', 'Carrier contracts');
const SAFETY = col('c0000000-0000-4000-8000-000000000002', 'Safety handbook');

const json = (status: number, body: unknown) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

interface StubOpts { linked?: unknown[]; all?: unknown[]; failLinked?: boolean }
function stub({ linked = [], all = [], failLinked = false }: StubOpts) {
  const calls: { method: string; url: string }[] = [];
  const f = vi.fn((url: string, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    calls.push({ method, url: u });
    if (u === `/api/v1/chat/threads/${THREAD}/collections`) {
      if (method === 'GET') return failLinked ? json(404, { error: 'NOT_FOUND' }) : json(200, { collections: linked });
      if (method === 'POST') return json(201, { linked: true });
    }
    if (u.startsWith(`/api/v1/chat/threads/${THREAD}/collections/`) && method === 'DELETE') return json(200, { deleted: true });
    if (u === '/api/v1/library/collections') return json(200, { collections: all });
    return json(404, { error: 'NOT_FOUND' });
  });
  vi.stubGlobal('fetch', f);
  return calls;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('ChatKnowledge', () => {
  it('renders nothing when the thread-collections API is unavailable (no dead control)', async () => {
    stub({ failLinked: true });
    const { container } = render(<ChatKnowledge threadId={THREAD} />);
    await waitFor(() => expect(container.querySelector('details')).toBeNull());
    expect(screen.queryByText('Knowledge')).toBeNull();
  });

  it('shows the linked collections and removes one through the API', async () => {
    const calls = stub({ linked: [CARRIER, SAFETY] });
    render(<ChatKnowledge threadId={THREAD} />);
    expect(await screen.findByText('2 collections linked')).toBeTruthy();
    expect(screen.getByText('Carrier contracts')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Carrier contracts' }));
    await waitFor(() => expect(screen.queryByText('Carrier contracts')).toBeNull());
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith(`/collections/${CARRIER.id}`))).toBe(true);
    expect(screen.getByText('1 collection linked')).toBeTruthy();
  });

  it('links and unlinks from the selection dialog, confirmed by the API', async () => {
    const calls = stub({ linked: [CARRIER], all: [CARRIER, SAFETY] });
    render(<ChatKnowledge threadId={THREAD} />);
    expect(await screen.findByText('1 collection linked')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Select collections' }));
    const carrierBox = await screen.findByRole('checkbox', { name: /Carrier contracts/ });
    const safetyBox = screen.getByRole('checkbox', { name: /Safety handbook/ });
    expect((carrierBox as HTMLInputElement).checked).toBe(true);
    expect((safetyBox as HTMLInputElement).checked).toBe(false);
    fireEvent.click(safetyBox);
    await waitFor(() => expect((screen.getByRole('checkbox', { name: /Safety handbook/ }) as HTMLInputElement).checked).toBe(true));
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/collections'))).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /Carrier contracts/ }));
    await waitFor(() => expect((screen.getByRole('checkbox', { name: /Carrier contracts/ }) as HTMLInputElement).checked).toBe(false));
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith(`/collections/${CARRIER.id}`))).toBe(true);
  });

  it('an organization with no collections gets the honest empty state and a Library link', async () => {
    stub({ linked: [], all: [] });
    render(<ChatKnowledge threadId={THREAD} />);
    expect(await screen.findByText('No collections linked to this chat.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Select collections' }));
    expect(await screen.findByText(/No collections yet\./)).toBeTruthy();
    expect(screen.getAllByRole('link', { name: /Library/ }).length).toBeGreaterThan(0);
  });
});
