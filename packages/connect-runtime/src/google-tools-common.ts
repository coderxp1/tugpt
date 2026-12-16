/**
 * Shared helpers for the Google Workspace tools (wave 4).
 *
 * Mirrors the Microsoft tools' discipline: an injectable fetch seam
 * (tests never touch the network), provider failures classified into
 * the runtime's closed error vocabulary, strict argument validation
 * (unknown keys refused), and hard output caps. These tools execute
 * only through the connect runtime with a broker-issued token; the
 * Google data-plane hosts they call are NOT yet on the CP-2 egress
 * allowlist (see EGRESS-EXTENSION-PROPOSAL-GOOGLE.md), so in the
 * deployed topology they fail closed at the proxy until that proposal
 * is approved and the battery re-run — they are scaffolding for the
 * roadmap order (Gmail, Drive, Docs, Sheets), not an availability
 * claim. The provider stays is_available=false.
 */
import type { ToolErrorCode, ToolHandlerDeps, ToolOutput } from './types.js';

export interface GoogleFetchInit {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface GoogleFetchResponse {
  readonly status: number;
  text(): Promise<string>;
}

export type GoogleFetch = (url: string, init: GoogleFetchInit) => Promise<GoogleFetchResponse>;

export interface GoogleToolOptions {
  readonly fetchFn?: GoogleFetch;
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/** Provider error bodies and tokens must never reach the model or logs. */
export function googleFailureCode(status: number): ToolErrorCode {
  if (status === 401 || status === 403) return 'REAUTHORIZATION_REQUIRED';
  if (status === 404) return 'INVALID_ARGUMENTS';
  if (status === 429 || status >= 500) return 'PROVIDER_UNAVAILABLE';
  if (status >= 400) return 'TOOL_ERROR';
  return 'PROVIDER_UNAVAILABLE';
}

export function googleFailure(status: number): ToolOutput {
  return { ok: false, code: googleFailureCode(status) };
}

/**
 * Client result, kept distinct from ToolOutput so narrowing on `ok`
 * never collides with ToolOutput's own ok-variant (`data`).
 */
export type GoogleApiResult =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly code: ToolErrorCode };

export type GoogleTextResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly code: ToolErrorCode };

export class GoogleApiClient {
  private readonly accessToken: string;
  private readonly fetchFn: GoogleFetch;
  private readonly timeoutMs: number;
  private readonly signal?: AbortSignal;

  constructor(deps: ToolHandlerDeps, opts: GoogleToolOptions) {
    this.accessToken = deps.accessToken;
    this.fetchFn =
      opts.fetchFn ?? ((url, init) => globalThis.fetch(url, init) as Promise<GoogleFetchResponse>);
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.signal = deps.signal;
  }

  /** GET a Google API URL; resolves with parsed JSON or a classified failure. */
  async getJson(url: string): Promise<GoogleApiResult> {
    const res = await this.request(url, 'application/json');
    if (!res.ok) return res;
    try {
      return { ok: true, body: JSON.parse(res.text) as unknown };
    } catch {
      return { ok: false, code: 'PROVIDER_UNAVAILABLE' };
    }
  }

  /** GET a Google API URL as text (Drive media download / export). */
  async getText(url: string): Promise<GoogleTextResult> {
    const res = await this.request(url, 'text/plain, application/json');
    if (!res.ok) return res;
    return res;
  }

  private async request(url: string, accept: string): Promise<GoogleTextResult> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
    let res: GoogleFetchResponse;
    try {
      res = await this.fetchFn(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.accessToken}`, accept },
        signal,
      });
    } catch {
      return { ok: false, code: 'PROVIDER_UNAVAILABLE' };
    }
    if (res.status < 200 || res.status >= 300) return { ok: false, code: googleFailureCode(res.status) };
    let text: string;
    try {
      text = await res.text();
    } catch {
      return { ok: false, code: 'PROVIDER_UNAVAILABLE' };
    }
    return { ok: true, text };
  }
}

export function googleClient(deps: ToolHandlerDeps, opts: GoogleToolOptions): GoogleApiClient {
  return new GoogleApiClient(deps, opts);
}

// ---------------------------------------------------------------------------
// Validation helpers (same rules as the Microsoft tools: unknown keys are
// refused, ids are opaque and bounded, limits are clamped by rejection).
// ---------------------------------------------------------------------------

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

export function rejectUnknownKeys(
  raw: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
): string | null {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) return `unknown argument: ${key}`;
  }
  return null;
}

export function validateLimit(
  raw: Readonly<Record<string, unknown>>,
  key: string,
  fallback: number,
  max: number,
): { readonly ok: true; readonly value: number } | { readonly ok: false; readonly detail: string } {
  const v = raw[key];
  if (v === undefined) return { ok: true, value: fallback };
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) {
    return { ok: false, detail: `${key} must be an integer between 1 and ${max}` };
  }
  return { ok: true, value: v };
}

/** Google resource ids (messages, files, documents, spreadsheets). */
export function validateGoogleId(
  raw: Readonly<Record<string, unknown>>,
  key: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly detail: string } {
  const v = raw[key];
  if (typeof v !== 'string' || v.length === 0 || v.length > 256 || !/^[A-Za-z0-9_-]+$/.test(v)) {
    return { ok: false, detail: `${key} must be a Google resource id (1..256 url-safe characters)` };
  }
  return { ok: true, value: v };
}

/** Free-text search: bounded, no quotes or line breaks (query-injection guard). */
export function validateSearch(
  raw: Readonly<Record<string, unknown>>,
  key: string,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false; readonly detail: string } {
  const v = raw[key];
  if (v === undefined) return { ok: true, value: null };
  if (typeof v !== 'string' || v.trim().length === 0 || v.length > 128 || /["\r\n]/.test(v)) {
    return { ok: false, detail: `${key} must be 1..128 characters without quotes or line breaks` };
  }
  return { ok: true, value: v.trim() };
}

export const MAX_BODY_CHARS = 32_768;

export function capText(text: string): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= MAX_BODY_CHARS) return { text, truncated: false };
  return { text: text.slice(0, MAX_BODY_CHARS), truncated: true };
}
