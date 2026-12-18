/**
 * @file vision.test.ts
 * @description Tests for the image-understanding capability: the contract
 * helpers (`vision.ts`) and the Langdock implementation
 * (`langdock-vision.ts`). The provider is MOCKED at the fetch boundary —
 * no live provider call is made or claimed anywhere in this file.
 *
 * WHAT IS BEING DEFENDED
 *
 * 1. DECLARED, NEVER ASSUMED. A model is sent an image only when the
 *    deployment declared it vision-capable. The default declaration is
 *    empty, so an unconfigured adapter refuses every image before any
 *    request exists — the fetch mock must show ZERO calls in every refusal
 *    test, because a refusal that still sends the request is not a refusal.
 *
 * 2. THE COST ALLOWLIST STILL APPLIES. A vision declaration naming a model
 *    outside LANGDOCK_ALLOWED_MODELS fails at construction, and a per-call
 *    model override cannot route around either gate.
 *
 * 3. INTAKE SNIFFING. The declared media type is never trusted: the bytes
 *    decide, and a disagreement is a rejection (the workspace upload
 *    allowlist's MEDIA_TYPE_MISMATCH discipline, applied at the capability
 *    boundary so every surface inherits it).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { LangdockVisionAdapter } from './langdock-vision';
import { ProviderError } from './errors';
import {
  VISION_MAX_IMAGE_BYTES,
  assertVisionModelDeclared,
  isVisionDeclared,
  sniffVisionImageMediaType,
  validateVisionImage,
  type VisionProvider,
} from './vision';

const KEY = 'langdock-test-key';

/** Minimal byte strings carrying each supported format's signature. */
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const GIF_BYTES = new Uint8Array([...Buffer.from('GIF89a', 'ascii'), 1, 2, 3]);
const WEBP_BYTES = new Uint8Array([...Buffer.from('RIFF', 'ascii'), 0, 0, 0, 0, ...Buffer.from('WEBP', 'ascii'), 1]);

let fetchMock: ReturnType<typeof vi.fn>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function okResponse(text = 'A red bicycle against a wall.'): Response {
  return json({
    id: 'chatcmpl-vision-1',
    choices: [{ message: { content: text } }],
    usage: { prompt_tokens: 812, completion_tokens: 21, total_tokens: 833 },
  });
}

beforeEach(() => {
  fetchMock = vi.fn(async () => okResponse());
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sniffVisionImageMediaType', () => {
  it('derives each supported format from its bytes', () => {
    expect(sniffVisionImageMediaType(PNG_BYTES)).toBe('image/png');
    expect(sniffVisionImageMediaType(JPEG_BYTES)).toBe('image/jpeg');
    expect(sniffVisionImageMediaType(GIF_BYTES)).toBe('image/gif');
    expect(sniffVisionImageMediaType(WEBP_BYTES)).toBe('image/webp');
  });

  it('returns null for bytes that are none of the supported formats', () => {
    expect(sniffVisionImageMediaType(new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toBeNull(); // PDF
    expect(sniffVisionImageMediaType(new Uint8Array([]))).toBeNull();
    expect(sniffVisionImageMediaType(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});

describe('validateVisionImage', () => {
  it('accepts a supported image and returns the sniffed type', () => {
    expect(validateVisionImage('langdock', { bytes: PNG_BYTES, mediaType: 'image/png' })).toBe('image/png');
    // A declared type with parameters is normalized before comparison.
    expect(validateVisionImage('langdock', { bytes: JPEG_BYTES, mediaType: 'image/jpeg; charset=binary' })).toBe(
      'image/jpeg'
    );
  });

  it('rejects a declared type that disagrees with the bytes', () => {
    expect(() => validateVisionImage('langdock', { bytes: PNG_BYTES, mediaType: 'image/jpeg' })).toThrowError(
      expect.objectContaining({ category: 'INVALID_REQUEST' })
    );
  });

  it('rejects unsupported formats and empty input', () => {
    expect(() =>
      validateVisionImage('langdock', { bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]), mediaType: 'application/pdf' })
    ).toThrowError(expect.objectContaining({ category: 'INVALID_REQUEST' }));
    expect(() => validateVisionImage('langdock', { bytes: new Uint8Array([]), mediaType: 'image/png' })).toThrowError(
      expect.objectContaining({ category: 'INVALID_REQUEST' })
    );
  });

  it('rejects an image over the intake ceiling', () => {
    const big = new Uint8Array(VISION_MAX_IMAGE_BYTES + 1);
    big.set(PNG_BYTES, 0);
    expect(() => validateVisionImage('langdock', { bytes: big, mediaType: 'image/png' })).toThrowError(
      expect.objectContaining({ category: 'INVALID_REQUEST' })
    );
  });
});

describe('capability declaration helpers', () => {
  const unconfigured: VisionProvider = {
    providerName: 'mock',
    declaredVisionModels: () => [],
    supportsVision: () => false,
    understandImage: async () => {
      throw new Error('must not be called');
    },
  };

  it('an empty declaration declares nothing, for any model', () => {
    expect(isVisionDeclared(unconfigured, 'gpt-5-mini')).toBe(false);
    expect(() => assertVisionModelDeclared(unconfigured, 'gpt-5-mini')).toThrowError(
      expect.objectContaining({ category: 'INVALID_CONFIGURATION' })
    );
  });
});

describe('LangdockVisionAdapter (mocked provider)', () => {
  it('refuses every image when no model is declared, without any request', async () => {
    const adapter = new LangdockVisionAdapter({ apiKey: KEY });
    await expect(
      adapter.understandImage({ prompt: 'What is this?', images: [{ bytes: PNG_BYTES, mediaType: 'image/png' }] })
    ).rejects.toMatchObject({ category: 'INVALID_CONFIGURATION' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a per-call model that is allowlisted but not declared, without any request', async () => {
    const adapter = new LangdockVisionAdapter({ apiKey: KEY, visionModels: ['gpt-5-mini'] });
    await expect(
      adapter.understandImage({
        prompt: 'What is this?',
        model: 'gpt-5',
        images: [{ bytes: PNG_BYTES, mediaType: 'image/png' }],
      })
    ).rejects.toMatchObject({ category: 'INVALID_CONFIGURATION' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails construction when the declaration names a model outside the cost allowlist', () => {
    expect(() => new LangdockVisionAdapter({ apiKey: KEY, visionModels: ['gpt-4o'] })).toThrowError(
      expect.objectContaining({ category: 'INVALID_CONFIGURATION' })
    );
  });

  it('sends a declared model one multimodal request and returns text plus usage', async () => {
    const adapter = new LangdockVisionAdapter({ apiKey: KEY, visionModels: ['gpt-5-mini'] });
    const result = await adapter.understandImage({
      prompt: 'What is in this image?',
      images: [{ bytes: PNG_BYTES, mediaType: 'image/png' }],
      requestId: 'req-1',
      organizationId: 'org-1',
    });

    expect(result).toMatchObject({
      id: 'chatcmpl-vision-1',
      provider: 'langdock',
      model: 'gpt-5-mini',
      text: 'A red bicycle against a wall.',
      usage: { promptTokens: 812, completionTokens: 21, totalTokens: 833 },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.langdock.com/openai/eu/v1/chat/completions');
    const body = JSON.parse(String(init.body)) as {
      model: string;
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    expect(body.model).toBe('gpt-5-mini');
    const parts = body.messages[0].content;
    expect(parts[0]).toEqual({ type: 'text', text: 'What is in this image?' });
    expect(parts[1]).toEqual({
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${Buffer.from(PNG_BYTES).toString('base64')}` },
    });
  });

  it('maps a provider HTTP error to its normalized category', async () => {
    fetchMock.mockImplementation(async () =>
      json({ error: { message: 'Rate limited', type: 'rate_limit_error' } }, 429)
    );
    const adapter = new LangdockVisionAdapter({ apiKey: KEY, visionModels: ['gpt-5-mini'] });
    const err = await adapter
      .understandImage({ prompt: 'What is this?', images: [{ bytes: PNG_BYTES, mediaType: 'image/png' }] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ category: 'HTTP_429' });
  });
});
