/**
 * @file openwa-automation-policy.ts
 * @description The pure automation policy for OpenWA conversations.
 *
 * This module decides whether an automated reply MAY be generated for
 * one persisted inbound message. It is deliberately pure (account
 * config + conversation state + event + clock in, decision out) so
 * every rule is unit-testable without a database, a gateway or a model.
 *
 * The rules, in evaluation order — the first failing rule wins, and
 * every rule fails CLOSED:
 *
 *   1. fromMe            — never answer our own messages. An automated
 *                          reply the gateway echoes back as an inbound
 *                          event would otherwise trigger the next one.
 *   2. non-text          — automation only answers text. Media is
 *                          persisted and left for the media pipeline /
 *                          a human; an image caption is not a prompt.
 *   3. automation off    — the account's master switch (default off).
 *   4. group             — group chats are not answered unless the
 *                          account explicitly enabled group replies.
 *   5. takeover/closed   — 'needs_human' (human takeover) or 'closed'
 *                          pauses automation for the conversation.
 *   6. chain             — maxAutomatedChain automated replies with no
 *                          intervening human action. The bot-loop brake.
 *   7. rate (hour/day)   — per-account usage limits for automation.
 *   8. interval          — minimum spacing between automated replies
 *                          in one conversation.
 *
 * Duplicate suppression is NOT here: it needs the generated body, so it
 * lives in the runtime (computeOpenWaReplyKey + the conversation
 * state's recentAutomatedReplyKeys).
 */

import { createHash } from 'node:crypto';
import type {
  OpenWaAccountConfig,
  OpenWaConversationState,
  OpenWaInboundEvent,
} from './openwa-types.js';

export type OpenWaAutomationBlockReason =
  | 'from_me'
  | 'non_text'
  | 'automation_disabled'
  | 'group_replies_disabled'
  | 'human_takeover'
  | 'conversation_closed'
  | 'chain_limit'
  | 'hourly_rate_limit'
  | 'daily_rate_limit'
  | 'reply_interval';

export type OpenWaAutomationDecision =
  | { allowed: true }
  | { allowed: false; reason: OpenWaAutomationBlockReason };

const ALLOWED: OpenWaAutomationDecision = { allowed: true };

function blocked(reason: OpenWaAutomationBlockReason): OpenWaAutomationDecision {
  return { allowed: false, reason };
}

export function evaluateOpenWaAutomation(input: {
  config: OpenWaAccountConfig;
  conversation: OpenWaConversationState;
  event: OpenWaInboundEvent;
  nowMs: number;
}): OpenWaAutomationDecision {
  const { config, conversation, event } = input;

  // 1. Never answer ourselves — includes echoes of automated replies
  //    and the account owner typing in the WhatsApp app (fromMe), which
  //    is a human action, not a customer message.
  if (event.fromMe) return blocked('from_me');

  // 2. Only text is automatable. Everything else is persisted history.
  if (event.messageKind !== 'text' || !event.bodyText) return blocked('non_text');

  // 3. The account master switch. Default off; a missing settings row
  //    resolves to off in the resolver, so this check is the whole rule.
  if (!config.automationEnabled) return blocked('automation_disabled');

  // 4. Groups: off unless explicitly enabled per account.
  if (event.isGroup && !config.groupRepliesEnabled) {
    return blocked('group_replies_disabled');
  }

  // 5. Human takeover / closed conversations pause automation.
  if (conversation.status === 'needs_human') return blocked('human_takeover');
  if (conversation.status === 'closed') return blocked('conversation_closed');

  // 6. Chain limit: automated replies since the last human action.
  if (conversation.automatedChainLength >= config.maxAutomatedChain) {
    return blocked('chain_limit');
  }

  // 7. Rate limits (per-account usage limits for automation).
  if (conversation.automatedRepliesLastHour >= config.maxAutomatedRepliesPerHour) {
    return blocked('hourly_rate_limit');
  }
  if (conversation.automatedRepliesToday >= config.maxAutomatedRepliesPerDay) {
    return blocked('daily_rate_limit');
  }

  // 8. Minimum spacing between automated replies in this conversation.
  if (
    conversation.lastAutomatedReplyAtMs !== null &&
    input.nowMs - conversation.lastAutomatedReplyAtMs <
      config.minAutomatedReplyIntervalSeconds * 1000
  ) {
    return blocked('reply_interval');
  }

  return ALLOWED;
}

/**
 * Deterministic idempotency key for one automated reply: the reply to
 * a specific inbound provider message in a specific conversation.
 * If the pipeline is re-run for the same inbound message (queue
 * redelivery after the reply was already handed to the sink), the key
 * is identical, the conversation state's recent keys contain it, and
 * the duplicate is suppressed instead of sent twice.
 */
export function computeOpenWaReplyKey(input: {
  organizationId: string;
  conversationId: string;
  providerMessageId: string;
}): string {
  const canonical = JSON.stringify([
    'openwa-automated-reply-v1',
    input.organizationId,
    input.conversationId,
    input.providerMessageId,
  ]);
  return createHash('sha256').update(Buffer.from(canonical, 'utf-8')).digest('hex');
}
