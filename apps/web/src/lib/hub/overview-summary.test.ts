import { describe, expect, it } from 'vitest';
import type { CapabilityRow } from '@/lib/chat/store';
import type { Member } from '@/lib/team/members.server';
import type { CustomAgent } from '@/lib/workspace-data/agents';
import type { FeatureStatus } from './features';
import type { InboxConversation } from '@/lib/conversations/types';
import {
  summarizeAgents, summarizeEntitlements, summarizeIntegrations, summarizeMembers, summarizeRecentConversations,
} from './overview-summary';

const cap = (providerKey: string, providerName: string, state: CapabilityRow['state'], capabilityKey = 'x'): CapabilityRow => ({
  capabilityKey, providerKey, providerName, description: '', permissionClass: 'read', state, connectionId: null,
});

const member = (name: string | null, email: string | null, role: string): Member => ({
  userId: `u-${name ?? email ?? role}`, name, email, role, joinedAt: '2026-01-01T00:00:00Z',
});

const agent = (name: string): CustomAgent => ({ id: `a-${name}`, name } as unknown as CustomAgent);

const status = (state: FeatureStatus['state']): FeatureStatus => ({
  key: 'chat', name: 'Chat', href: null, state, group: 'workspace', detail: '', action: null, who: null,
});

describe('summarizeIntegrations', () => {
  it('counts a provider once and reports its connected capability count', () => {
    const s = summarizeIntegrations([
      cap('google', 'Google', 'connected', 'calendar.find_availability'),
      cap('google', 'Google', 'connected', 'calendar.create_event'),
      cap('google', 'Google', 'requires_connection', 'gmail.list'),
      cap('microsoft', 'Microsoft 365', 'requires_connection'),
      cap('slack', 'Slack', 'disabled_by_policy'),
    ]);
    expect(s.providerCount).toBe(3);
    expect(s.connectedCount).toBe(1);
    expect(s.connected).toEqual([{ providerKey: 'google', providerName: 'Google', capabilities: 2 }]);
    expect(s.connectableCount).toBe(2);
  });

  it('reports zero connected for an empty catalogue', () => {
    const s = summarizeIntegrations([]);
    expect(s).toEqual({ connected: [], connectedCount: 0, connectableCount: 0, providerCount: 0 });
  });
});

describe('summarizeMembers', () => {
  it('totals members, orders roles owner-first and previews names with the remainder counted', () => {
    const s = summarizeMembers([
      member('Anna Berger', 'anna@example.test', 'member'),
      member('Ben Kraus', 'ben@example.test', 'owner'),
      member(null, 'clara@example.test', 'admin'),
      member('Dana Ruiz', 'dana@example.test', 'member'),
    ]);
    expect(s.total).toBe(4);
    expect(s.roles).toEqual([
      { role: 'owner', count: 1 },
      { role: 'admin', count: 1 },
      { role: 'member', count: 2 },
    ]);
    expect(s.previewNames).toEqual(['Anna Berger', 'Ben Kraus', 'clara@example.test']);
    expect(s.moreCount).toBe(1);
  });

  it('handles an organization of one', () => {
    const s = summarizeMembers([member('Solo', 'solo@example.test', 'owner')]);
    expect(s).toEqual({ total: 1, roles: [{ role: 'owner', count: 1 }], previewNames: ['Solo'], moreCount: 0 });
  });
});

describe('summarizeAgents', () => {
  it('totals agents and previews the first three names', () => {
    const s = summarizeAgents([agent('Support'), agent('Sales'), agent('Ops'), agent('Legal')]);
    expect(s).toEqual({ total: 4, names: ['Support', 'Sales', 'Ops'] });
  });
});

describe('summarizeRecentConversations', () => {
  const conv = (id: string): InboxConversation => ({
    id, contact_display: '+593 ••• ••• 000', status: 'open', activity_at: '2026-12-10T00:00:00Z', awaiting_draft_id: null, assigned_to: null,
  });
  it('keeps the inbox order and caps the overview at five rows', () => {
    const rows = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'].map(conv);
    expect(summarizeRecentConversations(rows).map((c) => c.id)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5']);
  });
  it('returns an empty list for an organization with no conversations', () => {
    expect(summarizeRecentConversations([])).toEqual([]);
  });
});

describe('summarizeEntitlements', () => {
  it('groups the real gate states the way the Overview sections do', () => {
    const s = summarizeEntitlements([
      status('available'), status('partial'), status('setup_required'),
      status('disabled'), status('under_review'), status('unknown'), status('not_implemented'),
    ]);
    expect(s).toEqual({ ready: 2, setup: 1, disabled: 1, review: 1, unknown: 1 });
  });
});
