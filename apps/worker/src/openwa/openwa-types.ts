/**
 * @file openwa-types.ts
 * @description Contracts for the OpenWA AI runtime integration.
 *
 * OpenWA is a self-hosted, unofficial WhatsApp gateway. It is NOT merged
 * into TuGPT: it runs as an independent private service, and a provider
 * adapter (Agent 2's workstream) translates its REST/webhook shapes into
 * the normalized event below. Everything in this folder consumes ONLY
 * the normalized shape, so the Meta provider path and the OpenWA path
 * share TuGPT's conversation storage, AI runtime, accounting and audit
 * seams, and neither provider's wire format leaks past its adapter.
 *
 * The provider value used on the existing ingest path is 'openwa'. The
 * existing `ingest_whatsapp_message_event` RPC is already
 * provider-parameterized (it resolves the connection from the trusted
 * `whatsapp_connections` lookup and dedupes on
 * (provider, connection, provider_event_key) plus the canonical payload
 * hash), and `process_inbound_message` already persists the
 * conversation/message and enqueues the human-review draft job. This
 * runtime therefore adds NO new persistence: it adds the per-account
 * automation layer that sits after persistence.
 *
 * OUTBOUND STAYS HARD-DISABLED. Nothing in this folder sends a WhatsApp
 * message. An automated reply is handed to an `OpenWaReplySink` port;
 * the only production send path in this codebase remains the
 * human-approved `outbound_message_deliveries` flow drained by
 * outbound-worker.ts behind the `whatsapp_integration` kill switch,
 * which is hardcoded false. No production reply sink is wired in this
 * change (see openwa-supabase-adapters.ts), so an automated reply
 * currently terminates at the port boundary, by design.
 */

import type { DraftConfig, DraftGenerationResult } from '@tugpt/ai-orchestration';

/** Provider tag written to webhook_events.provider for OpenWA events. */
export const OPENWA_PROVIDER = 'openwa';

/**
 * One inbound WhatsApp message, normalized by the OpenWA provider
 * adapter from an OpenWA webhook/API event.
 *
 * `sessionId` is the OpenWA session identifier. It is a GATEWAY-side
 * name, never a TuGPT key: the runtime resolves it to a
 * whatsapp_connections row through the account resolver port, and the
 * organization is ALWAYS taken from that row, never from event content.
 */
export interface OpenWaInboundEvent {
  /** OpenWA session identifier (gateway-side). */
  sessionId: string;
  /** Provider message id, unique per session. The ingestion dedupe key. */
  providerMessageId: string;
  /** True when the message was sent by the connected account itself
   *  (echoes of our own sends, or the owner typing in the WhatsApp app).
   *  Such messages are persisted for history but NEVER answered by
   *  automation: answering our own messages is the classic bot loop. */
  fromMe: boolean;
  /** True when the chat is a group chat. Automation is off for groups
   *  unless the account explicitly enables group replies. */
  isGroup: boolean;
  /** Chat identifier at the gateway (contact or group id). */
  chatId: string;
  /** Sender identifier (phone-shaped) as reported by the gateway. For
   *  group messages this is the participant, not the group. */
  contactIdentifier: string;
  /** Normalized message kind, same vocabulary as inbound staging:
   *  text | image | video | audio | document | template | other. */
  messageKind: string;
  /** Text body for text messages; caption for media when present. */
  bodyText: string | null;
  /** Gateway media reference for attachments, when any. Attachments are
   *  UNTRUSTED content: they are stored as references here and are only
   *  ever processed by TuGPT's existing media pipeline (Agent 6), never
   *  interpreted as instructions by this runtime. */
  mediaReference: string | null;
  mediaMimeType: string | null;
  /** ISO timestamp assigned by the gateway/provider. */
  providerTimestamp: string | null;
}

/**
 * Per-account runtime configuration for one whatsapp_connections row.
 *
 * Every field that can arm automation defaults to the SAFE value, and
 * the resolver (openwa-account-config.ts) produces those defaults when
 * no settings row exists: automation off, group replies off. There is
 * no code path in which a missing configuration means "automate".
 */
export interface OpenWaAccountConfig {
  connectionId: string;
  organizationId: string;
  businessProfileId: string;
  /** The connection's provider identifier (whatsapp_connections.
   *  provider_phone_number_id) — for OpenWA connections this is the
   *  identifier the adapter registered for the session, and it is what
   *  the ingest RPC resolves the connection by. */
  providerConnectionIdentifier: string;
  /** Connection status from whatsapp_connections ('active' required
   *  for ingestion; the ingest RPC enforces the same rule). */
  connectionStatus: string;
  /**
   * AUTOMATION MASTER SWITCH FOR THIS ACCOUNT. Default false.
   * True only when the organization has explicitly enabled automatic
   * responses for this account in its settings. This is a per-account
   * product setting, NOT the org-wide ai_draft_generation flag: that
   * flag governs human-review drafts and must never arm automation.
   */
  automationEnabled: boolean;
  /** Automatic replies in group chats. Default false; only meaningful
   *  when automationEnabled is true. */
  groupRepliesEnabled: boolean;
  /** Custom agent (custom_agents.id) assigned to this account, or null
   *  for the account's plain draft configuration. The agent's
   *  instructions/model/tools are resolved inside the organization —
   *  an agent id from another organization resolves to nothing. */
  assignedAgentId: string | null;
  /** Operator-declared model key override for this account, or null to
   *  use the assigned agent's model / platform default routing. */
  assignedModelKey: string | null;
  /** Language preference for this account ('es', 'en', ...), or null to
   *  use the organization locale. Passed through DraftConfig.locale;
   *  the prompt guardrail still makes replies follow the customer's
   *  language. */
  languagePreference: string | null;
  /** Automated replies allowed per conversation per rolling hour. */
  maxAutomatedRepliesPerHour: number;
  /** Automated replies allowed back-to-back in one conversation with
   *  no intervening human (agent or customer is irrelevant — the chain
   *  counts OUR automated replies since the last human action on the
   *  conversation: a manual reply, a takeover, or an approved draft).
   *  When the chain is exhausted automation pauses for that
   *  conversation until a human acts. This is the loop brake for the
   *  bot-talks-to-a-bot case, where each side's reply is a fresh
   *  inbound message and per-message checks all pass. */
  maxAutomatedChain: number;
  /** Minimum seconds between two automated replies in one conversation. */
  minAutomatedReplyIntervalSeconds: number;
  /** Per-account daily cap on automated replies (usage limit). */
  maxAutomatedRepliesPerDay: number;
  /** The draft configuration (business instructions, personality,
   *  rules, tone, length, locale, knowledge) the AI runtime runs with,
   *  already merged with the assigned agent and language preference. */
  draftConfig: DraftConfig;
}

/** Result of resolving a gateway session to an account. */
export type OpenWaSessionResolution =
  | { resolved: true; config: OpenWaAccountConfig }
  | { resolved: false; reason: 'session_unknown' | 'connection_inactive' };

/**
 * Resolves an OpenWA session id to the TuGPT account it belongs to.
 * Implementations must resolve through whatsapp_connections (directly
 * or through the adapter's session map) — the organization comes from
 * the database row, never from the event payload.
 */
export interface OpenWaAccountResolver {
  resolveSession(sessionId: string): Promise<OpenWaSessionResolution>;
}

/** Outcome of the idempotent ingestion step (existing RPC pair). */
export interface OpenWaIngestOutcome {
  /** True when this provider message id was already ingested; the
   *  pipeline stops here — no second persistence, no second reply. */
  alreadyProcessed: boolean;
  conversationId: string | null;
  messageId: string | null;
}

/**
 * Persists one normalized inbound event through TuGPT's existing
 * conversation storage. The production implementation calls
 * ingest_whatsapp_message_event + process_inbound_message, exactly as
 * the Meta path does, with provider='openwa'.
 */
export interface OpenWaInboundIngest {
  ingest(
    config: OpenWaAccountConfig,
    event: OpenWaInboundEvent
  ): Promise<OpenWaIngestOutcome>;
}

/** Conversation state the automation policy needs. */
export interface OpenWaConversationState {
  conversationId: string;
  /** conversations.status: 'open' | 'needs_human' | 'closed'.
   *  'needs_human' IS the human takeover flag (migration
   *  20260901000002): automation is paused while it is set. */
  status: string;
  /** Automated replies already sent in this conversation in the
   *  current rolling hour / day, and the current automated chain
   *  length (automated replies since the last human action). */
  automatedRepliesLastHour: number;
  automatedRepliesToday: number;
  automatedChainLength: number;
  /** Epoch ms of the last automated reply, or null. */
  lastAutomatedReplyAtMs: number | null;
  /** Provider message ids (or bodies hashes) of automated replies
   *  already sent in this conversation, for duplicate suppression. */
  recentAutomatedReplyKeys: readonly string[];
}

export interface OpenWaConversationStore {
  loadState(
    organizationId: string,
    conversationId: string
  ): Promise<OpenWaConversationState | null>;
  /** Records that an automated reply was handed to the sink, so the
   *  rate/chain/duplicate counters see it. */
  recordAutomatedReply(
    organizationId: string,
    conversationId: string,
    replyKey: string,
    atMs: number
  ): Promise<void>;
  /** Records a human action (manual reply, draft approval, takeover
   *  toggle), which resets the automated chain. */
  recordHumanAction(organizationId: string, conversationId: string): Promise<void>;
}

/**
 * The AI runtime seam. The production implementation is the existing
 * DraftOrchestrator (same one DraftWorker uses), so an automated reply
 * is generated with the account's assigned model/agent/knowledge and
 * the non-removable prompt guardrails, and its usage is recorded
 * through the same record_provider_usage path the draft worker uses.
 * Inbound message text reaches the model ONLY as the source message
 * inside that guarded prompt — never as system content, and it can
 * never select tools: DraftRequest has no tool surface at all.
 */
export interface OpenWaDraftGenerator {
  generate(request: {
    sourceMessageText: string;
    config: DraftConfig;
    organizationId: string;
    requestId: string;
  }): Promise<DraftGenerationResult>;
  /** Records provider usage for a generated reply (accounting seam). */
  recordUsage(input: {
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
  }): Promise<void>;
}

/**
 * Where an automated reply goes. THE OUTBOUND BOUNDARY.
 *
 * There is deliberately no production implementation in this change:
 * outbound WhatsApp is hard-disabled (kill switch hardcoded false, and
 * the human-approved delivery flow is the only wired send path). A
 * future production sink may only enqueue through that same approved
 * delivery machinery, after the owner lifts the switch — it may never
 * call a gateway send endpoint directly from this runtime.
 */
export interface OpenWaReplySink {
  deliverAutomatedReply(input: {
    organizationId: string;
    connectionId: string;
    conversationId: string;
    to: string;
    body: string;
    /** Deterministic idempotency key for this reply. */
    replyKey: string;
  }): Promise<{ providerMessageId: string | null }>;
}

// ---------------------------------------------------------------------------
// Outbound delivery lifecycle (openwa-outbound-lifecycle.ts)
// ---------------------------------------------------------------------------

/**
 * Lifecycle states of ONE delivery attempt for one automated reply.
 * The G1 draft-execution discipline, adapted to outbound delivery:
 *
 *   prepared ──claim──▶ claimed ──beginSubmission──▶ submitted ──▶ confirmed
 *      ▲                    │                            │  │
 *      └── releaseClaim ────┘                            │  └─▶ failed_before_submission
 *           (stale claim,                                │       (sink-proven pre-submission
 *            submission never                            │        failure; the logical reply
 *            initiated)                                  │        may be re-prepared)
 *                                                        └─▶ submission_uncertain
 *                                                             (ambiguous outcome; NEVER
 *                                                              automatically repeated;
 *                                                              explicit resolution only)
 *
 * `submitted` is the durable submission-initiated marker, written
 * immediately BEFORE the provider call: a record recovered in
 * `claimed` provably never began submission and may be released and
 * sent; a record recovered in `submitted` may have reached the
 * provider and must never be resent — it settles to
 * `submission_uncertain`, whose recovery path is explicit resolution
 * (provider evidence), never silent suppression of the logical reply.
 */
export type OpenWaDeliveryState =
  | 'prepared'
  | 'claimed'
  | 'submitted'
  | 'confirmed'
  | 'failed_before_submission'
  | 'submission_uncertain';

/** How a submission_uncertain attempt was explicitly resolved. */
export type OpenWaUncertainResolution =
  | 'confirmed_with_provider_evidence'
  | 'not_submitted';

/**
 * Dispatch ownership — the serialized dispatch boundary for one
 * logical reply (correction v2, see OPENWA-DISPATCH-FENCING-V2.md).
 *
 * Ownership is the exclusive right to move a reply key's delivery
 * through claim, submission and dispatch, and to perform the
 * recovery/resolution acts that could free a successor attempt. It
 * is acquired BEFORE any of those acts and held across the whole
 * execution window, including the provider call; it is released
 * when the window closes.
 *
 * The handle is bound to a resource whose destruction is externally
 * observable, so "the previous dispatcher can no longer execute"
 * is a checkable fact rather than a clock reading:
 *  - the PostgreSQL store binds it to a session-level advisory lock
 *    on a dedicated connection: while the owning process lives —
 *    even suspended (SIGSTOP) — its session holds the lock and no
 *    competitor can acquire ownership; when the process dies or
 *    its session is destroyed, the server drops the lock and
 *    ownership becomes acquirable, which is precisely the proof
 *    that the previous owner can no longer complete a dispatch it
 *    had not yet effected (and its final verify(), below, will
 *    fail if it ever resumes);
 *  - the in-memory store binds it to a process-local token (test
 *    and single-process dev semantics only: a process restart
 *    clears it together with the store itself).
 *
 * verify() re-checks, at the moment of the check, that this handle
 * still owns the boundary. The deliverer calls it immediately
 * before invoking the sink, after the persisted-state
 * revalidation: a dispatcher whose ownership was lost (its session
 * destroyed while it was suspended) fails verify() and never
 * calls the sink. verify() returning false never throws.
 */
export interface OpenWaDispatchOwnership {
  readonly replyKey: string;
  /** True iff this handle still owns the dispatch boundary. */
  verify(): Promise<boolean>;
  /** Release ownership. Idempotent; never throws. */
  release(): Promise<void>;
}

/**
 * One durable outbox record: one delivery ATTEMPT for one logical
 * reply (replyKey). Attempts are linked: a re-prepare after
 * failed_before_submission creates attemptNo+1 with
 * previousDeliveryId pointing at the failed attempt, same replyKey.
 */
export interface OpenWaOutboundDeliveryRecord {
  /** Deterministic per attempt: sha256 over (replyKey, attemptNo). */
  deliveryId: string;
  /** The logical reply identity (computeOpenWaReplyKey). */
  replyKey: string;
  attemptNo: number;
  previousDeliveryId: string | null;
  organizationId: string;
  connectionId: string;
  conversationId: string;
  to: string;
  body: string;
  state: OpenWaDeliveryState;
  /** Provider message id, reconciled onto the record on confirm
   *  (null when the provider supplies none). */
  providerMessageId: string | null;
  /** Holder of the current claim; transitions after claim are
   *  token-checked so only the claimant can move the record. */
  claimToken: string | null;
  preparedAtMs: number;
  claimedAtMs: number | null;
  submittedAtMs: number | null;
  /** When the record reached a terminal state (confirmed /
   *  failed_before_submission), or was resolved out of
   *  submission_uncertain. */
  resolvedAtMs: number | null;
  /** Normalized failure category (never a raw provider message). */
  errorCategory: string | null;
  resolution: OpenWaUncertainResolution | null;
  updatedAtMs: number;
}

/**
 * The durable outbox contract. Every transition is a
 * compare-and-swap on (state, claimToken): the database
 * implementation (migration 20261129000050,
 * PostgresOpenWaOutboundDeliveryStore) performs each as ONE
 * conditional UPDATE fenced in the database; the in-memory
 * implementation performs the same checks synchronously. A
 * transition that does not apply returns false and changes nothing.
 */
export interface OpenWaOutboundDeliveryStore {
  /**
   * Idempotent prepare. If no attempt exists for replyKey, creates
   * attempt 1 in 'prepared'. If the latest attempt is
   * failed_before_submission, creates the next attempt in 'prepared'
   * (linked via previousDeliveryId). Otherwise returns the latest
   * attempt unchanged (created=false) — an in-flight, confirmed or
   * uncertain attempt is never duplicated by preparing again.
   */
  prepare(input: {
    organizationId: string;
    connectionId: string;
    conversationId: string;
    to: string;
    body: string;
    replyKey: string;
    nowMs: number;
  }): Promise<{ record: OpenWaOutboundDeliveryRecord; created: boolean }>;
  /** prepared → claimed. Exactly one claimant wins; false otherwise. */
  claim(deliveryId: string, claimToken: string, nowMs: number): Promise<boolean>;
  /** claimed → submitted: the durable submission-initiated write,
   *  immediately before the provider call. Token-checked. */
  beginSubmission(deliveryId: string, claimToken: string, nowMs: number): Promise<boolean>;
  /** submitted → confirmed, reconciling the provider message id
   *  (null when the provider supplies none). Token-checked. */
  confirm(
    deliveryId: string,
    claimToken: string,
    providerMessageId: string | null,
    nowMs: number
  ): Promise<boolean>;
  /** submitted → failed_before_submission. ONLY for failures the sink
   *  classifies as conclusively before submission. Token-checked. */
  failBeforeSubmission(
    deliveryId: string,
    claimToken: string,
    errorCategory: string,
    nowMs: number
  ): Promise<boolean>;
  /** submitted → submission_uncertain (ambiguous outcome).
   *  Token-checked. */
  markUncertain(
    deliveryId: string,
    claimToken: string,
    errorCategory: string,
    nowMs: number
  ): Promise<boolean>;
  /** claimed → prepared, releasing a claim whose submission was
   *  never initiated. Token-checked; the state check is the proof —
   *  a claimed record never reached beginSubmission. */
  releaseClaim(deliveryId: string, claimToken: string, nowMs: number): Promise<boolean>;
  /** Recovery transition, no token: claimed → prepared when the
   *  claim is stale (claimedAtMs <= claimedAtOrBeforeMs). Only safe
   *  because a claimed record provably never began submission. */
  releaseStaleClaim(
    deliveryId: string,
    claimedAtOrBeforeMs: number,
    nowMs: number
  ): Promise<boolean>;
  /** Recovery transition, no token: submitted → submission_uncertain
   *  when the submission is stale (submittedAtMs <=
   *  submittedAtOrBeforeMs) and no outcome was recorded. */
  settleStaleSubmission(
    deliveryId: string,
    submittedAtOrBeforeMs: number,
    errorCategory: string,
    nowMs: number
  ): Promise<boolean>;
  /**
   * The explicit resolution of a submission_uncertain attempt — an
   * operator/reconciliation act, never automatic. 'confirmed'
   * requires provider evidence and reconciles the provider message
   * id; 'not_submitted' records that evidence shows nothing was
   * submitted and lands the attempt in failed_before_submission
   * (resolution recorded), which permits a fresh attempt.
   */
  resolveUncertain(
    deliveryId: string,
    resolution:
      | { outcome: 'confirmed'; providerMessageId: string | null }
      | { outcome: 'not_submitted' },
    nowMs: number
  ): Promise<boolean>;
  getById(deliveryId: string): Promise<OpenWaOutboundDeliveryRecord | null>;
  getLatestByReplyKey(replyKey: string): Promise<OpenWaOutboundDeliveryRecord | null>;
  listAttemptsByReplyKey(replyKey: string): Promise<OpenWaOutboundDeliveryRecord[]>;
  listByStates(
    organizationId: string,
    states: readonly OpenWaDeliveryState[]
  ): Promise<OpenWaOutboundDeliveryRecord[]>;
  /**
   * Acquire dispatch ownership for one logical reply (see
   * OpenWaDispatchOwnership). NON-blocking: returns null when a
   * live owner already holds the boundary. Ownership is the
   * serialization point for dispatch, for stale settlement and
   * for resolution — every act that could move an attempt toward
   * a send or free a successor attempt for one. The
   * compare-and-swap transitions above remain the per-attempt
   * fencing underneath it.
   */
  acquireDispatchOwnership(replyKey: string): Promise<OpenWaDispatchOwnership | null>;
}

/** Actions an operator surface may offer for a delivery's state. */
export type OpenWaDeliveryRecoveryAction =
  | 'confirm_with_provider_evidence'
  | 'mark_not_submitted'
  | 'reprepare';

/**
 * The read model a UI renders for one logical reply's delivery
 * state — including the visible recovery state for deliveries that
 * cannot be confirmed automatically.
 */
export interface OpenWaDeliveryStatusView {
  replyKey: string;
  /** Latest attempt. */
  deliveryId: string;
  attemptNo: number;
  attempts: number;
  state: OpenWaDeliveryState;
  providerMessageId: string | null;
  errorCategory: string | null;
  resolution: OpenWaUncertainResolution | null;
  /** True when the delivery cannot proceed without an explicit
   *  resolution or a recovery sweep (submission_uncertain, or a
   *  submitted attempt with no recorded outcome). */
  needsRecovery: boolean;
  recoveryActions: readonly OpenWaDeliveryRecoveryAction[];
  updatedAtMs: number;
}

/**
 * Human-side operations: manual replies and AI-assisted drafts.
 *
 * requestAssistedDraft asks the EXISTING draft machinery for a
 * human-review draft (in production this is what process_inbound_message
 * already enqueues when the org's ai_draft_generation flag is on; the
 * port exists so the inbox can request one on demand for an OpenWA
 * conversation). The draft is stored for human review and is NEVER
 * sent by this runtime.
 *
 * setHumanTakeover flips conversations.status via the existing
 * set_conversation_handoff RPC — the same producer the inbox uses —
 * so the takeover is audited in conversation_events.
 */
export interface OpenWaHumanOps {
  requestAssistedDraft(input: {
    organizationId: string;
    conversationId: string;
    messageId: string;
  }): Promise<{ draftRequested: boolean }>;
  setHumanTakeover(input: {
    organizationId: string;
    conversationId: string;
    needsHuman: boolean;
    actorId: string | null;
  }): Promise<{ status: string }>;
}
