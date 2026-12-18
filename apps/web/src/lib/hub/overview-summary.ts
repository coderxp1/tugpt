/**
 * Pure summaries behind the Dashboard Overview panels (paul §3, 2026-12-09).
 *
 * Every figure here is derived from a real read — the Connect capability rows
 * the catalogue itself renders, the organization member list, the custom-agent
 * list, the customer usage report — and each summary is `null` when its read
 * failed, so the UI can say "couldn't check" instead of inventing a zero.
 * This module only reshapes data it is given; it never fetches and never
 * estimates. Costs are deliberately absent: no customer-facing cost source
 * exists (provider costs stay in service-role-only accounting), so the usage
 * panel shows quantities and says costs are not available.
 */

import type { ResolvedEntitlement } from '@tugpt/database';
import type { CapabilityRow } from '@/lib/chat/store';
import type { Member } from '@/lib/team/members.server';
import type { CustomAgent } from '@/lib/workspace-data/agents';
import type { UsageTotals } from '@/lib/analytics/usage-report';
import type { InboxConversation } from '@/lib/conversations/types';
import { sectionOf, type FeatureStatus } from './features';

export interface OverviewOrg {
  readonly name: string;
  readonly slug: string;
  readonly locale: string;
  readonly timeZone: string | null;
  readonly createdAt: string;
  /** The viewer's own role in this organization, from the session. */
  readonly yourRole: string | null;
}

export interface IntegrationsSummary {
  /** Providers with at least one connected capability, in catalogue order. */
  readonly connected: readonly { providerKey: string; providerName: string; capabilities: number }[];
  readonly connectedCount: number;
  /** Providers with at least one capability the organization could connect. */
  readonly connectableCount: number;
  readonly providerCount: number;
}

export interface AgentsSummary {
  readonly total: number;
  /** Up to three agent names, in the order the agents API returned them. */
  readonly names: readonly string[];
}

export interface MembersSummary {
  readonly total: number;
  /** Role keys with their member counts, owners first, then admins, then the rest by count. */
  readonly roles: readonly { role: string; count: number }[];
  /** Up to three display names (name, else email), in membership order. */
  readonly previewNames: readonly string[];
  /** Members beyond the preview, derived from the real total. */
  readonly moreCount: number;
}

export interface EntitlementsSummary {
  readonly ready: number;
  readonly setup: number;
  readonly disabled: number;
  readonly review: number;
  readonly unknown: number;
}

/**
 * The organization's plan position, from `public.organization_entitlements`
 * via lib/billing — a different thing from {@link EntitlementsSummary}
 * above, which counts feature-gate statuses and predates the billing
 * layer. `assigned` is true only when at least one metric resolves from
 * a plan or an override; with the catalogue empty every organization is
 * unassigned, and the panel says so rather than naming a plan.
 */
export interface PlanSummary {
  readonly assigned: boolean;
  readonly rows: readonly ResolvedEntitlement[];
}

export function summarizePlanEntitlements(
  rows: readonly ResolvedEntitlement[],
): PlanSummary {
  return {
    assigned: rows.some((r) => r.source === 'plan' || r.source === 'override'),
    rows,
  };
}

/** How many recent conversations the business overview shows. */
export const RECENT_CONVERSATIONS_SHOWN = 5;

/**
 * The most recent inbox conversations, in the order the inbox service
 * returned them (most recently active first), capped for the overview.
 * The rows are the service's own masked rows: no message text and no raw
 * contact identifier ever crosses into this summary.
 */
export function summarizeRecentConversations(
  conversations: readonly InboxConversation[],
  limit: number = RECENT_CONVERSATIONS_SHOWN,
): readonly InboxConversation[] {
  return conversations.slice(0, Math.max(0, limit));
}

export interface OverviewData {
  /** Recent inbox conversations from ConversationInboxService; null when that read failed. */
  readonly recentConversations: readonly InboxConversation[] | null;
  readonly org: OverviewOrg | null;
  readonly integrations: IntegrationsSummary | null;
  readonly agents: AgentsSummary | null;
  /** Custom agents are switched off for this environment (deployment gate), distinct from a failed read. */
  readonly agentsHeld: boolean;
  readonly members: MembersSummary | null;
  readonly usage: UsageTotals | null;
  readonly usageScope: 'organization' | 'self';
  readonly entitlements: EntitlementsSummary;
  /** Plan entitlements from the billing layer; null when the read failed. */
  readonly plan: PlanSummary | null;
}

/** A provider counts once, however many capabilities it carries; its state is its best capability state. */
export function summarizeIntegrations(rows: readonly CapabilityRow[]): IntegrationsSummary {
  const byProvider = new Map<string, { providerName: string; connected: number; connectable: boolean }>();
  for (const row of rows) {
    const entry = byProvider.get(row.providerKey) ?? { providerName: row.providerName, connected: 0, connectable: false };
    if (row.state === 'connected') entry.connected += 1;
    if (row.state === 'requires_connection') entry.connectable = true;
    byProvider.set(row.providerKey, entry);
  }
  const connected = [...byProvider.entries()]
    .filter(([, e]) => e.connected > 0)
    .map(([providerKey, e]) => ({ providerKey, providerName: e.providerName, capabilities: e.connected }));
  return {
    connected,
    connectedCount: connected.length,
    connectableCount: [...byProvider.values()].filter((e) => e.connectable).length,
    providerCount: byProvider.size,
  };
}

export function summarizeAgents(agents: readonly CustomAgent[]): AgentsSummary {
  return { total: agents.length, names: agents.slice(0, 3).map((a) => a.name) };
}

const ROLE_ORDER: readonly string[] = ['owner', 'admin'];

export function summarizeMembers(members: readonly Member[]): MembersSummary {
  const counts = new Map<string, number>();
  for (const m of members) counts.set(m.role, (counts.get(m.role) ?? 0) + 1);
  const roles = [...counts.entries()]
    .map(([role, count]) => ({ role, count }))
    .sort((a, b) => {
      const rank = (r: string) => { const i = ROLE_ORDER.indexOf(r); return i === -1 ? ROLE_ORDER.length : i; };
      return rank(a.role) - rank(b.role) || b.count - a.count || a.role.localeCompare(b.role);
    });
  const previewNames = members.slice(0, 3).map((m) => m.name ?? m.email).filter((n): n is string => typeof n === 'string' && n.length > 0);
  return { total: members.length, roles, previewNames, moreCount: Math.max(0, members.length - previewNames.length) };
}

/** Counts of the real feature gates, grouped the way the Overview sections group them. */
export function summarizeEntitlements(statuses: readonly FeatureStatus[]): EntitlementsSummary {
  const out: { -readonly [K in keyof EntitlementsSummary]: number } = { ready: 0, setup: 0, disabled: 0, review: 0, unknown: 0 };
  for (const f of statuses) {
    const sec = sectionOf(f.state);
    if (sec === 'ready') out.ready += 1;
    else if (sec === 'setup') out.setup += 1;
    else if (sec === 'disabled') out.disabled += 1;
    else if (sec === 'review') out.review += 1;
    else if (sec === 'unknown') out.unknown += 1;
  }
  return out;
}
