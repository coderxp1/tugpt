/**
 * @file whatsapp-provider-factory.ts
 * @description Server-side provider construction and routing for the
 * WhatsApp provider contract (whatsapp-provider.ts, migration
 * 20261129000049).
 *
 * This is the ONLY place a provider implementation is chosen for a
 * connection, and it chooses from exactly one source of truth: the
 * connection row in `whatsapp_connections`, resolved under the
 * AUTHENTICATED ORGANIZATION the caller is acting for. The
 * organization id is an input from the caller's authenticated context
 * (session or service caller), never from a payload, a header a client
 * can set freely, or the connection row of another organization: the
 * lookup is scoped `id = connectionId AND organization_id =
 * organizationId`, so a connection belonging to another organization
 * is indistinguishable from one that does not exist. That is
 * deliberate — routing must not become a cross-tenant existence
 * oracle.
 *
 * THE OPENWA FLAG. Constructing the OpenWA provider for customer
 * traffic additionally requires the per-organization flag
 * `whatsapp_openwa_provider` to resolve TRUE through the
 * `is_feature_enabled` RPC — the same sanctioned reader the inbound
 * gate uses (whatsapp-inbound-gate.ts), and the only legitimate gate
 * for a customer-facing capability (see the header of
 * @tugpt/feature-flags: per-organization answers belong to that RPC;
 * the in-code kill switches are org-blind build-time constants and
 * cannot express one). The flag is disabled by default in the RPC's
 * own semantics: it ANDs a global row with the organization's row and
 * treats a missing organization row as false, so an organization that
 * was never opted in cannot be enabled by a global row alone. While
 * the flag is off, the OpenWA builder is NEVER INVOKED — no gateway
 * client is constructed, no credential is resolved, nothing about the
 * gateway is touched. The Meta path does not consult this flag at all:
 * Meta construction is exactly as available as it was before this
 * module existed.
 *
 * The flag gates CONSTRUCTION for customer traffic. It is not the
 * outbound kill switch and does not weaken it: a constructed OpenWA
 * provider's sendText still refuses through `whatsapp_integration`,
 * which remains hardcoded off. Nothing in this module sends anything,
 * and nothing here is wired into a route yet — construction is
 * prepared behind the flag so that enabling an organization later is a
 * data decision, not a code change.
 *
 * NO PROVIDER DETAILS LEAK. Callers receive the shared
 * `WhatsAppProvider` interface and a `WhatsAppConnectionRef` — the
 * contract only. Which builder ran, which gateway or API a provider
 * talks to, and how its credentials are resolved stay behind the
 * injected builders the composition root supplies. Dashboard,
 * Workspace and AI runtime call sites consume the contract; they never
 * name a provider implementation, and this module never imports one:
 * the builders are injected precisely so construction policy (this
 * file) and construction mechanics (the composition root) stay apart.
 *
 * SERVER-SIDE ONLY. The deps carry a service-role-shaped admin client.
 * Nothing in this module may be imported by client components: the
 * connection lookup bypasses row-level security by design (it IS the
 * authorization decision), which is exactly why the organization scope
 * is enforced in the query itself.
 */

import { sanitizeUpstreamDiagnostic } from './whatsapp-error-sanitization';
import {
  isWhatsAppProviderId,
  type WhatsAppConnectionRef,
  type WhatsAppProvider,
  type WhatsAppProviderId,
} from './whatsapp-provider';

/** The per-organization flag that gates OpenWA provider construction.
 *  Disabled by default (see the file header). */
export const WHATSAPP_OPENWA_PROVIDER_FLAG_KEY = 'whatsapp_openwa_provider';

export type WhatsAppProviderRoutingErrorCode =
  /** No connection with this id exists FOR THIS ORGANIZATION (a
   *  connection of another organization reads identically). */
  | 'connection_not_found'
  /** The caller expected one provider; the connection is another's. */
  | 'provider_mismatch'
  /** The connection's provider value is outside the closed vocabulary
   *  of migration 20261129000049 — a data state that should not exist. */
  | 'unknown_provider'
  /** The connection is an OpenWA connection and the organization's
   *  OpenWA flag is off: the provider was not constructed. */
  | 'provider_not_enabled'
  /** The routing decision itself could not be evaluated (connection
   *  lookup or flag RPC failed). Distinct from every "no" above: the
   *  caller should treat this as transient, never as a refusal. */
  | 'routing_unavailable';

export class WhatsAppProviderRoutingError extends Error {
  /**
   * Sanitized diagnostic for restricted internal logs ONLY
   * (whatsapp-error-sanitization.ts), e.g. the underlying database
   * error's words after sanitization. The `message` of a routing
   * error is a TuGPT-owned stable string; raw database or upstream
   * error text is never interpolated into it. Non-enumerable so
   * JSON.stringify cannot carry the diagnostic into a response.
   */
  declare readonly internalDiagnostic?: string;

  constructor(
    message: string,
    readonly code: WhatsAppProviderRoutingErrorCode,
    internalDiagnostic?: string
  ) {
    super(message);
    this.name = 'WhatsAppProviderRoutingError';
    if (internalDiagnostic !== undefined) {
      Object.defineProperty(this, 'internalDiagnostic', {
        value: internalDiagnostic,
        enumerable: false,
      });
    }
  }
}

/**
 * Builds the provider implementation for one resolved connection. The
 * composition root supplies one builder per provider id; the builder
 * receives only the contract's connection ref and owns everything
 * provider-specific (clients, credentials, gateway configuration).
 * A builder that throws propagates its error to the factory's caller:
 * builders must therefore throw only TuGPT-owned errors (the gateway
 * client's construction and scope errors are stable TuGPT strings by
 * construction — see whatsapp-openwa.ts), never raw upstream text.
 */
export type WhatsAppProviderBuilder = (
  connection: WhatsAppConnectionRef
) => WhatsAppProvider | Promise<WhatsAppProvider>;

/** The provider registry: the closed provider vocabulary, each id
 *  mapped to its builder. Construction goes through the factory below,
 *  never through this record directly, so the routing rules (org
 *  scoping, the OpenWA flag) cannot be bypassed by a caller that
 *  grabbed a builder. */
export type WhatsAppProviderRegistry = Record<
  WhatsAppProviderId,
  WhatsAppProviderBuilder
>;

export interface WhatsAppProviderFactoryDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adminClient: any;
  registry: WhatsAppProviderRegistry;
}

export interface CreateProviderForConnectionInput {
  /** The authenticated organization the caller is acting for. From the
   *  caller's authenticated context only — never from a payload. */
  organizationId: string;
  /** The TuGPT connection row id (whatsapp_connections.id). */
  connectionId: string;
  /** When the call site is provider-specific by construction (an
   *  OpenWA webhook route, say), the provider it serves. A connection
   *  whose discriminator names another provider is refused with
   *  'provider_mismatch' before any builder or flag is consulted. */
  expectedProvider?: WhatsAppProviderId;
}

export interface CreatedWhatsAppProvider {
  provider: WhatsAppProvider;
  connection: WhatsAppConnectionRef;
}

/**
 * Resolve a connection under the authenticated organization and
 * construct its provider through the registry.
 *
 * Refusals are WhatsAppProviderRoutingError with the codes above. On
 * 'provider_not_enabled' and 'provider_mismatch' no builder was
 * invoked; on 'connection_not_found' nothing was constructed either.
 */
export async function createWhatsAppProviderForConnection(
  deps: WhatsAppProviderFactoryDeps,
  input: CreateProviderForConnectionInput
): Promise<CreatedWhatsAppProvider> {
  const { adminClient, registry } = deps;

  const { data: row, error } = await adminClient
    .from('whatsapp_connections')
    .select('id, organization_id, provider, provider_phone_number_id')
    .eq('id', input.connectionId)
    .eq('organization_id', input.organizationId)
    .maybeSingle();

  if (error) {
    throw new WhatsAppProviderRoutingError(
      'WhatsApp provider routing is temporarily unavailable',
      'routing_unavailable',
      sanitizeUpstreamDiagnostic(error.message ?? error.code ?? 'unknown error')
    );
  }
  if (!row) {
    throw new WhatsAppProviderRoutingError(
      `No WhatsApp connection ${input.connectionId} exists for this organization`,
      'connection_not_found'
    );
  }
  if (!isWhatsAppProviderId(row.provider)) {
    throw new WhatsAppProviderRoutingError(
      `WhatsApp connection ${input.connectionId} carries an unknown provider value`,
      'unknown_provider'
    );
  }
  const providerId: WhatsAppProviderId = row.provider;

  if (input.expectedProvider && input.expectedProvider !== providerId) {
    throw new WhatsAppProviderRoutingError(
      `WhatsApp connection ${input.connectionId} belongs to a different ` +
        `WhatsApp provider than the one this call serves`,
      'provider_mismatch'
    );
  }

  if (providerId === 'openwa') {
    const { data: enabled, error: flagError } = await adminClient.rpc(
      'is_feature_enabled',
      {
        p_organization_id: input.organizationId,
        p_flag_key: WHATSAPP_OPENWA_PROVIDER_FLAG_KEY,
      }
    );
    if (flagError) {
      throw new WhatsAppProviderRoutingError(
        'WhatsApp provider routing is temporarily unavailable',
        'routing_unavailable',
        sanitizeUpstreamDiagnostic(flagError.message ?? flagError.code ?? 'unknown error')
      );
    }
    if (enabled !== true) {
      throw new WhatsAppProviderRoutingError(
        `The WhatsApp provider for this connection is not enabled for ` +
          `this organization`,
        'provider_not_enabled'
      );
    }
  }

  const connection: WhatsAppConnectionRef = {
    connectionId: row.id,
    provider: providerId,
    providerConnectionIdentifier: row.provider_phone_number_id,
  };
  const provider = await registry[providerId](connection);
  return { provider, connection };
}
