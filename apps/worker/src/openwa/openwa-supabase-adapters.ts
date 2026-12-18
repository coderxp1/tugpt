/**
 * @file openwa-supabase-adapters.ts
 * @description Supabase implementations of the OpenWA runtime ports,
 * built ONLY on seams that already exist on the landed tree:
 *
 *   ingest        — ingest_whatsapp_message_event +
 *                   process_inbound_message (via ../process-message.ts),
 *                   provider='openwa'. Same RPC pair, same dedupe, same
 *                   conversation storage as the Meta path.
 *   config source — whatsapp_connections / ai_draft_configs /
 *                   custom_agents / organizations reads.
 *   settings      — returns null until the per-account settings table
 *                   lands (specified in OPENWA-AI-RUNTIME.md). Null
 *                   means the resolver's safe defaults: automation OFF.
 *   generator     — the existing DraftOrchestrator + the worker's
 *                   knowledge selection + record_provider_usage, the
 *                   exact composition DraftWorker uses.
 *   human ops     — set_conversation_handoff for takeover; assisted
 *                   draft lookup against draft_generation_jobs (jobs
 *                   are created at ingest by process_inbound_message;
 *                   an on-demand enqueue RPC does not exist yet and is
 *                   specified in the report).
 *   conversations — status from the conversations row; the automation
 *                   counters (rate / chain / duplicate keys) come from
 *                   an OpenWaAutomationLedger. The interim ledger below
 *                   is process-local memory: correct for tests and a
 *                   single-process dev runtime, NOT sufficient for a
 *                   multi-process deployment — the database ledger is
 *                   part of the same specified migration as settings.
 *
 * There is NO reply sink implementation in this file, on purpose.
 * Outbound WhatsApp is hard-disabled; the only wired send path is the
 * human-approved outbound delivery flow behind the kill switch. A
 * production OpenWaReplySink may only be added alongside the owner's
 * decision to lift that switch, and it must enqueue through the
 * approved delivery machinery, never call a gateway directly.
 */

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { DraftOrchestrator } from '@tugpt/ai-orchestration';
import { processMessage } from '../process-message.js';
import {
  selectKnowledgeEntries,
  type KnowledgeEntryRow,
} from '../knowledge-selection.js';
import type {
  OpenWaAccountConfigSource,
  OpenWaAccountSettings,
  OpenWaAccountSettingsStore,
} from './openwa-account-config.js';
import {
  OPENWA_PROVIDER,
  type OpenWaAccountConfig,
  type OpenWaConversationState,
  type OpenWaConversationStore,
  type OpenWaDraftGenerator,
  type OpenWaHumanOps,
  type OpenWaInboundEvent,
  type OpenWaInboundIngest,
  type OpenWaIngestOutcome,
} from './openwa-types.js';

// ---------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------

/**
 * Canonical payload hash for an OpenWA event, using the SAME versioned
 * canonicalization as the Meta normalizer (whatsapp-normalizer.ts):
 * the ingest RPC compares it against the stored hash for a repeated
 * event key to distinguish an idempotent redelivery from a key reuse
 * with different content. The tag stays 'whatsapp-event-v1' — the
 * provider string inside the array is what separates the namespaces.
 */
export function computeOpenWaCanonicalHash(
  config: OpenWaAccountConfig,
  event: OpenWaInboundEvent
): string {
  let normalizedTimestamp: number | null = null;
  if (event.providerTimestamp) {
    const ms = Date.parse(event.providerTimestamp);
    if (Number.isFinite(ms)) {
      normalizedTimestamp = Math.floor(ms / 1000);
    }
  }
  const canonical = JSON.stringify([
    'whatsapp-event-v1',
    OPENWA_PROVIDER,
    config.providerConnectionIdentifier,
    event.providerMessageId,
    event.contactIdentifier,
    event.messageKind,
    event.bodyText,
    normalizedTimestamp,
  ]);
  return createHash('sha256').update(Buffer.from(canonical, 'utf-8')).digest('hex');
}

export class SupabaseOpenWaIngest implements OpenWaInboundIngest {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(private client: SupabaseClient | any) {}

  async ingest(
    config: OpenWaAccountConfig,
    event: OpenWaInboundEvent
  ): Promise<OpenWaIngestOutcome> {
    const { data, error } = await this.client.rpc('ingest_whatsapp_message_event', {
      p_provider_connection_identifier: config.providerConnectionIdentifier,
      p_provider: OPENWA_PROVIDER,
      p_provider_event_key: event.providerMessageId,
      p_event_kind: 'message',
      p_payload_sha256: computeOpenWaCanonicalHash(config, event),
      p_provider_message_id: event.providerMessageId,
      p_contact_identifier: event.contactIdentifier,
      p_message_kind: event.messageKind,
      p_body_text: event.bodyText,
      p_provider_timestamp: event.providerTimestamp,
      p_request_id: null,
    });
    if (error) {
      // Same classification discipline as process-message.ts: surface
      // the SQLSTATE, never the raw message.
      throw new Error(`ingest_whatsapp_message_event failed: ${error.code || 'UNKNOWN'}`);
    }
    const row = (Array.isArray(data) ? data[0] : data) as {
      is_new: boolean;
      webhook_event_id: string;
    };
    if (!row.is_new) {
      return { alreadyProcessed: true, conversationId: null, messageId: null };
    }
    const processed = await processMessage(this.client, row.webhook_event_id);
    return {
      alreadyProcessed: processed.alreadyProcessed,
      conversationId: processed.conversationId,
      messageId: processed.messageId,
    };
  }
}

// ---------------------------------------------------------------------------
// Config source + settings
// ---------------------------------------------------------------------------

export class SupabaseOpenWaConfigSource implements OpenWaAccountConfigSource {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(private client: SupabaseClient | any) {}

  async loadConnection(providerConnectionIdentifier: string) {
    const { data, error } = await this.client
      .from('whatsapp_connections')
      .select('id, organization_id, business_profile_id, status, provider_phone_number_id')
      .eq('provider_phone_number_id', providerConnectionIdentifier)
      .maybeSingle();
    if (error || !data) return null;
    return {
      id: data.id as string,
      organizationId: data.organization_id as string,
      businessProfileId: data.business_profile_id as string,
      status: data.status as string,
      providerConnectionIdentifier: data.provider_phone_number_id as string,
    };
  }

  async loadDraftConfig(organizationId: string, businessProfileId: string) {
    const { data, error } = await this.client
      .from('ai_draft_configs')
      .select('business_instructions, personality, response_rules, tone, max_draft_length')
      .eq('business_profile_id', businessProfileId)
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (error || !data) return null;
    return {
      businessInstructions: data.business_instructions as string,
      personality: data.personality as string,
      responseRules: data.response_rules as string,
      tone: data.tone as string,
      maxDraftLength: data.max_draft_length as number,
    };
  }

  async loadCustomAgent(organizationId: string, agentId: string) {
    const { data, error } = await this.client
      .from('custom_agents')
      .select('instructions, model_key')
      .eq('id', agentId)
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (error || !data) return null;
    return {
      instructions: data.instructions as string,
      modelKey: (data.model_key as string | null) ?? null,
    };
  }

  async loadOrganizationLocale(organizationId: string): Promise<string> {
    const { data, error } = await this.client
      .from('organizations')
      .select('locale')
      .eq('id', organizationId)
      .maybeSingle();
    if (error || !data?.locale) return 'es';
    return data.locale as string;
  }
}

/**
 * Settings store backed by the future per-account settings table.
 * Until that table exists (migration specified in OPENWA-AI-RUNTIME.md,
 * identifier to be assigned by the coordinator), every load returns
 * null — which the resolver turns into the safe defaults. A read error
 * of any kind also returns null: a settings outage must degrade to
 * "automation off", never to an exception that eats messages and never
 * to a guess that enables automation.
 */
export class SupabaseOpenWaSettingsStore implements OpenWaAccountSettingsStore {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(private client: SupabaseClient | any) {}

  async load(
    organizationId: string,
    connectionId: string
  ): Promise<OpenWaAccountSettings | null> {
    try {
      const { data, error } = await this.client
        .from('whatsapp_account_runtime_settings')
        .select(
          'automation_enabled, group_replies_enabled, assigned_agent_id, assigned_model_key, language_preference, max_automated_replies_per_hour, max_automated_chain, min_automated_reply_interval_seconds, max_automated_replies_per_day'
        )
        .eq('organization_id', organizationId)
        .eq('whatsapp_connection_id', connectionId)
        .maybeSingle();
      if (error || !data) return null;
      return {
        automationEnabled: data.automation_enabled as boolean,
        groupRepliesEnabled: data.group_replies_enabled as boolean,
        assignedAgentId: (data.assigned_agent_id as string | null) ?? null,
        assignedModelKey: (data.assigned_model_key as string | null) ?? null,
        languagePreference: (data.language_preference as string | null) ?? null,
        maxAutomatedRepliesPerHour: data.max_automated_replies_per_hour as number,
        maxAutomatedChain: data.max_automated_chain as number,
        minAutomatedReplyIntervalSeconds:
          data.min_automated_reply_interval_seconds as number,
        maxAutomatedRepliesPerDay: data.max_automated_replies_per_day as number,
      };
    } catch {
      return null;
    }
  }
}

// ---------------------------------------------------------------------------
// Automation ledger (interim, process-local) + conversation store
// ---------------------------------------------------------------------------

interface LedgerEntry {
  replyTimestampsMs: number[];
  chainLength: number;
  recentReplyKeys: string[];
  lastAutomatedReplyAtMs: number | null;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const RECENT_KEY_WINDOW = 50;

/**
 * Process-local automation ledger. Correct within one process (tests,
 * local dev runtime). NOT a production ledger: counters reset on
 * restart and are not shared across processes. The database-backed
 * ledger is specified with the settings migration in
 * OPENWA-AI-RUNTIME.md; the port shape does not change when it lands.
 */
export class InMemoryOpenWaAutomationLedger {
  private entries = new Map<string, LedgerEntry>();

  private key(organizationId: string, conversationId: string): string {
    return `${organizationId}:${conversationId}`;
  }

  private entry(organizationId: string, conversationId: string): LedgerEntry {
    const k = this.key(organizationId, conversationId);
    let e = this.entries.get(k);
    if (!e) {
      e = { replyTimestampsMs: [], chainLength: 0, recentReplyKeys: [], lastAutomatedReplyAtMs: null };
      this.entries.set(k, e);
    }
    return e;
  }

  snapshot(
    organizationId: string,
    conversationId: string,
    nowMs: number
  ): Pick<
    OpenWaConversationState,
    'automatedRepliesLastHour' | 'automatedRepliesToday' | 'automatedChainLength' | 'lastAutomatedReplyAtMs' | 'recentAutomatedReplyKeys'
  > {
    const e = this.entry(organizationId, conversationId);
    return {
      automatedRepliesLastHour: e.replyTimestampsMs.filter((t) => nowMs - t < HOUR_MS).length,
      automatedRepliesToday: e.replyTimestampsMs.filter((t) => nowMs - t < DAY_MS).length,
      automatedChainLength: e.chainLength,
      lastAutomatedReplyAtMs: e.lastAutomatedReplyAtMs,
      recentAutomatedReplyKeys: [...e.recentReplyKeys],
    };
  }

  recordAutomatedReply(
    organizationId: string,
    conversationId: string,
    replyKey: string,
    atMs: number
  ): void {
    const e = this.entry(organizationId, conversationId);
    e.replyTimestampsMs.push(atMs);
    e.chainLength += 1;
    e.lastAutomatedReplyAtMs = atMs;
    e.recentReplyKeys.push(replyKey);
    if (e.recentReplyKeys.length > RECENT_KEY_WINDOW) {
      e.recentReplyKeys = e.recentReplyKeys.slice(-RECENT_KEY_WINDOW);
    }
  }

  recordHumanAction(organizationId: string, conversationId: string): void {
    this.entry(organizationId, conversationId).chainLength = 0;
  }
}

export class SupabaseOpenWaConversationStore implements OpenWaConversationStore {
  constructor(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private client: SupabaseClient | any,
    private ledger: InMemoryOpenWaAutomationLedger,
    private now: () => number = () => Date.now()
  ) {}

  async loadState(
    organizationId: string,
    conversationId: string
  ): Promise<OpenWaConversationState | null> {
    const { data, error } = await this.client
      .from('conversations')
      .select('status')
      .eq('id', conversationId)
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (error || !data) return null;
    return {
      conversationId,
      status: data.status as string,
      ...this.ledger.snapshot(organizationId, conversationId, this.now()),
    };
  }

  async recordAutomatedReply(
    organizationId: string,
    conversationId: string,
    replyKey: string,
    atMs: number
  ): Promise<void> {
    this.ledger.recordAutomatedReply(organizationId, conversationId, replyKey, atMs);
  }

  async recordHumanAction(organizationId: string, conversationId: string): Promise<void> {
    this.ledger.recordHumanAction(organizationId, conversationId);
  }
}

// ---------------------------------------------------------------------------
// Generator (existing AI runtime composition)
// ---------------------------------------------------------------------------

/**
 * The generator port on top of the existing DraftOrchestrator — the
 * same composition DraftWorker performs: knowledge selection over the
 * organization's enabled entries (never failing the generation), then
 * generateDraft, then record_provider_usage. The account's assigned
 * model is carried by the orchestrator's provider configuration and
 * the config's model key is surfaced for the adapter binding (Agent 2 /
 * platform routing); CONF-1 is untouched — nothing here exposes a
 * provider or model name to any customer surface.
 *
 * recordUsage follows DraftWorker's rule: it does not throw. The reply
 * is the customer-visible work; a bookkeeping failure is logged with
 * the quantities so the cost stays reconstructible.
 */
export class OrchestratorOpenWaDraftGenerator implements OpenWaDraftGenerator {
  constructor(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private client: SupabaseClient | any,
    private orchestrator: DraftOrchestrator,
    private logError: (message: string, meta: Record<string, unknown>) => void = () => {}
  ) {}

  async generate(request: {
    sourceMessageText: string;
    config: import('@tugpt/ai-orchestration').DraftConfig;
    organizationId: string;
    requestId: string;
  }) {
    let config = request.config;
    try {
      const { data } = await this.client
        .from('knowledge_entries')
        .select('question, answer')
        .eq('organization_id', request.organizationId)
        .eq('enabled', true)
        .limit(200);
      if (data && data.length > 0) {
        const entries = selectKnowledgeEntries(
          data as KnowledgeEntryRow[],
          request.sourceMessageText
        );
        if (entries.length > 0) {
          config = { ...config, knowledgeEntries: entries };
        }
      }
    } catch {
      // Knowledge is an enhancement, never a dependency (DraftWorker rule).
    }
    return this.orchestrator.generateDraft({
      sourceMessageText: request.sourceMessageText,
      config,
      organizationId: request.organizationId,
      requestId: request.requestId,
    });
  }

  async recordUsage(input: {
    organizationId: string;
    requestId: string;
    conversationId: string;
    messageId: string;
    provider: string;
    model: string;
    providerReference: string;
    promptTokens: number;
    completionTokens: number;
    latencyMs: number;
  }): Promise<void> {
    try {
      const { error } = await this.client.rpc('record_provider_usage', {
        p_organization_id: input.organizationId,
        p_modality: 'text',
        p_provider: input.provider,
        p_model: input.model,
        p_quantities: {
          input_tokens: input.promptTokens,
          output_tokens: input.completionTokens,
        },
        p_provider_reference: input.providerReference,
        p_request_id: input.requestId,
        p_draft_generation_job_id: null,
        p_message_id: input.messageId,
        p_metadata: { latency_ms: input.latencyMs, channel: 'whatsapp_openwa' },
      });
      if (error) throw new Error(error.code || 'UNKNOWN');
    } catch (err) {
      this.logError('openwa usage recording failed', {
        requestId: input.requestId,
        provider: input.provider,
        model: input.model,
        promptTokens: input.promptTokens,
        completionTokens: input.completionTokens,
        error: err instanceof Error ? err.message : 'unknown',
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Human ops
// ---------------------------------------------------------------------------

export class SupabaseOpenWaHumanOps implements OpenWaHumanOps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(private client: SupabaseClient | any) {}

  /**
   * Reports whether the existing draft machinery holds a job for this
   * message. Jobs are created at ingest by process_inbound_message
   * when the organization's ai_draft_generation flag is on, and are
   * executed by DraftWorker under the G1 safeguards (the successor
   * branches' attempt ledger) — this runtime never generates a draft
   * outside that machinery. An on-demand enqueue RPC does not exist
   * yet; it is specified in OPENWA-AI-RUNTIME.md.
   */
  async requestAssistedDraft(input: {
    organizationId: string;
    conversationId: string;
    messageId: string;
  }): Promise<{ draftRequested: boolean }> {
    const { data, error } = await this.client
      .from('draft_generation_jobs')
      .select('id')
      .eq('organization_id', input.organizationId)
      .eq('conversation_id', input.conversationId)
      .eq('source_message_id', input.messageId)
      .limit(1);
    if (error) {
      throw new Error(`draft_generation_jobs lookup failed: ${error.code || 'UNKNOWN'}`);
    }
    return { draftRequested: Array.isArray(data) && data.length > 0 };
  }

  async setHumanTakeover(input: {
    organizationId: string;
    conversationId: string;
    needsHuman: boolean;
    actorId: string | null;
  }): Promise<{ status: string }> {
    const { data: current, error: readError } = await this.client
      .from('conversations')
      .select('status')
      .eq('id', input.conversationId)
      .eq('organization_id', input.organizationId)
      .maybeSingle();
    if (readError || !current) {
      throw new Error('conversation not found for takeover');
    }
    const { data, error } = await this.client.rpc('set_conversation_handoff', {
      p_conversation_id: input.conversationId,
      p_needs_human: input.needsHuman,
      p_expected_status: current.status as string,
    });
    if (error) {
      throw new Error(`set_conversation_handoff failed: ${error.code || 'UNKNOWN'}`);
    }
    const result = data as { status?: string } | null;
    return { status: result?.status ?? (input.needsHuman ? 'needs_human' : 'open') };
  }
}
