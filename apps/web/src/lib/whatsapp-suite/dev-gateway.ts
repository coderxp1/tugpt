/**
 * The DEVELOPMENT WhatsApp gateway adapter.
 *
 * Deterministic local fixtures behind the provider-adapter boundary, so
 * the WhatsApp Business Suite's customer experience can be built,
 * tested and screenshotted before any real gateway or number exists.
 *
 * This is NOT a WhatsApp connection: no session is created, no QR code
 * links anything, no message is sent or received. The UI labels every
 * screen fed by this adapter as a development preview, and
 * `sendManualReply` refuses exactly like production does today —
 * outbound WhatsApp is hard-disabled.
 *
 * Sample people, numbers and messages below are invented fixtures
 * (555 numbers, fictional names), never real customer data.
 */

import type {
  ConnectSession,
  SendResult,
  WhatsAppAccount,
  WhatsAppAccountConfig,
  WhatsAppConfigOptions,
  WhatsAppConversation,
  WhatsAppGatewayAdapter,
} from './contract';

const baseConfig = (over: Partial<WhatsAppAccountConfig> = {}): WhatsAppAccountConfig => ({
  modelId: 'sample-model-standard',
  agentId: 'sample-agent-support',
  knowledgeIds: ['sample-knowledge-main'],
  // Automatic responses are OFF by default. Only an organization
  // explicitly enabling them changes this, per account.
  autoResponses: false,
  hoursFrom: '09:00',
  hoursTo: '18:00',
  timezone: 'Europe/Madrid',
  workingDays: [1, 2, 3, 4, 5],
  humanTakeover: true,
  language: 'es',
  ...over,
});

export const DEV_ACCOUNTS: readonly WhatsAppAccount[] = [
  {
    id: 'dev-account-sales',
    label: 'Ventas',
    phoneNumber: '+34 600 555 010',
    status: 'connected',
    config: baseConfig(),
  },
  {
    id: 'dev-account-support',
    label: 'Soporte',
    phoneNumber: '+34 600 555 011',
    status: 'disconnected',
    config: baseConfig({ agentId: null, knowledgeIds: [], language: 'en' }),
  },
];

export const DEV_OPTIONS: WhatsAppConfigOptions = {
  models: [
    { id: 'sample-model-standard', label: 'Sample model · Standard (dev)' },
    { id: 'sample-model-advanced', label: 'Sample model · Advanced (dev)' },
  ],
  agents: [
    { id: 'sample-agent-support', label: 'Sample agent · Customer support (dev)' },
    { id: 'sample-agent-sales', label: 'Sample agent · Sales (dev)' },
  ],
  knowledge: [
    { id: 'sample-knowledge-main', label: 'Sample collection · Company handbook (dev)' },
    { id: 'sample-knowledge-prices', label: 'Sample collection · Prices and shipping (dev)' },
  ],
  languages: [
    { id: 'es', label: 'Español' },
    { id: 'en', label: 'English' },
  ],
  timezones: [
    { id: 'Europe/Madrid', label: 'Europe/Madrid' },
    { id: 'Europe/London', label: 'Europe/London' },
    { id: 'Europe/Berlin', label: 'Europe/Berlin' },
    { id: 'UTC', label: 'UTC' },
    { id: 'America/New_York', label: 'America/New_York' },
    { id: 'America/Mexico_City', label: 'America/Mexico_City' },
  ],
};

export const DEV_CONVERSATIONS: readonly WhatsAppConversation[] = [
  {
    id: 'dev-conversation-1',
    accountId: 'dev-account-sales',
    contactName: 'Lucía Ferrer (sample)',
    humanTakeover: true,
    unreadCount: 2,
    messages: [
      { id: 'dev-m1', author: 'customer', body: 'Hola, ¿cuánto tarda el envío a Valencia?', at: '2026-12-16T08:12:00.000Z' },
      { id: 'dev-m2', author: 'agent', body: 'Hola Lucía, el envío a Valencia tarda de 2 a 3 días laborables.', at: '2026-12-16T08:12:20.000Z' },
      { id: 'dev-m3', author: 'customer', body: 'Perfecto, ¿y puedo pagar contra reembolso?', at: '2026-12-16T08:14:00.000Z' },
      { id: 'dev-m4', author: 'team', body: 'Te lo confirmo en un momento, Lucía.', at: '2026-12-16T08:15:00.000Z' },
    ],
  },
  {
    id: 'dev-conversation-2',
    accountId: 'dev-account-sales',
    contactName: 'Markus Vogel (sample)',
    humanTakeover: false,
    unreadCount: 1,
    messages: [
      { id: 'dev-m5', author: 'customer', body: 'Hello, do you ship to Germany?', at: '2026-12-16T07:40:00.000Z' },
    ],
  },
];

/** A sample pairing payload. Encoded into the preview QR pattern; links nothing. */
export const DEV_QR_PAYLOAD = 'tugpt-dev-preview:whatsapp-link:sample-only:not-a-real-code';

export class DevWhatsAppGateway implements WhatsAppGatewayAdapter {
  readonly kind = 'development' as const;
  private accounts: WhatsAppAccount[] = DEV_ACCOUNTS.map((a) => ({ ...a, config: { ...a.config } }));

  async listAccounts(): Promise<readonly WhatsAppAccount[]> {
    return this.accounts;
  }

  async configOptions(): Promise<WhatsAppConfigOptions> {
    return DEV_OPTIONS;
  }

  async startConnect(): Promise<ConnectSession> {
    return { qrPayload: DEV_QR_PAYLOAD, status: 'connecting' };
  }

  async reconnect(accountId: string): Promise<WhatsAppAccount> {
    return this.mutate(accountId, (a) => ({ ...a, status: 'connecting' }));
  }

  async disconnect(accountId: string): Promise<WhatsAppAccount> {
    return this.mutate(accountId, (a) => ({ ...a, status: 'disconnected' }));
  }

  async saveConfig(accountId: string, config: WhatsAppAccountConfig): Promise<WhatsAppAccount> {
    return this.mutate(accountId, (a) => ({ ...a, config: { ...config } }));
  }

  async listConversations(): Promise<readonly WhatsAppConversation[]> {
    return DEV_CONVERSATIONS;
  }

  async sendManualReply(conversationId: string, body: string): Promise<SendResult> {
    void conversationId;
    void body;
    // Outbound WhatsApp is hard-disabled. The development adapter
    // refuses exactly like the real boundary does today.
    return {
      ok: false,
      code: 'WHATSAPP_OUTBOUND_DISABLED',
      message: 'Outbound WhatsApp is disabled in TuGPT; nothing was sent.',
    };
  }

  async requestDraft(conversationId: string): Promise<string> {
    const conversation = DEV_CONVERSATIONS.find((c) => c.id === conversationId);
    const last = conversation?.messages.filter((m) => m.author === 'customer').at(-1);
    return last
      ? `Sample draft (dev): a reply to “${last.body}” would be drafted here by the assigned agent, grounded in the selected knowledge, for a person to review.`
      : 'Sample draft (dev): the assigned agent would draft a reply here for a person to review.';
  }

  private mutate(accountId: string, fn: (a: WhatsAppAccount) => WhatsAppAccount): WhatsAppAccount {
    const idx = this.accounts.findIndex((a) => a.id === accountId);
    if (idx === -1) throw new Error(`unknown dev account ${accountId}`);
    this.accounts = this.accounts.map((a, i) => (i === idx ? fn(a) : a));
    return this.accounts[idx];
  }
}
