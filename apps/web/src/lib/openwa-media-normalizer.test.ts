import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { normalizeOpenWaMessageEvent } from './openwa-media-normalizer';

/**
 * Fixtures shaped from the OpenWA source at the pinned commit recorded
 * in OPENWA-MEDIA.md: the webhook envelope is
 * { event, timestamp, sessionId, idempotencyKey, deliveryId, data }
 * (docs/examples/n8n/README.md) and `data` is the engine-neutral
 * IncomingMessage (src/engine/interfaces/whatsapp-engine.interface.ts),
 * whose media block is { mimetype, filename?, data?, omitted?, sizeBytes? }.
 */

const SESSION = '8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a';

function envelope(data: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    event: 'message.received',
    timestamp: '2026-12-16T10:30:00Z',
    sessionId: SESSION,
    idempotencyKey: 'msg_x',
    deliveryId: 'dlv_x',
    data,
    ...overrides,
  };
}

const VOICE_BYTES = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3, 4]); // 'OggS' + payload
const VOICE_B64 = Buffer.from(VOICE_BYTES).toString('base64');

describe('openwa-media-normalizer', () => {
  it('returns null for non-message.received envelopes and malformed input', () => {
    expect(normalizeOpenWaMessageEvent(null)).toBeNull();
    expect(normalizeOpenWaMessageEvent('nope')).toBeNull();
    expect(normalizeOpenWaMessageEvent(envelope({ id: 'm1', from: '1@c.us', type: 'text' }, { event: 'message.sent' }))).toBeNull();
    expect(normalizeOpenWaMessageEvent(envelope({ from: '1@c.us', type: 'text' }))).toBeNull(); // no id
    expect(normalizeOpenWaMessageEvent(envelope({ id: 'm1', type: 'text' }))).toBeNull(); // no from
    expect(normalizeOpenWaMessageEvent(envelope({ id: 'm1', from: '1@c.us', type: 'text' }, { sessionId: '' }))).toBeNull();
  });

  it('normalizes a text message with no media', () => {
    const ev = normalizeOpenWaMessageEvent(
      envelope({ id: 'm1', from: '4915112345678@c.us', chatId: '4915112345678@c.us', body: 'Hello', type: 'text', timestamp: 1705312200, isGroup: false })
    );
    expect(ev).not.toBeNull();
    expect(ev!.kind).toBe('text');
    expect(ev!.openWaType).toBe('text');
    expect(ev!.providerConnectionIdentifier).toBe(SESSION);
    expect(ev!.providerMessageId).toBe('m1');
    expect(ev!.bodyText).toBe('Hello');
    expect(ev!.providerTimestamp).toBe(new Date(1705312200 * 1000).toISOString());
    expect(ev!.media.disposition).toBe('none');
    expect(ev!.unsupportedReason).toBeNull();
  });

  it('carries an inline voice note as bytes with a locally computed digest, folded to kind audio', () => {
    const ev = normalizeOpenWaMessageEvent(
      envelope({
        id: 'm2', from: '4915112345678@c.us', chatId: '4915112345678@c.us', body: '', type: 'voice', timestamp: 1705312200,
        media: { mimetype: 'audio/ogg; codecs=opus', data: VOICE_B64 },
      })
    );
    expect(ev!.kind).toBe('audio'); // the transcription path keys on 'audio'
    expect(ev!.openWaType).toBe('voice'); // the distinction is preserved
    expect(ev!.media.disposition).toBe('inline');
    expect(ev!.media.bytes).toEqual(VOICE_BYTES);
    expect(ev!.media.sha256).toBe(createHash('sha256').update(VOICE_BYTES).digest('hex'));
    expect(ev!.media.sizeBytes).toBe(VOICE_BYTES.byteLength);
    expect(ev!.media.mediaMimeType).toBe('audio/ogg; codecs=opus');
    expect(ev!.media.baseMimeType).toBe('audio/ogg');
    expect(ev!.media.mediaReference).toBe('m2');
  });

  it('maps an omitted media block to fetch, keyed by the gateway message id', () => {
    const ev = normalizeOpenWaMessageEvent(
      envelope({
        id: 'm3', from: '4915112345678@c.us', chatId: '4915112345678@c.us', body: '', type: 'image', timestamp: 1705312200,
        media: { mimetype: 'image/jpeg', omitted: true, sizeBytes: 4_200_000 },
      })
    );
    expect(ev!.kind).toBe('image');
    expect(ev!.media.disposition).toBe('fetch');
    expect(ev!.media.bytes).toBeNull();
    expect(ev!.media.mediaReference).toBe('m3');
    expect(ev!.media.sizeBytes).toBe(4_200_000);
    expect(ev!.media.omittedReason).toBe('gateway_omitted');
  });

  it('keeps a media message with no media block fetchable rather than lost', () => {
    const ev = normalizeOpenWaMessageEvent(
      envelope({ id: 'm4', from: '4915112345678@c.us', chatId: '4915112345678@c.us', body: '', type: 'document', timestamp: 1705312200 })
    );
    expect(ev!.kind).toBe('document');
    expect(ev!.media.disposition).toBe('fetch');
    expect(ev!.media.omittedReason).toBe('no_media_block');
  });

  it('classifies malformed base64 as metadata_only instead of decoding garbage', () => {
    const ev = normalizeOpenWaMessageEvent(
      envelope({
        id: 'm5', from: '4915112345678@c.us', chatId: '4915112345678@c.us', body: '', type: 'image', timestamp: 1705312200,
        media: { mimetype: 'image/png', data: 'not!!base64!!' },
      })
    );
    expect(ev!.media.disposition).toBe('metadata_only');
    expect(ev!.media.bytes).toBeNull();
    expect(ev!.media.omittedReason).toBe('malformed_base64');
  });

  it('classifies over-cap inline media as metadata_only with the true size', () => {
    const big = Buffer.alloc(2048, 7).toString('base64');
    const ev = normalizeOpenWaMessageEvent(
      envelope({
        id: 'm6', from: '4915112345678@c.us', chatId: '4915112345678@c.us', body: '', type: 'video', timestamp: 1705312200,
        media: { mimetype: 'video/mp4', data: big },
      }),
      { maxInlineBytes: 1024 }
    );
    expect(ev!.media.disposition).toBe('metadata_only');
    expect(ev!.media.omittedReason).toBe('over_intake_cap');
    expect(ev!.media.sizeBytes).toBe(2048);
  });

  it('strips path separators from sender-supplied filenames', () => {
    const ev = normalizeOpenWaMessageEvent(
      envelope({
        id: 'm7', from: '4915112345678@c.us', chatId: '4915112345678@c.us', body: '', type: 'document', timestamp: 1705312200,
        media: { mimetype: 'application/pdf', filename: '../../etc/passwd.pdf', data: VOICE_B64 },
      })
    );
    expect(ev!.media.filename).toBe('.._.._etc_passwd.pdf');
    expect(ev!.media.filename).not.toContain('/');
    expect(ev!.media.filename).not.toContain('\\');
  });

  it('leaves types outside the closed kind vocabulary unmapped, with the reason recorded', () => {
    for (const type of ['sticker', 'contact', 'poll', 'call', 'revoked', 'masked', 'unknown']) {
      const ev = normalizeOpenWaMessageEvent(
        envelope({ id: `mx-${type}`, from: '4915112345678@c.us', chatId: '4915112345678@c.us', body: '', type, timestamp: 1705312200 })
      );
      expect(ev!.kind).toBeNull();
      expect(ev!.openWaType).toBe(type);
      expect(ev!.unsupportedReason).toContain(type);
    }
  });

  it('normalizes a location message as structured data, not media', () => {
    const ev = normalizeOpenWaMessageEvent(
      envelope({
        id: 'm8', from: '4915112345678@c.us', chatId: '4915112345678@c.us', body: '', type: 'location', timestamp: 1705312200,
        location: { latitude: 52.52, longitude: 13.405, description: 'Berlin' },
      })
    );
    expect(ev!.kind).toBeNull(); // no 'location' in the current vocabulary
    expect(ev!.location).toEqual({ latitude: 52.52, longitude: 13.405, description: 'Berlin' });
    expect(ev!.media.disposition).toBe('none');
  });

  it('records group messages with the group chat id and the author as contact only via from', () => {
    const ev = normalizeOpenWaMessageEvent(
      envelope({
        id: 'm9', from: '120363012345678901@g.us', chatId: '120363012345678901@g.us', body: 'hi group', type: 'text', timestamp: 1705312200, isGroup: true,
      })
    );
    expect(ev!.isGroup).toBe(true);
    expect(ev!.chatId).toBe('120363012345678901@g.us');
  });
});
