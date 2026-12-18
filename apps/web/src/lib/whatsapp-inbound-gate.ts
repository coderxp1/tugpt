/**
 * The per-organization gate for WhatsApp INBOUND ingestion.
 *
 * This module is the webhook half of the gate separation (migration
 * 20261129000001). Before the separation, the webhook route consulted the
 * in-code `whatsapp_integration` kill switch — a constant whose documented
 * purpose is outbound ("enabling outbound WhatsApp takes a deliberate code
 * change and a database row") and which is org-blind by construction.
 * Inbound is a customer-facing capability, so it belongs behind the
 * database flag, per organization: `is_feature_enabled` is the only
 * legitimate gate for one of those (see the header of
 * `@tugpt/feature-flags`), and it is the only reader of `feature_flags`
 * this codebase permits (feature-flag-sole-reader.test.ts). This module
 * therefore never touches the table itself: it resolves each connection's
 * organization from `whatsapp_connections` — the same trusted lookup the
 * ingest RPC performs — and asks the RPC.
 *
 * The outbound path is deliberately not here. The outbound worker consults
 * the kill switch and nothing else; no result this function can return is
 * an input to any send decision, and no database row can open the outbound
 * gate.
 */

import { defaultLogger } from '@tugpt/observability';
import { sanitizeUpstreamDiagnostic } from './whatsapp-error-sanitization';

export const WHATSAPP_INBOUND_FLAG_KEY = 'whatsapp_inbound';

/**
 * The gate could not be evaluated at all (connection lookup or RPC failed).
 * Distinct from "evaluated to false": the caller must treat this as a
 * transient failure (HTTP 500, so Meta retries), never as a drop — a
 * database outage must not silently eat customer messages.
 */
export class InboundGateUnavailableError extends Error {
  /**
   * Sanitized diagnostic for restricted internal logs ONLY
   * (whatsapp-error-sanitization.ts). The `message` is a TuGPT-owned
   * stable string; raw database error text is never interpolated
   * into it. Non-enumerable so JSON.stringify cannot carry the
   * diagnostic into a response.
   */
  declare readonly internalDiagnostic?: string;

  constructor(message: string, internalDiagnostic?: string) {
    super(message);
    this.name = 'InboundGateUnavailableError';
    if (internalDiagnostic !== undefined) {
      Object.defineProperty(this, 'internalDiagnostic', {
        value: internalDiagnostic,
        enumerable: false,
      });
    }
  }
}

interface ConnectionGate {
  /** The organization the connection belongs to, or null when no active
   *  connection carries this provider phone_number_id. */
  organizationId: string | null;
  /** True only when `is_feature_enabled` resolved true for that org. */
  enabled: boolean;
}

/**
 * Resolve the inbound gate for a set of provider phone_number_ids.
 *
 * Returns one entry per requested identifier. An identifier with no active
 * connection resolves to `{ organizationId: null, enabled: false }` — a
 * message addressed to a number nobody provisioned is dropped, not
 * errored: there is no organization whose data it could become, and
 * answering 500 would make Meta retry a payload that can never succeed.
 *
 * Throws InboundGateUnavailableError when the database cannot answer.
 */
export async function resolveInboundGate(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adminClient: any,
  providerConnectionIdentifiers: string[],
  requestId: string | null
): Promise<Map<string, ConnectionGate>> {
  const result = new Map<string, ConnectionGate>();
  const orgByConnection = new Map<string, string | null>();

  for (const identifier of new Set(providerConnectionIdentifiers)) {
    const { data, error } = await adminClient
      .from('whatsapp_connections')
      .select('organization_id')
      .eq('provider_phone_number_id', identifier)
      .eq('status', 'active')
      .maybeSingle();

    if (error) {
      const diagnostic = sanitizeUpstreamDiagnostic(
        error.message ?? error.code ?? 'unknown error'
      );
      defaultLogger.error('WhatsApp inbound gate unavailable', undefined, {
        action: 'whatsapp_inbound_gate_unavailable',
        diagnostic,
      });
      throw new InboundGateUnavailableError(
        'WhatsApp inbound gate is temporarily unavailable',
        diagnostic
      );
    }
    orgByConnection.set(identifier, data?.organization_id ?? null);
  }

  // One RPC per distinct organization, not per connection: an organization
  // with two numbers gets one answer, and both connections inherit it.
  const enabledByOrg = new Map<string, boolean>();
  for (const organizationId of new Set(orgByConnection.values())) {
    if (organizationId === null) continue;
    const { data, error } = await adminClient.rpc('is_feature_enabled', {
      p_organization_id: organizationId,
      p_flag_key: WHATSAPP_INBOUND_FLAG_KEY,
    });
    if (error) {
      const diagnostic = sanitizeUpstreamDiagnostic(
        error.message ?? error.code ?? 'unknown error'
      );
      defaultLogger.error('WhatsApp inbound gate unavailable', undefined, {
        action: 'whatsapp_inbound_gate_unavailable',
        diagnostic,
      });
      throw new InboundGateUnavailableError(
        'WhatsApp inbound gate is temporarily unavailable',
        diagnostic
      );
    }
    enabledByOrg.set(organizationId, data === true);
  }

  for (const [identifier, organizationId] of orgByConnection) {
    const enabled = organizationId !== null && enabledByOrg.get(organizationId) === true;
    result.set(identifier, { organizationId, enabled });
    if (!enabled) {
      defaultLogger.warn('WhatsApp inbound event dropped by gate', {
        requestId: requestId ?? undefined,
        providerConnectionIdentifier: identifier,
        reason: organizationId === null ? 'connection_not_found' : 'inbound_disabled',
      });
    }
  }

  return result;
}
