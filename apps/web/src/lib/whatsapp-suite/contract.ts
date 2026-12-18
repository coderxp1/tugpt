/**
 * The provider-adapter boundary for the WhatsApp Business Suite.
 *
 * TuGPT owns authentication, organizations, permissions, AI models,
 * agents, conversation history, knowledge, accounting and audit. A
 * WhatsApp gateway (OpenWA, self-hosted, is the chosen direction; the
 * existing Meta provider implementation is preserved separately) owns
 * only the transport: sessions, QR linking, message delivery.
 *
 * The suite UI talks ONLY to this interface. Nothing in the UI knows
 * which gateway sits behind it, and no gateway administration surface
 * is ever exposed to customers or AI models.
 *
 * Hard rules encoded here:
 * - Outbound WhatsApp is hard-disabled in TuGPT. `sendManualReply`
 *   exists so the boundary is explicit, and every implementation must
 *   refuse until a deliberate, separately authorized change enables it.
 * - Automatic responses are OFF by default on every account config.
 * - An account belongs to exactly one organization; sessions, numbers
 *   and conversations are never shared across organizations.
 */

export type WhatsAppSessionStatus = 'connected' | 'disconnected' | 'connecting';

export interface WhatsAppAccountConfig {
  /** Assigned AI model option id (per-account, like every other setting here). */
  modelId: string;
  /** Assigned custom TuGPT agent id, or null for the default assistant. */
  agentId: string | null;
  /** Selected company knowledge collection ids. */
  knowledgeIds: readonly string[];
  /** Automatic responses. MUST default to false; only the organization can enable it. */
  autoResponses: boolean;
  /** Business hours window (local "HH:MM"); outside it the agent never auto-replies. */
  hoursFrom: string;
  hoursTo: string;
  /**
   * Organization time zone for this account (IANA id, e.g.
   * "Europe/Madrid"). Business hours are interpreted in this zone.
   * Extension added for the settings reorganization: no database
   * migration is assigned for it; it lives in this suite config type
   * and in the dev-fixture state in the same shape.
   */
  timezone: string;
  /**
   * Working days, JS convention: 0 = Sunday … 6 = Saturday.
   * Outside these days the agent never auto-replies.
   */
  workingDays: readonly number[];
  /** Human takeover: a manual reply pauses the agent in that conversation. */
  humanTakeover: boolean;
  /** Reply language preference (organization locale codes). */
  language: string;
}

export interface WhatsAppAccount {
  id: string;
  /** Display label the organization gave this number. */
  label: string;
  /** The connected phone number, display format. */
  phoneNumber: string;
  status: WhatsAppSessionStatus;
  config: WhatsAppAccountConfig;
}

export interface WhatsAppOption {
  id: string;
  label: string;
}

export interface WhatsAppConfigOptions {
  models: readonly WhatsAppOption[];
  agents: readonly WhatsAppOption[];
  knowledge: readonly WhatsAppOption[];
  languages: readonly WhatsAppOption[];
  timezones: readonly WhatsAppOption[];
}

export type WhatsAppMessageAuthor = 'customer' | 'team' | 'agent';

export interface WhatsAppMessage {
  id: string;
  author: WhatsAppMessageAuthor;
  body: string;
  /** ISO timestamp. */
  at: string;
}

export interface WhatsAppConversation {
  id: string;
  accountId: string;
  /** Customer display name. */
  contactName: string;
  /** True while a human owns this conversation (agent must not reply). */
  humanTakeover: boolean;
  /** Unread customer messages in this conversation (0 = none). */
  unreadCount: number;
  messages: readonly WhatsAppMessage[];
}

export interface ConnectSession {
  /** Pairing payload the QR code encodes. Sample in development. */
  qrPayload: string;
  status: WhatsAppSessionStatus;
}

export type SendResult =
  | { ok: true; messageId: string }
  | { ok: false; code: 'WHATSAPP_OUTBOUND_DISABLED' | 'GATEWAY_UNAVAILABLE'; message: string };

/**
 * Everything the suite needs from a WhatsApp gateway. The real OpenWA
 * adapter implements this against OpenWA's private REST API with
 * session-scoped credentials; the development adapter implements it
 * with local fixtures so the customer experience can be built and
 * reviewed before any real number exists.
 */
export interface WhatsAppGatewayAdapter {
  /** Which implementation this is, so the UI can label previews honestly. */
  readonly kind: 'development' | 'gateway';
  listAccounts(): Promise<readonly WhatsAppAccount[]>;
  configOptions(): Promise<WhatsAppConfigOptions>;
  /** Begin (or refresh) a QR linking session for a new number. */
  startConnect(): Promise<ConnectSession>;
  reconnect(accountId: string): Promise<WhatsAppAccount>;
  disconnect(accountId: string): Promise<WhatsAppAccount>;
  saveConfig(accountId: string, config: WhatsAppAccountConfig): Promise<WhatsAppAccount>;
  listConversations(): Promise<readonly WhatsAppConversation[]>;
  /** Manual reply. MUST refuse while outbound is hard-disabled. */
  sendManualReply(conversationId: string, body: string): Promise<SendResult>;
  /** AI-assisted draft, following TuGPT's draft review pattern: a draft
   *  is only ever text for a human to review, never a send. */
  requestDraft(conversationId: string): Promise<string>;
}

/** The state the server page hands to the suite UI. */
export interface WhatsAppSuiteState {
  /**
   * 'preview': the development adapter's sample data (labelled in the UI).
   * 'unavailable': no gateway is configured for real use yet — the suite
   * shows its honest in-development state and no accounts at all.
   */
  mode: 'preview' | 'unavailable';
  accounts: readonly WhatsAppAccount[];
  options: WhatsAppConfigOptions;
  conversations: readonly WhatsAppConversation[];
}

export const EMPTY_OPTIONS: WhatsAppConfigOptions = { models: [], agents: [], knowledge: [], languages: [], timezones: [] };
