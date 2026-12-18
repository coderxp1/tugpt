import { createHash } from 'node:crypto';

/**
 * Normalizes an OpenWA `message.received` webhook payload into the media
 * intake shape TuGPT's existing WhatsApp pipeline already consumes.
 *
 * WHY THIS MODULE EXISTS, AND WHERE IT STOPS
 *
 * OpenWA (github.com/rmyndharis/OpenWA, pinned in OPENWA-MEDIA.md) is a
 * second WhatsApp provider behind the same service boundaries as Meta.
 * The downstream pipeline is already provider-parameterized:
 * `ingest_whatsapp_message_event` takes `p_provider`, and the normalized
 * event shape produced by `whatsapp-normalizer.ts` (provider connection
 * identifier, provider message id, contact, kind, body, media reference,
 * media mime type) is the contract the webhook route, the staging table
 * and `process_inbound_message` all speak. This module is the OpenWA half
 * of that contract for MEDIA. It deliberately does not invent a parallel
 * intake: an OpenWA media message must become indistinguishable from a
 * Meta media message by the time it reaches the ingest RPC, apart from
 * the provider tag and the way its bytes are fetched.
 *
 * THE ONE STRUCTURAL DIFFERENCE FROM META
 *
 * Meta never sends bytes in the webhook: it sends a media id, and the
 * transcription worker fetches the bytes later through
 * `whatsapp-media.ts`. OpenWA inverts this. Its `IncomingMessage.media`
 * carries the bytes INLINE as base64 (`media.data`) when they fit the
 * gateway's inline cap (WEBHOOK_MEDIA_INLINE_MAX_BYTES, default 1 MiB),
 * and replaces them with `{ omitted: true, sizeBytes }` when they do not
 * (cap, timeout, disabled download, or a failed download). The bytes are
 * then retrievable from the gateway's session-scoped download route
 * (GET /api/sessions/:sessionId/messages/:chatId/:messageId/media).
 *
 * So a normalized OpenWA media event has a DISPOSITION, which the Meta
 * shape does not need:
 *
 *   'inline'        bytes arrived in the webhook; `bytes` carries them,
 *                   digest-verified against themselves (sha256 computed
 *                   here, from the decoded bytes, never trusted from the
 *                   payload).
 *   'fetch'         no bytes inline (omitted marker, or a media message
 *                   with no media block at all); `mediaReference` is the
 *                   gateway message id the OpenWA media fetcher uses with
 *                   the session + chat id to download on demand.
 *   'metadata_only' bytes exist but exceed TuGPT's intake ceiling, or
 *                   the base64 was malformed; nothing is carried and the
 *                   event records why. Terminal for the media, not for
 *                   the message: the message row still ingests, exactly
 *                   as an oversized Meta voice note still ingests and
 *                   only its transcription declines.
 *
 * THE KIND VOCABULARY IS CLOSED, AND THIS MODULE DOES NOT WIDEN IT
 *
 * `process_inbound_message` accepts exactly ('text', 'image', 'video',
 * 'audio', 'document', 'template') and raises UNSUPPORTED_MESSAGE_KIND
 * for anything else. OpenWA's type vocabulary is wider. The mapping is:
 *
 *   text -> text        image -> image      video -> video
 *   voice -> audio      audio -> audio      document -> document
 *
 * (`voice` folds into 'audio' because the transcription path keys on
 * 'audio'; the OpenWA distinction is preserved in `openWaType`.)
 * Everything else OpenWA can deliver (sticker, location, contact, poll,
 * call, order, product, revoked, masked, unknown) has NO kind in the
 * current vocabulary. Those events normalize to `kind: null` with
 * `unsupportedReason` set; the caller must not pass them to the ingest
 * RPC. Widening the vocabulary is a migration decision, not an edit
 * here — the same discipline the Meta normalizer's hash note documents.
 *
 * CONTENT SAFETY
 *
 * Everything in the payload is untrusted sender-controlled content,
 * including the filename (path separators stripped here) and the mime
 * type (recorded, never trusted for dispatch: the artifact intake
 * re-derives what it can from the bytes, as the Meta path does). No
 * field of the payload is ever logged by this module.
 */

/** TuGPT's message_kind vocabulary (process_inbound_message). */
export type TugptMessageKind = 'text' | 'image' | 'video' | 'audio' | 'document' | 'template';

export type OpenWaMediaDisposition = 'inline' | 'fetch' | 'metadata_only' | 'none';

export interface NormalizedOpenWaMedia {
  disposition: OpenWaMediaDisposition;
  /** Gateway message id: the fetch key for the session-scoped download route. */
  mediaReference: string | null;
  mediaMimeType: string | null;
  /** Mime type with parameters stripped ('audio/ogg; codecs=opus' -> 'audio/ogg'). */
  baseMimeType: string | null;
  /** Sender-supplied filename, path separators stripped. Null when absent. */
  filename: string | null;
  /** Decoded bytes, present only for disposition 'inline'. */
  bytes: Uint8Array | null;
  /** SHA-256 of the decoded bytes, computed here. Null unless 'inline'. */
  sha256: string | null;
  /** Byte size: decoded size when inline, the gateway's declared size when omitted. */
  sizeBytes: number | null;
  /** Why the bytes are not inline, when disposition is 'fetch' or 'metadata_only'. */
  omittedReason: 'gateway_omitted' | 'no_media_block' | 'over_intake_cap' | 'malformed_base64' | null;
}

export interface NormalizedOpenWaEvent {
  /** OpenWA session id: the provider connection identifier for this provider. */
  providerConnectionIdentifier: string;
  providerMessageId: string;
  contactIdentifier: string;
  chatId: string;
  isGroup: boolean;
  /** Null when the OpenWA type has no kind in TuGPT's closed vocabulary. */
  kind: TugptMessageKind | null;
  /** The OpenWA type, preserved verbatim ('voice', 'sticker', ...). */
  openWaType: string;
  unsupportedReason: string | null;
  bodyText: string | null;
  /** ISO timestamp, or null when the payload carried none usable. */
  providerTimestamp: string | null;
  media: NormalizedOpenWaMedia;
  /** Present only for OpenWA 'location' messages. */
  location: { latitude: number; longitude: number; description: string | null } | null;
}

export interface OpenWaNormalizeOptions {
  /**
   * Ceiling for bytes carried inline into artifact intake. Defaults to
   * the workspace upload default (25 MiB); the gateway's own inline cap
   * (1 MiB by default) means real webhook payloads stay far below it.
   * The downstream per-capability caps still apply after intake (the
   * transcription fetch ceiling is 8 MiB).
   */
  maxInlineBytes?: number;
}

export const DEFAULT_OPENWA_MAX_INLINE_BYTES = 25 * 1024 * 1024;

const KIND_BY_OPENWA_TYPE: Record<string, TugptMessageKind> = {
  text: 'text',
  image: 'image',
  video: 'video',
  audio: 'audio',
  voice: 'audio',
  document: 'document',
};

const MEDIA_TYPES: ReadonlySet<string> = new Set(['image', 'video', 'audio', 'voice', 'document', 'sticker']);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

function baseMimeType(mime: string): string {
  return mime.split(';', 1)[0].trim().toLowerCase();
}

function sanitizeFilename(name: string): string | null {
  const cleaned = name.replace(/[\\/]+/g, '_').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned.length > 0 ? cleaned.slice(0, 255) : null;
}

/**
 * Strict base64 decode. Buffer.from(..., 'base64') silently ignores
 * invalid characters, which would let a malformed payload produce
 * plausible-but-wrong bytes; the alphabet and padding are validated
 * first so malformed input is a classification, not a corruption.
 */
function decodeBase64Strict(data: string): Uint8Array | null {
  if (data.length === 0 || data.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return null;
  try {
    return new Uint8Array(Buffer.from(data, 'base64'));
  } catch {
    return null;
  }
}

function normalizeMedia(
  message: Record<string, unknown>,
  openWaType: string,
  messageId: string,
  maxInlineBytes: number
): NormalizedOpenWaMedia {
  const none: NormalizedOpenWaMedia = {
    disposition: 'none',
    mediaReference: null,
    mediaMimeType: null,
    baseMimeType: null,
    filename: null,
    bytes: null,
    sha256: null,
    sizeBytes: null,
    omittedReason: null,
  };
  if (!MEDIA_TYPES.has(openWaType)) return none;

  const media = asRecord(message.media);
  if (!media) {
    // A media-typed message with no media block: the bytes were never
    // attached to the event, but the gateway download route is keyed by
    // message id, so the event stays fetchable rather than lost.
    return { ...none, disposition: 'fetch', mediaReference: messageId, omittedReason: 'no_media_block' };
  }

  const mime = typeof media.mimetype === 'string' && media.mimetype.length > 0 ? media.mimetype : null;
  const filename = typeof media.filename === 'string' ? sanitizeFilename(media.filename) : null;
  const declaredSize =
    typeof media.sizeBytes === 'number' && Number.isFinite(media.sizeBytes) && media.sizeBytes >= 0
      ? media.sizeBytes
      : null;

  if (media.omitted === true || typeof media.data !== 'string') {
    return {
      ...none,
      disposition: 'fetch',
      mediaReference: messageId,
      mediaMimeType: mime,
      baseMimeType: mime ? baseMimeType(mime) : null,
      filename,
      sizeBytes: declaredSize,
      omittedReason: 'gateway_omitted',
    };
  }

  const bytes = decodeBase64Strict(media.data);
  if (!bytes) {
    return {
      ...none,
      disposition: 'metadata_only',
      mediaMimeType: mime,
      baseMimeType: mime ? baseMimeType(mime) : null,
      filename,
      omittedReason: 'malformed_base64',
    };
  }

  if (bytes.byteLength > maxInlineBytes) {
    return {
      ...none,
      disposition: 'metadata_only',
      mediaMimeType: mime,
      baseMimeType: mime ? baseMimeType(mime) : null,
      filename,
      sizeBytes: bytes.byteLength,
      omittedReason: 'over_intake_cap',
    };
  }

  return {
    disposition: 'inline',
    mediaReference: messageId,
    mediaMimeType: mime,
    baseMimeType: mime ? baseMimeType(mime) : null,
    filename,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    sizeBytes: bytes.byteLength,
    omittedReason: null,
  };
}

/**
 * Normalize one OpenWA webhook envelope. Returns null for anything that
 * is not a `message.received` envelope carrying a usable message — the
 * caller acknowledges those without persistence, as the Meta route does
 * for valid-but-unsupported envelopes. Defensive throughout: malformed
 * input classifies or returns null, never throws, because a webhook
 * handler that throws on provider-shaped input earns a retry storm.
 */
export function normalizeOpenWaMessageEvent(
  payload: unknown,
  options: OpenWaNormalizeOptions = {}
): NormalizedOpenWaEvent | null {
  const envelope = asRecord(payload);
  if (!envelope || envelope.event !== 'message.received') return null;

  const sessionId = typeof envelope.sessionId === 'string' ? envelope.sessionId : '';
  if (!sessionId) return null;

  const message = asRecord(envelope.data);
  if (!message) return null;

  const messageId = typeof message.id === 'string' ? message.id : '';
  const from = typeof message.from === 'string' ? message.from : '';
  if (!messageId || !from) return null;

  const openWaType = typeof message.type === 'string' ? message.type : 'unknown';
  const kind = KIND_BY_OPENWA_TYPE[openWaType] ?? null;

  let providerTimestamp: string | null = null;
  if (typeof message.timestamp === 'number' && Number.isFinite(message.timestamp) && message.timestamp > 0) {
    providerTimestamp = new Date(message.timestamp * 1000).toISOString();
  }

  let location: NormalizedOpenWaEvent['location'] = null;
  if (openWaType === 'location') {
    const loc = asRecord(message.location);
    if (loc && typeof loc.latitude === 'number' && typeof loc.longitude === 'number') {
      location = {
        latitude: loc.latitude,
        longitude: loc.longitude,
        description: typeof loc.description === 'string' ? loc.description : null,
      };
    }
  }

  return {
    providerConnectionIdentifier: sessionId,
    providerMessageId: messageId,
    contactIdentifier: from,
    chatId: typeof message.chatId === 'string' ? message.chatId : from,
    isGroup: message.isGroup === true,
    kind,
    openWaType,
    unsupportedReason:
      kind === null ? `gateway media type '${openWaType}' has no message_kind in the current vocabulary` : null,
    bodyText: typeof message.body === 'string' && message.body.length > 0 ? message.body : null,
    providerTimestamp,
    media: normalizeMedia(message, openWaType, messageId, options.maxInlineBytes ?? DEFAULT_OPENWA_MAX_INLINE_BYTES),
    location,
  };
}
