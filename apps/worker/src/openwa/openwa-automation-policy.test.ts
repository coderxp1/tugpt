/**
 * OpenWA automation policy tests. PURE unit tests: no gateway, no
 * database, no model. Every rule fails closed, in the documented order.
 */
import { describe, expect, it } from 'vitest';
import {
  computeOpenWaReplyKey,
  evaluateOpenWaAutomation,
} from './openwa-automation-policy.js';
import type {
  OpenWaAccountConfig,
  OpenWaConversationState,
  OpenWaInboundEvent,
} from './openwa-types.js';

const config = (overrides: Partial<OpenWaAccountConfig> = {}): OpenWaAccountConfig => ({
  connectionId: 'conn-1',
  providerConnectionIdentifier: 'sess-1',
  organizationId: 'org-1',
  businessProfileId: 'bp-1',
  connectionStatus: 'active',
  automationEnabled: true,
  groupRepliesEnabled: false,
  assignedAgentId: null,
  assignedModelKey: null,
  languagePreference: null,
  maxAutomatedRepliesPerHour: 20,
  maxAutomatedChain: 3,
  minAutomatedReplyIntervalSeconds: 30,
  maxAutomatedRepliesPerDay: 100,
  draftConfig: {
    businessInstructions: '',
    personality: '',
    responseRules: '',
    tone: '',
    maxDraftLength: 1000,
    locale: 'es',
  },
  ...overrides,
});

const state = (overrides: Partial<OpenWaConversationState> = {}): OpenWaConversationState => ({
  conversationId: 'conv-1',
  status: 'open',
  automatedRepliesLastHour: 0,
  automatedRepliesToday: 0,
  automatedChainLength: 0,
  lastAutomatedReplyAtMs: null,
  recentAutomatedReplyKeys: [],
  ...overrides,
});

const event = (overrides: Partial<OpenWaInboundEvent> = {}): OpenWaInboundEvent => ({
  sessionId: 'sess-1',
  providerMessageId: 'm-1',
  fromMe: false,
  isGroup: false,
  chatId: 'chat-1',
  contactIdentifier: '59399000111',
  messageKind: 'text',
  bodyText: 'Hola, tienen stock?',
  mediaReference: null,
  mediaMimeType: null,
  providerTimestamp: '2026-12-16T12:00:00.000Z',
  ...overrides,
});

const NOW = Date.parse('2026-12-16T12:00:00.000Z');
const decide = (
  c: OpenWaAccountConfig,
  s: OpenWaConversationState,
  e: OpenWaInboundEvent
) => evaluateOpenWaAutomation({ config: c, conversation: s, event: e, nowMs: NOW });

describe('evaluateOpenWaAutomation', () => {
  it('allows a plain customer text when automation is explicitly on', () => {
    expect(decide(config(), state(), event())).toEqual({ allowed: true });
  });

  it('never answers our own messages (loop prevention)', () => {
    expect(decide(config(), state(), event({ fromMe: true }))).toEqual({
      allowed: false,
      reason: 'from_me',
    });
  });

  it('does not automate non-text messages', () => {
    expect(
      decide(config(), state(), event({ messageKind: 'image', bodyText: null }))
    ).toEqual({ allowed: false, reason: 'non_text' });
  });

  it('blocks when automation is not explicitly enabled (default off)', () => {
    expect(decide(config({ automationEnabled: false }), state(), event())).toEqual({
      allowed: false,
      reason: 'automation_disabled',
    });
  });

  it('blocks group chats unless group replies are explicitly enabled', () => {
    expect(decide(config(), state(), event({ isGroup: true }))).toEqual({
      allowed: false,
      reason: 'group_replies_disabled',
    });
    expect(
      decide(config({ groupRepliesEnabled: true }), state(), event({ isGroup: true }))
    ).toEqual({ allowed: true });
  });

  it('pauses under human takeover and on closed conversations', () => {
    expect(decide(config(), state({ status: 'needs_human' }), event())).toEqual({
      allowed: false,
      reason: 'human_takeover',
    });
    expect(decide(config(), state({ status: 'closed' }), event())).toEqual({
      allowed: false,
      reason: 'conversation_closed',
    });
  });

  it('stops the automated chain at the configured limit', () => {
    expect(decide(config(), state({ automatedChainLength: 3 }), event())).toEqual({
      allowed: false,
      reason: 'chain_limit',
    });
    expect(decide(config(), state({ automatedChainLength: 2 }), event())).toEqual({
      allowed: true,
    });
  });

  it('enforces hourly and daily rate limits', () => {
    expect(decide(config(), state({ automatedRepliesLastHour: 20 }), event())).toEqual({
      allowed: false,
      reason: 'hourly_rate_limit',
    });
    expect(decide(config(), state({ automatedRepliesToday: 100 }), event())).toEqual({
      allowed: false,
      reason: 'daily_rate_limit',
    });
  });

  it('enforces the minimum interval between automated replies', () => {
    expect(
      decide(config(), state({ lastAutomatedReplyAtMs: NOW - 10_000 }), event())
    ).toEqual({ allowed: false, reason: 'reply_interval' });
    expect(
      decide(config(), state({ lastAutomatedReplyAtMs: NOW - 31_000 }), event())
    ).toEqual({ allowed: true });
  });

  it('checks fromMe before automation state (own echo is never a policy question)', () => {
    expect(
      decide(config({ automationEnabled: false }), state(), event({ fromMe: true }))
    ).toEqual({ allowed: false, reason: 'from_me' });
  });
});

describe('computeOpenWaReplyKey', () => {
  it('is deterministic for the same inbound message and differs across messages', () => {
    const a = computeOpenWaReplyKey({
      organizationId: 'org-1',
      conversationId: 'conv-1',
      providerMessageId: 'm-1',
    });
    const b = computeOpenWaReplyKey({
      organizationId: 'org-1',
      conversationId: 'conv-1',
      providerMessageId: 'm-1',
    });
    const c = computeOpenWaReplyKey({
      organizationId: 'org-1',
      conversationId: 'conv-1',
      providerMessageId: 'm-2',
    });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});
