/**
 * TuGPT Desktop — app-load recovery policy (pure logic, unit-tested).
 *
 * When the window cannot load the TuGPT web app (server still starting,
 * machine offline, DNS or TLS failure), the main process shows the
 * local fallback page and retries. This module is the single source of
 * truth for that behaviour, shared by the main process (which schedules
 * the retries and passes the state to the page as query parameters) and
 * the fallback page itself (which renders the state and offers a manual
 * retry). It decides three things:
 *
 *   1. How long to wait before the next automatic retry — exponential
 *      backoff from RETRY_BASE_DELAY_MS, capped at RETRY_MAX_DELAY_MS,
 *      for at most MAX_AUTO_RETRY_ATTEMPTS consecutive failures. After
 *      that the shell stops retrying on its own and the fallback page
 *      switches to its manual state, so a permanently unreachable
 *      server does not produce an invisible infinite reload loop.
 *   2. What kind of failure occurred, from the Chromium network error
 *      code reported by `did-fail-load`, so the page can give the user
 *      guidance that matches the actual problem instead of one generic
 *      "something went wrong".
 *   3. The exact user-facing copy for each state.
 *
 * Security boundaries kept by this design:
 *   - A TLS failure is explained, never bypassed: there is no code
 *     path here (or anywhere in the shell) that retries with
 *     certificate checks weakened.
 *   - The manual-retry target is re-validated before use: only an
 *     absolute http(s) URL is ever navigated to, so a malformed or
 *     hostile `target` parameter can never steer the window.
 *   - Nothing here touches the sign-in flow; load recovery runs before
 *     and independently of authentication.
 */

/** Delay before the first automatic retry after a failed load. */
export const RETRY_BASE_DELAY_MS = 5_000;
/** Longest delay between automatic retries. */
export const RETRY_MAX_DELAY_MS = 60_000;
/**
 * Automatic retries stop after this many consecutive failures. The
 * fallback page then offers manual retry only, until a load succeeds
 * (which resets the count in the main process).
 */
export const MAX_AUTO_RETRY_ATTEMPTS = 6;

/**
 * Milliseconds to wait before the automatic retry that follows the
 * `attempt`-th consecutive failure (1-based), or null when automatic
 * retry is exhausted and recovery is manual from here on.
 */
export function retryDelayMs(attempt: number): number | null {
  if (!Number.isFinite(attempt) || attempt < 1) {
    return RETRY_BASE_DELAY_MS;
  }
  if (attempt > MAX_AUTO_RETRY_ATTEMPTS) return null;
  const exponential = RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
  return Math.min(exponential, RETRY_MAX_DELAY_MS);
}

export type LoadFailureCategory =
  | "offline"
  | "dns"
  | "unreachable"
  | "tls"
  | "server"
  | "unknown";

/**
 * Classify a Chromium `did-fail-load` error code (net error codes from
 * Chromium's net_error_list.h). Only the codes the shell can act on are
 * named; everything else is honestly "unknown".
 */
export function classifyLoadFailure(errorCode: number): LoadFailureCategory {
  // Certificate errors occupy a contiguous range (ERR_CERT_BEGIN -200
  // through ERR_CERT_END -218); ERR_SSL_PROTOCOL_ERROR (-107) is
  // grouped with them because the user-facing guidance is the same:
  // explain, never bypass.
  if ((errorCode <= -200 && errorCode >= -218) || errorCode === -107) {
    return "tls";
  }
  switch (errorCode) {
    case -21: // ERR_NETWORK_CHANGED
    case -106: // ERR_INTERNET_DISCONNECTED
      return "offline";
    case -105: // ERR_NAME_NOT_RESOLVED
    case -137: // ERR_NAME_RESOLUTION_FAILED
      return "dns";
    case -100: // ERR_CONNECTION_CLOSED
    case -101: // ERR_CONNECTION_RESET
    case -102: // ERR_CONNECTION_REFUSED
    case -103: // ERR_CONNECTION_ABORTED
    case -104: // ERR_CONNECTION_FAILED
    case -109: // ERR_ADDRESS_UNREACHABLE
    case -111: // ERR_TUNNEL_CONNECTION_FAILED
    case -118: // ERR_CONNECTION_TIMED_OUT
      return "unreachable";
    case -324: // ERR_EMPTY_RESPONSE
      return "server";
    default:
      return "unknown";
  }
}

export interface FallbackViewState {
  category: LoadFailureCategory;
  /** Raw Chromium error code, for the support line on the page. */
  errorCode: number | null;
  /** 1-based count of consecutive failures this page view represents. */
  attempt: number;
  /** Delay before the shell's next automatic retry, or null when automatic retry has stopped. */
  autoRetryDelayMs: number | null;
  heading: string;
  /** What happened, in plain language. Contains no URL; the page renders the target itself. */
  explanation: string;
  /** What the user can do about it. */
  guidance: string;
  /** A manual "Retry now" action is always offered. */
  showManualRetry: true;
}

const COPY: Record<LoadFailureCategory, { heading: string; explanation: string; guidance: string }> = {
  offline: {
    heading: "You appear to be offline",
    explanation: "TuGPT Desktop could not reach the network at all.",
    guidance:
      "Check this computer's internet connection (Wi-Fi, cable or VPN). " +
      "Nothing is lost: your work is stored by TuGPT, not on this computer.",
  },
  dns: {
    heading: "TuGPT could not be found",
    explanation: "The TuGPT address could not be resolved (a DNS problem).",
    guidance:
      "This usually clears on its own, or when your network or VPN reconnects. " +
      "If it persists, your network administrator can check the DNS settings.",
  },
  unreachable: {
    heading: "Can't reach TuGPT",
    explanation: "The TuGPT server did not respond.",
    guidance:
      "The server may still be starting or temporarily unavailable. " +
      "If this persists, check that the TuGPT web app is running and reachable, then restart TuGPT Desktop.",
  },
  tls: {
    heading: "Secure connection problem",
    explanation:
      "The connection was refused because the server's security certificate could not be verified.",
    guidance:
      "Check that this computer's date and time are set correctly. TuGPT Desktop never " +
      "bypasses this check; if it persists, contact your administrator.",
  },
  server: {
    heading: "The server sent no usable response",
    explanation: "TuGPT answered, but the response could not be used.",
    guidance:
      "This points to a problem on the server side and usually clears shortly. " +
      "If it persists, contact your administrator.",
  },
  unknown: {
    heading: "Can't reach TuGPT",
    explanation: "The connection to TuGPT failed.",
    guidance:
      "If this persists, check that the TuGPT web app is running and reachable, then restart TuGPT Desktop.",
  },
};

/** Build the fallback page's view state from a failure and its attempt count. */
export function fallbackViewState(errorCode: number | null, attempt: number): FallbackViewState {
  const safeAttempt = Number.isFinite(attempt) && attempt >= 1 ? Math.floor(attempt) : 1;
  const category = errorCode === null ? "unknown" : classifyLoadFailure(errorCode);
  const copy = COPY[category];
  return {
    category,
    errorCode,
    attempt: safeAttempt,
    autoRetryDelayMs: retryDelayMs(safeAttempt),
    heading: copy.heading,
    explanation: copy.explanation,
    guidance: copy.guidance,
    showManualRetry: true,
  };
}

/**
 * Build the view state from the query parameters the main process
 * passes to the fallback page (`error`, `attempt`). Missing or
 * malformed parameters degrade to a first-attempt unknown failure —
 * the page always renders a complete, actionable state.
 */
export function fallbackViewStateFromParams(params: {
  error?: string | null;
  attempt?: string | null;
}): FallbackViewState {
  const parsedError = params.error == null ? Number.NaN : Number.parseInt(params.error, 10);
  const parsedAttempt = params.attempt == null ? Number.NaN : Number.parseInt(params.attempt, 10);
  return fallbackViewState(
    Number.isFinite(parsedError) ? parsedError : null,
    Number.isFinite(parsedAttempt) ? parsedAttempt : 1,
  );
}

/**
 * Validate the manual-retry target. Returns the URL to navigate to, or
 * null when the value is not an absolute http(s) URL — in which case
 * the page disables its retry action rather than navigating somewhere
 * unexpected. The value normally comes from the shell's own
 * configuration via the main process; this is defense in depth.
 */
export function resolveRetryTarget(rawTarget: string | null | undefined): string | null {
  if (!rawTarget) return null;
  let url: URL;
  try {
    url = new URL(rawTarget);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url.toString();
}
