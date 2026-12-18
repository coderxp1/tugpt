// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n/provider';
import type { WhatsAppSuiteState } from '@/lib/whatsapp-suite/contract';
import { DevWhatsAppGateway } from '@/lib/whatsapp-suite/dev-gateway';
import { WhatsAppSuite } from './WhatsAppSuite';

afterEach(() => cleanup());

async function previewState(): Promise<WhatsAppSuiteState> {
  const gw = new DevWhatsAppGateway();
  const [accounts, options, conversations] = await Promise.all([
    gw.listAccounts(),
    gw.configOptions(),
    gw.listConversations(),
  ]);
  return { mode: 'preview', accounts, options, conversations };
}

const unavailableState: WhatsAppSuiteState = {
  mode: 'unavailable',
  accounts: [],
  options: { models: [], agents: [], knowledge: [], languages: [], timezones: [] },
  conversations: [],
};

describe('WhatsAppSuite', () => {
  it('labels the preview as development sample data, never a live connection', async () => {
    render(<I18nProvider locale="en"><WhatsAppSuite state={await previewState()} role="owner" /></I18nProvider>);
    expect(screen.getByTestId('wa-dev-banner')).toBeTruthy();
    expect(screen.getAllByText('In development').length).toBeGreaterThan(0);
    // Sample account status is labelled as a sample, not "Connected".
    expect(screen.getByText('Connected (sample)')).toBeTruthy();
  });

  it('lists multiple numbers and defaults automatic responses to OFF in the config form', async () => {
    render(<I18nProvider locale="en"><WhatsAppSuite state={await previewState()} role="owner" /></I18nProvider>);
    expect(screen.getByTestId('wa-account-dev-account-sales')).toBeTruthy();
    expect(screen.getByTestId('wa-account-dev-account-support')).toBeTruthy();
    const row = screen.getByTestId('wa-account-dev-account-sales');
    fireEvent.click(within(row).getByRole('button', { name: 'Configure' }));
    const form = screen.getByTestId('wa-config-dev-account-sales');
    const auto = within(form).getByLabelText(/Automatic responses/) as HTMLInputElement;
    expect(auto.checked).toBe(false);
    // Per-account assignment controls exist: model, agent, knowledge, language, hours, takeover.
    expect(within(form).getByLabelText(/Assigned AI model/)).toBeTruthy();
    expect(within(form).getByLabelText(/Assigned TuGPT agent/)).toBeTruthy();
    expect(within(form).getByLabelText(/Company knowledge/)).toBeTruthy();
    expect(within(form).getByLabelText(/Reply language/)).toBeTruthy();
    expect(within(form).getByLabelText(/Human takeover/) as HTMLInputElement).toBeTruthy();
  });

  it('shows the QR connect state with the sample caption and the unofficial-gateway risk disclosure', async () => {
    render(<I18nProvider locale="en"><WhatsAppSuite state={await previewState()} role="owner" /></I18nProvider>);
    fireEvent.click(screen.getByTestId('wa-tab-connect'));
    fireEvent.click(screen.getByRole('button', { name: 'Show QR code' }));
    expect(await screen.findByTestId('wa-qr')).toBeTruthy();
    expect(screen.getByText(/Sample QR code \(development preview\)/)).toBeTruthy();
    expect(screen.getByTestId('wa-risk').textContent).toMatch(/unofficial WhatsApp gateway/);
  });

  it('inbox: manual composer cannot send (outbound disabled, explained) and drafts are review-only', async () => {
    render(<I18nProvider locale="en"><WhatsAppSuite state={await previewState()} role="admin" /></I18nProvider>);
    fireEvent.click(screen.getByTestId('wa-tab-inbox'));
    const send = screen.getByRole('button', { name: 'Send reply' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    expect(screen.getByText(/Sending WhatsApp messages is disabled in TuGPT/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Ask the agent for a draft' }));
    const draft = await screen.findByTestId('wa-draft');
    expect(draft.textContent).toMatch(/review/i);
    // The sample conversation with a manual reply shows human takeover is active.
    expect(screen.getByText(/Human takeover is active/)).toBeTruthy();
  });

  it('analytics shows an honest empty state and no figures', async () => {
    render(<I18nProvider locale="en"><WhatsAppSuite state={await previewState()} role="owner" /></I18nProvider>);
    fireEvent.click(screen.getByTestId('wa-tab-analytics'));
    const panel = screen.getByTestId('wa-analytics');
    expect(within(panel).getByTestId('wa-analytics-empty')).toBeTruthy();
    expect(panel.textContent).not.toMatch(/\d+\s*(messages|conversations handled)/i);
  });

  it('unavailable mode shows no accounts and no working connect action', async () => {
    render(<I18nProvider locale="en"><WhatsAppSuite state={unavailableState} role="owner" /></I18nProvider>);
    expect(screen.queryByTestId('wa-dev-banner')).toBeNull();
    expect(screen.getByTestId('wa-accounts-empty')).toBeTruthy();
    fireEvent.click(screen.getByTestId('wa-tab-connect'));
    const start = screen.getByRole('button', { name: 'Show QR code' }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
  });

  it('settings are organized into Account, AI Configuration, Knowledge, Automation and Business Hours sections', async () => {
    render(<I18nProvider locale="en"><WhatsAppSuite state={await previewState()} role="owner" /></I18nProvider>);
    const row = screen.getByTestId('wa-account-dev-account-sales');
    fireEvent.click(within(row).getByRole('button', { name: 'Configure' }));
    const form = screen.getByTestId('wa-config-dev-account-sales');
    for (const id of ['account', 'ai', 'knowledge', 'automation', 'hours']) {
      expect(within(form).getByTestId(`wa-config-section-${id}`)).toBeTruthy();
    }
    expect(within(form).getByText('Account')).toBeTruthy();
    expect(within(form).getByText('AI Configuration')).toBeTruthy();
    expect(within(form).getByText('Knowledge')).toBeTruthy();
    expect(within(form).getByText('Automation')).toBeTruthy();
    expect(within(form).getByText('Business Hours')).toBeTruthy();
    // Automation default OFF still asserted inside its section.
    const automation = within(form).getByTestId('wa-config-section-automation');
    expect((within(automation).getByLabelText(/Automatic responses/) as HTMLInputElement).checked).toBe(false);
    expect(within(automation).getByLabelText(/Human takeover/)).toBeTruthy();
    // Business Hours carries timezone + working days alongside start/end.
    const hours = within(form).getByTestId('wa-config-section-hours');
    const tz = within(hours).getByLabelText(/Organization time zone/) as HTMLSelectElement;
    expect(tz.value).toBe('Europe/Madrid');
    expect((within(hours).getByLabelText('Mon') as HTMLInputElement).checked).toBe(true);
    expect((within(hours).getByLabelText('Sat') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(hours).getByLabelText('Sat'));
    expect((within(hours).getByLabelText('Sat') as HTMLInputElement).checked).toBe(true);
    expect(within(hours).getByLabelText(/From/)).toBeTruthy();
    expect(within(hours).getByLabelText(/Until/)).toBeTruthy();
  });

  it('mobile inbox: ONE consolidated notice, not the repeated development warnings', async () => {
    render(<I18nProvider locale="en"><WhatsAppSuite state={await previewState()} role="owner" /></I18nProvider>);
    fireEvent.click(screen.getByTestId('wa-tab-inbox'));
    expect(screen.getAllByTestId('wa-inbox-notice')).toHaveLength(1);
    expect(screen.getByTestId('wa-inbox-notice').textContent).toMatch(/Development preview/);
    // The stacked suite-level warnings are not repeated on the inbox.
    expect(screen.queryByTestId('wa-dev-banner')).toBeNull();
  });

  it('mobile inbox: search filters, unread and ownership indicators, detail navigation with disabled Send', async () => {
    render(<I18nProvider locale="en"><WhatsAppSuite state={await previewState()} role="admin" /></I18nProvider>);
    fireEvent.click(screen.getByTestId('wa-tab-inbox'));
    // Previews: name, snippet, time, unread badge, ownership chip.
    const first = screen.getByTestId('wa-conv-dev-conversation-1');
    expect(first.textContent).toContain('Lucía Ferrer (sample)');
    expect(first.textContent).toContain('08:15');
    expect(screen.getByTestId('wa-unread-dev-conversation-1').textContent).toBe('2');
    expect(screen.getByTestId('wa-owner-dev-conversation-1').textContent).toMatch(/Human/);
    expect(screen.getByTestId('wa-owner-dev-conversation-2').textContent).toMatch(/AI agent/);
    // Account selection filters the list.
    fireEvent.change(screen.getByTestId('wa-inbox-account-filter'), { target: { value: 'dev-account-support' } });
    expect(screen.queryByTestId('wa-conv-dev-conversation-1')).toBeNull();
    fireEvent.change(screen.getByTestId('wa-inbox-account-filter'), { target: { value: 'all' } });
    // Search filters by contact name / message text.
    fireEvent.change(screen.getByTestId('wa-inbox-search'), { target: { value: 'Markus' } });
    expect(screen.queryByTestId('wa-conv-dev-conversation-1')).toBeNull();
    expect(screen.getByTestId('wa-conv-dev-conversation-2')).toBeTruthy();
    fireEvent.change(screen.getByTestId('wa-inbox-search'), { target: { value: 'zzzz-nothing' } });
    expect(screen.getByTestId('wa-inbox-no-results')).toBeTruthy();
    fireEvent.change(screen.getByTestId('wa-inbox-search'), { target: { value: '' } });
    // Selecting a conversation opens its dedicated detail view; Back returns.
    fireEvent.click(screen.getByTestId('wa-conv-dev-conversation-2'));
    const detail = screen.getByTestId('wa-conversation-detail');
    expect(detail.getAttribute('data-detail-open')).toBe('true');
    expect(within(detail).getByText('Markus Vogel (sample)')).toBeTruthy();
    const send = within(detail).getByRole('button', { name: 'Send reply' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    expect(within(detail).getByText(/Sending WhatsApp messages is disabled in TuGPT/)).toBeTruthy();
    fireEvent.click(within(detail).getByTestId('wa-inbox-back'));
    expect(screen.getByTestId('wa-conversation-detail').getAttribute('data-detail-open')).toBe('false');
  });

  it('renders the team permissions table in the organization role shape', async () => {
    render(<I18nProvider locale="en"><WhatsAppSuite state={await previewState()} role="owner" /></I18nProvider>);
    const perms = screen.getByTestId('wa-permissions');
    expect(within(perms).getByText('Connect or disconnect numbers')).toBeTruthy();
    expect(within(perms).getByText(/Your role:/)).toBeTruthy();
  });
});
