/**
 * @file errors.ts
 * @description Structured provider error types for TuGPT.
 *
 * These errors carry a normalized category, HTTP status (when applicable),
 * and provider name. They never carry credentials, prompts, or customer
 * content.
 *
 * As of 2026-08-19 they may additionally carry `providerDetail`: a short,
 * sanitized description of *the provider's own* complaint. This was added
 * after a Langdock 400 ("Invalid model, available models are: ...") was
 * diagnosable only by curling the API by hand from the server, because
 * nothing in the dead-letter record said what the provider had actually
 * objected to.
 *
 * `providerDetail` is deliberately narrow. It is NOT the response body. It
 * is extracted from the provider's structured error envelope (`error.message`
 * / `error.type`) and then sanitized and truncated, so it cannot become a
 * channel for echoing our own prompt or the customer's message back into the
 * database. See `sanitizeProviderDetail` and `extractProviderDetail`.
 *
 * The orchestration package may import these types to classify errors and
 * decide fallback, but ai-providers must NOT depend on ai-orchestration
 * (no circular dependency).
 */

/**
 * G1 dispatch phase: where a failure occurred relative to the provider
 * dispatch. Classification is by ORIGIN, not category alone (see
 * AGENT4-G1-REMEDIATION.md §5.2):
 *
 *   - `not_dispatched` — local validation / request construction failed
 *     before any HTTP dispatch. Nothing was sent; nothing could be billed.
 *   - `rejected_before_execution` — the provider returned a definitive
 *     rejection proving this dispatch did not execute (HTTP 400/401/403/
 *     404/422). The Langdock model-specific 400 and the model-quota 429
 *     used by model rotation are also proven non-executions, but ONLY in
 *     the rotation context that identifies them as model-specific — the
 *     rotating adapter reclassifies those explicitly (see
 *     langdock-rotation.ts). A bare 429 is NOT in this phase.
 *   - `ambiguous_after_dispatch` — the dispatch may have been accepted
 *     and billed: fetch throw, abort/timeout, network failure, HTTP 408,
 *     non-model 429, 5xx, malformed successful response, unknown failure.
 *     Automation must stop; the outcome is submission_uncertain.
 */
export type ProviderDispatchPhase =
  | 'not_dispatched'
  | 'rejected_before_execution'
  | 'ambiguous_after_dispatch';

/** HTTP statuses whose response proves the dispatch did not execute. */
export const DEFINITIVE_REJECTION_HTTP_STATUSES: readonly number[] = [400, 401, 403, 404, 422];

const DEFINITIVE_REJECTION_CATEGORIES: ReadonlySet<ProviderErrorCategory> = new Set([
  'HTTP_400',
  'HTTP_401',
  'HTTP_403',
  'HTTP_404',
  'HTTP_422',
]);

const NOT_DISPATCHED_CATEGORIES: ReadonlySet<ProviderErrorCategory> = new Set([
  'INVALID_CONFIGURATION',
  'INVALID_REQUEST',
]);

/**
 * Derive the dispatch phase for an error that was not explicitly
 * classified at its origin. Explicit classification (the ProviderError
 * constructor's fifth argument, or `withDispatchPhase`) always wins —
 * this derivation is the default for errors constructed without one.
 */
export function classifyDispatchPhase(
  category: ProviderErrorCategory,
  httpStatus?: number
): ProviderDispatchPhase {
  if (NOT_DISPATCHED_CATEGORIES.has(category)) return 'not_dispatched';
  if (
    (httpStatus !== undefined && DEFINITIVE_REJECTION_HTTP_STATUSES.includes(httpStatus)) ||
    DEFINITIVE_REJECTION_CATEGORIES.has(category)
  ) {
    return 'rejected_before_execution';
  }
  return 'ambiguous_after_dispatch';
}

/**
 * Identity and usage of a provider dispatch that COMPLETED at the
 * provider — a response was returned, with a provider reference and
 * token usage — but whose output was then rejected by local output
 * validation (EMPTY_OUTPUT / OUTPUT_TOO_LONG).
 *
 * Such a dispatch may have been billed by the provider even though no
 * usable output exists. An error that discards this payload makes the
 * dispatch invisible to accounting: no usage event can be recorded and
 * no execution attempt can be linked or closed accurately (G1 finding
 * A3). Carriers of a ProviderError with `completedDispatch` set must
 * settle the accounting for that dispatch — record the usage event
 * under the attempt's durable key and close the attempt — before any
 * terminal handling that would release the quota hold.
 *
 * Deliberately carries no response text: accounting needs the identity
 * and the quantities, never the content.
 */
export interface CompletedDispatch {
  /** The provider's own call/completion identifier (the response id). */
  readonly providerReference: string;
  /** The model that produced the response. */
  readonly model: string;
  /** Provider-reported token usage for the completed dispatch. */
  readonly usage: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
  };
  readonly latencyMs: number;
}

/** Normalized error categories for provider failures. */
export type ProviderErrorCategory =
  | 'NETWORK_FAILURE'
  | 'TIMEOUT'
  | 'HTTP_408'
  | 'HTTP_429'
  | 'HTTP_5XX'
  | 'HTTP_400'
  | 'HTTP_401'
  | 'HTTP_403'
  | 'HTTP_404'
  | 'HTTP_422'
  | 'INVALID_CONFIGURATION'
  | 'INVALID_REQUEST'
  | 'MALFORMED_PROVIDER_RESPONSE'
  | 'EMPTY_OUTPUT'
  | 'OUTPUT_TOO_LONG'
  | 'UNKNOWN_FAILURE';

/** Hard ceiling on a stored provider detail, in characters. */
export const PROVIDER_DETAIL_MAX_LENGTH = 300;

/**
 * Patterns that must never survive into a stored detail string, even though
 * the extraction path already limits us to the provider's own error text.
 * Defense in depth: a provider could echo an Authorization header back.
 */
const REDACTION_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]'],
  [/\b(sk|pk|ld|api)[-_][A-Za-z0-9._-]{8,}/gi, '[REDACTED_KEY]'],
  [/\beyJ[A-Za-z0-9._-]{16,}/g, '[REDACTED_JWT]'],
];

/**
 * Make a provider-supplied string safe to persist: redact anything
 * credential-shaped, collapse whitespace, and truncate.
 *
 * @returns the sanitized string, or undefined when nothing usable remains.
 */
export function sanitizeProviderDetail(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;

  let out = String(raw);
  for (const [pattern, replacement] of REDACTION_PATTERNS) {
    out = out.replace(pattern, replacement);
  }

  // Collapse all whitespace (including newlines) into single spaces so the
  // value stays a single readable line in logs and in the database.
  out = out.replace(/\s+/g, ' ').trim();

  if (out.length === 0) return undefined;
  if (out.length > PROVIDER_DETAIL_MAX_LENGTH) {
    return `${out.slice(0, PROVIDER_DETAIL_MAX_LENGTH - 3)}...`;
  }
  return out;
}

/**
 * Pull a short description out of a provider's error response.
 *
 * Only the provider's own structured error fields are read — never the whole
 * body — so our prompt or the customer's message can never be echoed into
 * storage even if the provider includes them in its response.
 *
 * Handles the OpenAI-compatible envelope used by Langdock:
 *   { "error": { "message": "...", "type": "..." } }
 * and the flatter `{ "message": "..." }` some gateways return.
 *
 * @param body Raw response text. Parsed defensively; unparseable input yields undefined.
 */
export function extractProviderDetail(body: string | undefined | null): string | undefined {
  if (!body) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Not JSON. Do not store an arbitrary body — it could be an HTML error
    // page or, worse, an echo of the request.
    return undefined;
  }

  if (typeof parsed !== 'object' || parsed === null) return undefined;

  const root = parsed as Record<string, unknown>;
  const errorNode =
    typeof root.error === 'object' && root.error !== null
      ? (root.error as Record<string, unknown>)
      : root;

  const message = typeof errorNode.message === 'string' ? errorNode.message : undefined;
  const type = typeof errorNode.type === 'string' ? errorNode.type : undefined;
  const code = typeof errorNode.code === 'string' ? errorNode.code : undefined;

  if (!message && !type && !code) return undefined;

  const qualifier = type ?? code;
  const combined = message
    ? qualifier
      ? `${qualifier}: ${message}`
      : message
    : (qualifier as string);

  return sanitizeProviderDetail(combined);
}

/**
 * Structured provider error.
 *
 * Carries the normalized category, HTTP status (when applicable), the
 * provider name, and optionally a sanitized `providerDetail`. The `message`
 * field is the category string only.
 */
export class ProviderError extends Error {
  readonly provider: string;
  readonly category: ProviderErrorCategory;
  readonly httpStatus?: number;
  /**
   * Short, sanitized description of the provider's own complaint. Safe to
   * persist and log. Undefined when the provider gave nothing usable.
   */
  readonly providerDetail?: string;
  /**
   * G1 dispatch phase (see the type above). Derived from category/status
   * when not supplied explicitly; adapters and the rotating adapter pass
   * it explicitly where the origin proves a phase the derivation cannot
   * know (notably the model-specific rejections used by rotation).
   */
  readonly dispatchPhase: ProviderDispatchPhase;
  /**
   * Set only when the provider dispatch completed (a response with a
   * provider reference and usage was returned) and the failure is a
   * local rejection of that response's output. See CompletedDispatch.
   */
  readonly completedDispatch?: CompletedDispatch;

  constructor(
    provider: string,
    category: ProviderErrorCategory,
    httpStatus?: number,
    providerDetail?: string,
    dispatchPhase?: ProviderDispatchPhase,
    completedDispatch?: CompletedDispatch
  ) {
    super(category);
    this.name = 'ProviderError';
    this.provider = provider;
    this.category = category;
    this.httpStatus = httpStatus;
    this.providerDetail = sanitizeProviderDetail(providerDetail);
    this.dispatchPhase = dispatchPhase ?? classifyDispatchPhase(category, httpStatus);
    this.completedDispatch = completedDispatch;
  }

  /**
   * A copy of this error with an explicitly classified dispatch phase,
   * preserving provider, category, HTTP status and sanitized detail.
   * Used where the calling context proves the phase (e.g. rotation has
   * identified a 429 as the per-model quota rejection for one dispatch).
   */
  withDispatchPhase(dispatchPhase: ProviderDispatchPhase): ProviderError {
    return new ProviderError(
      this.provider,
      this.category,
      this.httpStatus,
      this.providerDetail,
      dispatchPhase,
      this.completedDispatch
    );
  }

  /**
   * A copy of this error carrying the completed dispatch it rejected.
   * Used by output validation, which holds the provider's response —
   * reference, model, usage — at the moment it decides the output is
   * unusable (G1 finding A3).
   */
  withCompletedDispatch(completedDispatch: CompletedDispatch): ProviderError {
    return new ProviderError(
      this.provider,
      this.category,
      this.httpStatus,
      this.providerDetail,
      this.dispatchPhase,
      completedDispatch
    );
  }

  /**
   * Create a ProviderError from an HTTP status code.
   * Maps known status codes to their normalized category.
   * Unknown status codes map to UNKNOWN_FAILURE.
   *
   * @param providerDetail Optional sanitized detail, typically from
   * `extractProviderDetail(await response.text())`.
   */
  static fromHttpStatus(
    provider: string,
    status: number,
    providerDetail?: string
  ): ProviderError {
    switch (status) {
      case 400: return new ProviderError(provider, 'HTTP_400', status, providerDetail);
      case 401: return new ProviderError(provider, 'HTTP_401', status, providerDetail);
      case 403: return new ProviderError(provider, 'HTTP_403', status, providerDetail);
      case 404: return new ProviderError(provider, 'HTTP_404', status, providerDetail);
      case 408: return new ProviderError(provider, 'HTTP_408', status, providerDetail);
      case 422: return new ProviderError(provider, 'HTTP_422', status, providerDetail);
      case 429: return new ProviderError(provider, 'HTTP_429', status, providerDetail);
      default:
        if (status >= 500 && status <= 599) {
          return new ProviderError(provider, 'HTTP_5XX', status, providerDetail);
        }
        return new ProviderError(provider, 'UNKNOWN_FAILURE', status, providerDetail);
    }
  }
}
