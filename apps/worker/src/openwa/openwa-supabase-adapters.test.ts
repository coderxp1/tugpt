/**
 * OpenWA adapter support tests: canonical hash + the interim in-memory
 * automation ledger. MOCKED data only; the Supabase adapters themselves
 * are exercised against a live database at staging acceptance, not here.
 */
import { describe, expect, it } from 'vitest';
import {
  computeOpenWaCanonicalHash,
  InMemoryOpenWaAutomationLedger,
} from './openwa-supabase-adapters.js';
import type { OpenWaAccountConfig, OpenWaInboundEvent } from './openwa-types.js';

const cfg = {
  providerConnectionIdentifier: 'sess-1',
} as OpenWaAccountConfig;

const evt = (overrides: Partial<OpenWaInboundEvent> = {}): OpenWaInboundEvent => ({
  sessionId: 'sess-1',
  providerMessageId: 'm-1',
  fromMe: false,
  isGroup: false,
  chatId: 'chat-1',
  contactIdentifier: '59399000111',
  messageKind: 'text',
  bodyText: 'Hola',
  mediaReference: null,
  mediaMimeType: null,
  providerTimestamp: '2026-12-16T12:00:00.000Z',
  ...overrides,
});

describe('computeOpenWaCanonicalHash', () => {
  it('is stable for a redelivery of the same event', () => {
    expect(computeOpenWaCanonicalHash(cfg, evt())).toBe(
      computeOpenWaCanonicalHash(cfg, evt())
    );
  });

  it('changes when the content changes (key reuse with different content)', () => {
    expect(computeOpenWaCanonicalHash(cfg, evt())).not.toBe(
      computeOpenWaCanonicalHash(cfg, evt({ bodyText: 'different' }))
    );
  });

  it('normalizes equivalent timestamps to the same hash', () => {
    expect(
      computeOpenWaCanonicalHash(cfg, evt({ providerTimestamp: '2026-12-16T12:00:00.500Z' }))
    ).toBe(computeOpenWaCanonicalHash(cfg, evt()));
  });
});

describe('InMemoryOpenWaAutomationLedger', () => {
  it('counts replies in the hour/day windows and tracks the chain', () => {
    const ledger = new InMemoryOpenWaAutomationLedger();
    const now = Date.parse('2026-12-16T12:00:00.000Z');
    ledger.recordAutomatedReply('org-1', 'conv-1', 'k1', now - 10 * 60_000);
    ledger.recordAutomatedReply('org-1', 'conv-1', 'k2', now - 2 * 3_600_000);
    const snap = ledger.snapshot('org-1', 'conv-1', now);
    expect(snap.automatedRepliesLastHour).toBe(1);
    expect(snap.automatedRepliesToday).toBe(2);
    expect(snap.automatedChainLength).toBe(2);
    expect(snap.lastAutomatedReplyAtMs).toBe(now - 2 * 3_600_000);
    expect(snap.recentAutomatedReplyKeys).toEqual(['k1', 'k2']);
  });

  it('a human action resets only the chain', () => {
    const ledger = new InMemoryOpenWaAutomationLedger();
    const now = Date.parse('2026-12-16T12:00:00.000Z');
    ledger.recordAutomatedReply('org-1', 'conv-1', 'k1', now);
    ledger.recordHumanAction('org-1', 'conv-1');
    const snap = ledger.snapshot('org-1', 'conv-1', now);
    expect(snap.automatedChainLength).toBe(0);
    expect(snap.automatedRepliesLastHour).toBe(1);
  });

  it('keeps tenants and conversations separate', () => {
    const ledger = new InMemoryOpenWaAutomationLedger();
    const now = Date.parse('2026-12-16T12:00:00.000Z');
    ledger.recordAutomatedReply('org-1', 'conv-1', 'k1', now);
    expect(ledger.snapshot('org-2', 'conv-1', now).automatedRepliesToday).toBe(0);
    expect(ledger.snapshot('org-1', 'conv-2', now).automatedRepliesToday).toBe(0);
  });
});
