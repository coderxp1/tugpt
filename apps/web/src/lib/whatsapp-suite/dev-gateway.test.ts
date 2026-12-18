import { describe, expect, it } from 'vitest';
import { DevWhatsAppGateway, DEV_ACCOUNTS } from './dev-gateway';
import { getWhatsAppSuiteState } from './gateway.server';

describe('DevWhatsAppGateway (development adapter behind the provider boundary)', () => {
  it('labels itself as development, never as a real gateway', async () => {
    const gw = new DevWhatsAppGateway();
    expect(gw.kind).toBe('development');
  });

  it('defaults automatic responses to OFF on every fixture account', async () => {
    const gw = new DevWhatsAppGateway();
    const accounts = await gw.listAccounts();
    expect(accounts.length).toBeGreaterThan(0);
    for (const a of accounts) expect(a.config.autoResponses).toBe(false);
  });

  it('carries organization timezone and working days in the per-account config state', async () => {
    const gw = new DevWhatsAppGateway();
    const accounts = await gw.listAccounts();
    for (const a of accounts) {
      expect(a.config.timezone).toBe('Europe/Madrid');
      expect(a.config.workingDays).toEqual([1, 2, 3, 4, 5]);
    }
    const options = await gw.configOptions();
    expect(options.timezones.map((o) => o.id)).toContain('Europe/Madrid');
    // Round-trips through saveConfig like every other config field.
    const [a] = accounts;
    const saved = await gw.saveConfig(a.id, { ...a.config, timezone: 'UTC', workingDays: [1, 3, 5] });
    expect(saved.config.timezone).toBe('UTC');
    expect(saved.config.workingDays).toEqual([1, 3, 5]);
  });

  it('fixtures carry unread counts for the inbox indicators', async () => {
    const gw = new DevWhatsAppGateway();
    const conversations = await gw.listConversations();
    expect(conversations.every((c) => typeof c.unreadCount === 'number')).toBe(true);
    expect(conversations.some((c) => c.unreadCount > 0)).toBe(true);
  });

  it('refuses to send: outbound WhatsApp is hard-disabled', async () => {
    const gw = new DevWhatsAppGateway();
    const result = await gw.sendManualReply('dev-conversation-1', 'hello');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('WHATSAPP_OUTBOUND_DISABLED');
  });

  it('startConnect returns a sample pairing session in connecting state', async () => {
    const gw = new DevWhatsAppGateway();
    const session = await gw.startConnect();
    expect(session.status).toBe('connecting');
    expect(session.qrPayload).toContain('sample-only');
  });

  it('disconnect and reconnect move only the targeted account', async () => {
    const gw = new DevWhatsAppGateway();
    const first = DEV_ACCOUNTS[0];
    const after = await gw.disconnect(first.id);
    expect(after.status).toBe('disconnected');
    const accounts = await gw.listAccounts();
    expect(accounts.find((a) => a.id === first.id)?.status).toBe('disconnected');
    const back = await gw.reconnect(first.id);
    expect(back.status).toBe('connecting');
  });

  it('saveConfig round-trips per-account settings without touching other accounts', async () => {
    const gw = new DevWhatsAppGateway();
    const [a, b] = await gw.listAccounts();
    const saved = await gw.saveConfig(a.id, { ...a.config, autoResponses: true, language: 'en' });
    expect(saved.config.autoResponses).toBe(true);
    const accounts = await gw.listAccounts();
    expect(accounts.find((x) => x.id === b.id)?.config).toEqual(b.config);
  });
});

describe('getWhatsAppSuiteState', () => {
  it('is unavailable (no accounts, nothing connected) without the dev preview flag', async () => {
    const state = await getWhatsAppSuiteState(undefined, {} as unknown as NodeJS.ProcessEnv);
    expect(state.mode).toBe('unavailable');
    expect(state.accounts).toEqual([]);
    expect(state.conversations).toEqual([]);
  });

  it('serves the labelled preview only with TUGPT_WHATSAPP_DEV_PREVIEW=1', async () => {
    const state = await getWhatsAppSuiteState(undefined, { TUGPT_WHATSAPP_DEV_PREVIEW: '1' } as unknown as NodeJS.ProcessEnv);
    expect(state.mode).toBe('preview');
    expect(state.accounts.length).toBe(DEV_ACCOUNTS.length);
  });
});
