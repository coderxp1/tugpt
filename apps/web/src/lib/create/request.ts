/** Shared helpers for /api/v1/create/images/*. */
import { NextResponse } from 'next/server';
import { ChatStoreError } from '@/lib/chat/store';
import { PRIVATE_HEADERS } from '@/lib/chat/request';
import { StudioError, studioSubmitError } from './media-studio';
import type { ImageGeneration } from './store';

export function createError(status: number, error: string, message: string): NextResponse {
  return NextResponse.json({ error, message }, { status, headers: PRIVATE_HEADERS });
}

/** Map any failure to a safe response. Internal detail (status codes, tokens, URLs) never leaves the server. */
export function failure(e: unknown): NextResponse {
  if (e instanceof StudioError) {
    return createError(e.status, e.code, e.message);
  }
  if (e instanceof ChatStoreError) {
    if (e.code === 'FORBIDDEN') return createError(403, 'FORBIDDEN', 'Access denied.');
    if (e.code === 'NOT_FOUND') return createError(404, 'NOT_FOUND', 'Not found.');
  }
  // Raw media-lane failures (P3Mxx SQLSTATEs, the prompt filter) are
  // mapped onto the studio vocabulary; anything unrecognized collapses
  // to the generic unavailable answer inside studioSubmitError.
  const code = (e as { code?: string } | null | undefined)?.code;
  if (typeof code === 'string' && (code.startsWith('P3M') || code === 'MEDIA_PROMPT_BLOCKED')) {
    const mapped = studioSubmitError(e);
    return createError(mapped.status, mapped.code, mapped.message);
  }
  return createError(503, 'UNAVAILABLE', 'Image history is not available right now.');
}

/**
 * Customer-facing failure codes for an image (IMAGES-NEUTRAL). The media job's own
 * error code stays server-side (for support and ops); customers only ever see one
 * of these neutral codes. The legacy private-service codes remain mapped for
 * history rows written before the consolidation; media-lane codes (MEDIA_*) and
 * anything unknown collapse to GENERATION_FAILED, so no infrastructure wording
 * or raw upstream text can leak.
 */
export const PUBLIC_IMAGE_ERROR_CODES = ['GENERATION_FAILED', 'GENERATION_INTERRUPTED', 'JOB_NOT_FOUND', 'RESULT_EXPIRED'] as const;
export type PublicImageErrorCode = (typeof PUBLIC_IMAGE_ERROR_CODES)[number];

const IMAGE_ERROR_MAP: Readonly<Record<string, PublicImageErrorCode>> = {
  GPU_INFERENCE_FAILED: 'GENERATION_FAILED',
  GPU_SHUTDOWN: 'GENERATION_INTERRUPTED',
  JOB_NOT_FOUND: 'JOB_NOT_FOUND',
  RESULT_EXPIRED: 'RESULT_EXPIRED',
};

export function publicImageErrorCode(raw: string | null | undefined): PublicImageErrorCode | null {
  if (raw === null || raw === undefined || raw === '') return null;
  // Own keys only: '__proto__', 'constructor' etc. must not resolve to Object.prototype members.
  return Object.prototype.hasOwnProperty.call(IMAGE_ERROR_MAP, raw) ? IMAGE_ERROR_MAP[raw] : 'GENERATION_FAILED';
}

/** The browser shape: no organization or owner ids, no raw service error codes. */
export function publicImage(g: ImageGeneration) {
  return {
    // No model name (CONF-1): stored server-side only.
    id: g.id, prompt: g.prompt, width: g.width, height: g.height, seed: g.seed,
    status: g.status, progress: g.progress, errorCode: publicImageErrorCode(g.errorCode), seconds: g.seconds,
    createdAt: g.createdAt, finishedAt: g.finishedAt,
    fileUrl: g.status === 'completed' ? `/api/v1/create/images/${g.id}/file` : null,
  };
}
export type PublicImage = ReturnType<typeof publicImage>;

// Printable text plus newline/tab; no other control characters.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;
export function validPrompt(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const p = v.trim();
  const length = [...p].length;
  return length >= 1 && length <= 1000 && !CONTROL.test(p) ? p : null;
}
