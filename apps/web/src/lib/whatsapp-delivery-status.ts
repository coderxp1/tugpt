/**
 * @file whatsapp-delivery-status.ts
 * @description Delivery-status normalization for the WhatsApp provider
 * contract (whatsapp-provider.ts): each provider's delivery and
 * message-state events mapped into TuGPT's explicit delivery
 * vocabulary (WhatsAppDeliveryState), with the provider's original
 * status retained on every normalized record as evidence.
 *
 * THE UPSTREAM VOCABULARY, AS FOUND IN THE PINNED OPENWA SOURCE
 * (~/workspace/openwa-lab/OpenWA, commit
 * 50fa8df1692ce26773baa6afe7888212e058545a, release v0.39.2 — read
 * from the source, not the documentation):
 *
 *   - The engine-neutral delivery vocabulary is the `DeliveryStatus`
 *     type: 'pending' | 'sent' | 'delivered' | 'read' | 'failed'
 *     (src/engine/interfaces/whatsapp-engine.interface.ts:749). The
 *     stored message vocabulary is the identical set (`MessageStatus`
 *     enum, src/modules/message/entities/message.entity.ts:40-46).
 *   - Delivery reports reach consumers on three webhook events
 *     (catalogue: src/modules/webhook/dto/webhook.dto.ts,
 *     WEBHOOK_EVENTS):
 *       * `message.ack` — payload `{ id, messageId, status, ack,
 *         chatId? }`, where `status` is the neutral DeliveryStatus and
 *         `ack` is a DEPRECATED legacy whatsapp-web.js integer derived
 *         from it (-1 error, 0 pending, 1 sent, 2 delivered, 3 read;
 *         src/modules/message/message-status.util.ts,
 *         deliveryStatusToAck). Dispatch site:
 *         src/modules/session/message-ack-revoke-projector.ts (the
 *         ackPayload construction and the `message.ack` dispatch).
 *       * `message.failed` — the same payload object, dispatched only
 *         when status === 'failed' (same file).
 *       * `message.receipt` — per-recipient receipts for group and
 *         status messages: `{ id, messageId, chatId, participant,
 *         status, timestamp }`, where `status` is the separate
 *         `MessageReceiptStatus` vocabulary 'delivered' | 'read' |
 *         'played' (src/engine/interfaces/whatsapp-engine.interface.ts:1025,
 *         MessageReceiptEvent at :1032; timestamp is Unix seconds) and
 *         the dispatch is handleMessageReceipt in the same projector
 *         file. `played` applies to voice notes and view-once media.
 *   - Engine-specific codes never reach the webhook: whatsapp-web.js
 *     ack integers are mapped to the neutral vocabulary inside the
 *     adapter (wwebjsAckToDeliveryStatus,
 *     src/engine/adapters/wwebjs-messaging.ts:75 — where PLAYED (4)
 *     collapses to 'read'), and Baileys proto statuses likewise
 *     (mapBaileysStatus, src/engine/adapters/baileys-message-mapper.ts:1340
 *     — PLAYED (5) collapses to 'read'). The receipt mapping below
 *     follows that same upstream collapse for `played`.
 *
 * MAPPING RULES
 *
 *   - A status string in the provider's vocabulary maps to the
 *     same-named shared state (the vocabularies were designed to
 *     align; this module is where the alignment is pinned by tests).
 *   - 'played' (receipt vocabulary only) maps to 'read', following
 *     upstream's own collapse in both engine adapters. This is a
 *     LOSSY mapping and is stated as one: TuGPT has no 'played' state.
 *   - When a `message.ack`/`message.failed` payload carries no status
 *     field at all but does carry the legacy `ack` integer, the
 *     integer is mapped with upstream's own derivation inverted
 *     (deliveryStatusToAck). A status field that is present but empty
 *     or unrecognized is NOT bypassed this way: it maps to 'unknown'.
 *     The integer is retained on the record as providerAck either way.
 *   - ANYTHING ELSE — an unrecognized string, a missing status with no
 *     ack, a non-string status — normalizes to the explicit 'unknown'
 *     state, with the original value retained verbatim in
 *     providerStatus. Unknown NEVER normalizes to 'delivered' or
 *     'read': a status the mapping does not know is a gap to see, not
 *     a delivery to claim.
 *
 * PARTIAL MAPPINGS, STATED
 *
 *   - 'pending' is in the shared vocabulary but below the state the
 *     delivery-receipt RPC starts from (an outbound row is created
 *     'sent'; migration 20261022000005 accepts only
 *     sent | delivered | read | failed). A 'pending' record is a true
 *     report about a message the gateway has not yet handed off; it
 *     refines nothing downstream today and is carried for evidence.
 *   - 'played' collapses to 'read' (lossy, above).
 *   - The gateway's other message-state events — `message.revoked`,
 *     `message.edited`, `message.reaction` — are not delivery statuses
 *     and are NOT mapped here; the extractor returns no record for
 *     them. They remain unhandled by the contract, as before.
 *   - Meta's vocabulary (sent | delivered | read | failed, from
 *     extractWhatsAppStatuses) maps one-to-one; a Meta status outside
 *     that set — 'pending' included, which Meta never reports —
 *     normalizes to 'unknown' rather than being given a meaning Meta
 *     did not send.
 */

import type {
  NormalizedWhatsAppDeliveryStatus,
  WhatsAppDeliveryState,
} from './whatsapp-provider';

/** OpenWA's neutral ack vocabulary (DeliveryStatus), as carried by the
 *  `status` field of `message.ack` / `message.failed` payloads. */
export const OPENWA_ACK_STATUS_MAP: Readonly<Record<string, WhatsAppDeliveryState>> = {
  pending: 'pending',
  sent: 'sent',
  delivered: 'delivered',
  read: 'read',
  failed: 'failed',
};

/** OpenWA's per-recipient receipt vocabulary (MessageReceiptStatus),
 *  as carried by `message.receipt` payloads. 'played' collapses to
 *  'read', following upstream's own engine-adapter collapse. */
export const OPENWA_RECEIPT_STATUS_MAP: Readonly<Record<string, WhatsAppDeliveryState>> = {
  delivered: 'delivered',
  read: 'read',
  played: 'read',
};

/** Meta's status vocabulary, as extracted by extractWhatsAppStatuses. */
export const META_DELIVERY_STATUS_MAP: Readonly<Record<string, WhatsAppDeliveryState>> = {
  sent: 'sent',
  delivered: 'delivered',
  read: 'read',
  failed: 'failed',
};

function mapRawStatus(
  table: Readonly<Record<string, WhatsAppDeliveryState>>,
  raw: unknown
): WhatsAppDeliveryState {
  if (typeof raw !== 'string') return 'unknown';
  return table[raw] ?? 'unknown';
}

/** Map one OpenWA neutral ack status string into the shared vocabulary. */
export function mapOpenWaAckStatus(raw: unknown): WhatsAppDeliveryState {
  return mapRawStatus(OPENWA_ACK_STATUS_MAP, raw);
}

/** Map one OpenWA receipt status string into the shared vocabulary. */
export function mapOpenWaReceiptStatus(raw: unknown): WhatsAppDeliveryState {
  return mapRawStatus(OPENWA_RECEIPT_STATUS_MAP, raw);
}

/** Map one Meta status string into the shared vocabulary. */
export function mapMetaDeliveryStatus(raw: unknown): WhatsAppDeliveryState {
  return mapRawStatus(META_DELIVERY_STATUS_MAP, raw);
}

/**
 * Map OpenWA's deprecated legacy ack integer into the shared
 * vocabulary, inverting upstream's deliveryStatusToAck
 * (-1 error, 0 pending, 1 sent, 2 delivered, 3 read). Integers above 3
 * follow the whatsapp-web.js adapter's own rule (ack >= 3 is 'read',
 * which is where PLAYED lands). Returns null for a non-numeric value:
 * no integer, no inference.
 */
export function deliveryStateFromLegacyAck(ack: unknown): WhatsAppDeliveryState | null {
  if (typeof ack !== 'number' || !Number.isFinite(ack)) return null;
  if (ack < 0) return 'failed';
  if (ack === 0) return 'pending';
  if (ack === 1) return 'sent';
  if (ack === 2) return 'delivered';
  return 'read';
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Extract the delivery-status records from one OpenWA webhook payload
 * ({ event, sessionId, data }), in the same defensive style as the
 * other normalizers: malformed payloads and non-delivery events yield
 * an empty list, never a throw. Only `message.ack`, `message.failed`
 * and `message.receipt` produce records.
 */
export function extractOpenWaDeliveryStatuses(
  payload: unknown
): NormalizedWhatsAppDeliveryStatus[] {
  if (!payload || typeof payload !== 'object') return [];
  const envelope = payload as Record<string, unknown>;
  const event = typeof envelope.event === 'string' ? envelope.event : '';
  const data = asRecord(envelope.data);

  if (event === 'message.ack' || event === 'message.failed') {
    const providerMessageId = stringOrNull(data.messageId) ?? stringOrNull(data.id);
    if (!providerMessageId) return [];
    const providerStatus = stringOrNull(data.status);
    const providerAck = typeof data.ack === 'number' ? data.ack : null;
    // The neutral status field is authoritative WHENEVER IT IS
    // PRESENT — including when it is empty or unrecognized, in which
    // case the record is 'unknown'. The deprecated ack integer is
    // consulted only when the payload carried no status field at all:
    // falling back past a present-but-unrecognized status would let
    // the legacy integer silently promote a report the mapping does
    // not understand into a claimed delivery state.
    const hasStatusField = data.status !== undefined && data.status !== null;
    const deliveryState = hasStatusField
      ? mapOpenWaAckStatus(data.status)
      : (deliveryStateFromLegacyAck(data.ack) ?? 'unknown');
    return [
      {
        providerMessageId,
        deliveryState,
        providerStatus,
        providerAck,
        providerEvent: event,
        chatId: stringOrNull(data.chatId),
        participant: null,
        providerTimestamp: null,
      },
    ];
  }

  if (event === 'message.receipt') {
    const providerMessageId = stringOrNull(data.messageId) ?? stringOrNull(data.id);
    if (!providerMessageId) return [];
    const providerStatus = stringOrNull(data.status);
    let providerTimestamp: string | null = null;
    if (typeof data.timestamp === 'number' && Number.isFinite(data.timestamp) && data.timestamp > 0) {
      // MessageReceiptEvent.timestamp is Unix seconds (upstream
      // interface comment, whatsapp-engine.interface.ts at
      // MessageReceiptEvent).
      providerTimestamp = new Date(data.timestamp * 1000).toISOString();
    }
    return [
      {
        providerMessageId,
        deliveryState: mapOpenWaReceiptStatus(providerStatus),
        providerStatus,
        providerAck: null,
        providerEvent: event,
        chatId: stringOrNull(data.chatId),
        participant: stringOrNull(data.participant),
        providerTimestamp,
      },
    ];
  }

  return [];
}
