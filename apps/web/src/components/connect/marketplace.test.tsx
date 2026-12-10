// @vitest-environment jsdom
import { afterEach, describe, expect, it as baseIt, vi } from 'vitest';

// Each render mounts the full marketplace (21 catalogue cards + the real
// ProviderActions); in this sandbox that exceeds the 5s default test budget
// under load, so every test here gets the same headroom other slow suites use.
const it = (name: string, fn: () => void) => baseIt(name, fn, 20000);
import { existsSync } from 'node:fs';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n/provider';
import { Marketplace, type MarketplaceProviderData } from './Marketplace';
import { ProviderActions } from './ProviderActions';
import { COMING_SOON, LOGO_ASSETS, PROVIDER_BRAND, PROVIDER_CATEGORY } from '@/lib/connect-ui/catalogue';

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }));
afterEach(() => cleanup());

const CAP = { capabilityKey: 'calendar.find_availability', label: 'Find free/busy windows in a connected calendar', permissionClass: 'read', inChat: true };

const googleConnected: MarketplaceProviderData = {
  key: 'google', name: 'Google', known: 'google', state: 'connected',
  brand: PROVIDER_BRAND.google, category: PROVIDER_CATEGORY.google,
  blurb: 'Your Google Workspace calendar, so TuGPT can help you plan meetings in Chat.',
  caps: [CAP], later: 'Gmail and Google Drive are not part of TuGPT yet.', how: null,
  next: 'Type @ in Chat to use it.', noChatList: null,
  actions: <ProviderActions provider="google" state="connected" canManage start="available" disconnect="available" />,
};
const microsoftAvailable: MarketplaceProviderData = {
  key: 'microsoft', name: 'Microsoft 365', known: 'microsoft', state: 'requires_connection',
  brand: PROVIDER_BRAND.microsoft, category: PROVIDER_CATEGORY.microsoft,
  blurb: 'Your Outlook calendar, so TuGPT can help you plan meetings in Chat.',
  caps: [{ ...CAP, label: 'Check availability in an Outlook calendar' }], later: 'Outlook mail and OneDrive are not part of TuGPT yet.',
  how: ['An owner or admin selects Connect.', 'You sign in on Microsoft 365’s own page.', 'Disconnect here later.'],
  next: 'Not connected.', noChatList: null,
  actions: <ProviderActions provider="microsoft" state="requires_connection" canManage start="available" disconnect="available" />,
};

const renderMarket = (providers: readonly MarketplaceProviderData[], locale: 'en' | 'es' = 'en') =>
  render(<I18nProvider locale={locale}><Marketplace providers={providers} /></I18nProvider>);

describe('Marketplace', () => {
  it('puts the Connected section before Available, with the connected provider inside it', () => {
    renderMarket([microsoftAvailable, googleConnected]);
    const connected = screen.getByRole('heading', { name: 'Connected' });
    const available = screen.getByRole('heading', { name: 'Available' });
    expect(connected.compareDocumentPosition(available) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const section = connected.closest('section')!;
    expect(within(section).getByRole('heading', { name: 'Google' })).toBeTruthy();
    expect(within(section).queryByRole('heading', { name: 'Microsoft 365' })).toBeNull();
    // The connected card keeps its real actions: Use in Chat + Disconnect for managers.
    expect(within(section).getByRole('link', { name: 'Use in Chat' })).toBeTruthy();
    expect(within(section).getByRole('button', { name: 'Disconnect…' })).toBeTruthy();
  });

  it('keeps the registry gating on the Available card: a real Connect link to the start route', () => {
    renderMarket([microsoftAvailable]);
    const link = screen.getByRole('link', { name: 'Connect Microsoft 365' });
    expect(link.getAttribute('href')).toBe('/api/v1/connect/microsoft/start');
  });

  it('filters by provider name, capability label and coming-soon product name', () => {
    renderMarket([googleConnected, microsoftAvailable]);
    const search = screen.getByLabelText('Search integrations');
    fireEvent.change(search, { target: { value: 'free/busy' } });
    expect(document.querySelector('[data-provider="google"]')).toBeTruthy();
    expect(document.querySelector('[data-provider="microsoft"]')).toBeNull();
    fireEvent.change(search, { target: { value: 'gmail' } });
    expect(screen.getByTestId('coming-soon-gmail')).toBeTruthy();
    expect(document.querySelector('[data-provider="google"]')).toBeNull();
    fireEvent.change(search, { target: { value: 'no-such-thing' } });
    expect(screen.getByText(/No integrations match/)).toBeTruthy();
  });

  it('groups coming-soon products under their category headings', () => {
    renderMarket([]);
    const soon = screen.getByTestId('market-coming-soon');
    for (const cat of ['Google Workspace', 'Microsoft 365', 'Collaboration and knowledge', 'CRM', 'Development']) {
      expect(within(soon).getByRole('heading', { name: cat })).toBeTruthy();
    }
    const crm = within(soon).getByRole('heading', { name: 'CRM' });
    const salesforce = screen.getByTestId('coming-soon-salesforce');
    expect(crm.compareDocumentPosition(salesforce) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const dev = within(soon).getByRole('heading', { name: 'Development' });
    expect(crm.compareDocumentPosition(dev) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(soon).getByTestId('coming-soon-slack')).toBeTruthy();
    expect(within(soon).getByTestId('coming-soon-github')).toBeTruthy();
  });

  it('a coming-soon provider renders no connect action of any kind', () => {
    renderMarket([microsoftAvailable]);
    const soon = screen.getByTestId('market-coming-soon');
    expect(within(soon).queryAllByRole('link')).toHaveLength(0);
    expect(within(soon).queryByRole('button', { name: /connect/i })).toBeNull();
    expect(soon.querySelector('a[href*="/api/v1/connect"]')).toBeNull();
    // Every planned card carries the honest Coming soon state instead.
    expect(within(soon).getAllByText('Coming soon').length).toBeGreaterThanOrEqual(19);
  });

  it('shows permissions and connection level in the details panel only after expanding it', () => {
    renderMarket([googleConnected]);
    expect(screen.queryByText('Read only')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByText('Find free/busy windows in a connected calendar')).toBeTruthy();
    expect(screen.getByText('Read only')).toBeTruthy();
    expect(screen.getByText(/Connection level: organization/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Hide details' }));
    expect(screen.queryByText('Read only')).toBeNull();
  });

  it('with zero registry providers there are no provider cards, but the planned catalogue still shows', () => {
    renderMarket([]);
    expect(document.querySelector('[data-provider]')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Connected' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Available' })).toBeNull();
    expect(screen.getByTestId('market-coming-soon')).toBeTruthy();
  });

  it('renders the official logo asset for providers that have one, the wordmark tile otherwise', () => {
    renderMarket([googleConnected, microsoftAvailable]);
    const google = document.querySelector('[data-provider="google"]')!;
    expect(google.querySelector('img')?.getAttribute('src')).toBe('/brands/google.svg');
    const microsoft = document.querySelector('[data-provider="microsoft"]')!;
    expect(microsoft.querySelector('img')?.getAttribute('src')).toBe('/brands/microsoft.svg');
    // Coming-soon products with a permitted official asset render it too.
    const jira = screen.getByTestId('coming-soon-jira');
    expect(jira.querySelector('img')?.getAttribute('src')).toBe('/brands/jira.svg');
    const github = screen.getByTestId('coming-soon-github');
    expect(github.querySelector('img')?.getAttribute('src')).toBe('/brands/github.svg');
    // Providers whose brand guidelines require written permission for logo
    // use (Salesforce, Slack, HubSpot — see public/brands/README.md), or
    // that publish no third-party asset (Notion, GitLab), keep the
    // brand-colour wordmark tile and render no logo image.
    for (const id of ['slack', 'salesforce', 'hubspot', 'notion', 'gitlab']) {
      expect(screen.getByTestId(`coming-soon-${id}`).querySelector('img')).toBeNull();
    }
    expect(within(screen.getByTestId('coming-soon-slack')).getByRole('img', { name: 'Slack' })).toBeTruthy();
  });

  it('every registered logo asset names a catalogue entry and exists in public/', () => {
    const known = new Set<string>([...Object.keys(PROVIDER_BRAND), ...COMING_SOON.map((e) => e.id)]);
    for (const [id, asset] of Object.entries(LOGO_ASSETS)) {
      expect(known.has(id)).toBe(true);
      expect(asset).toBe(`/brands/${id}.svg`);
      // NodeURL, not the jsdom global: the path must resolve on disk
      // relative to this test file (src/components/connect → apps/web).
      const file = fileURLToPath(new NodeURL(`../../../public${asset}`, import.meta.url));
      expect(existsSync(file)).toBe(true);
    }
    // The providers with permitted official assets are actually registered.
    for (const id of ['google', 'microsoft', 'gmail', 'jira', 'confluence', 'github', 'zoho', 'odoo']) {
      expect(LOGO_ASSETS[id]).toBe(`/brands/${id}.svg`);
    }
  });

  it('renders the coming-soon state fully in Spanish', () => {
    renderMarket([], 'es');
    const slack = screen.getByTestId('coming-soon-slack');
    expect(within(slack).getByText('Próximamente')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Próximamente' })).toBeTruthy();
    expect(screen.queryByText('Coming soon')).toBeNull();
  });
});
