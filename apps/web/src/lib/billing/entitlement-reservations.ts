/**
 * Atomic entitlement reservations — the enforce-mode write path
 * (Wave 4, development only; enforcement still defaults OFF).
 *
 * WHY THIS EXISTS
 *
 * `checkOrgEntitlement` (entitlements.ts) is check-then-act: it reads
 * the resolved `used` count and decides. Two concurrent callers can
 * both read `used = allowance - 1` and both proceed, overshooting the
 * allowance by one. For advisory display that race is harmless. For
 * enforcement (a seat invitation, a metered action) it is the exact
 * failure paul's Wave 4 directive names: concurrent entitlement
 * enforcement must be atomic.
 *
 * THE ATOMIC PATH (database-owned, house pattern)
 *
 * Atomicity cannot be built in this process — it has to live where
 * the count lives. The specced database function
 * `public.reserve_entitlement` (see ATOMIC-ENTITLEMENT-ENFORCEMENT-SPEC.md
 * in the handover record; migration identifier to be centrally
 * assigned) follows the platform's existing proven pattern from the
 * media quota gate (migration 20260928000002): one transaction,
 * `pg_advisory_xact_lock` keyed on the organization, resolve, check,
 * and record a reservation row, all serialized per organization.
 * Concurrent calls for the same organization therefore queue on the
 * lock and each sees the reservations the previous ones committed.
 *
 * This module is the app-side half of that contract:
 *
 *   - mode 'off' (the shipped default): NO RPC is made and no
 *     reservation is created. The caller gets the advisory decision
 *     from the read path, `allowed: true`, `reserved: false`.
 *     Behavior is byte-for-byte today's behavior.
 *   - mode 'enforce': the reservation RPC is the decision. A
 *     `reserved` outcome allows; `exceeded` / `not_granted` deny with
 *     the reason; ANY failure to reach or parse the RPC denies with
 *     'resolution_unavailable' — in enforce mode an unverifiable
 *     entitlement is not an entitlement, and a half-applied
 *     reservation is never assumed.
 *
 * IDEMPOTENCY: callers pass a stable idempotency key per logical
 * action (for example the invitation token id). The specced RPC
 * returns the existing reservation for a repeated key instead of
 * consuming allowance twice, so a retried request cannot double-book
 * a seat.
 *
 * RELEASE: a reservation that does not convert (the invitation
 * expires unaccepted, the action aborts) is released through
 * `release_entitlement_reservation`, freeing the allowance. The
 * specced RPC also expires reservations after a TTL as a backstop;
 * explicit release is the normal path.
 */

import {
  decideEntitlement,
  entitlementEnforcementMode,
  loadOrgEntitlements,
  type EntitlementDecision,
  type EntitlementDenialReason,
  type EntitlementEnforcementMode,
} from './entitlements';

export interface EntitlementReservation extends EntitlementDecision {
  /** True only when the database recorded a reservation (enforce mode). */
  readonly reserved: boolean;
  /** The reservation id, when one was created or replayed. */
  readonly reservationId: string | null;
  /** True when the outcome is the replay of an earlier identical key. */
  readonly replayed: boolean;
}

interface RpcClient {
  rpc(
    fn: string,
    args: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: unknown }>;
}

interface ReserveRpcPayload {
  reserved: boolean;
  reservation_id: string | null;
  replayed: boolean;
  granted: boolean;
  allowance: number | null;
  used: number;
  source: 'override' | 'plan' | 'none';
  denial_reason: 'not_granted' | 'exceeded' | null;
}

function isReservePayload(data: unknown): data is ReserveRpcPayload {
  if (typeof data !== 'object' || data === null) return false;
  const r = data as Record<string, unknown>;
  return (
    typeof r.reserved === 'boolean' &&
    (r.reservation_id === null || typeof r.reservation_id === 'string') &&
    typeof r.replayed === 'boolean' &&
    typeof r.granted === 'boolean' &&
    (r.allowance === null || typeof r.allowance === 'number') &&
    typeof r.used === 'number' &&
    (r.source === 'override' || r.source === 'plan' || r.source === 'none') &&
    (r.denial_reason === null ||
      r.denial_reason === 'not_granted' ||
      r.denial_reason === 'exceeded')
  );
}

function unavailable(
  metric: string,
  mode: EntitlementEnforcementMode,
): EntitlementReservation {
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
    reserved: false,
    reservationId: null,
    replayed: false,
  };
}

/**
 * Reserve `units` of `metric` for an organization, atomically, when
 * enforcement is on. In the default 'off' mode this performs no write
 * and returns the advisory decision with `reserved: false`.
 */
export async function reserveOrgEntitlement(
  client: RpcClient,
  organizationId: string,
  metric: string,
  units: number,
  idempotencyKey: string,
  mode: EntitlementEnforcementMode = entitlementEnforcementMode(),
): Promise<EntitlementReservation> {
  if (!Number.isInteger(units) || units <= 0) {
    throw new Error(`reserveOrgEntitlement: units must be a positive integer (${units})`);
  }
  if (!idempotencyKey) {
    throw new Error('reserveOrgEntitlement: an idempotency key is required');
  }

  if (mode === 'off') {
    const rows = await loadOrgEntitlements(client, organizationId);
    const decision = decideEntitlement(rows, metric, units, mode);
    return { ...decision, reserved: false, reservationId: null, replayed: false };
  }

  try {
    const { data, error } = await client.rpc('reserve_entitlement', {
      p_organization_id: organizationId,
      p_metric: metric,
      p_units: units,
      p_idempotency_key: idempotencyKey,
    });
    if (error || !isReservePayload(data)) return unavailable(metric, mode);
    const denialReason: EntitlementDenialReason | null = data.reserved
      ? null
      : (data.denial_reason ?? 'resolution_unavailable');
    return {
      metric,
      granted: data.granted,
      allowance: data.allowance,
      used: data.used,
      remaining:
        data.granted && data.allowance !== null
          ? Math.max(data.allowance - data.used, 0)
          : null,
      source: data.source,
      enforcement: mode,
      allowed: data.reserved,
      denialReason: data.reserved ? null : denialReason,
      reserved: data.reserved,
      reservationId: data.reservation_id,
      replayed: data.replayed,
    };
  } catch {
    return unavailable(metric, mode);
  }
}

/**
 * Release a reservation that will not convert, freeing its units.
 * Returns true only when the database confirmed the release; in 'off'
 * mode there is never a reservation to release and this is a no-op
 * returning false.
 */
export async function releaseOrgEntitlementReservation(
  client: RpcClient,
  reservationId: string,
  mode: EntitlementEnforcementMode = entitlementEnforcementMode(),
): Promise<boolean> {
  if (mode === 'off' || !reservationId) return false;
  try {
    const { data, error } = await client.rpc('release_entitlement_reservation', {
      p_reservation_id: reservationId,
    });
    return !error && data === true;
  } catch {
    return false;
  }
}
