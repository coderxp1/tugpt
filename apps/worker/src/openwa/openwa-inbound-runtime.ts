/**
 * @file openwa-inbound-runtime.ts
 * @description The OpenWA AI runtime pipeline: one normalized inbound
 * event in, at most one automated reply out — with persistence,
 * policy and accounting in between, in that order.
 *
 * PIPELINE
 *   1. Resolve the gateway session to a TuGPT account. The
 *      organization comes from whatsapp_connections, never the event.
 *      Unknown/inactive sessions are dropped with a reason, not an
 *      error: there is no organization whose data this could become.
 *   2. Ingest through the EXISTING provider-parameterized RPC pair
 *      (ingest_whatsapp_message_event + process_inbound_message,
 *      provider='openwa'). Dedupe by provider message id happens
 *      there; an already-processed event stops the pipeline. This
 *      step also enqueues the human-review draft through the existing
 *      machinery when the org's ai_draft_generation flag is on — the
 *      manual/AI-assisted path needs nothing new.
 *   3. Evaluate the automation policy (openwa-automation-policy.ts).
 *      Any block ends the pipeline with the reason recorded. The
 *      message is already persisted history either way.
 *   4. Generate via the existing AI runtime (DraftOrchestrator seam)
 *      with the account's config. Inbound text is the source message
 *      inside the guarded draft prompt — untrusted data, never system
 *      content, and the draft surface has no tools to invoke, so an
 *      instruction inside a customer message can at most produce a
 *      draft text a policy already approved generating. Tool execution
 *      is not reachable from this pipeline at all.
 *   5. Suppress duplicates by the deterministic reply key, record
 *      usage through the existing accounting seam, and deliver
 *      through the outbound delivery lifecycle
 *      (openwa-outbound-lifecycle.ts): a durable outbox record is
 *      prepared, claimed exactly once, marked submitted immediately
 *      before the sink call, and confirmed with the provider message
 *      id reconciled onto the record. The automated-reply counters
 *      are recorded when the delivery is confirmed or settles
 *      uncertain (the reply may have reached the customer) — never
 *      for a conclusive before-submission failure, which a later
 *      redelivery may re-prepare as a new attempt.
 *
 * FAILURE SHAPE. A generator failure is an outcome, not an exception:
 * the message stays persisted, no reply is sent, and the result says
 * why. A sink failure is likewise an outcome: the lifecycle records
 * it as failed_before_submission (conclusively not submitted;
 * re-preparable) or submission_uncertain (ambiguous; never
 * automatically repeated, explicitly resolvable) instead of relying
 * on redelivery-plus-key-suppression — the old scheme, which could
 * suppress a legitimate reply permanently after a crash between
 * recording the key and the sink call. Store (infrastructure)
 * failures still throw to the caller; the outbox state makes the
 * resulting redelivery safe.
 *
 * Content privacy: message bodies, prompts and phone identifiers are
 * never logged here. Results carry ids and normalized reasons only.
 */

import {
  computeOpenWaReplyKey,
  evaluateOpenWaAutomation,
  type OpenWaAutomationBlockReason,
} from './openwa-automation-policy.js';
import type { OpenWaOutboundDeliverer } from './openwa-outbound-lifecycle.js';
import type {
  OpenWaAccountResolver,
  OpenWaConversationStore,
  OpenWaDraftGenerator,
  OpenWaHumanOps,
  OpenWaInboundEvent,
  OpenWaInboundIngest,
} from './openwa-types.js';

export type OpenWaInboundOutcome =
  | { kind: 'dropped'; reason: 'session_unknown' | 'connection_inactive' }
  | { kind: 'duplicate'; conversationId: string | null; messageId: string | null }
  | {
      kind: 'persisted_only';
      conversationId: string;
      messageId: string;
      blockReason: OpenWaAutomationBlockReason | 'conversation_not_found';
    }
  | {
      kind: 'generation_failed';
      conversationId: string;
      messageId: string;
      errorCategory: string;
    }
  | {
      kind: 'duplicate_suppressed';
      conversationId: string;
      messageId: string;
      replyKey: string;
    }
  | {
      kind: 'automated_reply';
      conversationId: string;
      messageId: string;
      replyKey: string;
      providerMessageId: string | null;
    }
  | {
      /** The delivery attempt conclusively failed before submission
       *  (including outbound being disabled). Nothing was sent; a
       *  later redelivery re-prepares a new attempt. */
      kind: 'delivery_failed';
      conversationId: string;
      messageId: string;
      replyKey: string;
      deliveryId: string;
      errorCategory: string | null;
    }
  | {
      /** The submission outcome is ambiguous: the reply may have
       *  been delivered. It is never automatically repeated; the
       *  outbox record carries the visible recovery state and the
       *  explicit resolution path. */
      kind: 'delivery_uncertain';
      conversationId: string;
      messageId: string;
      replyKey: string;
      deliveryId: string;
    };

export interface OpenWaInboundRuntimeDeps {
  accounts: OpenWaAccountResolver;
  ingest: OpenWaInboundIngest;
  conversations: OpenWaConversationStore;
  generator: OpenWaDraftGenerator;
  outbound: OpenWaOutboundDeliverer;
  now?: () => number;
}

export class OpenWaInboundRuntime {
  private readonly now: () => number;

  constructor(private deps: OpenWaInboundRuntimeDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  async handleInboundEvent(event: OpenWaInboundEvent): Promise<OpenWaInboundOutcome> {
    // 1. Session → account (organization from the database row).
    const resolution = await this.deps.accounts.resolveSession(event.sessionId);
    if (!resolution.resolved) {
      return { kind: 'dropped', reason: resolution.reason };
    }
    const { config } = resolution;

    // 2. Idempotent ingestion into existing conversation storage.
    const ingested = await this.deps.ingest.ingest(config, event);
    if (ingested.alreadyProcessed) {
      return {
        kind: 'duplicate',
        conversationId: ingested.conversationId,
        messageId: ingested.messageId,
      };
    }
    const conversationId = ingested.conversationId ?? '';
    const messageId = ingested.messageId ?? '';

    // 3. Automation policy.
    const state = await this.deps.conversations.loadState(config.organizationId, conversationId);
    if (!state) {
      // Persisted but no readable conversation state: fail closed.
      return {
        kind: 'persisted_only',
        conversationId,
        messageId,
        blockReason: 'conversation_not_found',
      };
    }
    const decision = evaluateOpenWaAutomation({
      config,
      conversation: state,
      event,
      nowMs: this.now(),
    });
    if (!decision.allowed) {
      return { kind: 'persisted_only', conversationId, messageId, blockReason: decision.reason };
    }

    // 4. Generate through the existing AI runtime. The request id is
    //    the reply key's prefix-free twin: one inbound message, one
    //    generation identity, so usage recording reconciles 1:1.
    const replyKey = computeOpenWaReplyKey({
      organizationId: config.organizationId,
      conversationId,
      providerMessageId: event.providerMessageId,
    });
    const generated = await this.deps.generator.generate({
      sourceMessageText: event.bodyText ?? '',
      config: config.draftConfig,
      organizationId: config.organizationId,
      requestId: `openwa-${replyKey}`,
    });
    if (!generated.success) {
      return {
        kind: 'generation_failed',
        conversationId,
        messageId,
        errorCategory: generated.error.category,
      };
    }

    // 5a. Duplicate suppression, fast path: a previous pass that
    //     recorded this reply key in the conversation counters
    //     already delivered it (or left it uncertain — either way this
    //     pass must not send). The durable authority is the outbox
    //     check inside the deliverer below; this ledger check only
    //     short-circuits the common redelivery.
    if (state.recentAutomatedReplyKeys.includes(replyKey)) {
      return { kind: 'duplicate_suppressed', conversationId, messageId, replyKey };
    }

    // 5b. Accounting for the generation (same record_provider_usage
    //     seam the draft worker uses), recorded before delivery: the
    //     model call happened regardless of the delivery outcome.
    //     (A queue redelivery of this same event stops at ingestion
    //     dedupe and never reaches this step twice; a re-prepared
    //     delivery attempt is driven through the deliverer, whose
    //     prepare is what dedupes attempts.)
    await this.deps.generator.recordUsage({
      organizationId: config.organizationId,
      requestId: `openwa-${replyKey}`,
      conversationId,
      messageId,
      provider: generated.result.provider,
      model: generated.result.model,
      providerReference: generated.result.providerReference,
      promptTokens: generated.result.usage.promptTokens,
      completionTokens: generated.result.usage.completionTokens,
      latencyMs: generated.result.latencyMs,
    });

    // 5c. Deliver through the outbound lifecycle. The outbox record —
    //     not a pre-recorded ledger key — is what makes every crash
    //     point decidable: prepared/claimed attempts remain sendable,
    //     submitted attempts settle to a visible, resolvable
    //     uncertainty, and no state silently means "sent".
    const delivery = await this.deps.outbound.deliver({
      organizationId: config.organizationId,
      connectionId: config.connectionId,
      conversationId,
      to: event.contactIdentifier,
      body: generated.result.text,
      replyKey,
    });

    switch (delivery.kind) {
      case 'confirmed': {
        await this.deps.conversations.recordAutomatedReply(
          config.organizationId,
          conversationId,
          replyKey,
          this.now()
        );
        return {
          kind: 'automated_reply',
          conversationId,
          messageId,
          replyKey,
          providerMessageId: delivery.record.providerMessageId,
        };
      }
      case 'already_confirmed':
      case 'in_progress':
        // Already delivered by an earlier pass, or another pass owns
        // the attempt right now: this pass must not send.
        return { kind: 'duplicate_suppressed', conversationId, messageId, replyKey };
      case 'failed_before_submission':
        // Conclusively not submitted: no counter is recorded, so the
        // chain/rate limits are not charged for a reply the customer
        // never received, and a later redelivery re-prepares a fresh
        // attempt instead of meeting a suppression key.
        return {
          kind: 'delivery_failed',
          conversationId,
          messageId,
          replyKey,
          deliveryId: delivery.record.deliveryId,
          errorCategory: delivery.record.errorCategory,
        };
      case 'submission_uncertain': {
        // The reply may have reached the customer: record the
        // counter (chain/rate charge, and the key suppresses any
        // later automated duplicate), and surface the uncertainty —
        // the outbox record carries the recovery state and the
        // explicit resolution path, so this is not the old scheme's
        // permanent, invisible suppression.
        await this.deps.conversations.recordAutomatedReply(
          config.organizationId,
          conversationId,
          replyKey,
          this.now()
        );
        return {
          kind: 'delivery_uncertain',
          conversationId,
          messageId,
          replyKey,
          deliveryId: delivery.record.deliveryId,
        };
      }
    }
  }
}

/**
 * Human-side facade over the same ports: the inbox's manual and
 * AI-assisted operations for OpenWA conversations.
 *
 * - requestAssistedDraft: asks the existing draft machinery for a
 *   human-review draft. Never sends anything.
 * - setHumanTakeover: flips the conversation's takeover flag through
 *   the existing handoff producer; while set, the pipeline's policy
 *   blocks automation for the conversation. Releasing takeover is a
 *   human action and resets the automated chain.
 * - recordManualReply: a human reply is a human action — it resets
 *   the automated chain so automation, when it resumes, starts from a
 *   clean count rather than inheriting a stale one.
 */
export class OpenWaHumanFacade {
  constructor(
    private humanOps: OpenWaHumanOps,
    private conversations: OpenWaConversationStore
  ) {}

  async requestAssistedDraft(input: {
    organizationId: string;
    conversationId: string;
    messageId: string;
  }): Promise<{ draftRequested: boolean }> {
    return this.humanOps.requestAssistedDraft(input);
  }

  async setHumanTakeover(input: {
    organizationId: string;
    conversationId: string;
    needsHuman: boolean;
    actorId: string | null;
  }): Promise<{ status: string }> {
    const result = await this.humanOps.setHumanTakeover(input);
    if (!input.needsHuman) {
      await this.conversations.recordHumanAction(input.organizationId, input.conversationId);
    }
    return result;
  }

  async recordManualReply(input: {
    organizationId: string;
    conversationId: string;
  }): Promise<void> {
    await this.conversations.recordHumanAction(input.organizationId, input.conversationId);
  }
}
