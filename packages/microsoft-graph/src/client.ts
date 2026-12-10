/**
 * Minimal Microsoft Graph client (M365 milestone, M365-MILESTONE-PREP §5).
 *
 * One responsibility: turn a broker-issued access token + a relative Graph
 * path into parsed JSON or text, with every failure classified into a small
 * stable vocabulary the Connect runtime maps onto its tool error codes:
 *
 *   401                     -> REAUTHORIZATION_REQUIRED (token dead; reconnect)
 *   403                     -> PROVIDER_UNAVAILABLE (consent/licence class —
 *                              human-safe; never leaks Graph's error body)
 *   404                     -> NOT_FOUND (id unknown to this connection, or
 *                              not shared with it — indistinguishable by design)
 *   429                     -> PROVIDER_UNAVAILABLE, honouring Retry-After by
 *                              surfacing it; NO in-call retry loop (the
 *                              runtime's call budget governs retries)
 *   other non-2xx / network -> PROVIDER_UNAVAILABLE
 *   2xx with unparseable    -> MALFORMED_RESPONSE
 *   body
 *
 * The base URL is pinned to graph.microsoft.com/v1.0 and paths must be
 * relative — a caller can never redirect the token to another host. The
 * client holds no refresh token and no state; tokens arrive per call from
 * the credential broker via the Connect runtime.
 */

export interface GraphFetchInit {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface GraphFetchResponse {
  readonly status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
  readonly headers?: { get(name: string): string | null };
}

/** Injectable fetch seam (tests stub Graph here; no network in unit tests). */
export type GraphFetch = (url: string, init: GraphFetchInit) => Promise<GraphFetchResponse>;

export type GraphErrorCode =
  | 'REAUTHORIZATION_REQUIRED'
  | 'PROVIDER_UNAVAILABLE'
  | 'NOT_FOUND'
  | 'MALFORMED_RESPONSE';

export class GraphError extends Error {
  readonly code: GraphErrorCode;
  /** Seconds from a 429's Retry-After header, when Graph sent one. */
  readonly retryAfterSeconds: number | null;

  constructor(code: GraphErrorCode, message: string, retryAfterSeconds: number | null = null) {
    super(message);
    this.name = 'GraphError';
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export const GRAPH_BASE_URL = 'https://graph.microsoft.com/v1.0';
const DEFAULT_TIMEOUT_MS = 10_000;

export interface MicrosoftGraphClientOptions {
  readonly accessToken: string;
  readonly fetchFn?: GraphFetch;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
}

function parseRetryAfter(res: GraphFetchResponse): number | null {
  const raw = res.headers?.get('retry-after');
  if (!raw) return null;
  const seconds = Number.parseInt(raw, 10);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

export class MicrosoftGraphClient {
  private readonly accessToken: string;
  private readonly fetchFn: GraphFetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(opts: MicrosoftGraphClientOptions) {
    this.accessToken = opts.accessToken;
    this.fetchFn =
      opts.fetchFn ?? ((url, init) => globalThis.fetch(url, init) as Promise<GraphFetchResponse>);
    this.baseUrl = (opts.baseUrl ?? GRAPH_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** GET a relative Graph path (must start with '/') and parse the JSON body. */
  async getJson(path: string): Promise<unknown> {
    const res = await this.request(path, 'application/json');
    try {
      return await res.json();
    } catch {
      throw new GraphError('MALFORMED_RESPONSE', 'Microsoft Graph returned an unparseable body');
    }
  }

  /** GET a relative Graph path and return the raw body text (file content). */
  async getText(path: string): Promise<string> {
    const res = await this.request(path, '*/*');
    return res.text();
  }

  private async request(path: string, accept: string): Promise<GraphFetchResponse> {
    if (!path.startsWith('/') || path.startsWith('//')) {
      throw new GraphError('MALFORMED_RESPONSE', 'Graph path must be relative to the pinned base URL');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: GraphFetchResponse;
    try {
      res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${this.accessToken}`,
          accept,
        },
        signal: controller.signal,
      });
    } catch {
      // Network failure or our own timeout abort — indistinguishable to the
      // caller and equally transient; never surface the raw error (it can
      // embed the URL, never the token, but we keep the surface minimal).
      throw new GraphError('PROVIDER_UNAVAILABLE', 'Microsoft Graph could not be reached');
    } finally {
      clearTimeout(timer);
    }
    if (res.status >= 200 && res.status < 300) return res;
    if (res.status === 401) {
      throw new GraphError('REAUTHORIZATION_REQUIRED', 'Microsoft Graph rejected the access token');
    }
    if (res.status === 404) {
      throw new GraphError('NOT_FOUND', 'Microsoft Graph could not find the requested item');
    }
    if (res.status === 429) {
      throw new GraphError(
        'PROVIDER_UNAVAILABLE',
        'Microsoft Graph throttled the request',
        parseRetryAfter(res),
      );
    }
    // 403 (consent/licence) and everything else share the transient surface.
    throw new GraphError('PROVIDER_UNAVAILABLE', `Microsoft Graph request failed (${res.status})`);
  }
}
