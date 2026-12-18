// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
const gate = vi.hoisted(() => ({ enabled: true }));
vi.mock('@/lib/workspace/agents', async (load) => ({ ...await load<object>(), get agentsApiAvailable() { return gate.enabled; } }));
import { AgentMenu } from './AgentMenu';

const agent = {
  id: 'a1', name: 'Shipping helper', description: 'Approved shipping advice', instructions: '',
  modelKey: null, starters: [], collectionIds: [], visibility: 'organization',
  ownedByMe: true, canEdit: true, canDelete: true, version: 1, tools: [], disabled: false,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => { gate.enabled = true; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('AgentMenu custom-agent selection', () => {
  it('lists the caller\u2019s custom agents and links each to a new agent chat', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ agents: [agent] })));
    render(<AgentMenu disabled={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent: TuGPT Assistant' }));
    const panel = screen.getByRole('group', { name: 'Agents' });
    expect(panel.textContent).toContain('TuGPT Assistant');
    const pick = await within(panel).findByRole('link', { name: /Shipping helper/ });
    expect(pick.getAttribute('href')).toBe('/workspace?agent=a1');
    expect(panel.textContent).not.toContain('Custom agents are not available yet.');
  });

  it('a disabled agent is not offered for selection', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ agents: [{ ...agent, disabled: true }] })));
    render(<AgentMenu disabled={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent: TuGPT Assistant' }));
    const panel = screen.getByRole('group', { name: 'Agents' });
    await within(panel).findByText('TuGPT Assistant');
    expect(within(panel).queryByRole('link', { name: /Shipping helper/ })).toBeNull();
    expect(panel.textContent).not.toContain('Shipping helper');
  });

  it('says custom agents could not be loaded instead of listing nothing silently', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'STORE_UNAVAILABLE' }, 503)));
    render(<AgentMenu disabled={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent: TuGPT Assistant' }));
    expect(await screen.findByText('Custom agents could not be loaded.')).toBeTruthy();
  });

  it('with the kill switch off, lists nothing and says custom agents are not available', async () => {
    gate.enabled = false;
    const fetchFn = vi.fn(async () => json({ agents: [agent] }));
    vi.stubGlobal('fetch', fetchFn);
    render(<AgentMenu disabled={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Agent: TuGPT Assistant' }));
    const panel = screen.getByRole('group', { name: 'Agents' });
    expect(panel.textContent).toContain('Custom agents are not available yet.');
    expect(within(panel).queryByRole('link', { name: /Shipping helper/ })).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
