import { describe, it, expect } from 'vitest';
import {
  deliveryStateFromLegacyAck,
  extractOpenWaDeliveryStatuses,
  mapMetaDeliveryStatus,
  mapOpenWaAckStatus,
  mapOpenWaReceiptStatus,
  META_DELIVERY_STATUS_MAP,
  OPENWA_ACK_STATUS_MAP,
  OPENWA_RECEIPT_STATUS_MAP,
} from './whatsapp-delivery-status';

/**
 * Delivery-status normalization tests.
 *
 * The upstream vocabulary under test was read from the pinned OpenWA
 * source (commit 50fa8df1692ce26773baa6afe7888212e058545a, v0.39.2):
 *   - neutral DeliveryStatus 'pending' | 'sent' | 'delivered' | 'read'
 *     | 'failed' (src/engine/interfaces/whatsapp-engine.interface.ts:749),
 *     carried as `status` on message.ack / message.failed payloads
 *     ({ id, messageId, status, ack, chatId? }, built in
 *     src/modules/session/message-ack-revoke-projector.ts), with `ack`
 *     the deprecated legacy integer derived from it
 *     (deliveryStatusToAck in src/modules/message/message-status.util.ts:
 *     -1 error, 0 pending, 1 sent, 2 delivered, 3 read);
 *   - receipt MessageReceiptStatus 'delivered' | 'read' | 'played'
 *     (whatsapp-engine.interface.ts:1025), carried on message.receipt
 *     payloads ({ id, messageId, chatId, participant, status,
 *     timestamp }, timestamp in Unix seconds).
 * No gateway is contacted; every payload below is a fixture shaped
 * exactly like the upstream dispatch sites construct it.
 */

const SESSION_ID = '0a941dac-a965-45e7-b318-74ae8be134f0';

function ackPayload(status: unknown, extra: Record<string, unknown> = {}) {
  return {
    event: 'message.ack',
    sessionId: SESSION_ID,
    data: { id: 'ow-msg-1', messageId: 'ow-msg-1', status, ack: 2, ...extra },
  };
}

describe('OpenWA ack vocabulary — every upstream value', () => {
  it.each([
    ['pending', 'pending'],
    ['sent', 'sent'],
    ['delivered', 'delivered'],
    ['read', 'read'],
    ['failed', 'failed'],
  ])('maps %s to %s', (raw, expected) => {
    expect(mapOpenWaAckStatus(raw)).toBe(expected);
    expect(OPENWA_ACK_STATUS_MAP[raw as string]).toBe(expected);
  });

  it('covers exactly the five upstream DeliveryStatus values', () => {
    expect(Object.keys(OPENWA_ACK_STATUS_MAP).sort()).toEqual(
      ['delivered', 'failed', 'pending', 'read', 'sent'].sort()
    );
  });

  it('extracts a full record with the original status retained as evidence', () => {
    const [record] = extractOpenWaDeliveryStatuses(
      ackPayload('delivered', { ack: 2, chatId: '34600111222@c.us' })
    );
    expect(record).toEqual({
      providerMessageId: 'ow-msg-1',
      deliveryState: 'delivered',
      providerStatus: 'delivered',
      providerAck: 2,
      providerEvent: 'message.ack',
      chatId: '34600111222@c.us',
      participant: null,
      providerTimestamp: null,
    });
  });

  it('extracts message.failed as a failed record on its own event name', () => {
    const [record] = extractOpenWaDeliveryStatuses({
      event: 'message.failed',
      sessionId: SESSION_ID,
      data: { id: 'ow-msg-2', messageId: 'ow-msg-2', status: 'failed', ack: -1 },
    });
    expect(record.deliveryState).toBe('failed');
    expect(record.providerEvent).toBe('message.failed');
    expect(record.providerStatus).toBe('failed');
    expect(record.providerAck).toBe(-1);
  });
});

describe('unknown handling — never delivered, never read', () => {
  it.each([
    'played', // a receipt-vocabulary value, NOT an ack status: must not become 'read' here
    'PLAYED',
    'Delivered',
    'delivered ',
    'seen',
    'opened',
    '',
  ])('maps unrecognized ack status %j to unknown, raw value retained', (raw) => {
    expect(mapOpenWaAckStatus(raw)).toBe('unknown');
    const [record] = extractOpenWaDeliveryStatuses(ackPayload(raw));
    expect(record.deliveryState).toBe('unknown');
    expect(record.providerStatus).toBe(raw === '' ? null : raw);
    expect(record.deliveryState).not.toBe('delivered');
    expect(record.deliveryState).not.toBe('read');
  });

  it.each([null, undefined, 3, true, {}, []])(
    'maps non-string ack status %j to unknown',
    (raw) => {
      expect(mapOpenWaAckStatus(raw)).toBe('unknown');
    }
  );

  it('does not let the ack integer bypass a present but non-string status', () => {
    const [record] = extractOpenWaDeliveryStatuses(ackPayload(3, { ack: 2 }));
    expect(record.deliveryState).toBe('unknown');
    expect(record.providerStatus).toBeNull();
    expect(record.providerAck).toBe(2);
  });

  it('maps a missing status with no ack to unknown, evidence fields null', () => {
    const [record] = extractOpenWaDeliveryStatuses({
      event: 'message.ack',
      sessionId: SESSION_ID,
      data: { id: 'ow-msg-3', messageId: 'ow-msg-3' },
    });
    expect(record.deliveryState).toBe('unknown');
    expect(record.providerStatus).toBeNull();
    expect(record.providerAck).toBeNull();
  });
});

describe('legacy ack integer fallback (status string absent)', () => {
  it.each([
    [-1, 'failed'],
    [0, 'pending'],
    [1, 'sent'],
    [2, 'delivered'],
    [3, 'read'],
    [4, 'read'], // whatsapp-web.js PLAYED, per upstream's ack >= 3 rule
  ])('maps ack %i to %s', (ack, expected) => {
    expect(deliveryStateFromLegacyAck(ack)).toBe(expected);
  });

  it.each(['2', null, undefined, NaN, {}])(
    'returns null for non-numeric ack %j',
    (ack) => {
      expect(deliveryStateFromLegacyAck(ack)).toBeNull();
    }
  );

  it('uses the integer only when no status string was sent, and keeps it as evidence', () => {
    const [record] = extractOpenWaDeliveryStatuses({
      event: 'message.ack',
      sessionId: SESSION_ID,
      data: { id: 'ow-msg-4', messageId: 'ow-msg-4', ack: 1 },
    });
    expect(record.deliveryState).toBe('sent');
    expect(record.providerStatus).toBeNull();
    expect(record.providerAck).toBe(1);
  });

  it('prefers the status string over a disagreeing ack integer', () => {
    const [record] = extractOpenWaDeliveryStatuses(ackPayload('read', { ack: 0 }));
    expect(record.deliveryState).toBe('read');
    expect(record.providerStatus).toBe('read');
    expect(record.providerAck).toBe(0);
  });
});

describe('OpenWA receipt vocabulary (message.receipt)', () => {
  function receiptPayload(status: unknown, extra: Record<string, unknown> = {}) {
    return {
      event: 'message.receipt',
      sessionId: SESSION_ID,
      data: {
        id: 'ow-msg-5',
        messageId: 'ow-msg-5',
        chatId: '120207123456789012@g.us',
        participant: '34600111222@c.us',
        status,
        timestamp: 1700000000,
        ...extra,
      },
    };
  }

  it.each([
    ['delivered', 'delivered'],
    ['read', 'read'],
    ['played', 'read'], // upstream's own collapse in both engine adapters; lossy, stated
  ])('maps receipt status %s to %s', (raw, expected) => {
    expect(mapOpenWaReceiptStatus(raw)).toBe(expected);
    expect(OPENWA_RECEIPT_STATUS_MAP[raw as string]).toBe(expected);
  });

  it('covers exactly the three upstream MessageReceiptStatus values', () => {
    expect(Object.keys(OPENWA_RECEIPT_STATUS_MAP).sort()).toEqual(
      ['delivered', 'played', 'read'].sort()
    );
  });

  it('extracts participant, chat and the Unix-seconds timestamp converted to ISO', () => {
    const [record] = extractOpenWaDeliveryStatuses(receiptPayload('played'));
    expect(record).toEqual({
      providerMessageId: 'ow-msg-5',
      deliveryState: 'read',
      providerStatus: 'played',
      providerAck: null,
      providerEvent: 'message.receipt',
      chatId: '120207123456789012@g.us',
      participant: '34600111222@c.us',
      providerTimestamp: '2023-11-14T22:13:20.000Z',
    });
  });

  it('maps an unrecognized receipt status to unknown, never read', () => {
    const [record] = extractOpenWaDeliveryStatuses(receiptPayload('pending'));
    expect(record.deliveryState).toBe('unknown');
    expect(record.providerStatus).toBe('pending');
  });
});

describe('non-delivery events and malformed payloads produce no records', () => {
  it.each([
    'message.received',
    'message.sent',
    'message.revoked', // message-state events, not delivery statuses: unmapped, stated
    'message.edited',
    'message.reaction',
    'session.status',
    'session.qr',
  ])('returns [] for %s', (event) => {
    expect(
      extractOpenWaDeliveryStatuses({
        event,
        sessionId: SESSION_ID,
        data: { id: 'x', messageId: 'x', status: 'delivered' },
      })
    ).toEqual([]);
  });

  it.each([null, undefined, 'junk', 42, {}, { event: 'message.ack' }, { event: 'message.ack', data: {} }])(
    'returns [] for malformed payload %j',
    (payload) => {
      expect(extractOpenWaDeliveryStatuses(payload)).toEqual([]);
    }
  );
});

describe('Meta vocabulary', () => {
  it.each([
    ['sent', 'sent'],
    ['delivered', 'delivered'],
    ['read', 'read'],
    ['failed', 'failed'],
  ])('maps %s to itself', (raw, expected) => {
    expect(mapMetaDeliveryStatus(raw)).toBe(expected);
    expect(META_DELIVERY_STATUS_MAP[raw as string]).toBe(expected);
  });

  it.each(['pending', 'played', 'unknown', ''])(
    'maps Meta status %j — outside the vocabulary Meta reports — to unknown',
    (raw) => {
      expect(mapMetaDeliveryStatus(raw)).toBe('unknown');
    }
  );
});
