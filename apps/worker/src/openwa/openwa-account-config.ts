/**
 * @file openwa-account-config.ts
 * @description Resolves one OpenWA session to its per-account runtime
 * configuration, composing ONLY existing TuGPT sources:
 *
 *   whatsapp_connections   — which organization and business profile
 *                            the connected number belongs to, and its
 *                            status. The organization ALWAYS comes
 *                            from this row.
 *   ai_draft_configs       — the account's business instructions,
 *                            personality, response rules, tone and
 *                            length (the same config the human-review
 *                            draft worker runs with).
 *   custom_agents          — the assigned agent's instructions and
 *                            model, when the account has one. Resolved
 *                            inside the organization: an agent id from
 *                            another tenant resolves to nothing.
 *   organizations.locale   — language fallback (the account's own
 *                            language preference wins when set).
 *   account settings port  — the per-account automation settings
 *                            (master switch, group replies, assigned
 *                            agent/model, language, limits). This is
 *                            the ONE source that does not exist as a
 *                            table yet; see the seam note in
 *                            OPENWA-AI-RUNTIME.md. Until it lands, the
 *                            store returns null and every account gets
 *                            the safe defaults below — automation OFF.
 *
 * SAFE DEFAULTS ARE THE PRODUCT RULE, not a fallback for missing code:
 * automatic responses are disabled by default until the organization
 * explicitly enables them for the account (Paul's direction, §5).
 */

import { DEFAULT_ORGANIZATION_LOCALE, normalizeOrganizationLocale } from '@tugpt/database';
import type { DraftConfig } from '@tugpt/ai-orchestration';
import type {
  OpenWaAccountResolver,
  OpenWaSessionResolution,
} from './openwa-types.js';

/** Per-account automation settings, as the organization sets them. */
export interface OpenWaAccountSettings {
  automationEnabled?: boolean;
  groupRepliesEnabled?: boolean;
  assignedAgentId?: string | null;
  assignedModelKey?: string | null;
  languagePreference?: string | null;
  maxAutomatedRepliesPerHour?: number;
  maxAutomatedChain?: number;
  minAutomatedReplyIntervalSeconds?: number;
  maxAutomatedRepliesPerDay?: number;
}

/**
 * Loads the settings for one connection. Returns null when the account
 * has no settings — which MUST yield the safe defaults, never an error
 * and never automation.
 */
export interface OpenWaAccountSettingsStore {
  load(
    organizationId: string,
    connectionId: string
  ): Promise<OpenWaAccountSettings | null>;
}

/** Settings store for an account with nothing configured. */
export class NullOpenWaAccountSettingsStore implements OpenWaAccountSettingsStore {
  async load(): Promise<OpenWaAccountSettings | null> {
    return null;
  }
}

export const OPENWA_DEFAULT_LIMITS = {
  maxAutomatedRepliesPerHour: 20,
  maxAutomatedChain: 3,
  minAutomatedReplyIntervalSeconds: 30,
  maxAutomatedRepliesPerDay: 100,
} as const;

/** The raw rows the resolver composes. Kept behind an interface so the
 *  composition logic is testable without a database. */
export interface OpenWaAccountConfigSource {
  loadConnection(
    providerConnectionIdentifier: string
  ): Promise<{
    id: string;
    organizationId: string;
    businessProfileId: string;
    status: string;
    providerConnectionIdentifier: string;
  } | null>;
  loadDraftConfig(
    organizationId: string,
    businessProfileId: string
  ): Promise<{
    businessInstructions: string;
    personality: string;
    responseRules: string;
    tone: string;
    maxDraftLength: number;
  } | null>;
  loadCustomAgent(
    organizationId: string,
    agentId: string
  ): Promise<{ instructions: string; modelKey: string | null } | null>;
  loadOrganizationLocale(organizationId: string): Promise<string>;
}

export interface OpenWaAccountResolverDeps {
  source: OpenWaAccountConfigSource;
  settings: OpenWaAccountSettingsStore;
  /**
   * Maps an OpenWA session id to the connection's provider identifier
   * in whatsapp_connections. This mapping belongs to the provider
   * adapter (Agent 2): a session is bound to exactly one connection
   * when the account is linked, and the binding is gateway-side state
   * the adapter owns. Returning null means "unknown session".
   */
  resolveConnectionIdentifier: (sessionId: string) => Promise<string | null>;
}

export class OpenWaAccountConfigResolver implements OpenWaAccountResolver {
  constructor(private deps: OpenWaAccountResolverDeps) {}

  async resolveSession(sessionId: string): Promise<OpenWaSessionResolution> {
    const identifier = await this.deps.resolveConnectionIdentifier(sessionId);
    if (!identifier) {
      return { resolved: false, reason: 'session_unknown' };
    }

    const connection = await this.deps.source.loadConnection(identifier);
    if (!connection) {
      return { resolved: false, reason: 'session_unknown' };
    }
    if (connection.status !== 'active') {
      return { resolved: false, reason: 'connection_inactive' };
    }

    const { organizationId, businessProfileId } = connection;
    const settings =
      (await this.deps.settings.load(organizationId, connection.id)) ?? {};

    // Assigned agent: resolved inside the organization. A foreign or
    // deleted agent id degrades to the plain draft config — it can
    // never pull another tenant's instructions into this account.
    let agent: { instructions: string; modelKey: string | null } | null = null;
    if (settings.assignedAgentId) {
      agent = await this.deps.source.loadCustomAgent(
        organizationId,
        settings.assignedAgentId
      );
    }

    const baseDraft = await this.deps.source.loadDraftConfig(
      organizationId,
      businessProfileId
    );
    const orgLocale = await this.deps.source.loadOrganizationLocale(organizationId);
    const locale = normalizeOrganizationLocale(
      settings.languagePreference ?? orgLocale ?? DEFAULT_ORGANIZATION_LOCALE
    );

    const draftConfig: DraftConfig = {
      // An assigned agent's instructions ARE the account's system
      // instructions; without an agent, the business profile's draft
      // config governs — the same text human-review drafts use.
      businessInstructions: agent?.instructions ?? baseDraft?.businessInstructions ?? '',
      personality: baseDraft?.personality ?? '',
      responseRules: baseDraft?.responseRules ?? '',
      tone: baseDraft?.tone ?? '',
      maxDraftLength: baseDraft?.maxDraftLength ?? 1000,
      locale,
    };

    return {
      resolved: true,
      config: {
        connectionId: connection.id,
        providerConnectionIdentifier: connection.providerConnectionIdentifier,
        organizationId,
        businessProfileId,
        connectionStatus: connection.status,
        automationEnabled: settings.automationEnabled === true,
        groupRepliesEnabled: settings.groupRepliesEnabled === true,
        assignedAgentId: agent ? (settings.assignedAgentId ?? null) : null,
        assignedModelKey: settings.assignedModelKey ?? agent?.modelKey ?? null,
        languagePreference: settings.languagePreference ?? null,
        maxAutomatedRepliesPerHour:
          settings.maxAutomatedRepliesPerHour ?? OPENWA_DEFAULT_LIMITS.maxAutomatedRepliesPerHour,
        maxAutomatedChain:
          settings.maxAutomatedChain ?? OPENWA_DEFAULT_LIMITS.maxAutomatedChain,
        minAutomatedReplyIntervalSeconds:
          settings.minAutomatedReplyIntervalSeconds ??
          OPENWA_DEFAULT_LIMITS.minAutomatedReplyIntervalSeconds,
        maxAutomatedRepliesPerDay:
          settings.maxAutomatedRepliesPerDay ?? OPENWA_DEFAULT_LIMITS.maxAutomatedRepliesPerDay,
        draftConfig,
      },
    };
  }
}
