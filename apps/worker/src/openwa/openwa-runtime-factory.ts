/**
 * @file openwa-runtime-factory.ts
 * @description Composition root for the OpenWA AI runtime.
 *
 * Wires the Supabase adapters around an injected DraftOrchestrator
 * (built by the same factory the draft worker uses, so provider
 * configuration and credentials live in exactly one place) and an
 * injected session→connection binding owned by the provider adapter.
 *
 * The reply sink is a REQUIRED injection and this factory ships only
 * the disabled one: outbound WhatsApp is hard-disabled, and until the
 * owner lifts the kill switch and a sink that enqueues through the
 * approved delivery machinery exists, every automated reply attempt
 * terminates at DisabledOpenWaReplySink instead of reaching any
 * gateway. Its refusal is an OpenWaSubmissionError classified
 * conclusively BEFORE submission (a sink that refuses to send has
 * submitted nothing), so the outbound lifecycle records the attempt
 * as failed_before_submission rather than throwing into a redelivery
 * loop.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { DraftOrchestrator } from '@tugpt/ai-orchestration';
import { OpenWaAccountConfigResolver } from './openwa-account-config.js';
import {
  InMemoryOpenWaOutboundDeliveryStore,
  OpenWaOutboundDeliverer,
  OpenWaSubmissionError,
} from './openwa-outbound-lifecycle.js';
import {
  InMemoryOpenWaAutomationLedger,
  OrchestratorOpenWaDraftGenerator,
  SupabaseOpenWaConfigSource,
  SupabaseOpenWaConversationStore,
  SupabaseOpenWaHumanOps,
  SupabaseOpenWaIngest,
  SupabaseOpenWaSettingsStore,
} from './openwa-supabase-adapters.js';
import { OpenWaHumanFacade, OpenWaInboundRuntime } from './openwa-inbound-runtime.js';
import type {
  OpenWaOutboundDeliveryStore,
  OpenWaReplySink,
} from './openwa-types.js';

export class OpenWaOutboundDisabledError extends OpenWaSubmissionError {
  constructor() {
    super(
      'before_submission',
      'outbound_disabled',
      'OpenWA automated replies are disabled: outbound WhatsApp is hard-disabled (kill switch off) and no approved reply sink is wired'
    );
    this.name = 'OpenWaOutboundDisabledError';
  }
}

/** The only reply sink that exists until the owner enables outbound. */
export class DisabledOpenWaReplySink implements OpenWaReplySink {
  async deliverAutomatedReply(): Promise<{ providerMessageId: string }> {
    throw new OpenWaOutboundDisabledError();
  }
}

export interface OpenWaRuntimeBundle {
  runtime: OpenWaInboundRuntime;
  human: OpenWaHumanFacade;
  ledger: InMemoryOpenWaAutomationLedger;
  /** The outbound delivery lifecycle: the composition root runs
   *  recoverStale at startup / on a schedule and reads delivery
   *  status through it; the store is exposed so the database
   *  implementation can be swapped in behind the same port when the
   *  specified migration lands. */
  outbound: OpenWaOutboundDeliverer;
  outboundStore: OpenWaOutboundDeliveryStore;
}

export function createOpenWaRuntime(deps: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: SupabaseClient | any;
  orchestrator: DraftOrchestrator;
  resolveConnectionIdentifier: (sessionId: string) => Promise<string | null>;
  replySink?: OpenWaReplySink;
  /** The durable outbox store. Production wiring passes
   *  PostgresOpenWaOutboundDeliveryStore (migration
   *  20261129000050); the in-memory store remains the default for
   *  unit tests and single-process dev runtimes only. */
  outboundStore?: OpenWaOutboundDeliveryStore;
  now?: () => number;
}): OpenWaRuntimeBundle {
  const ledger = new InMemoryOpenWaAutomationLedger();
  const conversations = new SupabaseOpenWaConversationStore(deps.client, ledger, deps.now);
  const accounts = new OpenWaAccountConfigResolver({
    source: new SupabaseOpenWaConfigSource(deps.client),
    settings: new SupabaseOpenWaSettingsStore(deps.client),
    resolveConnectionIdentifier: deps.resolveConnectionIdentifier,
  });
  const outboundStore = deps.outboundStore ?? new InMemoryOpenWaOutboundDeliveryStore();
  const outbound = new OpenWaOutboundDeliverer({
    store: outboundStore,
    sink: deps.replySink ?? new DisabledOpenWaReplySink(),
    now: deps.now,
  });
  const runtime = new OpenWaInboundRuntime({
    accounts,
    ingest: new SupabaseOpenWaIngest(deps.client),
    conversations,
    generator: new OrchestratorOpenWaDraftGenerator(deps.client, deps.orchestrator),
    outbound,
    now: deps.now,
  });
  const human = new OpenWaHumanFacade(new SupabaseOpenWaHumanOps(deps.client), conversations);
  return { runtime, human, ledger, outbound, outboundStore };
}
