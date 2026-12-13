/**
 * Unified per-organization usage — the read side (billing architecture,
 * 2026-12-13).
 *
 * Consumption lives in three real ledgers, written by three different
 * paths, and until now no single read joined them:
 *
 *   - Model usage (chat, agents, drafts, transcription, images-as-model-
 *     calls): `provider_usage_events`, read through the customer RPC
 *     `public.org_usage_report` — quantities only, never provider, model,
 *     price or cost. This module does not invent a second read of that
 *     ledger; it calls the same RPC the analytics route calls.
 *   - Media generation (Image Studio / video lanes): `media_generation_jobs`,
 *     one row per job, member-readable under RLS. Counted here by kind,
 *     lane and status, plus a GPU-seconds figure weighted by the SAME
 *     reference costs the quota gate uses
 *     (`private.media_lane_gpu_seconds`: lightning 100, quality 500,
 *     image 10). Those weights are documented in migration
 *     20260928000002 as UNMEASURED planning estimates — the figure is a
 *     weighted job count, not a measured cost, and is labelled as such.
 *   - Integration executions: `connect_tool_calls` (built-in providers)
 *     and `mcp_tool_calls` (customer MCP), the append-only audit tables.
 *     Counted by outcome. Note the RLS asymmetry, inherited not hidden:
 *     connect_tool_calls is org-wide only for owner/admin (actors see
 *     their own calls), mcp_tool_calls is org-wide for every member.
 *     This summary is an owner/admin surface; the route enforces that.
 *
 * Each section fails independently to null — "couldn't check" — and no
 * section ever falls back to zero, an estimate, or another section's
 * numbers. Costs are absent by design: there is no customer-facing cost
 * source, and this module does not derive one.
 */

import type { UsageReport, UsageTotals } from '@/lib/analytics/usage-report';

export interface ModelUsageSection {
  readonly totals: UsageTotals;
  readonly byFeature: UsageReport['by_feature'];
}

export interface MediaUsageSection {
  /** Jobs submitted in the window, by kind. */
  readonly images: number;
  readonly videos: number;
  /** Jobs by lane (image lane for images; params.lane for video). */
  readonly byLane: Readonly<Record<'image' | 'lightning' | 'quality', number>>;
  /** Jobs that reached a terminal non-success state in the window. */
  readonly failed: number;
  /**
   * Reference-cost-weighted GPU seconds (weights 100/500/10 — planning
   * estimates, not measurements). Null when the window holds more jobs
   * than the bounded read returns: an incomplete sum would be a wrong
   * number presented as a total.
   */
  readonly referenceGpuSeconds: number | null;
}

export interface IntegrationUsageSection {
  readonly connectCalls: number;
  readonly connectSucceeded: number;
  readonly mcpCalls: number;
  readonly mcpSucceeded: number;
}

export interface OrgUsageSummary {
  readonly window: { readonly from: string; readonly to: string };
  readonly model: ModelUsageSection | null;
  readonly media: MediaUsageSection | null;
  readonly integrations: IntegrationUsageSection | null;
}

/** Reference GPU-second weights — mirror of private.media_lane_gpu_seconds. */
export const MEDIA_LANE_REFERENCE_GPU_SECONDS = {
  lightning: 100,
  quality: 500,
  image: 10,
} as const;

export type MediaLane = keyof typeof MEDIA_LANE_REFERENCE_GPU_SECONDS;

/** The lane derivation, identical to submit_media_job / check_media_quota. */
export function mediaLaneOf(kind: string, params: unknown): MediaLane | null {
  if (kind === 'image') return 'image';
  if (kind !== 'video') return null;
  const lane =
    typeof params === 'object' && params !== null
      ? (params as Record<string, unknown>).lane
      : undefined;
  return lane === 'quality' ? 'quality' : 'lightning';
}

export interface BillingRpcClient {
  rpc(
    fn: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: unknown }>;
}

/**
 * The table reads below go through a deliberately narrow structural
 * interface — one PostgREST-shaped result ({ data, error, count }) and
 * the four chainable filters this module uses. The app's Supabase
 * client is cast to it at the call site, the same pattern
 * lib/hub/overview-data.ts uses for its RPC reads.
 */
interface QueryResult {
  data: Record<string, unknown>[] | null;
  error: unknown;
  count: number | null;
}

interface FilterChain extends PromiseLike<QueryResult> {
  eq(column: string, value: unknown): FilterChain;
  gte(column: string, value: unknown): FilterChain;
  lt(column: string, value: unknown): FilterChain;
  limit(count: number): FilterChain;
}

export interface BillingTableClient {
  from(table: string): {
    select(
      columns: string,
      options?: { count?: 'exact'; head?: boolean },
    ): FilterChain;
  };
}

const MEDIA_ROW_CAP = 10_000;

async function loadModelSection(
  client: BillingRpcClient,
  organizationId: string,
  from: string,
  to: string,
): Promise<ModelUsageSection | null> {
  try {
    const { data, error } = await client.rpc('org_usage_report', {
      p_organization_id: organizationId,
      p_from: from,
      p_to: to,
      p_bucket: 'day',
      p_scope: 'organization',
    });
    if (error || typeof data !== 'object' || data === null) return null;
    const report = data as UsageReport;
    if (!report.totals || typeof report.totals.requests !== 'number') {
      return null;
    }
    return { totals: report.totals, byFeature: report.by_feature ?? [] };
  } catch {
    return null;
  }
}

async function loadMediaSection(
  client: BillingTableClient,
  organizationId: string,
  from: string,
  to: string,
): Promise<MediaUsageSection | null> {
  try {
    const { data, error } = await client
      .from('media_generation_jobs')
      .select('kind, params, status')
      .eq('organization_id', organizationId)
      .gte('created_at', from)
      .lt('created_at', to)
      .limit(MEDIA_ROW_CAP + 1);
    if (error || !Array.isArray(data)) return null;

    let images = 0;
    let videos = 0;
    let failed = 0;
    const byLane = { image: 0, lightning: 0, quality: 0 };
    let gpuSeconds = 0;
    for (const row of data) {
      const kind = row.kind;
      if (kind === 'image') images += 1;
      else if (kind === 'video') videos += 1;
      else continue;
      const lane = mediaLaneOf(kind as string, row.params);
      if (lane !== null) {
        byLane[lane] += 1;
        gpuSeconds += MEDIA_LANE_REFERENCE_GPU_SECONDS[lane];
      }
      const status = row.status;
      // The job status vocabulary (20260927000001 + later unions):
      // dead_lettered and cancelled are the terminal non-success states.
      if (status === 'dead_lettered' || status === 'cancelled') {
        failed += 1;
      }
    }
    return {
      images,
      videos,
      byLane,
      failed,
      referenceGpuSeconds: data.length > MEDIA_ROW_CAP ? null : gpuSeconds,
    };
  } catch {
    return null;
  }
}

async function countCalls(
  client: BillingTableClient,
  table: 'connect_tool_calls' | 'mcp_tool_calls',
  organizationId: string,
  from: string,
  to: string,
  outcome: string | null,
): Promise<number | null> {
  try {
    let chain = client
      .from(table)
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', organizationId)
      .gte('created_at', from)
      .lt('created_at', to);
    if (outcome !== null) chain = chain.eq('outcome', outcome);
    const { count, error } = await chain;
    if (error || typeof count !== 'number') return null;
    return count;
  } catch {
    return null;
  }
}

async function loadIntegrationSection(
  client: BillingTableClient,
  organizationId: string,
  from: string,
  to: string,
): Promise<IntegrationUsageSection | null> {
  const [connectCalls, connectSucceeded, mcpCalls, mcpSucceeded] =
    await Promise.all([
      countCalls(client, 'connect_tool_calls', organizationId, from, to, null),
      countCalls(client, 'connect_tool_calls', organizationId, from, to, 'succeeded'),
      countCalls(client, 'mcp_tool_calls', organizationId, from, to, null),
      countCalls(client, 'mcp_tool_calls', organizationId, from, to, 'succeeded'),
    ]);
  if (
    connectCalls === null ||
    connectSucceeded === null ||
    mcpCalls === null ||
    mcpSucceeded === null
  ) {
    return null;
  }
  return { connectCalls, connectSucceeded, mcpCalls, mcpSucceeded };
}

/**
 * The unified read. `client` is the caller's RLS-bound session client —
 * never a service-role client: every figure here is bounded by what the
 * signed-in member may see, and org_usage_report derives its caller
 * from auth.uid() inside the definer.
 */
export async function loadOrgUsageSummary(
  client: BillingRpcClient & BillingTableClient,
  organizationId: string,
  window: { from: string; to: string },
): Promise<OrgUsageSummary> {
  const [model, media, integrations] = await Promise.all([
    loadModelSection(client, organizationId, window.from, window.to),
    loadMediaSection(client, organizationId, window.from, window.to),
    loadIntegrationSection(client, organizationId, window.from, window.to),
  ]);
  return { window, model, media, integrations };
}
