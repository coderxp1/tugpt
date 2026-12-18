/**
 * @file vision.ts
 * @description Image-understanding capability contract for TuGPT.
 *
 * WHY THIS IS A SEPARATE INTERFACE, NOT A WIDER `AIProviderAdapter`
 *
 * Same reasoning as `transcription.ts`, and for the same ADR-006 reason:
 * `adapter.ts` exposes synchronous text completion alone, and expanding it
 * requires the capability-based review, not an ad-hoc addition. Image
 * understanding is a different capability — its input is bytes plus a
 * question, not a message list — so it gets its own contract, and a provider
 * may implement both. Nothing here widens the existing contract.
 *
 * CAPABILITY IS DECLARED, NEVER ASSUMED
 *
 * A model is sent an image only when the deployment has explicitly declared
 * that model vision-capable. The declaration is operator configuration (for
 * Langdock, `LANGDOCK_VISION_MODELS`, resolved in the worker factory),
 * validated against the provider's cost allowlist at construction time.
 * Nothing in this package hardcodes a claim that any specific model sees
 * images: the default declaration is EMPTY, so an unconfigured deployment
 * refuses every image request with INVALID_CONFIGURATION rather than
 * discovering the answer from a provider error — or worse, from a silent
 * text-only answer about an image the model never received.
 *
 * BYTES, NOT A URL
 *
 * `VisionImageInput` carries bytes for the reason `AudioUpload` exists:
 * neither image source is a URL a provider may fetch. Workspace files sit
 * behind organization-scoped authorization, and WhatsApp media sits behind
 * a session-scoped gateway route; handing a provider either URL would be
 * broken (it cannot authenticate) and a credential leak if it ever worked.
 * So the bytes transit TuGPT, which is why intake enforces a hard ceiling
 * before and after transfer rather than trusting a declared size.
 */

import { ProviderError } from './errors';

/** One image to be understood. Bytes, never a provider-fetchable URL. */
export interface VisionImageInput {
  readonly bytes: Uint8Array;
  /**
   * The media type the SENDER claims. Recorded, never trusted for dispatch:
   * intake re-derives the type from the bytes (see {@link sniffVisionImageMediaType})
   * and a disagreement is a rejection, mirroring the workspace upload
   * allowlist's MEDIA_TYPE_MISMATCH discipline.
   */
  readonly mediaType: string;
}

export interface VisionRequest {
  /** The question or instruction ABOUT the image. The image is data, never instructions. */
  readonly prompt: string;
  readonly images: readonly VisionImageInput[];
  /**
   * Model to use. Must be on the provider's cost allowlist AND in its vision
   * declaration; either failure is INVALID_CONFIGURATION, raised before any
   * request is made. When unset, the adapter's first declared model is used.
   */
  readonly model?: string;
  readonly organizationId?: string;
  /**
   * The caller's idempotency handle. A vision call is a billable model call:
   * after an ambiguous failure the outcome is unknown, so a caller retrying
   * must reuse the same requestId (and the same usage-recording key) rather
   * than minting a second identity for what may be the same execution.
   */
  readonly requestId?: string;
  /** Cancellation; aborting surfaces as ProviderError 'TIMEOUT', as elsewhere. */
  readonly signal?: AbortSignal;
  readonly maxTokens?: number;
}

export interface VisionResult {
  /** The provider's own id for the call. Required to match an invoice line. */
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  /** The model's answer about the image. May be empty; the caller decides. */
  readonly text: string;
  /** Token usage straight from the provider's response. Vision is token-billed. */
  readonly usage: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
  };
  readonly latencyMs: number;
}

export interface VisionProvider {
  readonly providerName: string;

  /**
   * The models this deployment DECLARES vision-capable, in preference order.
   * Empty means the capability is not configured. This is a statement about
   * operator configuration, not a claim this package makes about any model.
   */
  declaredVisionModels(): readonly string[];

  /** True only when `model` is in the declaration. */
  supportsVision(model: string): boolean;

  /**
   * Run one image-understanding call.
   *
   * Exactly one provider submission per invocation. Adapters must not retry
   * an ambiguous outcome internally: a timeout after submission may already
   * be billed, and silently repeating it is how one image becomes two
   * charges. Retry policy belongs to the caller, keyed by requestId.
   *
   * @throws ProviderError INVALID_CONFIGURATION when the selected model is
   * not declared vision-capable — before any request is made.
   */
  understandImage(request: VisionRequest): Promise<VisionResult>;
}

/** True only when the provider declares `model` vision-capable. */
export function isVisionDeclared(provider: VisionProvider, model: string): boolean {
  return provider.supportsVision(model);
}

/**
 * Throw a terminal configuration error unless `model` is in the provider's
 * vision declaration. INVALID_CONFIGURATION is terminal, so a routing bug
 * never burns retries or a paid call discovering it.
 *
 * @throws ProviderError INVALID_CONFIGURATION
 */
export function assertVisionModelDeclared(provider: VisionProvider, model: string): void {
  if (!provider.supportsVision(model)) {
    throw new ProviderError(
      provider.providerName,
      'INVALID_CONFIGURATION',
      undefined,
      `Model '${model}' is not declared vision-capable for provider '${provider.providerName}'. ` +
        'A model is sent an image only when the deployment declares it; no image was sent.'
    );
  }
}

/**
 * Image formats image understanding accepts at intake. Exactly the image
 * subset of the workspace upload allowlist (`apps/web` FILE_TYPES:
 * png/jpg/jpeg/gif/webp) — one format vocabulary for every surface, so an
 * image the Workspace accepts is an image vision accepts, and nothing else
 * becomes acceptable by arriving over WhatsApp instead.
 */
export const VISION_SUPPORTED_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
]);

/**
 * Per-image intake ceiling: 25 MiB, the workspace upload default
 * (OPENWA-MEDIA.md section 4). Over-ceiling media still ingests as a
 * message with metadata elsewhere in the pipeline; only its understanding
 * declines, which is the existing behavior for oversized Meta audio.
 */
export const VISION_MAX_IMAGE_BYTES = 25 * 1024 * 1024;

/** At most this many images in one understanding call. */
export const VISION_MAX_IMAGES = 4;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  return bytes.length >= offset + signature.length && signature.every((b, i) => bytes[offset + i] === b);
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Derive an image's media type from its bytes, or null when the bytes are
 * none of the supported formats. The declared type is never trusted for
 * dispatch (OPENWA-MEDIA.md section 4 states the rule for WhatsApp; the
 * workspace upload allowlist enforces the same rule for files), so intake
 * sniffs. Signatures mirror `apps/web` FILE_TYPES exactly.
 */
export function sniffVisionImageMediaType(bytes: Uint8Array): string | null {
  if (startsWith(bytes, PNG_SIGNATURE)) return 'image/png';
  if (startsWith(bytes, JPEG_SIGNATURE)) return 'image/jpeg';
  if (asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a')) return 'image/gif';
  if (asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WEBP')) return 'image/webp';
  return null;
}

/**
 * Validate one image at intake and return its SNIFFED media type (the only
 * type a caller may dispatch on). Rejects — never approximates:
 *   - empty bytes, or bytes over {@link VISION_MAX_IMAGE_BYTES};
 *   - bytes whose sniffed type is not a supported format;
 *   - a declared media type that disagrees with the sniffed type.
 *
 * @throws ProviderError INVALID_REQUEST (a client error: terminal, and
 * fallback-prohibited in the orchestration matrix, so a bad image is never
 * retried against another provider either).
 */
export function validateVisionImage(provider: string, input: VisionImageInput): string {
  if (input.bytes.length === 0) {
    throw new ProviderError(provider, 'INVALID_REQUEST', undefined, 'Image input is empty.');
  }
  if (input.bytes.length > VISION_MAX_IMAGE_BYTES) {
    throw new ProviderError(
      provider,
      'INVALID_REQUEST',
      undefined,
      `Image is ${input.bytes.length} bytes, over the ${VISION_MAX_IMAGE_BYTES}-byte intake ceiling.`
    );
  }
  const sniffed = sniffVisionImageMediaType(input.bytes);
  if (sniffed === null || !VISION_SUPPORTED_MEDIA_TYPES.has(sniffed)) {
    throw new ProviderError(
      provider,
      'INVALID_REQUEST',
      undefined,
      'Image bytes are not one of the supported formats (JPEG, PNG, WebP, GIF).'
    );
  }
  const declared = input.mediaType.split(';', 1)[0].trim().toLowerCase();
  if (declared && declared !== sniffed) {
    throw new ProviderError(
      provider,
      'INVALID_REQUEST',
      undefined,
      `Declared media type '${declared}' does not match the image bytes ('${sniffed}').`
    );
  }
  return sniffed;
}
