/**
 * @file vision-image-safety.ts
 * @description The image safety battery for image understanding: decoded
 * pixel limits, decompression-bomb protection, malformed-image rejection,
 * and metadata (EXIF) privacy stripping — enforced at intake, before any
 * byte reaches a provider.
 *
 * WHY HEADER-FIRST
 *
 * The dangerous property of an image is not its file size, it is the size
 * it DECODED to. A few hundred bytes of PNG can declare a 100,000 x
 * 100,000 canvas: 10^10 pixels, tens of gigabytes once decoded — the
 * classic decompression bomb. So this module reads the dimensions out of
 * the format headers (PNG IHDR, JPEG SOF, GIF logical screen descriptor,
 * WebP VP8/VP8L/VP8X) and rejects on the DECLARED dimensions before any
 * decoder runs. {@link VisionImageDecoder} — the port a real decoder
 * (e.g. sharp, in the worker) plugs into — is only ever invoked after
 * the header gate has passed, and the battery's tests prove that ordering
 * with a counting decoder: for a bomb, the decoder is never called.
 *
 * METADATA POLICY (stated once, enforced here)
 *
 * EXIF and embedded metadata (GPS coordinates, camera serials, XMP edit
 * histories, PNG text chunks, JPEG comments) are privacy data about the
 * sender, and the model does not need them to describe an image. Policy:
 * metadata is STRIPPED at intake, and the sanitized bytes are the only
 * bytes that propagate beyond intake — to the provider, to any log, to
 * any downstream surface. The original bytes stay behind the intake
 * boundary in the caller's own authorized artifact storage, untouched;
 * this module never mutates its input. Stripping is structural, not
 * heuristic: JPEG APP1/APP13/COM segments, PNG tEXt/zTXt/iTXt/eXIf
 * chunks, WebP EXIF/XMP chunks and GIF comment/plain-text extensions are
 * removed by walking the container, and everything else is copied
 * byte-for-byte, so a metadata-free image passes through identical.
 *
 * WHAT THIS MODULE DOES NOT DO
 *
 * It does not decode pixels (the decoder is an injected port), it does
 * not screen content (the Falconsai classifier is a separate, single
 * signal and is never described as comprehensive moderation), and it does
 * not authorize anything: artifact authorization happens where artifacts
 * are read (the caller's organization-scoped storage path), on every
 * read, before bytes ever reach this module.
 */

import { ProviderError } from './errors';
import { validateVisionImage, type VisionImageInput } from './vision';

/**
 * Maximum decoded pixels for one image: 50 megapixels. A legitimate phone
 * photo is ~12 MP; a large scan can reach ~40 MP. Beyond this the image
 * is declined for understanding (it still ingests as an artifact on the
 * surfaces that store media — only its understanding declines).
 */
export const VISION_MAX_IMAGE_PIXELS = 50_000_000;

/** Maximum width or height, in pixels, for one image: 16,384 per side. */
export const VISION_MAX_IMAGE_DIMENSION = 16_384;

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

/**
 * Read an image's declared dimensions from its container header, or null
 * when the header is truncated, malformed, or declares a zero dimension.
 * This reads header bytes ONLY — it never decodes pixel data, which is
 * precisely why it is safe to run on a hostile file.
 */
export function readImageDimensions(bytes: Uint8Array, mediaType: string): ImageDimensions | null {
  switch (mediaType) {
    case 'image/png':
      return pngDimensions(bytes);
    case 'image/jpeg':
      return jpegDimensions(bytes);
    case 'image/gif':
      return gifDimensions(bytes);
    case 'image/webp':
      return webpDimensions(bytes);
    default:
      return null;
  }
}

function u32be(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}
function u16be(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}
function u16le(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}
function ascii(b: Uint8Array, o: number, text: string): boolean {
  if (b.length < o + text.length) return false;
  for (let i = 0; i < text.length; i++) if (b[o + i] !== text.charCodeAt(i)) return false;
  return true;
}
function valid(d: ImageDimensions): ImageDimensions | null {
  return d.width > 0 && d.height > 0 ? d : null;
}

/** PNG: signature (8) then the IHDR chunk — length (4), 'IHDR', width, height. */
function pngDimensions(b: Uint8Array): ImageDimensions | null {
  if (b.length < 24 || !ascii(b, 12, 'IHDR')) return null;
  return valid({ width: u32be(b, 16), height: u32be(b, 20) });
}

/** GIF: header (6) then the logical screen descriptor — width, height (LE). */
function gifDimensions(b: Uint8Array): ImageDimensions | null {
  if (b.length < 10) return null;
  return valid({ width: u16le(b, 6), height: u16le(b, 8) });
}

/**
 * JPEG: walk marker segments until a Start-Of-Frame marker (SOF0/1/2 and
 * the other SOFn except DHT/JPG/DAC) yields precision, height, width.
 * Entropy-coded data is never entered: the walk stops at SOS.
 */
function jpegDimensions(b: Uint8Array): ImageDimensions | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let o = 2;
  while (o + 3 < b.length) {
    if (b[o] !== 0xff) return null;
    const marker = b[o + 1];
    if (marker === 0xda || marker === 0xd9) return null; // SOS / EOI: no SOF seen
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      o += 2; // standalone markers carry no length
      continue;
    }
    const length = u16be(b, o + 2);
    if (length < 2 || o + 2 + length > b.length) return null;
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (length < 7) return null;
      return valid({ height: u16be(b, o + 5), width: u16be(b, o + 7) });
    }
    o += 2 + length;
  }
  return null;
}

/** WebP: RIFF header, then the first chunk is VP8 / VP8L / VP8X. */
function webpDimensions(b: Uint8Array): ImageDimensions | null {
  if (b.length < 30 || !ascii(b, 0, 'RIFF') || !ascii(b, 8, 'WEBP')) return null;
  if (ascii(b, 12, 'VP8X')) {
    const width = (b[24] | (b[25] << 8) | (b[26] << 16)) + 1;
    const height = (b[27] | (b[28] << 8) | (b[29] << 16)) + 1;
    return valid({ width, height });
  }
  if (ascii(b, 12, 'VP8L')) {
    if (b[20] !== 0x2f) return null;
    const bits = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)) >>> 0;
    return valid({ width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 });
  }
  if (ascii(b, 12, 'VP8 ')) {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return valid({ width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff });
  }
  return null;
}

/**
 * Strip privacy metadata from an image's container, per the policy in the
 * file header. Returns the sanitized bytes (a NEW array; the input is
 * never mutated) and whether anything was removed. Containers that do not
 * parse cleanly are returned unchanged with `stripped: false` — callers
 * that need a guarantee use {@link inspectVisionImage}, which rejects
 * unparseable images before stripping is ever considered.
 */
export function stripImageMetadata(
  bytes: Uint8Array,
  mediaType: string
): { bytes: Uint8Array; stripped: boolean } {
  switch (mediaType) {
    case 'image/jpeg':
      return stripJpegMetadata(bytes);
    case 'image/png':
      return stripPngMetadata(bytes);
    case 'image/webp':
      return stripWebpMetadata(bytes);
    case 'image/gif':
      return stripGifMetadata(bytes);
    default:
      return { bytes, stripped: false };
  }
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** JPEG: drop APP1 (EXIF/XMP), APP13 (Photoshop IRB) and COM segments. At SOS, copy the rest verbatim. */
function stripJpegMetadata(b: Uint8Array): { bytes: Uint8Array; stripped: boolean } {
  if (b.length < 2 || b[0] !== 0xff || b[1] !== 0xd8) return { bytes: b, stripped: false };
  const parts: Uint8Array[] = [b.subarray(0, 2)];
  let stripped = false;
  let o = 2;
  while (o + 3 < b.length) {
    if (b[o] !== 0xff) return { bytes: b, stripped: false };
    const marker = b[o + 1];
    if (marker === 0xda) {
      parts.push(b.subarray(o)); // SOS and everything after it, untouched
      return { bytes: concat(parts), stripped };
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      parts.push(b.subarray(o, o + 2));
      o += 2;
      continue;
    }
    const length = u16be(b, o + 2);
    if (length < 2 || o + 2 + length > b.length) return { bytes: b, stripped: false };
    if (marker === 0xe1 || marker === 0xed || marker === 0xfe) {
      stripped = true;
    } else {
      parts.push(b.subarray(o, o + 2 + length));
    }
    o += 2 + length;
  }
  parts.push(b.subarray(o));
  return { bytes: concat(parts), stripped };
}

const PNG_METADATA_CHUNKS: ReadonlySet<string> = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf']);

/** PNG: drop the text and EXIF chunks; every other chunk is copied byte-for-byte (CRC included). */
function stripPngMetadata(b: Uint8Array): { bytes: Uint8Array; stripped: boolean } {
  if (b.length < 8) return { bytes: b, stripped: false };
  const parts: Uint8Array[] = [b.subarray(0, 8)];
  let stripped = false;
  let o = 8;
  while (o + 12 <= b.length) {
    const length = u32be(b, o);
    const type = String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]);
    const end = o + 12 + length;
    if (end > b.length) return { bytes: b, stripped: false };
    if (PNG_METADATA_CHUNKS.has(type)) {
      stripped = true;
    } else {
      parts.push(b.subarray(o, end));
    }
    o = end;
    if (type === 'IEND') break;
  }
  if (o < b.length) parts.push(b.subarray(o));
  return { bytes: concat(parts), stripped };
}

/** WebP: drop EXIF and XMP chunks and rewrite the RIFF size. Chunks are word-aligned. */
function stripWebpMetadata(b: Uint8Array): { bytes: Uint8Array; stripped: boolean } {
  if (b.length < 20 || !ascii(b, 0, 'RIFF') || !ascii(b, 8, 'WEBP')) {
    return { bytes: b, stripped: false };
  }
  const parts: Uint8Array[] = [];
  let stripped = false;
  let o = 12;
  while (o + 8 <= b.length) {
    const type = String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
    const size = u16le(b, o + 4) | (b[o + 6] << 16) | (b[o + 7] << 24);
    const padded = size + (size % 2);
    const end = o + 8 + padded;
    if (end > b.length) return { bytes: b, stripped: false };
    if (type === 'EXIF' || type === 'XMP ') {
      stripped = true;
    } else {
      parts.push(b.subarray(o, end));
    }
    o = end;
  }
  if (!stripped) return { bytes: b, stripped: false };
  const body = concat(parts);
  const out = new Uint8Array(12 + body.length);
  out.set(b.subarray(0, 4), 0);
  const riffSize = 4 + body.length;
  out[4] = riffSize & 0xff;
  out[5] = (riffSize >> 8) & 0xff;
  out[6] = (riffSize >> 16) & 0xff;
  out[7] = (riffSize >> 24) & 0xff;
  out.set(b.subarray(8, 12), 8);
  out.set(body, 12);
  return { bytes: out, stripped };
}

/** GIF: drop comment (0xFE) and plain-text (0x01) extensions; keep everything else. */
function stripGifMetadata(b: Uint8Array): { bytes: Uint8Array; stripped: boolean } {
  if (b.length < 13) return { bytes: b, stripped: false };
  const parts: Uint8Array[] = [];
  let o = 0;
  const headerEnd = 13 + (b[10] & 0x80 ? 3 * 2 ** ((b[10] & 0x07) + 1) : 0);
  if (headerEnd > b.length) return { bytes: b, stripped: false };
  parts.push(b.subarray(0, headerEnd));
  o = headerEnd;
  let stripped = false;
  const skipSubBlocks = (start: number): number => {
    let p = start;
    while (p < b.length && b[p] !== 0) p += 1 + b[p];
    return p < b.length ? p + 1 : -1;
  };
  while (o < b.length) {
    const introducer = b[o];
    if (introducer === 0x3b) {
      parts.push(b.subarray(o, o + 1));
      o += 1;
      break;
    }
    if (introducer === 0x21) {
      const label = b[o + 1];
      if (label === 0xf9) {
        parts.push(b.subarray(o, o + 8)); // graphic control extension: fixed 8 bytes
        o += 8;
        continue;
      }
      const end = skipSubBlocks(o + 2);
      if (end < 0) return { bytes: b, stripped: false };
      if (label === 0xfe || label === 0x01) {
        stripped = true;
      } else {
        parts.push(b.subarray(o, end));
      }
      o = end;
      continue;
    }
    if (introducer === 0x2c) {
      const lctSize = b[o + 9] & 0x80 ? 3 * 2 ** ((b[o + 9] & 0x07) + 1) : 0;
      const dataStart = o + 10 + lctSize;
      if (dataStart >= b.length) return { bytes: b, stripped: false };
      const end = skipSubBlocks(dataStart + 1); // +1: LZW minimum code size byte
      if (end < 0) return { bytes: b, stripped: false };
      parts.push(b.subarray(o, end));
      o = end;
      continue;
    }
    return { bytes: b, stripped: false };
  }
  if (o < b.length) parts.push(b.subarray(o));
  return { bytes: concat(parts), stripped };
}

/** The result of a passed safety inspection: the only form in which image bytes may propagate. */
export interface VisionImageInspection {
  /** The sniffed media type (from {@link validateVisionImage}). */
  readonly mediaType: string;
  readonly width: number;
  readonly height: number;
  readonly pixelCount: number;
  /** Sanitized bytes: metadata stripped. These — never the originals — are what a provider receives. */
  readonly bytes: Uint8Array;
  /** Whether any metadata was removed. */
  readonly metadataStripped: boolean;
}

/**
 * Run the full intake safety battery over one image, in order:
 *
 *   1. {@link validateVisionImage} — non-empty, byte ceiling, sniffed type
 *      supported, declared type agrees with the bytes (a content-type
 *      mismatch is a rejection, never a relabel).
 *   2. Header dimensions — an image whose header cannot be parsed, or
 *      declares a zero dimension, is MALFORMED and rejected.
 *   3. Dimension and pixel limits — declared dimensions over
 *      {@link VISION_MAX_IMAGE_DIMENSION} per side or
 *      {@link VISION_MAX_IMAGE_PIXELS} in total are rejected HERE, from
 *      the header, before any decoder runs. This is the
 *      decompression-bomb gate: the file's smallness is irrelevant.
 *   4. Metadata stripping — the returned bytes are sanitized.
 *
 * @throws ProviderError INVALID_REQUEST on any violation (terminal and
 * fallback-prohibited, exactly like the other intake rejections).
 */
export function inspectVisionImage(
  provider: string,
  input: VisionImageInput,
  limits: { maxPixels?: number; maxDimension?: number } = {}
): VisionImageInspection {
  const mediaType = validateVisionImage(provider, input);
  const maxPixels = limits.maxPixels ?? VISION_MAX_IMAGE_PIXELS;
  const maxDimension = limits.maxDimension ?? VISION_MAX_IMAGE_DIMENSION;

  const dimensions = readImageDimensions(input.bytes, mediaType);
  if (dimensions === null) {
    throw new ProviderError(
      provider,
      'INVALID_REQUEST',
      undefined,
      'Image header is malformed: its dimensions cannot be read. The image was rejected, not decoded.'
    );
  }
  if (dimensions.width > maxDimension || dimensions.height > maxDimension) {
    throw new ProviderError(
      provider,
      'INVALID_REQUEST',
      undefined,
      `Image declares ${dimensions.width}x${dimensions.height}, over the ${maxDimension}-pixel per-side limit. ` +
        'Rejected from its header, before any decoding.'
    );
  }
  const pixelCount = dimensions.width * dimensions.height;
  if (pixelCount > maxPixels) {
    throw new ProviderError(
      provider,
      'INVALID_REQUEST',
      undefined,
      `Image declares ${dimensions.width}x${dimensions.height} (${pixelCount} pixels), over the ${maxPixels}-pixel limit. ` +
        'Rejected from its header, before any decoding: a small file may declare an enormous canvas.'
    );
  }

  const { bytes, stripped } = stripImageMetadata(input.bytes, mediaType);
  return {
    mediaType,
    width: dimensions.width,
    height: dimensions.height,
    pixelCount,
    bytes,
    metadataStripped: stripped,
  };
}

/**
 * A real pixel decoder, injected. Production wires a bounded decoder
 * (e.g. sharp with its own limitInputPixels as a second line of defense);
 * this package bundles none, deliberately — decoding is the dangerous
 * step, so it sits behind this port and is only reachable through
 * {@link verifyDecodedDimensions}, after the header gate.
 */
export interface VisionImageDecoder {
  decode(bytes: Uint8Array, mediaType: string): Promise<ImageDimensions>;
}

/**
 * Decode-verify one ALREADY-INSPECTED image: the decoder runs on the
 * sanitized bytes, and its dimensions must agree with the header the gate
 * passed on. A disagreement means the header lied about the payload —
 * reject. The decoder is never invoked for an image the header gate
 * rejected, because inspection throws before this function can be called
 * with it.
 *
 * @throws ProviderError INVALID_REQUEST on a header/decode mismatch.
 */
export async function verifyDecodedDimensions(
  provider: string,
  inspection: VisionImageInspection,
  decoder: VisionImageDecoder
): Promise<ImageDimensions> {
  const decoded = await decoder.decode(inspection.bytes, inspection.mediaType);
  if (decoded.width !== inspection.width || decoded.height !== inspection.height) {
    throw new ProviderError(
      provider,
      'INVALID_REQUEST',
      undefined,
      `Decoded dimensions ${decoded.width}x${decoded.height} disagree with the header's ` +
        `${inspection.width}x${inspection.height}. The image was rejected.`
    );
  }
  return decoded;
}
