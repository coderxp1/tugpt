/**
 * Entitlement resolution — the app-side single entry point (billing
 * architecture, 2026-12-13).
 *
 * The database owns the rules. `public.organization_entitlements`
 * (migration 20260903000001) resolves, per organization and metric:
 * an unexpired per-org override first, then the resolving subscription's
 * plan, then nothing — and nothing means NOT GRANTED, never unlimited.
 * `private.check_entitlement` answers the same question inside the
 * database for definer-side callers. This module is the one place the
 * web app asks the question, so a second, drifting copy of the
 * precedence cannot grow in a route somewhere.
 *
 * WHAT THIS MODULE ADDS OVER THE RPC
 *
 * The RPC returns facts (granted / allowance / used / source). Whether a
 * fact becomes a DENIAL is a deployment decision, and today it is not
 * one any organization has made: the plan catalogue ships empty, so
 * every organization currently resolves `source: 'none'` for every
 * metric. Enforcing against that state would deny every seat, draft
 * and WhatsApp number in the product. So enforcement is a mode:
 *
 *   - 'off' (default): decisions are computed and returned, and
 *     `allowed` is always true. Callers may log or display the decision;
 *     nothing is blocked. This is exactly today's behavior.
 *   - 'enforce': `allowed` follows the resolution — not granted, or
 *     used + additional beyond the allowance, denies. A failed
 *     resolution also denies ('resolution_unavailable'): in enforce
 *     mode an entitlement nobody could read is not an entitlement.
 *
 * The mode is read from `TUGPT_ENTITLEMENT_ENFORCEMENT` at call time.
 * Flipping it is an operator action that only makes sense once plans
 * exist; the migration's own header says the same about the catalogue.
 *
 * METRICS ARE THE DATABASE'S VOCABULARY, not this module's: a metric
 * key that `entitlement_metrics` does not carry raises P3F01 in the
 * database and never reaches this layer as a row. Callers ask for the
 * keys that exist today — 'seats', 'whatsapp_numbers', 'ai_drafts' —
 * and a capability with no metric is a product/schema decision (see
 * BILLING-ARCHITECTURE.md), not something to approximate here.
 */

import type { ResolvedEntitlement } from '@tugpt/database';

export type { ResolvedEntitlement };

export type EntitlementEnforcementMode = 'off' | 'enforce';

export type EntitlementDenialReason =
  | 'not_granted'
  | 'exceeded'
  | 'resolution_unavailable';

export interface EntitlementDecision {
  readonly metric: string;
  /** True when a plan or override grants this metric at all. */
  readonly granted: boolean;
  /** Null with granted=true means unlimited. Null when not granted. */
  readonly allowance: number | null;
  readonly used: number;
  /** allowance - used; null when unlimited or not granted. */
  readonly remaining: number | null;
  readonly source: 'override' | 'plan' | 'none';
  readonly enforcement: EntitlementEnforcementMode;
  /** In 'off' mode this is always true — the decision is advisory. */
  readonly allowed: boolean;
  /** Set only when enforcement denied the action. */
  readonly denialReason: EntitlementDenialReason | null;
}

interface RpcClient {
  rpc(
    fn: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: unknown }>;
}

/** The enforcement mode for this process, read fresh so tests and operators can flip it. */
export function entitlementEnforcementMode(
  env: Record<string, string | undefined> = process.env,
): EntitlementEnforcementMode {
  return env.TUGPT_ENTITLEMENT_ENFORCEMENT === 'enforce' ? 'enforce' : 'off';
}

function isResolvedEntitlement(row: unknown): row is ResolvedEntitlement {
  if (typeof row !== 'object' || row === null) return false;
  const r = row as Record<string, unknown>;
  return (
    typeof r.metric === 'string' &&
    (r.kind === 'limit' || r.kind === 'meter') &&
    typeof r.unit === 'string' &&
    typeof r.granted === 'boolean' &&
    (r.allowance === null || typeof r.allowance === 'number') &&
    typeof r.used === 'number' &&
    (r.source === 'override' || r.source === 'plan' || r.source === 'none')
  );
}

/**
 * Every resolved entitlement for an organization, from the member-callable
 * RPC. Returns null when the read fails or the payload is not the shape
 * the database contract promises — callers render null as "couldn't
 * check", never as an empty plan.
 */
export async function loadOrgEntitlements(
  client: RpcClient,
  organizationId: string,
): Promise<readonly ResolvedEntitlement[] | null> {
  try {
    const { data, error } = await client.rpc('organization_entitlements', {
      p_organization_id: organizationId,
    });
    if (error || !Array.isArray(data)) return null;
    if (!data.every(isResolvedEntitlement)) return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * The pure decision: mirror of `private.check_entitlement`'s arithmetic
 * (used + additional <= allowance), plus the enforcement mode. Kept
 * separate from the read so every branch is unit-testable without a
 * database, and so display surfaces can decide from rows they already
 * loaded for the whole organization.
 */
export function decideEntitlement(
  rows: readonly ResolvedEntitlement[] | null,
  metric: string,
  additional = 1,
  mode: EntitlementEnforcementMode = entitlementEnforcementMode(),
): EntitlementDecision {
  if (additional < 0) {
    throw new Error(`decideEntitlement: negative additional (${additional})`);
  }
  if (rows === null) {
    return {
      metric,
      granted: false,
      allowance: null,
      used: 0,
      remaining: null,
      source: 'none',
      enforcement: mode,
      allowed: mode === 'off',
      denialReason: mode === 'enforce' ? 'resolution_unavailable' : null,
    };
  }
  const row = rows.find((r) => r.metric === metric);
  // A metric with no row is a metric the database does not carry. The
  // RPC returns one row per known metric, so absence means unknown —
  // treated exactly like not granted, and in 'off' mode still allowed.
  const granted = row?.granted ?? false;
  const allowance = granted ? (row?.allowance ?? null) : null;
  const used = row?.used ?? 0;
  const remaining =
    granted && allowance !== null ? Math.max(allowance - used, 0) : null;

  let denialReason: EntitlementDenialReason | null = null;
  if (mode === 'enforce') {
    if (!granted) denialReason = 'not_granted';
    else if (allowance !== null && used + additional > allowance) {
      denialReason = 'exceeded';
    }
  }
  return {
    metric,
    granted,
    allowance,
    used,
    remaining,
    source: row?.source ?? 'none',
    enforcement: mode,
    allowed: denialReason === null,
    denialReason,
  };
}

/**
 * The question product paths ask: "may this organization use `metric`
 * for `additional` more units?" Loads the organization's rows and
 * decides. In the default 'off' mode this never blocks; it exists so
 * the consultation point is in place (and observable) before plans and
 * enforcement arrive together.
 */
export async function checkOrgEntitlement(
  client: RpcClient,
  organizationId: string,
  metric: string,
  additional = 1,
  mode: EntitlementEnforcementMode = entitlementEnforcementMode(),
): Promise<EntitlementDecision> {
  const rows = await loadOrgEntitlements(client, organizationId);
  return decideEntitlement(rows, metric, additional, mode);
}
