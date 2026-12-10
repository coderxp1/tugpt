// CRM product-surface access — the first-party availability gate.
//
// The CRM human API is membership-gated by design (session + tenant +
// RLS; see lib/crm-api/context.ts). The Dashboard CRM SECTION adds the
// product gate on top: it appears exactly when the first-party
// provider `tugpt_crm` is live for the organization, which is the same
// registry state that enables the crm.* agent tools:
//
//   * the provider row ships is_available=false (migration
//     20261129000013), so every crm.* capability reads 'not_available'
//     for every organization — the section renders its not-enabled
//     state and nothing is customer-reachable;
//   * flipping availability alone is not enough: an owner/admin must
//     also grant the organization access (set_crm_agent_access), which
//     creates the synthetic org connection and moves the capabilities
//     to 'connected' — only then is the section enabled.
//
// This module is the pure derivation over capability rows, so it is
// testable without a database; access.server.ts is the loader. Nothing
// here flips availability or grants access — those stay owner actions.

import type { CapabilityRow } from '@/lib/chat/store';

export const CRM_PROVIDER_KEY = 'tugpt_crm';

export type CrmAccess =
  /** At least one crm.* capability is connected for this organization. */
  | 'enabled'
  /** The provider is not available on the platform yet (the shipped state). */
  | 'unavailable'
  /** Available on the platform, but this organization has not been granted access. */
  | 'not_granted'
  /** The registry could not be read; the section says so instead of guessing. */
  | 'unknown';

export function deriveCrmAccess(rows: readonly CapabilityRow[] | null): CrmAccess {
  if (rows === null) return 'unknown';
  const crm = rows.filter((r) => r.providerKey === CRM_PROVIDER_KEY);
  if (crm.some((r) => r.state === 'connected')) return 'enabled';
  if (crm.some((r) => r.state === 'requires_connection' || r.state === 'disabled_by_policy')) {
    return 'not_granted';
  }
  return 'unavailable';
}
