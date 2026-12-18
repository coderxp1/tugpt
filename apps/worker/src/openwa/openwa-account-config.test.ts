/**
 * OpenWA account config resolver tests. All sources are MOCKED
 * in-memory fakes — no database, no gateway, no model. The point of
 * the suite is the composition rule that matters commercially: a
 * missing settings row yields automation OFF, and a foreign agent id
 * yields nothing.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  OpenWaAccountConfigResolver,
  type OpenWaAccountConfigSource,
  type OpenWaAccountSettings,
  type OpenWaAccountSettingsStore,
} from './openwa-account-config.js';

const source = (
  overrides: Partial<OpenWaAccountConfigSource> = {}
): OpenWaAccountConfigSource => ({
  loadConnection: vi.fn(async () => ({
    id: 'conn-1',
    organizationId: 'org-1',
    businessProfileId: 'bp-1',
    status: 'active',
    providerConnectionIdentifier: 'sess-1',
  })),
  loadDraftConfig: vi.fn(async () => ({
    businessInstructions: 'We sell flowers.',
    personality: 'warm',
    responseRules: 'no discounts',
    tone: 'friendly',
    maxDraftLength: 800,
  })),
  loadCustomAgent: vi.fn(async () => null),
  loadOrganizationLocale: vi.fn(async () => 'es'),
  ...overrides,
});

const settingsStore = (
  settings: OpenWaAccountSettings | null
): OpenWaAccountSettingsStore => ({ load: vi.fn(async () => settings) });

const resolver = (
  src: OpenWaAccountConfigSource,
  settings: OpenWaAccountSettings | null,
  identifier: string | null = 'sess-1'
) =>
  new OpenWaAccountConfigResolver({
    source: src,
    settings: settingsStore(settings),
    resolveConnectionIdentifier: async () => identifier,
  });

describe('OpenWaAccountConfigResolver', () => {
  it('drops unknown sessions', async () => {
    const r = await resolver(source(), null, null).resolveSession('nope');
    expect(r).toEqual({ resolved: false, reason: 'session_unknown' });
  });

  it('drops sessions whose connection is not active', async () => {
    const src = source({
      loadConnection: vi.fn(async () => ({
        id: 'conn-1',
        organizationId: 'org-1',
        businessProfileId: 'bp-1',
        status: 'disconnected',
        providerConnectionIdentifier: 'sess-1',
      })),
    });
    const r = await resolver(src, null).resolveSession('sess-1');
    expect(r).toEqual({ resolved: false, reason: 'connection_inactive' });
  });

  it('applies SAFE DEFAULTS when the account has no settings row', async () => {
    const r = await resolver(source(), null).resolveSession('sess-1');
    expect(r.resolved).toBe(true);
    if (!r.resolved) return;
    expect(r.config.automationEnabled).toBe(false);
    expect(r.config.groupRepliesEnabled).toBe(false);
    expect(r.config.assignedAgentId).toBeNull();
    expect(r.config.draftConfig.businessInstructions).toBe('We sell flowers.');
    expect(r.config.draftConfig.locale).toBe('es');
    expect(r.config.maxAutomatedChain).toBeGreaterThan(0);
  });

  it('applies explicit organization settings, including the automation switch', async () => {
    const r = await resolver(source(), {
      automationEnabled: true,
      groupRepliesEnabled: true,
      languagePreference: 'en',
      maxAutomatedRepliesPerHour: 5,
    }).resolveSession('sess-1');
    expect(r.resolved).toBe(true);
    if (!r.resolved) return;
    expect(r.config.automationEnabled).toBe(true);
    expect(r.config.groupRepliesEnabled).toBe(true);
    expect(r.config.draftConfig.locale).toBe('en');
    expect(r.config.maxAutomatedRepliesPerHour).toBe(5);
  });

  it('uses the assigned agent instructions and model when the agent is in-org', async () => {
    const src = source({
      loadCustomAgent: vi.fn(async () => ({
        instructions: 'You are the sales agent.',
        modelKey: 'agent-model',
      })),
    });
    const r = await resolver(src, { assignedAgentId: 'agent-1' }).resolveSession('sess-1');
    expect(r.resolved).toBe(true);
    if (!r.resolved) return;
    expect(r.config.assignedAgentId).toBe('agent-1');
    expect(r.config.assignedModelKey).toBe('agent-model');
    expect(r.config.draftConfig.businessInstructions).toBe('You are the sales agent.');
  });

  it('ignores an agent id that does not resolve inside the organization', async () => {
    const src = source({ loadCustomAgent: vi.fn(async () => null) });
    const r = await resolver(src, { assignedAgentId: 'foreign-agent' }).resolveSession(
      'sess-1'
    );
    expect(r.resolved).toBe(true);
    if (!r.resolved) return;
    expect(r.config.assignedAgentId).toBeNull();
    expect(r.config.draftConfig.businessInstructions).toBe('We sell flowers.');
  });

  it('an explicit account model override wins over the agent model', async () => {
    const src = source({
      loadCustomAgent: vi.fn(async () => ({
        instructions: 'agent',
        modelKey: 'agent-model',
      })),
    });
    const r = await resolver(src, {
      assignedAgentId: 'agent-1',
      assignedModelKey: 'account-model',
    }).resolveSession('sess-1');
    expect(r.resolved).toBe(true);
    if (!r.resolved) return;
    expect(r.config.assignedModelKey).toBe('account-model');
  });
});
