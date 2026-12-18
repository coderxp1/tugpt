/**
 * @file whatsapp-provider-openwa.ts
 * @description The OpenWA implementation of the WhatsApp provider
 * contract (whatsapp-provider.ts), over the adapter skeleton in
 * whatsapp-openwa.ts. Everything provider-specific stays in the
 * adapter; this class maps it onto the shared contract:
 *
 *   - Session status: the gateway's SessionStatus vocabulary
 *     (created | initializing | qr_ready | authenticating | ready |
 *     disconnected | action_required | failed) is mapped to the
 *     contract states, and the raw value is preserved in
 *     providerStatus — an upstream status the mapping does not know
 *     maps to 'unknown' and still survives verbatim.
 *   - connectAccount uses the adapter's provisioning half
 *     (OpenWaProvisioningClient, deployment-level key). Without it the
 *     call refuses with 'provisioning_not_configured' rather than
 *     reaching for a key the runtime path must never hold.
 *   - disconnect is the gateway LOGOUT: it ends the WhatsApp session
 *     itself. stopSession (a lesser, resumable halt) is the adapter's
 *     reconnect-adjacent primitive and is not what "disconnect the
 *     account" means in the product.
 *   - Delivery statuses ARE normalized (whatsapp-delivery-status.ts):
 *     the gateway's `message.ack` / `message.failed` / `message.receipt`
 *     events map into the shared delivery vocabulary in the normalized
 *     inbound's `deliveryStatuses`, each record retaining the gateway's
 *     original status verbatim. The legacy `statuses` list stays empty
 *     for this provider: that list is the Meta-shaped raw passthrough,
 *     and OpenWA's reports are carried in the normalized form instead
 *     of being dressed in Meta's shape.
 *   - sendText inherits the adapter's kill-switch refusal: the
 *     adapter's OpenWaOutboundDisabledError classifies to the contract's
 *     'outbound_disabled', thrown before any gateway call.
 */

import {
  OpenWaClient,
  OpenWaError,
  OpenWaOutboundDisabledError,
  OpenWaProvisioningClient,
  OpenWaScopeError,
  normalizeOpenWaWebhook,
  verifyOpenWaWebhookSignature,
  type OpenWaSession,
} from './whatsapp-openwa';
import {
  logSanitizedProviderDiagnostic,
  sanitizeUpstreamDiagnostic,
} from './whatsapp-error-sanitization';
import { extractOpenWaDeliveryStatuses } from './whatsapp-delivery-status';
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

export interface OpenWaProviderDeps {
  client: OpenWaClient;
  /** Deployment-level provisioning. Absent in pure runtime wiring:
   *  connectAccount then refuses explicitly (see the file header). */
  provisioning?: OpenWaProvisioningClient;
}

const GATEWAY_STATUS_STATES: Record<string, WhatsAppSessionState> = {
  ready: 'connected',
  qr_ready: 'qr_ready',
  authenticating: 'authenticating',
  created: 'pending',
  initializing: 'pending',
  disconnected: 'disconnected',
  action_required: 'action_required',
  failed: 'error',
};

function mapSession(session: OpenWaSession): WhatsAppSessionStatus {
  return {
    state: GATEWAY_STATUS_STATES[session.status] ?? 'unknown',
    providerStatus: session.status,
    phoneNumber: session.phone,
    source: 'provider_api',
  };
}

export class OpenWaProvider implements WhatsAppProvider {
  readonly providerId = 'openwa' as const;
  readonly capabilities: WhatsAppProviderCapabilities = {
    provisionableConnections: true,
    qrConnection: true,
    sessionLifecycle: true,
    deliveryStatuses: 'webhook_statuses',
    sendIdempotencyKey: true,
    connectionModel: 'gateway_session',
  };

  constructor(private readonly deps: OpenWaProviderDeps) {}

  async connectAccount(input: {
    displayName: string;
  }): Promise<WhatsAppConnectResult> {
    if (!this.deps.provisioning) {
      throw new WhatsAppProviderError(
        stableWhatsAppProviderErrorMessage('provisioning_not_configured'),
        this.providerId,
        'permanent',
        'provisioning_not_configured'
      );
    }
    try {
      const session = await this.deps.provisioning.createSession(input.displayName);
      return {
        kind: 'session_created',
        providerConnectionIdentifier: session.id,
        status: mapSession(session),
      };
    } catch (err) {
      throw this.classifyError(err);
    }
  }

  async getQrCode(connection: WhatsAppConnectionRef): Promise<WhatsAppQrResult> {
    assertConnectionProvider(this.providerId, connection);
    try {
      const qr = await this.deps.client.getQrCode(
        connection.providerConnectionIdentifier
      );
      const status: WhatsAppSessionStatus = {
        state: GATEWAY_STATUS_STATES[qr.status] ?? 'unknown',
        providerStatus: qr.status,
        phoneNumber: null,
        source: 'provider_api',
      };
      if (qr.qrCode) {
        return { kind: 'qr_code', dataUrl: qr.qrCode, status };
      }
      return { kind: 'not_ready', status };
    } catch (err) {
      throw this.classifyError(err);
    }
  }

  async getSessionStatus(
    connection: WhatsAppConnectionRef
  ): Promise<WhatsAppSessionStatus> {
    assertConnectionProvider(this.providerId, connection);
    try {
      const session = await this.deps.client.getSession(
        connection.providerConnectionIdentifier
      );
      return mapSession(session);
    } catch (err) {
      throw this.classifyError(err);
    }
  }

  async reconnect(
    connection: WhatsAppConnectionRef
  ): Promise<WhatsAppLifecycleResult> {
    assertConnectionProvider(this.providerId, connection);
    try {
      await this.deps.client.startSession(connection.providerConnectionIdentifier);
      return { kind: 'applied', status: await this.getSessionStatus(connection) };
    } catch (err) {
      throw this.classifyError(err);
    }
  }

  async disconnect(
    connection: WhatsAppConnectionRef
  ): Promise<WhatsAppLifecycleResult> {
    assertConnectionProvider(this.providerId, connection);
    try {
      await this.deps.client.logoutSession(connection.providerConnectionIdentifier);
      return { kind: 'applied', status: await this.getSessionStatus(connection) };
    } catch (err) {
      throw this.classifyError(err);
    }
  }

  async sendText(input: WhatsAppSendTextInput): Promise<WhatsAppSendTextResult> {
    assertConnectionProvider(this.providerId, input.connection);
    try {
      return await this.deps.client.sendText({
        sessionId: input.connection.providerConnectionIdentifier,
        chatId: input.to,
        body: input.body,
        idempotencyKey: input.idempotencyKey,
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
    return verifyOpenWaWebhookSignature(rawBody, signatureHeader, secret);
  }

  normalizeInboundWebhook(payload: unknown): WhatsAppNormalizedInbound {
    const normalized = normalizeOpenWaWebhook(payload);
    return {
      messages: normalized.messages,
      statuses: [],
      deliveryStatuses: extractOpenWaDeliveryStatuses(payload),
      sessionEvents: normalized.sessionEvents.map((event) => ({
        event: event.event,
        providerConnectionIdentifier: event.sessionId,
        status: event.status,
        qr: event.qr,
      })),
    };
  }

  classifyError(err: unknown): WhatsAppProviderError {
    if (err instanceof WhatsAppProviderError) return err;
    if (err instanceof OpenWaOutboundDisabledError) {
      return this.buildClassified('permanent', 'outbound_disabled', undefined, err);
    }
    if (err instanceof OpenWaScopeError) {
      return this.buildClassified('permanent', 'session_out_of_scope', undefined, err);
    }
    if (err instanceof OpenWaError) {
      return this.buildClassified(
        err.kind,
        err.kind === 'permanent' ? 'provider_refused' : 'provider_unavailable',
        err.status,
        // The diagnostic the client captured (e.g. the sanitized
        // network failure) is the useful internal evidence; the
        // client's message is our own stable string.
        err.diagnostic ?? err
      );
    }
    return this.buildClassified('transient', 'unknown', undefined, err);
  }

  /**
   * The classification boundary, and the reason it exists: the
   * customer-visible message is selected from the contract's stable
   * table by code, NEVER copied from the source error — an upstream
   * (or future, unforeseen) error message is arbitrary text and must
   * not be able to flow into a customer response by construction, not
   * by wording discipline. The source error's words survive only as
   * the sanitized internal diagnostic, attached to the classified
   * error and emitted to the internal log.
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
