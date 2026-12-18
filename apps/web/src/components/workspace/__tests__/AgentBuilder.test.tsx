// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n/provider';
import { createTranslator } from '@/i18n';
import { AgentsView } from '../AgentsView';
import { agentPermissions } from '@/lib/workspace/agent-permissions';
import { fakeApi } from './fake-api';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const models = [{ key: 'scout', label: 'TuGPT Scout', description: '', private: true, toolCalling: false }];

const savedAgent = {
  id: 'a1', name: 'Shipping helper', description: 'Approved shipping advice',
  instructions: 'Use approved shipping policies.', modelKey: null, capabilityId: null,
  starters: ['What are the rates?'], collectionIds: [], visibility: 'organization',
  ownedByMe: true, canEdit: true, canDelete: true, version: 1, tools: [],
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};

describe('Agent builder', () => {
  it('can be filled in while the Agents API is missing, but cannot save and says why', async () => {
    const api = fakeApi({});
    render(<AgentsView models={models} />);
    await screen.findByText('Custom agents: not available in this workspace yet.');
    fireEvent.click(screen.getByRole('button', { name: 'Preview agent builder' }));
    const dialog = screen.getByRole('dialog', { name: 'New agent' });
    fireEvent.change(within(dialog).getByLabelText(/^Name/), { target: { value: 'Shipping helper' } });
    expect((within(dialog).getByRole('button', { name: 'Create agent' }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(dialog).getByText('Agents cannot be saved here yet.')).toBeTruthy();
    expect(api.calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('creates an agent from an empty Agents API list and posts the C-1 body', async () => {
    const api = fakeApi({
      'GET /api/v1/agents': () => ({ body: { agents: [] } }),
      'POST /api/v1/agents': () => ({ status: 201, body: { agent: savedAgent } }),
    });
    render(<AgentsView models={models} role="owner" />);
    await screen.findByText('No custom agents are shown here.');
    expect(screen.queryByText(/Custom-agent actions are disabled/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Create agent' }));
    const dialog = screen.getByRole('dialog', { name: 'New agent' });
    fireEvent.change(within(dialog).getByLabelText(/^Name/), { target: { value: 'Shipping helper' } });
    fireEvent.change(within(dialog).getByLabelText(/^Instructions/), { target: { value: 'Use approved shipping policies.' } });
    expect((within(dialog).getByRole('button', { name: 'Create agent' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.submit(dialog.querySelector('form')!);
    const post = await vi.waitFor(() => {
      const c = api.calls.find((x) => x.method === 'POST' && x.path === '/api/v1/agents');
      expect(c).toBeTruthy();
      return c!;
    });
    expect(post.body).toMatchObject({ name: 'Shipping helper', instructions: 'Use approved shipping policies.', visibility: 'private', tools: [] });
    expect(await screen.findByText('Agent “Shipping helper” created.')).toBeTruthy();
  });

  it('keeps an incompatible API response from crashing the Workspace or enabling saves', async () => {
    fakeApi({ 'GET /api/v1/agents': () => ({ body: { agents: [{ id: 'a1', name: 'New API agent', conversationStarters: [] }] } }) });
    render(<AgentsView models={models} />);
    await screen.findByText('Custom agents: not available in this workspace yet.');
    fireEvent.click(screen.getByRole('button', { name: 'Preview agent builder' }));
    expect((within(screen.getByRole('dialog')).getByRole('button', { name: 'Create agent' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('offers only connected, chat-available apps as tools and saves the selection', async () => {
    const cap = (over: Record<string, unknown>) => ({
      capabilityKey: 'calendar.find_availability', providerKey: 'google', providerName: 'Google',
      description: 'Find free time', permissionClass: 'read', state: 'connected', toolAvailable: true, ...over,
    });
    const api = fakeApi({
      'GET /api/v1/agents': () => ({ body: { agents: [] } }),
      'GET /api/v1/chat/capabilities': () => ({ body: { capabilities: [
        cap({}),
        cap({ capabilityKey: 'mail.read', providerKey: 'microsoft', providerName: 'Microsoft', description: 'Read mail', state: 'requires_connection' }),
        cap({ capabilityKey: 'docs.read', providerKey: 'google', description: 'Read documents', toolAvailable: false }),
      ] } }),
      'POST /api/v1/agents': () => ({ status: 201, body: { agent: savedAgent } }),
    });
    render(<AgentsView models={models} role="owner" />);
    await screen.findByText('No custom agents are shown here.');
    fireEvent.click(screen.getByRole('button', { name: 'Create agent' }));
    const dialog = screen.getByRole('dialog', { name: 'New agent' });
    const boxes = await within(dialog).findAllByRole('checkbox');
    const byText = (text: string) => boxes.find((b) => (b.closest('label')?.textContent ?? '').includes(text))!;
    expect((byText('Find free time') as HTMLInputElement).disabled).toBe(false);
    expect((byText('Read mail') as HTMLInputElement).disabled).toBe(true);
    expect(within(dialog).getByText(/Connect this app first/)).toBeTruthy();
    expect((byText('Read documents') as HTMLInputElement).disabled).toBe(true);
    expect(within(dialog).getByText(/Not available in chat yet/)).toBeTruthy();
    fireEvent.click(byText('Find free time'));
    fireEvent.change(within(dialog).getByLabelText(/^Name/), { target: { value: 'Shipping helper' } });
    fireEvent.change(within(dialog).getByLabelText(/^Instructions/), { target: { value: 'Use approved shipping policies.' } });
    fireEvent.submit(dialog.querySelector('form')!);
    await vi.waitFor(() => {
      const post = api.calls.find((x) => x.method === 'POST' && x.path === '/api/v1/agents');
      expect(post?.body).toMatchObject({ tools: [{ capability: 'calendar.find_availability', provider: 'google' }] });
    });
  });
});

// With the feature enabled, C-1 responses drive the real permission surface:
// writers manage their own agents, everyone readable can start a chat, and
// viewers can use organization agents but never create or modify them.
describe('enabled C-1 responses drive permissions, not placeholders', () => {
  it.each(['owner', 'admin', 'manager', 'agent', 'viewer'].flatMap((role) => [true, false].map((ownedByMe) => ({ role, ownedByMe }))))('role $role (ownedByMe=$ownedByMe)', async ({ role, ownedByMe }) => {
    const agent = { ...savedAgent, instructions: ownedByMe ? 'Use approved shipping policies.' : '', ownedByMe, canEdit: ownedByMe, canDelete: ownedByMe, version: 3 };
    fakeApi({ 'GET /api/v1/agents': () => ({ body: { agents: [agent] } }) });
    render(<AgentsView models={models} role={role} />);
    const heading = await screen.findByRole('heading', { name: 'Shipping helper' });
    expect(screen.queryByText(/Custom-agent actions are disabled in this workspace/)).toBeNull();
    const card = heading.closest('li')!;
    const perms = agentPermissions(role, agent);
    // Any readable agent can be used: its Start link points at the agent chat flow.
    const start = within(card).getByRole('link', { name: 'Start a chat' });
    expect(start.getAttribute('href')).toBe('/workspace?agent=a1');
    // Management actions exist exactly when the permission hints allow them.
    const hasMenu = within(card).queryByRole('button') !== null;
    expect(hasMenu).toBe(perms.edit || perms.delete);
    // Creating is a writer action; the header button is disabled for viewers.
    const create = screen.getByRole('button', { name: 'Create agent' }) as HTMLButtonElement;
    expect(create.disabled).toBe(!perms.create);
  });
});

it.each(['en', 'es'] as const)('presents the enabled builder in %s with no preview notice', async (locale) => {
  const t = createTranslator(locale);
  fakeApi({ 'GET /api/v1/agents': () => ({ body: { agents: [] } }) });
  render(<I18nProvider locale={locale}><AgentsView models={models} role="owner" /></I18nProvider>);
  const create = await screen.findByRole('button', { name: t('workspace.agents.createButton') });
  expect((create as HTMLButtonElement).disabled).toBe(false);
  expect(screen.queryByText(t('workspace.agents.previewNotice'))).toBeNull();
  fireEvent.click(create);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).queryByText(t('workspace.agents.saveUnavailableBody'))).toBeNull();
});
