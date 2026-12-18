/**
 * @file whatsapp-provider-meta.ts
 * @description The Meta Cloud API implementation of the WhatsApp
 * provider contract (whatsapp-provider.ts), assembled from the existing
 * concrete pieces — no behaviour change to any of them:
 *
 *   - normalizeInboundWebhook → normalizeWhatsAppEnvelope +
 *     extractWhatsAppStatuses (whatsapp-normalizer.ts), the exact
 *     functions the Meta webhook route uses.
 *   - verifyWebhookSignature → verifySignature from @tugpt/security,
 *     the exact verifier the Meta webhook route uses.
 *   - sendText → a structural send port whose shape is WhatsAppSender's
 *     (apps/worker/src/whatsapp-send.ts). The worker's class satisfies
 *     the port without this module importing across apps; the port is
 *     the boundary the outbound worker already owns.
 *
 * What Meta does NOT have is represented explicitly, per the contract:
 * connections are registered (phone_number_id + token issued by Meta),
 * so connectAccount, getQrCode, reconnect and disconnect return typed
 * `unsupported` results — disconnect in TuGPT is a connection-record
 * change performed by the existing flow, not a provider call, and this
 * class does not invent one. Session status is read from TuGPT's
 * connection record (source: 'connection_record') because Meta exposes
 * no session to poll.
 *
 * The kill switch: sendText consults the same `whatsapp_integration`
 * flag as the outbound worker and the OpenWA adapter, through the same
 * kind of test seam (production never overrides it). While the switch
 * is off, sendText throws 'outbound_disabled' before the send port is
 * touched — the same refusal the OpenWA implementation makes.
 */

import { verifySignature } from '@tugpt/security';
import { featureFlagService } from '@tugpt/feature-flags';
import {
  logSanitizedProviderDiagnostic,
  sanitizeUpstreamDiagnostic,
} from './whatsapp-error-sanitization';
import { mapMetaDeliveryStatus } from './whatsapp-delivery-status';
import {
  extractWhatsAppStatuses,
  normalizeWhatsAppEnvelope,
} from './whatsapp-normalizer';
import {
  assertConnectionProvider,
  stableWhatsAppProviderErrorMessage,
  WhatsAppProviderError,
  type WhatsAppConnectResult,
  type WhatsAppConnectionRef,
  type WhatsAppLifecycleResult,
  type WhatsAppNormalizedInbound,
  type WhatsAppProvider,
  type WhatsAppProviderCapabilities,
  type WhatsAppProviderErrorCode,
  type WhatsAppProviderErrorKind,
  type WhatsAppQrResult,
  type WhatsAppSendTextInput,
  type WhatsAppSendTextResult,
  type WhatsAppSessionState,
  type WhatsAppSessionStatus,
} from './whatsapp-provider';

/**
 * The send boundary, shaped exactly like WhatsAppSender.sendText in
 * apps/worker/src/whatsapp-send.ts. Structural on purpose: the worker
 * owns the sender and its confinement test; this module names the
 * shape it consumes.
 */
export interface MetaWhatsAppSendPort {
  sendText(request: {
    providerPhoneNumberId: string;
    accessToken: string;
    to: string;
    body: string;
  }): Promise<{ providerMessageId: string }>;
}

export interface MetaWhatsAppProviderDeps {
  sendPort: MetaWhatsAppSendPort;
  /** Resolves the connection's Meta access token (the credential
   *  vault in production wiring). Null means no usable credential. */
  resolveAccessToken: (
    providerConnectionIdentifier: string
  ) => Promise<string | null>;
  /** Reads TuGPT's connection record for status. Null means no such
   *  connection. The record's status vocabulary is the table's:
   *  pending | active | disconnected | error. */
  connectionStatusLookup: (
    providerConnectionIdentifier: string
  ) => Promise<{ status: string; phoneNumber: string | null } | null>;
  /** Test seam for the outbound kill switch. Production never sets it. */
  outboundGate?: () => boolean;
}

const CONNECTION_STATUS_STATES: Record<string, WhatsAppSessionState> = {
  active: 'connected',
  pending: 'pending',
  disconnected: 'disconnected',
  error: 'error',
};

export class MetaWhatsAppProvider implements WhatsAppProvider {
  readonly providerId = 'meta' as const;
  readonly capabilities: WhatsAppProviderCapabilities = {
    provisionableConnections: false,
    qrConnection: false,
    sessionLifecycle: false,
    deliveryStatuses: 'webhook_statuses',
    sendIdempotencyKey: false,
    connectionModel: 'registration',
  };

  private readonly outboundGate: () => boolean;

  constructor(private readonly deps: MetaWhatsAppProviderDeps) {
    this.outboundGate =
      deps.outboundGate ??
      (() => featureFlagService.isEnabled('whatsapp_integration'));
  }

  async connectAccount(): Promise<WhatsAppConnectResult> {
    return {
      kind: 'unsupported',
      reason: 'meta_connections_are_registered_not_provisioned',
    };
  }

  async getQrCode(connection: WhatsAppConnectionRef): Promise<WhatsAppQrResult> {
    assertConnectionProvider(this.providerId, connection);
    return { kind: 'unsupported', reason: 'meta_connections_do_not_use_qr' };
  }

  async getSessionStatus(
    connection: WhatsAppConnectionRef
  ): Promise<WhatsAppSessionStatus> {
    assertConnectionProvider(this.providerId, connection);
    const record = await this.deps.connectionStatusLookup(
      connection.providerConnectionIdentifier
    );
    if (!record) {
      return {
        state: 'unknown',
        providerStatus: 'not_found',
        phoneNumber: null,
        source: 'connection_record',
      };
    }
    return {
      state: mapConnectionStatus(record.status),
      providerStatus: record.status,
      phoneNumber: record.phoneNumber,
      source: 'connection_record',
    };
  }

  async reconnect(
    connection: WhatsAppConnectionRef
  ): Promise<WhatsAppLifecycleResult> {
    assertConnectionProvider(this.providerId, connection);
    return {
      kind: 'unsupported',
      reason: 'meta_has_no_gateway_session_to_restart',
    };
  }

  async disconnect(
    connection: WhatsAppConnectionRef
  ): Promise<WhatsAppLifecycleResult> {
    assertConnectionProvider(this.providerId, connection);
    return {
      kind: 'unsupported',
      reason: 'meta_disconnect_is_a_connection_record_change',
    };
  }

  async sendText(input: WhatsAppSendTextInput): Promise<WhatsAppSendTextResult> {
    assertConnectionProvider(this.providerId, input.connection);
    if (!this.outboundGate()) {
      throw new WhatsAppProviderError(
        'Outbound WhatsApp is disabled (whatsapp_integration kill switch is off)',
        this.providerId,
        'permanent',
        'outbound_disabled'
      );
    }
    const accessToken = await this.deps.resolveAccessToken(
      input.connection.providerConnectionIdentifier
    );
    if (!accessToken) {
      throw new WhatsAppProviderError(
        'No Meta access token is provisioned for this connection',
        this.providerId,
        'permanent',
        'missing_credential'
      );
    }
    try {
      return await this.deps.sendPort.sendText({
        providerPhoneNumberId: input.connection.providerConnectionIdentifier,
        accessToken,
        to: input.to,
        body: input.body,
      });
    } catch (err) {
      throw this.classifyError(err);
    }
  }

  verifyWebhookSignature(
    rawBody: Buffer,
    signatureHeader: string | null | undefined,
    secret: string
  ): boolean {
    return verifySignature(rawBody, signatureHeader, secret);
  }

  normalizeInboundWebhook(payload: unknown): WhatsAppNormalizedInbound {
    const statuses = extractWhatsAppStatuses(payload);
    return {
      messages: normalizeWhatsAppEnvelope(payload),
      statuses,
      // The same reports, normalized into the shared delivery
      // vocabulary with Meta's original status retained on each
      // record (whatsapp-delivery-status.ts). The `statuses` list
      // above is unchanged: it is the raw passthrough the receipt
      // path has always consumed.
      deliveryStatuses: statuses.map((status) => ({
        providerMessageId: status.providerMessageId,
        deliveryState: mapMetaDeliveryStatus(status.status),
        providerStatus: status.status,
        providerAck: null,
        providerEvent: 'statuses',
        chatId: null,
        participant: null,
        providerTimestamp: status.providerTimestamp,
      })),
      sessionEvents: [],
    };
  }

  classifyError(err: unknown): WhatsAppProviderError {
    if (err instanceof WhatsAppProviderError) return err;
    // WhatsAppSendError is classified structurally: it lives in the
    // worker app and this module does not import across apps. Its
    // contract — name plus a permanent/transient `kind` — is the same
    // taxonomy, pinned by whatsapp-send.ts and its tests.
    if (
      err instanceof Error &&
      err.name === 'WhatsAppSendError' &&
      'kind' in err &&
      (err.kind === 'permanent' || err.kind === 'transient')
    ) {
      const status =
        'status' in err && typeof err.status === 'number' ? err.status : undefined;
      return this.buildClassified(
        err.kind,
        err.kind === 'permanent' ? 'provider_refused' : 'provider_unavailable',
        status,
        err
      );
    }
    return this.buildClassified('transient', 'unknown', undefined, err);
  }

  /**
   * Same classification boundary as the gateway adapter's: the
   * customer-visible message comes from the contract's stable table,
   * never from the source error — Meta's API error text is upstream
   * text too. The source survives only as the sanitized internal
   * diagnostic, attached to the error and emitted to the internal log.
   */
  private buildClassified(
    kind: WhatsAppProviderErrorKind,
    code: WhatsAppProviderErrorCode,
    status: number | undefined,
    diagnosticSource: unknown
  ): WhatsAppProviderError {
    const diagnostic = sanitizeUpstreamDiagnostic(diagnosticSource);
    logSanitizedProviderDiagnostic({
      providerId: this.providerId,
      code,
      kind,
      diagnostic,
    });
    return new WhatsAppProviderError(
      stableWhatsAppProviderErrorMessage(code),
      this.providerId,
      kind,
      code,
      status,
      diagnostic
    );
  }
}

function mapConnectionStatus(status: string): WhatsAppSessionState {
  return CONNECTION_STATUS_STATES[status] ?? 'unknown';
}
