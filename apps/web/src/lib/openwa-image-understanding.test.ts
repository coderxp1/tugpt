/**
 * WhatsApp image-understanding seam tests. The gateway is the payload
 * itself (the real OpenWA normalizer builds every event), and the shared
 * capability is a MOCK analyzer — no live gateway, provider, or database
 * is touched, and no live analysis is claimed.
 *
 * What is defended:
 *   - An inline image reaches the capability exactly once, with the
 *     sender's caption as the question, source 'whatsapp', and a
 *     requestId derived from the provider message id (one execution, one
 *     identity — the capability records usage once under that id, as its
 *     own suite proves).
 *   - A failed analysis is declined, never retried by the seam.
 *   - Each disposition is honored: fetch goes through the injected
 *     fetcher (and declines cleanly without one), metadata_only declines
 *     with its reason, non-images and unsupported types never reach the
 *     capability at all.
 */
import { describe, expect, it, vi } from 'vitest';
import { normalizeOpenWaMessageEvent, type NormalizedOpenWaEvent } from './openwa-media-normalizer';
import {
  understandOpenWaImage,
  type WhatsAppImageAnalyzer,
} from './openwa-image-understanding';

const ORG = 'a0000000-0000-4000-8000-000000000000';
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
  0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, // IHDR chunk, 13-byte payload
  0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, // 1x1, 8-bit RGBA
  0x1f, 0x15, 0xc4, 0x89, // IHDR CRC
  0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82, // IEND
]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString('base64');

function envelope(data: Record<string, unknown>): NormalizedOpenWaEvent {
  const event = normalizeOpenWaMessageEvent({
    event: 'message.received',
    sessionId: 'sess-1',
    idempotencyKey: 'idem-1',
    deliveryId: 'del-1',
    timestamp: 1_700_000_000_000,
    data,
  });
  if (!event) throw new Error('fixture did not normalize');
  return event;
}

function imageEvent(media: Record<string, unknown>, body?: string): NormalizedOpenWaEvent {
  return envelope({
    id: 'msg-1',
    from: '34600000000@c.us',
    chatId: '34600000000@c.us',
    type: 'image',
    ...(body ? { body } : {}),
    media,
  });
}

function mockAnalyzer(failCategory?: string) {
  const calls: Array<Parameters<WhatsAppImageAnalyzer['analyze']>[0]> = [];
  const analyzer: WhatsAppImageAnalyzer = {
    analyze: async (req) => {
      calls.push(req);
      if (failCategory) return { success: false, error: { category: failCategory } };
      return {
        success: true,
        result: {
          text: 'A shop front with a green awning.',
          model: 'gpt-5-mini',
          providerReference: 'call-1',
          usageRecorded: true,
        },
      };
    },
  };
  return { analyzer, calls };
}

describe('understandOpenWaImage', () => {
  it('analyzes an inline image once, caption as the question, under the message-derived requestId', async () => {
    const { analyzer, calls } = mockAnalyzer();
    const outcome = await understandOpenWaImage(
      imageEvent({ mimetype: 'image/png', data: PNG_B64 }, 'What colour is the awning?'),
      { analyzer, organizationId: ORG }
    );
    expect(outcome).toEqual({
      kind: 'analyzed',
      text: 'A shop front with a green awning.',
      model: 'gpt-5-mini',
      providerReference: 'call-1',
      usageRecorded: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      organizationId: ORG,
      requestId: 'openwa-vision:msg-1',
      prompt: 'What colour is the awning?',
      source: 'whatsapp',
    });
    expect(calls[0].images[0].mediaType).toBe('image/png');
    expect(calls[0].images[0].bytes).toEqual(PNG_BYTES);
  });

  it('uses the default prompt when the sender wrote no caption', async () => {
    const { analyzer, calls } = mockAnalyzer();
    await understandOpenWaImage(imageEvent({ mimetype: 'image/png', data: PNG_B64 }), {
      analyzer,
      organizationId: ORG,
    });
    expect(calls[0].prompt).toContain('Describe this image');
  });

  it('declines a failed analysis and never retries it', async () => {
    const { analyzer, calls } = mockAnalyzer('TIMEOUT');
    const outcome = await understandOpenWaImage(imageEvent({ mimetype: 'image/png', data: PNG_B64 }), {
      analyzer,
      organizationId: ORG,
    });
    expect(outcome).toEqual({ kind: 'declined', reason: 'analysis_failed', detail: 'TIMEOUT' });
    expect(calls).toHaveLength(1);
  });

  it('fetches omitted bytes through the injected fetcher', async () => {
    const { analyzer, calls } = mockAnalyzer();
    const fetchMedia = vi.fn(async () => PNG_BYTES);
    const outcome = await understandOpenWaImage(
      imageEvent({ mimetype: 'image/png', omitted: true, sizeBytes: 2048 }),
      { analyzer, organizationId: ORG, fetchMedia }
    );
    expect(outcome.kind).toBe('analyzed');
    expect(fetchMedia).toHaveBeenCalledTimes(1);
    expect(calls[0].images[0].bytes).toEqual(PNG_BYTES);
  });

  it('declines a fetch disposition when no fetcher is configured', async () => {
    const { analyzer, calls } = mockAnalyzer();
    const outcome = await understandOpenWaImage(
      imageEvent({ mimetype: 'image/png', omitted: true, sizeBytes: 2048 }),
      { analyzer, organizationId: ORG }
    );
    expect(outcome).toEqual({ kind: 'declined', reason: 'bytes_unavailable', detail: 'fetch_not_configured' });
    expect(calls).toHaveLength(0);
  });

  it('declines an over-ceiling image as too_large without calling the capability', async () => {
    const { analyzer, calls } = mockAnalyzer();
    const big = new Uint8Array(26 * 1024 * 1024);
    big.set(PNG_BYTES, 0);
    const outcome = await understandOpenWaImage(
      imageEvent({ mimetype: 'image/png', data: Buffer.from(big).toString('base64') }),
      { analyzer, organizationId: ORG }
    );
    expect(outcome).toEqual({ kind: 'declined', reason: 'too_large' });
    expect(calls).toHaveLength(0);
  });

  it('declines non-image messages and unsupported image types at zero capability calls', async () => {
    const { analyzer, calls } = mockAnalyzer();
    const text = envelope({ id: 'msg-2', from: '34600000000@c.us', type: 'text', body: 'hola' });
    expect(await understandOpenWaImage(text, { analyzer, organizationId: ORG })).toMatchObject({
      kind: 'declined',
      reason: 'not_an_image',
    });
    const tiff = imageEvent({ mimetype: 'image/tiff', data: PNG_B64 });
    expect(await understandOpenWaImage(tiff, { analyzer, organizationId: ORG })).toEqual({
      kind: 'declined',
      reason: 'unsupported_type',
      detail: 'image/tiff',
    });
    expect(calls).toHaveLength(0);
  });
});
