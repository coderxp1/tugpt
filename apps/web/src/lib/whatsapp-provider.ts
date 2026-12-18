/**
 * @file whatsapp-provider.ts
 * @description The stable WhatsApp provider contract (OpenWA provider
 * contract, migration 20261129000049). One typed interface at TuGPT's
 * existing WhatsApp boundaries, satisfied by two implementations:
 *
 *   - MetaWhatsAppProvider (whatsapp-provider-meta.ts) — the existing
 *     Meta Cloud API pieces: the webhook normalizer and status extractor
 *     (whatsapp-normalizer.ts), HMAC verification from @tugpt/security,
 *     and the worker's WhatsAppSender behind a structural send port.
 *     No behaviour change: the Meta webhook route, the inbound gate and
 *     the outbound worker keep using those pieces directly.
 *   - OpenWaProvider (whatsapp-provider-openwa.ts) — the OpenWA gateway
 *     adapter (whatsapp-openwa.ts), behind the same
 *     `whatsapp_integration` kill switch.
 *
 * PROVIDER DIFFERENCES ARE EXPLICIT, NEVER APPROXIMATED. The two
 * providers do not have the same connection model, and this contract
 * refuses to pretend otherwise:
 *
 *   - Meta connections are REGISTERED, not provisioned: a phone_number_id
 *     and a token exist because Meta issued them. There is no session to
 *     start, stop or restart, and no QR code. connectAccount,
 *     getQrCode, reconnect and disconnect therefore return a typed
 *     `unsupported` result with a machine-readable reason instead of a
 *     fake success.
 *   - OpenWA connections are gateway SESSIONS: provisioned, started,
 *     QR-linked, stopped and logged out against a live gateway. Meta has
 *     no equivalent calls.
 *   - Delivery status arrives differently: Meta sends `statuses`
 *     callbacks in the webhook envelope; OpenWA sends `message.ack` /
 *     `message.failed` / `message.receipt` events. Both are normalized
 *     into the shared delivery vocabulary (WhatsAppDeliveryState) in
 *     the normalized inbound's `deliveryStatuses` list, with the
 *     provider's original status retained on every record as evidence
 *     (whatsapp-delivery-status.ts). A provider status the mapping does
 *     not know normalizes to the explicit 'unknown' state — never to
 *     'delivered' or 'read'. The legacy `statuses` list remains the
 *     Meta-shaped raw passthrough it has always been; OpenWA's list
 *     there stays empty because its raw statuses are carried, mapped
 *     and evidenced, in `deliveryStatuses` instead.
 *   - Session lifecycle events exist only for OpenWA (session.* webhooks);
 *     Meta's normalized inbound carries an empty sessionEvents list.
 *   - Addressing differs: Meta sends to a bare phone number; OpenWA
 *     sends to a chat id (`<phone>@c.us`). sendText's `to` is the
 *     provider-shaped address, documented per provider — the contract
 *     does not silently translate between the two forms.
 *   - Credentials differ: Meta sends are authorized per connection by a
 *     Bearer token the caller resolves; the OpenWA runtime client holds
 *     its session-scoped gateway key itself.
 *
 * ERRORS. Every failure a provider raises through this contract is a
 * WhatsAppProviderError with the shared permanent/transient taxonomy
 * the outbound worker's retry semantics already depend on (permanent =
 * retrying unchanged cannot succeed; transient = it may). Provider
 * native errors (WhatsAppSendError, OpenWaError) are classified into it
 * by each implementation's classifyError; they are never leaked across
 * the contract boundary as-is.
 *
 * ERROR TEXT. A WhatsAppProviderError's `message` is customer-visible
 * copy and is produced ONLY from the TuGPT-owned stable messages in
 * WHATSAPP_PROVIDER_ERROR_MESSAGES, selected by code — never from
 * upstream error text, which is arbitrary: it can carry the gateway's
 * brand, internal URLs, credential-shaped material, phone numbers, or
 * prose nobody has reviewed (ChatGPT reply #15 section 7). The
 * upstream's own words survive classification only as a sanitized
 * diagnostic (whatsapp-error-sanitization.ts), attached to the error
 * as the non-enumerable `internalDiagnostic` field and emitted to the
 * internal log. Non-enumerable is deliberate: even a careless
 * JSON.stringify of the error cannot carry the diagnostic into a
 * response body.
 *
 * The provider id vocabulary is the database vocabulary:
 * whatsapp_connections.provider and webhook_events.provider both carry
 * 'meta' | 'openwa' (migration 20261129000049).
 */

import type {
  NormalizedWhatsAppEvent,
  NormalizedWhatsAppStatus,
} from './whatsapp-normalizer';

export const WHATSAPP_PROVIDER_IDS = ['meta', 'openwa'] as const;

export type WhatsAppProviderId = (typeof WHATSAPP_PROVIDER_IDS)[number];

export function isWhatsAppProviderId(value: unknown): value is WhatsAppProviderId {
  return value === 'meta' || value === 'openwa';
}

export type WhatsAppProviderErrorKind = 'permanent' | 'transient';

export type WhatsAppProviderErrorCode =
  /** Outbound is disabled by the whatsapp_integration kill switch. */
  | 'outbound_disabled'
  /** A provider call was attempted for a connection of another provider. */
  | 'provider_mismatch'
  /** The provider refused the request (4xx-class): permanent. */
  | 'provider_refused'
  /** The provider could not be reached or answered 5xx: transient. */
  | 'provider_unavailable'
  /** A required per-connection credential could not be resolved. */
  | 'missing_credential'
  /** A gateway session is outside this client's explicit scope. */
  | 'session_out_of_scope'
  /** Provisioning was attempted without a provisioning client. */
  | 'provisioning_not_configured'
  /** Anything else; `kind` still carries the retry semantics. */
  | 'unknown';

/**
 * The ONLY messages a WhatsAppProviderError may carry, keyed by code.
 * TuGPT-owned and stable: classifyError implementations select from
 * this table and never interpolate upstream text, identifiers, or
 * values into a message. Wording changes here are copy changes and go
 * through review like any other customer copy.
 */
export const WHATSAPP_PROVIDER_ERROR_MESSAGES: Record<
  WhatsAppProviderErrorCode,
  string
> = {
  outbound_disabled:
    'Outbound WhatsApp is disabled (whatsapp_integration kill switch is off)',
  provider_mismatch:
    'This WhatsApp connection belongs to a different WhatsApp provider than the one this call serves',
  provider_refused: 'The WhatsApp provider refused the request',
  provider_unavailable: 'The WhatsApp provider is temporarily unavailable',
  missing_credential:
    'No access credential is provisioned for this WhatsApp connection',
  session_out_of_scope:
    'The WhatsApp session for this connection is outside the authorized scope for this operation',
  provisioning_not_configured:
    'WhatsApp gateway provisioning is not configured for this provider instance: ' +
    'session creation requires the deployment-level provisioning client',
  unknown: 'An unexpected WhatsApp provider error occurred',
};

export function stableWhatsAppProviderErrorMessage(
  code: WhatsAppProviderErrorCode
): string {
  return WHATSAPP_PROVIDER_ERROR_MESSAGES[code];
}

export class WhatsAppProviderError extends Error {
  /**
   * Sanitized upstream diagnostic for restricted internal logs ONLY
   * (whatsapp-error-sanitization.ts). Never serialize it into a
   * customer response, UI state, or notification. Defined as a
   * non-enumerable property so it cannot leak through JSON.stringify.
   */
  declare readonly internalDiagnostic?: string;

  constructor(
    message: string,
    readonly providerId: WhatsAppProviderId,
    readonly kind: WhatsAppProviderErrorKind,
    readonly code: WhatsAppProviderErrorCode = 'unknown',
    readonly status?: number,
    internalDiagnostic?: string
  ) {
    super(message);
    this.name = 'WhatsAppProviderError';
    if (internalDiagnostic !== undefined) {
      Object.defineProperty(this, 'internalDiagnostic', {
        value: internalDiagnostic,
        enumerable: false,
      });
    }
  }
}

/** A connection as the contract addresses it: its TuGPT row id plus the
 *  provider-side identifier the ingest path resolves by. For 'meta' the
 *  identifier is Meta's phone_number_id; for 'openwa' it is the gateway
 *  session id (migration 20261129000049, provider_phone_number_id). */
export interface WhatsAppConnectionRef {
  connectionId: string;
  provider: WhatsAppProviderId;
  providerConnectionIdentifier: string;
}

export type WhatsAppSessionState =
  | 'connected'
  | 'disconnected'
  | 'pending'
  | 'qr_ready'
  | 'authenticating'
  | 'action_required'
  | 'error'
  | 'unknown';

export interface WhatsAppSessionStatus {
  state: WhatsAppSessionState;
  /** The provider's own status vocabulary, carried verbatim. The mapped
   *  `state` is for branching; this field is never silently dropped, so
   *  a provider status the mapping does not know survives as evidence. */
  providerStatus: string;
  phoneNumber: string | null;
  /** Where the answer came from: a live provider API call, or TuGPT's
   *  connection record (Meta has no session API to poll). */
  source: 'provider_api' | 'connection_record';
}

/** connectAccount outcomes. Meta's variant is not an error: it is the
 *  explicit statement that Meta connections come into existence by
 *  registration, outside this contract's calls. */
export type WhatsAppConnectResult =
  | {
      kind: 'session_created';
      providerConnectionIdentifier: string;
      status: WhatsAppSessionStatus;
    }
  | { kind: 'unsupported'; reason: 'meta_connections_are_registered_not_provisioned' };

export type WhatsAppQrResult =
  | { kind: 'qr_code'; dataUrl: string; status: WhatsAppSessionStatus }
  | { kind: 'not_ready'; status: WhatsAppSessionStatus }
  | { kind: 'unsupported'; reason: 'meta_connections_do_not_use_qr' };

export type WhatsAppLifecycleResult =
  | { kind: 'applied'; status: WhatsAppSessionStatus }
  | {
      kind: 'unsupported';
      reason:
        | 'meta_has_no_gateway_session_to_restart'
        | 'meta_disconnect_is_a_connection_record_change';
    };

export interface WhatsAppSendTextInput {
  connection: WhatsAppConnectionRef;
  /** Provider-shaped address: Meta — bare phone number (E.164 digits);
   *  OpenWA — chat id (`<phone>@c.us`, `<id>@g.us`). */
  to: string;
  body: string;
  /** Caller-supplied idempotency key where the provider honours one
   *  (OpenWA forwards it; Meta's send has no idempotency key — the
   *  field is accepted and unused there, which the capabilities record). */
  idempotencyKey?: string;
}

export interface WhatsAppSendTextResult {
  providerMessageId: string;
}

/** A provider session lifecycle event, normalized. Only OpenWA emits
 *  these today; Meta's list is empty by construction. */
export interface WhatsAppSessionEvent {
  event: string;
  providerConnectionIdentifier: string;
  status: string | null;
  qr: string | null;
}

/**
 * TuGPT's explicit delivery vocabulary, shared by both providers.
 *
 * The first five states are the ones the delivery-receipt path has
 * always used (migration 20261022000005 accepts exactly
 * sent | delivered | read | failed; 'pending' is the pre-acceptance
 * state OpenWA reports and Meta never does). 'unknown' is the explicit
 * destination for any provider status the mapping does not know: an
 * unrecognized status is evidence of something the mapping has not
 * covered, and it must never be silently promoted to 'delivered' or
 * 'read'.
 */
export type WhatsAppDeliveryState =
  | 'pending'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed'
  | 'unknown';

/**
 * One delivery-status event, normalized into the shared vocabulary.
 *
 * `deliveryState` is for branching. The provider's original report is
 * retained verbatim as evidence on the same record: `providerStatus`
 * (the status string exactly as the provider sent it, null when the
 * provider sent none), `providerAck` (OpenWA's deprecated legacy ack
 * integer, when present) and `providerEvent` (the webhook event the
 * report arrived on). A record whose providerStatus is unrecognized
 * carries deliveryState 'unknown' and the raw value untouched, so the
 * gap is visible in the data rather than hidden by a guess.
 */
export interface NormalizedWhatsAppDeliveryStatus {
  /** The provider message id of OUR outbound message. */
  providerMessageId: string;
  deliveryState: WhatsAppDeliveryState;
  /** The provider's own status vocabulary, carried verbatim. */
  providerStatus: string | null;
  /** OpenWA's legacy numeric ack (-1..3), when the payload carried one. */
  providerAck: number | null;
  /** The webhook event this report arrived on ('message.ack',
   *  'message.failed', 'message.receipt', 'statuses' for Meta). */
  providerEvent: string;
  /** The chat the report concerns, when the provider named one. */
  chatId: string | null;
  /** Per-recipient receipts (OpenWA group/status messages): the
   *  participant this receipt is about. Null for whole-message reports. */
  participant: string | null;
  /** ISO timestamp of the provider event, when the provider sent one. */
  providerTimestamp: string | null;
}

/** One inbound webhook payload, normalized across providers. Media
 *  normalization is part of this shape: messages carry the shared
 *  NormalizedWhatsAppEvent media fields (mediaReference/mediaMimeType)
 *  exactly as each provider's normalizer produces them — Meta's media
 *  id, OpenWA's provider message id reference (bytes fetched later
 *  through the gateway's media endpoints). */
export interface WhatsAppNormalizedInbound {
  messages: NormalizedWhatsAppEvent[];
  statuses: NormalizedWhatsAppStatus[];
  /** Delivery reports normalized into the shared vocabulary, with the
   *  provider's original status retained on each record. Both
   *  providers populate this; see whatsapp-delivery-status.ts. */
  deliveryStatuses: NormalizedWhatsAppDeliveryStatus[];
  sessionEvents: WhatsAppSessionEvent[];
}

export interface WhatsAppProviderCapabilities {
  /** Connections are created through this contract (gateway sessions). */
  provisionableConnections: boolean;
  /** QR-code account linking exists. */
  qrConnection: boolean;
  /** A live session can be started/stopped (gateway session model). */
  sessionLifecycle: boolean;
  /** Delivery statuses are normalized from inbound webhooks today. */
  deliveryStatuses: 'webhook_statuses' | 'not_normalized';
  /** sendText honours a caller-supplied idempotency key. */
  sendIdempotencyKey: boolean;
  /** The connection model, named rather than implied. */
  connectionModel: 'registration' | 'gateway_session';
}

export interface WhatsAppProvider {
  readonly providerId: WhatsAppProviderId;
  readonly capabilities: WhatsAppProviderCapabilities;

  /** Create a connection with the provider. Meta: returns the explicit
   *  `unsupported` registration result. OpenWA: provisions a gateway
   *  session (requires the provisioning half of the adapter). */
  connectAccount(input: { displayName: string }): Promise<WhatsAppConnectResult>;

  /** The QR code to link an account, when the provider has one and the
   *  session is waiting for a scan. */
  getQrCode(connection: WhatsAppConnectionRef): Promise<WhatsAppQrResult>;

  /** Current session/connection status, with the provider's raw status
   *  preserved alongside the mapped state. */
  getSessionStatus(connection: WhatsAppConnectionRef): Promise<WhatsAppSessionStatus>;

  /** Restart a disconnected session. OpenWA only; Meta returns the
   *  explicit unsupported result. */
  reconnect(connection: WhatsAppConnectionRef): Promise<WhatsAppLifecycleResult>;

  /** End the provider-side session. OpenWA: gateway logout. Meta:
   *  disconnect is a TuGPT connection-record change (the existing flow),
   *  so the contract says so instead of faking a provider call. */
  disconnect(connection: WhatsAppConnectionRef): Promise<WhatsAppLifecycleResult>;

  /** Send one text message. Gated by the whatsapp_integration kill
   *  switch in BOTH implementations: while it is off this throws a
   *  WhatsAppProviderError with code 'outbound_disabled' before any
   *  provider call. */
  sendText(input: WhatsAppSendTextInput): Promise<WhatsAppSendTextResult>;

  /** Verify an inbound webhook's authenticity (HMAC-SHA256,
   *  `sha256=<hex>`). A blank secret fails closed in both providers. */
  verifyWebhookSignature(
    rawBody: Buffer,
    signatureHeader: string | null | undefined,
    secret: string
  ): boolean;

  /** Normalize one inbound webhook payload (messages, delivery
   *  statuses, session events, media references). Malformed payloads
   *  normalize to empty lists, never throw — matching both existing
   *  normalizers. */
  normalizeInboundWebhook(payload: unknown): WhatsAppNormalizedInbound;

  /** Classify any error this provider produced into the shared
   *  taxonomy. Unknown errors classify as transient 'unknown': the
   *  retry-safe side for failures nobody has characterized yet. */
  classifyError(err: unknown): WhatsAppProviderError;
}

/** Shared guard for implementations: a connection ref naming another
 *  provider is a programming error, refused before any provider call. */
export function assertConnectionProvider(
  providerId: WhatsAppProviderId,
  connection: WhatsAppConnectionRef
): void {
  if (connection.provider !== providerId) {
    throw new WhatsAppProviderError(
      stableWhatsAppProviderErrorMessage('provider_mismatch'),
      providerId,
      'permanent',
      'provider_mismatch'
    );
  }
}
