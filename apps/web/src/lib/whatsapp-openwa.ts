/**
 * @file whatsapp-openwa.ts
 * @description Provider adapter skeleton for OpenWA (self-hosted WhatsApp
 * gateway, https://github.com/rmyndharis/OpenWA, pinned upstream commit
 * 50fa8df1692ce26773baa6afe7888212e058545a, release v0.39.2) behind TuGPT's
 * existing WhatsApp service boundaries. The Meta provider
 * (apps/worker/src/whatsapp-send.ts, the webhook route and
 * whatsapp-normalizer.ts) is untouched and remains the default; this module
 * is the second provider the provider-independent shape was kept for.
 *
 * WHAT THIS MODULE IS AND IS NOT
 *
 * It is a client + webhook-ingestion skeleton, exercised only by unit tests
 * against a mocked OpenWA HTTP API (whatsapp-openwa.test.ts). No real
 * OpenWA deployment was reachable when it was written, no real WhatsApp
 * connection has been made through it, and nothing in production wires it
 * up yet. The remaining wiring (a whatsapp_connections provider column
 * value of 'openwa', an OpenWA webhook route beside the Meta one, and the
 * outbound worker learning a second sender) is deliberately NOT in this
 * change: the worker's outbound-gate test confines send references to
 * whatsapp-send.ts, and widening that confinement is an owner-visible
 * decision, not a side effect of adding a provider.
 *
 * THE GATE. sendText consults the same `whatsapp_integration` kill switch
 * as the Meta outbound worker (hardcoded `false` in @tugpt/feature-flags,
 * ADR-010 amendment 2). While it is off, sendText throws before any HTTP
 * call is made. The `outboundGate` constructor seam exists for tests, the
 * same way FeatureFlagService.setFlag is the outbound worker's test seam;
 * production code never overrides it.
 *
 * SESSION SCOPE — THE ONE PLACE THIS ADAPTER IS STRICTER THAN UPSTREAM.
 * OpenWA's own key model treats an empty `allowedSessions` list as
 * UNSCOPED: the key reaches every session on the gateway (verified in the
 * upstream DTO and in src/modules/auth/api-key-authorization.ts, where a
 * zero-length list normalizes to NULL = "every session"). TuGPT's rule is
 * the opposite: a runtime key must carry an explicit, non-empty session
 * restriction. That rule cannot be delegated to the gateway, so it is
 * enforced here: OpenWaClient refuses construction with an empty scope,
 * and refuses any call naming a session outside its scope before any HTTP
 * request is made. Provisioning (creating the session, then minting the
 * scoped key for it) is a separate class, OpenWaProvisioningClient, which
 * holds the deployment-level key; that key never reaches a runtime path,
 * a customer, or an AI agent.
 *
 * ERROR TEXT. Every message this module puts on an error is a
 * TuGPT-owned stable string written here. Upstream response bodies
 * are never read into an error, and raw exception text (fetch
 * failures, JSON parse failures) is never interpolated: it survives
 * only as a sanitized diagnostic on OpenWaError (see
 * whatsapp-error-sanitization.ts), destined for restricted internal
 * logs. The adapter's classifyError turns that into the contract's
 * stable messages; nothing upstream-authored can ride along.
 *
 * WEBHOOKS. OpenWA signs deliveries with HMAC-SHA256 in the
 * `X-OpenWA-Signature` header, in the same `sha256=<hex>` format Meta
 * uses, so verification reuses `verifySignature` from @tugpt/security —
 * including its refusal of a blank secret. The signature carries no
 * timestamp, so replay protection cannot be a freshness window: it is the
 * delivery's idempotency key. OpenWaWebhookIngestor deduplicates on
 * `X-OpenWA-Idempotency-Key` first and on the provider message id second
 * (a redrive reuses the idempotency key; a re-registration of the same
 * message under a new delivery must still not double-ingest). The
 * dedupe store is an injected interface; the in-memory implementation
 * below is for tests and local development only — production wiring must
 * back it with the same durable store the Meta path uses
 * (ingest_whatsapp_message_event with provider 'openwa'), or a restart
 * reopens the replay window.
 */

import { verifySignature } from '@tugpt/security';
import { featureFlagService } from '@tugpt/feature-flags';
import { sanitizeUpstreamDiagnostic } from './whatsapp-error-sanitization';
import {
  computeCanonicalHash,
  type NormalizedWhatsAppEvent,
} from './whatsapp-normalizer';

export const OPENWA_PROVIDER = 'openwa';

export type OpenWaErrorKind = 'permanent' | 'transient';

/**
 * permanent — the gateway refused with a 4xx (unknown session, key not
 * authorized for the session, invalid chat id): retrying unchanged cannot
 * succeed. transient — 5xx or a network failure: the operation may be
 * retried. Mirrors WhatsAppSendError's split in whatsapp-send.ts, which
 * the outbound worker's retry semantics already depend on.
 */
export class OpenWaError extends Error {
  /**
   * Sanitized upstream diagnostic for restricted internal logs ONLY
   * (whatsapp-error-sanitization.ts), e.g. the underlying network
   * failure's words after sanitization. Never serialize it into a
   * customer response. Non-enumerable so JSON.stringify cannot carry
   * it. The `message` of an OpenWaError is always a TuGPT-owned stable
   * string constructed in this module — upstream response bodies and
   * raw exception text are never interpolated into it; they may only
   * ever arrive here, sanitized, as this diagnostic.
   */
  declare readonly diagnostic?: string;

  constructor(
    message: string,
    readonly kind: OpenWaErrorKind,
    readonly status?: number,
    diagnostic?: string
  ) {
    super(message);
    this.name = 'OpenWaError';
    if (diagnostic !== undefined) {
      Object.defineProperty(this, 'diagnostic', {
        value: diagnostic,
        enumerable: false,
      });
    }
  }
}

/** Outbound is disabled by the kill switch. Thrown before any HTTP call. */
export class OpenWaOutboundDisabledError extends OpenWaError {
  constructor() {
    super(
      'Outbound WhatsApp is disabled (whatsapp_integration kill switch is off)',
      'permanent'
    );
    this.name = 'OpenWaOutboundDisabledError';
  }
}

/** The requested session is outside this client's explicit scope. */
export class OpenWaScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpenWaScopeError';
  }
}

type FetchLike = (
  url: string,
  init: Record<string, unknown>
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

export interface OpenWaSession {
  id: string;
  name: string;
  /** Upstream SessionStatus: created | initializing | qr_ready |
   *  authenticating | ready | disconnected | action_required | failed. */
  status: string;
  phone: string | null;
}

export interface OpenWaQrCode {
  /** PNG data URL (data:image/png;base64,...) when the session is qr_ready. */
  qrCode: string;
  status: string;
}

export interface OpenWaSendTextRequest {
  sessionId: string;
  /** OpenWA chat id form: `<phone>@c.us` or `<groupId>@g.us`. */
  chatId: string;
  body: string;
  /**
   * Caller-supplied idempotency key, forwarded as the `Idempotency-Key`
   * header the gateway's send routes honour. A retried send with the same
   * key does not produce a second WhatsApp message.
   */
  idempotencyKey?: string;
}

export interface OpenWaSendTextResult {
  providerMessageId: string;
}

interface OpenWaHttpDeps {
  /** Private gateway base URL, e.g. http://127.0.0.1:2785. Loopback or
   *  VPC-only: the gateway must never be publicly exposed. */
  baseUrl: string;
  apiKey: string;
  fetchImpl?: FetchLike;
}

abstract class OpenWaHttp {
  protected readonly fetchImpl: FetchLike;
  protected readonly baseUrl: string;
  protected readonly apiKey: string;

  constructor(deps: OpenWaHttpDeps) {
    this.fetchImpl = deps.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    this.baseUrl = deps.baseUrl.replace(/\/+$/, '');
    this.apiKey = deps.apiKey;
  }

  protected async request(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    extraHeaders?: Record<string, string>
  ): Promise<unknown> {
    let response: { ok: boolean; status: number; json: () => Promise<unknown> };
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          'X-API-Key': this.apiKey,
          'Content-Type': 'application/json',
          ...(extraHeaders ?? {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (err) {
      // The fetch layer's own words are uncontrolled text (they name
      // hosts, URLs and socket causes): they never enter the message.
      // The message is the stable TuGPT-owned string; the underlying
      // failure survives only as a sanitized internal diagnostic.
      throw new OpenWaError(
        'WhatsApp gateway request failed before a response',
        'transient',
        undefined,
        sanitizeUpstreamDiagnostic(err)
      );
    }

    if (!response.ok) {
      // The upstream error BODY is never read into the error: it is
      // arbitrary upstream prose. Status and kind carry the failure.
      const kind: OpenWaErrorKind =
        response.status >= 400 && response.status < 500 ? 'permanent' : 'transient';
      throw new OpenWaError(
        `WhatsApp gateway refused the request with HTTP ${response.status}`,
        kind,
        response.status
      );
    }

    try {
      return await response.json();
    } catch (err) {
      // A body that cannot be parsed is an upstream failure, not a
      // customer message: the parser's words stay out of the message.
      throw new OpenWaError(
        'WhatsApp gateway returned an unreadable response',
        'transient',
        response.status,
        sanitizeUpstreamDiagnostic(err)
      );
    }
  }
}

/**
 * Deployment-level provisioning: creates sessions and mints scoped keys.
 * Holds the gateway's unscoped OPERATOR/ADMIN key. Server-side operator
 * code only — never constructed with a key a customer or an agent holds.
 * Session creation upstream REQUIRES an unscoped key (the new session is
 * outside any existing scope by construction), which is exactly why this
 * half is separated from the runtime client.
 */
export class OpenWaProvisioningClient extends OpenWaHttp {
  async createSession(name: string): Promise<OpenWaSession> {
    const data = (await this.request('POST', '/api/sessions', { name })) as {
      id?: unknown;
      name?: unknown;
      status?: unknown;
      phone?: unknown;
    };
    if (typeof data?.id !== 'string' || data.id.length === 0) {
      throw new OpenWaError('WhatsApp gateway session creation returned no session id', 'transient');
    }
    return {
      id: data.id,
      name: typeof data.name === 'string' ? data.name : name,
      status: typeof data.status === 'string' ? data.status : 'created',
      phone: typeof data.phone === 'string' ? data.phone : null,
    };
  }

  /**
   * Mints the runtime key for exactly one session. The scope is the
   * point: this method refuses an empty session list, so a provisioning
   * bug cannot silently mint the unscoped key upstream's model would
   * otherwise produce. The plaintext key is returned once, by the
   * gateway, at creation; the caller stores it in TuGPT's credential
   * vault and never logs it.
   */
  async createSessionScopedKey(input: {
    name: string;
    sessionIds: string[];
  }): Promise<{ apiKeyId: string; plaintextKey: string }> {
    if (!input.sessionIds || input.sessionIds.length === 0) {
      throw new OpenWaScopeError(
        'Refusing to mint a WhatsApp gateway API key with an empty session scope: ' +
          'upstream treats an empty allowedSessions list as access to every session.'
      );
    }
    const data = (await this.request('POST', '/api/auth/api-keys', {
      name: input.name,
      role: 'OPERATOR',
      allowedSessions: input.sessionIds,
    })) as { id?: unknown; key?: unknown; apiKey?: unknown };
    const plaintextKey =
      typeof data?.key === 'string'
        ? data.key
        : typeof data?.apiKey === 'string'
          ? data.apiKey
          : '';
    if (!plaintextKey || typeof data?.id !== 'string') {
      throw new OpenWaError(
        'WhatsApp gateway key creation did not return a usable key',
        'transient'
      );
    }
    return { apiKeyId: data.id, plaintextKey };
  }
}

export interface OpenWaClientDeps extends OpenWaHttpDeps {
  /**
   * The explicit, non-empty set of gateway session ids this client may
   * touch — exactly the sessions of ONE TuGPT organization. Enforced
   * client-side before every request (see the file header for why this
   * cannot be delegated to the gateway's key model alone).
   */
  allowedSessionIds: string[];
  /** Test seam for the outbound kill switch. Production never sets it. */
  outboundGate?: () => boolean;
}

/** Runtime client for one organization's OpenWA sessions. */
export class OpenWaClient extends OpenWaHttp {
  private readonly allowedSessionIds: ReadonlySet<string>;
  private readonly outboundGate: () => boolean;

  constructor(deps: OpenWaClientDeps) {
    super(deps);
    if (!deps.allowedSessionIds || deps.allowedSessionIds.length === 0) {
      throw new OpenWaScopeError(
        'A non-empty allowedSessionIds scope is required: ' +
          'an unscoped gateway key reaches every session on the gateway.'
      );
    }
    this.allowedSessionIds = new Set(deps.allowedSessionIds);
    this.outboundGate =
      deps.outboundGate ?? (() => featureFlagService.isEnabled('whatsapp_integration'));
  }

  private assertInScope(sessionId: string): void {
    if (!this.allowedSessionIds.has(sessionId)) {
      throw new OpenWaScopeError(
        'The requested session is outside this client\'s scope; refusing before any gateway call.'
      );
    }
  }

  async getSession(sessionId: string): Promise<OpenWaSession> {
    this.assertInScope(sessionId);
    const data = (await this.request(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionId)}`
    )) as { id?: unknown; name?: unknown; status?: unknown; phone?: unknown };
    return {
      id: typeof data?.id === 'string' ? data.id : sessionId,
      name: typeof data?.name === 'string' ? data.name : '',
      status: typeof data?.status === 'string' ? data.status : 'unknown',
      phone: typeof data?.phone === 'string' ? data.phone : null,
    };
  }

  async startSession(sessionId: string): Promise<void> {
    this.assertInScope(sessionId);
    await this.request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/start`);
  }

  async stopSession(sessionId: string): Promise<void> {
    this.assertInScope(sessionId);
    await this.request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/stop`);
  }

  async logoutSession(sessionId: string): Promise<void> {
    this.assertInScope(sessionId);
    await this.request('POST', `/api/sessions/${encodeURIComponent(sessionId)}/logout`);
  }

  async getQrCode(sessionId: string): Promise<OpenWaQrCode> {
    this.assertInScope(sessionId);
    const data = (await this.request(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionId)}/qr`
    )) as { qrCode?: unknown; status?: unknown };
    return {
      qrCode: typeof data?.qrCode === 'string' ? data.qrCode : '',
      status: typeof data?.status === 'string' ? data.status : 'unknown',
    };
  }

  /**
   * Sends one text message through the gateway. Gated by the
   * whatsapp_integration kill switch, exactly like the Meta sender:
   * while the switch is off this throws OpenWaOutboundDisabledError and
   * no HTTP request is made.
   */
  async sendText(request: OpenWaSendTextRequest): Promise<OpenWaSendTextResult> {
    this.assertInScope(request.sessionId);
    if (!this.outboundGate()) {
      throw new OpenWaOutboundDisabledError();
    }
    const data = (await this.request(
      'POST',
      `/api/sessions/${encodeURIComponent(request.sessionId)}/messages/send-text`,
      { chatId: request.chatId, text: request.body },
      request.idempotencyKey ? { 'Idempotency-Key': request.idempotencyKey } : undefined
    )) as { messageId?: unknown };
    if (typeof data?.messageId !== 'string' || data.messageId.length === 0) {
      throw new OpenWaError('WhatsApp gateway send returned no message id', 'transient');
    }
    return { providerMessageId: data.messageId };
  }
}

/**
 * Verifies an OpenWA webhook delivery. Same HMAC-SHA256 `sha256=<hex>`
 * format as Meta's, so this is the existing verifier with the OpenWA
 * header name; a blank secret fails closed inside verifySignature.
 */
export function verifyOpenWaWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | null | undefined,
  webhookSecret: string
): boolean {
  return verifySignature(rawBody, signatureHeader, webhookSecret);
}

export interface OpenWaSessionEvent {
  event: string;
  sessionId: string;
  status: string | null;
  qr: string | null;
}

export interface NormalizedOpenWaWebhook {
  /** Inbound messages, in the exact shape the Meta normalizer produces,
   *  so the existing ingestion RPC and downstream pipeline apply. */
  messages: NormalizedWhatsAppEvent[];
  sessionEvents: OpenWaSessionEvent[];
}

const MEDIA_KINDS = new Set(['image', 'video', 'audio', 'voice', 'document', 'sticker']);

function jidToContactIdentifier(jid: string): string {
  // OpenWA ids are JIDs: `<phone>@c.us`, `<phone>@lid`, `<id>@g.us`.
  // The Meta pipeline keys contacts by bare identifier; keep the digits
  // for individual chats and the full JID for groups (a group id is not
  // a phone number and must not be truncated into one).
  if (jid.endsWith('@g.us')) return jid;
  const local = jid.split('@')[0] ?? '';
  return local;
}

/**
 * Normalizes an OpenWA webhook payload ({ event, sessionId, data }) into
 * TuGPT's provider-neutral event shape. Only `message.received` produces
 * message events; session lifecycle events are surfaced separately so
 * the connection-status UI can consume them without pretending they are
 * messages. Malformed payloads normalize to empty, like the Meta
 * normalizer — the caller acknowledges and drops them.
 */
export function normalizeOpenWaWebhook(payload: unknown): NormalizedOpenWaWebhook {
  const out: NormalizedOpenWaWebhook = { messages: [], sessionEvents: [] };
  if (!payload || typeof payload !== 'object') return out;
  const envelope = payload as Record<string, unknown>;
  const event = typeof envelope.event === 'string' ? envelope.event : '';
  const sessionId = typeof envelope.sessionId === 'string' ? envelope.sessionId : '';
  const data =
    envelope.data && typeof envelope.data === 'object'
      ? (envelope.data as Record<string, unknown>)
      : {};

  if (event.startsWith('session.')) {
    out.sessionEvents.push({
      event,
      sessionId,
      status: typeof data.status === 'string' ? data.status : null,
      qr: typeof data.qr === 'string' ? data.qr : null,
    });
    return out;
  }

  if (event !== 'message.received' || !sessionId) return out;

  const providerMessageId = typeof data.id === 'string' ? data.id : '';
  const from = typeof data.from === 'string' ? data.from : '';
  if (!providerMessageId || !from) return out;

  // Own sends echoed back by the gateway are not inbound customer
  // messages; the Meta path never sees them because Meta does not echo.
  if (data.fromMe === true) return out;

  const type = typeof data.type === 'string' ? data.type : 'text';
  const isGroup = typeof data.chatId === 'string' ? data.chatId.endsWith('@g.us') : false;
  const contactIdentifier = jidToContactIdentifier(isGroup ? from : (typeof data.chatId === 'string' ? data.chatId : from));

  let mediaReference: string | null = null;
  let mediaMimeType: string | null = null;
  if (MEDIA_KINDS.has(type) && data.media && typeof data.media === 'object') {
    const media = data.media as Record<string, unknown>;
    if (typeof media.mimetype === 'string') mediaMimeType = media.mimetype;
    // OpenWA returns small media inline as base64 `data`; TuGPT stores
    // artifacts privately and references them, never inline bytes, so
    // the reference is the provider message id and the bytes are fetched
    // through the gateway's media endpoints by the media pipeline.
    mediaReference = providerMessageId;
  }

  out.messages.push({
    providerConnectionIdentifier: sessionId,
    providerMessageId,
    contactIdentifier,
    messageKind: type,
    bodyText: typeof data.body === 'string' ? data.body : null,
    providerTimestamp:
      typeof data.timestamp === 'number'
        ? String(data.timestamp)
        : typeof data.timestamp === 'string'
          ? data.timestamp
          : null,
    mediaReference,
    mediaMimeType,
  });
  return out;
}

/** Durable dedupe store for webhook deliveries. See the file header:
 *  the in-memory implementation is NOT the production store. */
export interface OpenWaDedupeStore {
  has(key: string): Promise<boolean>;
  add(key: string): Promise<void>;
}

export class InMemoryOpenWaDedupeStore implements OpenWaDedupeStore {
  private readonly keys = new Set<string>();
  async has(key: string): Promise<boolean> {
    return this.keys.has(key);
  }
  async add(key: string): Promise<void> {
    this.keys.add(key);
  }
}

export type OpenWaWebhookOutcome =
  | { status: 'accepted'; messages: NormalizedWhatsAppEvent[]; sessionEvents: OpenWaSessionEvent[] }
  | { status: 'duplicate' }
  | { status: 'invalid_signature' }
  | { status: 'unconfigured' };

/**
 * The ingestion half of the adapter: signature verification first
 * (nothing in the payload is trusted before it), then replay/idempotency
 * dedupe, then normalization into the shared event shape. It does not
 * persist anything itself — the caller feeds `messages` into the same
 * ingest_whatsapp_message_event path the Meta route uses, with provider
 * 'openwa' and the canonical hash for payload identity.
 */
export class OpenWaWebhookIngestor {
  constructor(
    private readonly deps: {
      webhookSecret: string;
      dedupeStore: OpenWaDedupeStore;
    }
  ) {}

  async ingest(input: {
    rawBody: Buffer;
    signatureHeader: string | null | undefined;
    idempotencyKey: string | null | undefined;
    deliveryId: string | null | undefined;
  }): Promise<OpenWaWebhookOutcome> {
    if (!this.deps.webhookSecret || this.deps.webhookSecret.trim() === '') {
      return { status: 'unconfigured' };
    }
    if (
      !verifyOpenWaWebhookSignature(input.rawBody, input.signatureHeader, this.deps.webhookSecret)
    ) {
      return { status: 'invalid_signature' };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(input.rawBody.toString('utf-8'));
    } catch {
      // A signed but unparseable body cannot be ingested; it is
      // acknowledged as accepted-with-no-events by returning an empty
      // normalization rather than throwing, matching the Meta route's
      // treatment of valid-but-unsupported events. (A body that fails
      // JSON parsing after a VALID signature can only come from the
      // gateway itself.)
      return { status: 'accepted', messages: [], sessionEvents: [] };
    }

    const normalized = normalizeOpenWaWebhook(payload);

    // Replay protection, layer 1: the delivery's idempotency key. A
    // redelivered or redriven delivery reuses it, so it is seen once.
    if (input.idempotencyKey) {
      const deliveryKey = `delivery:${input.idempotencyKey}`;
      if (await this.deps.dedupeStore.has(deliveryKey)) {
        return { status: 'duplicate' };
      }
      await this.deps.dedupeStore.add(deliveryKey);
    }

    // Layer 2: the provider message id, via the same canonical hash the
    // Meta path dedupes on. Catches the same message arriving under a
    // new delivery (new webhook registration, outbox replay races).
    const freshMessages: NormalizedWhatsAppEvent[] = [];
    for (const message of normalized.messages) {
      const hash = computeCanonicalHash({
        provider: OPENWA_PROVIDER,
        providerConnectionIdentifier: message.providerConnectionIdentifier,
        providerMessageId: message.providerMessageId,
        contactIdentifier: message.contactIdentifier,
        messageKind: message.messageKind,
        bodyText: message.bodyText,
        providerTimestamp: message.providerTimestamp,
      });
      const messageKey = `message:${hash}`;
      if (await this.deps.dedupeStore.has(messageKey)) {
        continue;
      }
      await this.deps.dedupeStore.add(messageKey);
      freshMessages.push(message);
    }

    if (
      input.idempotencyKey &&
      normalized.messages.length > 0 &&
      freshMessages.length === 0 &&
      normalized.sessionEvents.length === 0
    ) {
      return { status: 'duplicate' };
    }

    return {
      status: 'accepted',
      messages: freshMessages,
      sessionEvents: normalized.sessionEvents,
    };
  }
}
