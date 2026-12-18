/**
 * Server loader for the Dashboard Overview panels. Server only.
 *
 * Each panel's data is read through the signed-in user's own RLS-bound
 * client, from the same source its full page uses — the organizations row,
 * the Connect capability rows behind the catalogue, the custom-agent list,
 * the organization member list, the customer usage report
 * (`org_usage_report`, the only customer read path for usage; it carries
 * quantities, never costs), and the resolved plan entitlements
 * (`organization_entitlements`, read through lib/billing). Every read fails independently to `null`, and
 * the panels render `null` as "couldn't check", never as zero or empty.
 */

import { createAuthenticatedServerClient } from '@/lib/supabase/server';
import { asChatDb, listCapabilities } from '@/lib/chat/store';
import { listAgents } from '@/lib/workspace-data/agents';
import { asWorkspaceDb } from '@/lib/workspace-data/db';
import { agentsApiAvailable } from '@/lib/workspace/agents';
import { loadMembers } from '@/lib/team/members.server';
import { loadOrgEntitlements } from '@/lib/billing/entitlements';
import { resolveUsageWindow } from '@/lib/analytics/window';
import type { UsageReport, UsageScope } from '@/lib/analytics/usage-report';
import type { SessionContext } from '@/lib/tenant/server';
import { ConversationInboxService } from '@/lib/conversations/service';
import {
  summarizeAgents, summarizeIntegrations, summarizeMembers, summarizePlanEntitlements,
  summarizeRecentConversations, RECENT_CONVERSATIONS_SHOWN,
  type OverviewData, type OverviewOrg,
} from './overview-summary';

type OverviewFacts = Omit<OverviewData, 'entitlements'>;

const UNAVAILABLE: OverviewFacts = {
  recentConversations: null, org: null, integrations: null, agents: null, agentsHeld: false,
  members: null, usage: null, usageScope: 'self', plan: null,
};

interface RpcClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

export async function loadOverviewData(session: SessionContext): Promise<OverviewFacts> {
  const tenant = session.tenant;
  if (!tenant) return UNAVAILABLE;
  const organizationId = tenant.organizationId;
  const role = tenant.role ?? null;
  const usageScope: UsageScope = role === 'owner' || role === 'admin' ? 'organization' : 'self';

  let db: Awaited<ReturnType<typeof createAuthenticatedServerClient>>;
  try {
    db = await createAuthenticatedServerClient();
  } catch {
    return { ...UNAVAILABLE, usageScope };
  }

  const conversationsPromise = (async () => {
    try {
      const page = await new ConversationInboxService(db).listConversations(organizationId, { limit: RECENT_CONVERSATIONS_SHOWN });
      return summarizeRecentConversations(page.conversations);
    } catch { return null; }
  })();

  const orgPromise = (async (): Promise<OverviewOrg | null> => {
    try {
      const { data, error } = await db.from('organizations')
        .select('name, slug, locale, time_zone, created_at')
        .eq('id', organizationId)
        .maybeSingle();
      if (error || !data) return null;
      return {
        name: data.name, slug: data.slug, locale: data.locale,
        timeZone: data.time_zone, createdAt: data.created_at, yourRole: role,
      };
    } catch { return null; }
  })();

  const integrationsPromise = (async () => {
    try {
      return summarizeIntegrations(await listCapabilities(asChatDb(db), organizationId));
    } catch { return null; }
  })();

  const agentsPromise = (async () => {
    if (!agentsApiAvailable) return null;
    try {
      return summarizeAgents(await listAgents(asWorkspaceDb(db), tenant, session.userId));
    } catch { return null; }
  })();

  const membersPromise = (async () => {
    const members = await loadMembers(organizationId);
    return members === null ? null : summarizeMembers(members);
  })();

  const usagePromise = (async () => {
    try {
      const window = resolveUsageWindow('30d', new Date());
      if (!window) return null;
      const { data, error } = await (db as unknown as RpcClient).rpc('org_usage_report', {
        p_organization_id: organizationId,
        p_from: window.from,
        p_to: window.to,
        p_bucket: 'day',
        p_scope: usageScope,
      });
      if (error || !data) return null;
      const totals = (data as UsageReport).totals;
      return totals && typeof totals.requests === 'number' ? totals : null;
    } catch { return null; }
  })();

  const planPromise = (async () => {
    const rows = await loadOrgEntitlements(db as unknown as RpcClient, organizationId);
    return rows === null ? null : summarizePlanEntitlements(rows);
  })();

  const [recentConversations, org, integrations, agents, members, usage, plan] = await Promise.all([
    conversationsPromise, orgPromise, integrationsPromise, agentsPromise, membersPromise, usagePromise, planPromise,
  ]);
  return { recentConversations, org, integrations, agents, agentsHeld: !agentsApiAvailable, members, usage, usageScope, plan };
}
