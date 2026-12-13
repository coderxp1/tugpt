/**
 * TuGPT Desktop — system-browser sign-in flow (pure logic, unit-tested).
 *
 * D2 design (paul's specification: system-browser OAuth, secure callback
 * handling, no plaintext credential storage, no token handling in the
 * desktop layer):
 *
 *   1. The shell generates a random `state` nonce and asks the OS to open
 *      `<appOrigin>/auth/desktop?state=<state>` in the SYSTEM browser.
 *   2. The web app runs its normal sign-in there (Google / GitHub through
 *      the existing TuGPT authentication system — the desktop shell is
 *      not involved and never sees a provider page or credential).
 *   3. The web app binds the state to the resulting session server-side
 *      and redirects the browser to
 *      `tugpt://auth/callback?state=<state>&code=<one-time code>`.
 *   4. The shell validates the callback (scheme, host, path, state,
 *      freshness, single use) and navigates its window to
 *      `<appOrigin>/auth/desktop-callback?code=<code>`. The WEB APP
 *      exchanges the one-time code and sets its own session cookies.
 *
 * The desktop layer therefore never receives, stores or transmits an
 * access token, refresh token or password. The one-time code is opaque
 * to the shell: it is forwarded exactly once, by navigation, to the app
 * origin it was issued for, and it is never logged or persisted.
 *
 * Server-side contract the shell depends on (web app, Agent 3/4 scope):
 *   - GET /auth/desktop?state=… — starts the normal web sign-in and
 *     records the pending desktop state against the eventual session.
 *   - The tugpt:// redirect is issued only after a completed sign-in;
 *     `code` is single-use, short-lived (≤ 5 minutes) and bound to the
 *     state; an abandoned/failed sign-in may redirect with `error=…`
 *     instead of `code`.
 *   - GET /auth/desktop-callback?code=… — exchanges the code, sets the
 *     session cookies and redirects into the Workspace.
 */

export const DESKTOP_PROTOCOL = "tugpt";
export const AUTH_CALLBACK_HOST = "auth";
export const AUTH_CALLBACK_PATH = "/callback";
export const AUTH_STATE_TTL_MS = 5 * 60 * 1000;

const CODE_MIN_LENGTH = 16;
const CODE_MAX_LENGTH = 512;
const CODE_PATTERN = /^[A-Za-z0-9\-._~+/=]+$/;

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** URL the system browser is asked to open to begin sign-in. */
export function buildSignInUrl(appUrl: string, state: string): string {
  const url = new URL("/auth/desktop", appUrl);
  url.searchParams.set("state", state);
  return url.toString();
}

/**
 * URL the shell's window is navigated to after a validated callback.
 * The web app exchanges the one-time code here and sets its cookies.
 */
export function buildCallbackCompletionUrl(appUrl: string, code: string): string {
  const url = new URL("/auth/desktop-callback", appUrl);
  url.searchParams.set("code", code);
  return url.toString();
}

export type ParsedAuthCallback =
  | { kind: "code"; code: string; state: string }
  | { kind: "error"; error: string; state: string | null }
  | { kind: "invalid"; reason: string };

/**
 * Parse and structurally validate a `tugpt://auth/callback` deep link.
 * This checks shape only; state matching and freshness live in AuthFlow.
 */
export function parseAuthCallback(rawUrl: string): ParsedAuthCallback {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { kind: "invalid", reason: "unparseable URL" };
  }
  if (url.protocol !== `${DESKTOP_PROTOCOL}:`) {
    return { kind: "invalid", reason: "unexpected scheme" };
  }
  if (url.username || url.password) {
    return { kind: "invalid", reason: "authority credentials present" };
  }
  if (url.hostname !== AUTH_CALLBACK_HOST || url.pathname !== AUTH_CALLBACK_PATH) {
    return { kind: "invalid", reason: "not the auth callback address" };
  }
  const state = url.searchParams.get("state");
  const error = url.searchParams.get("error");
  if (error) {
    return { kind: "error", error: error.slice(0, 120), state };
  }
  const code = url.searchParams.get("code");
  if (!state) return { kind: "invalid", reason: "missing state" };
  if (!code) return { kind: "invalid", reason: "missing code" };
  if (code.length < CODE_MIN_LENGTH || code.length > CODE_MAX_LENGTH) {
    return { kind: "invalid", reason: "code length out of bounds" };
  }
  if (!CODE_PATTERN.test(code)) {
    return { kind: "invalid", reason: "code has unexpected characters" };
  }
  return { kind: "code", code, state };
}

/** Constant-time string comparison (lengths are not secret here). */
export function statesEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type AuthConsumeResult =
  | { ok: true; code: string }
  | { ok: false; reason: string };

/**
 * The pending-sign-in state machine. At most one sign-in may be pending;
 * beginning a new one invalidates the old. A callback consumes the
 * pending state whether it succeeds or fails, so a captured callback can
 * never be replayed and a rejected state cannot be probed twice.
 */
export class AuthFlow {
  private pending: { state: string; issuedAt: number } | null = null;

  constructor(
    private readonly randomBytes: (n: number) => Uint8Array,
    private readonly ttlMs: number = AUTH_STATE_TTL_MS,
  ) {}

  begin(now: number): string {
    const state = toBase64Url(this.randomBytes(32));
    this.pending = { state, issuedAt: now };
    return state;
  }

  hasPending(): boolean {
    return this.pending !== null;
  }

  cancel(): void {
    this.pending = null;
  }

  consume(rawUrl: string, now: number): AuthConsumeResult {
    const pending = this.pending;
    this.pending = null; // single-use, whatever happens next
    if (!pending) return { ok: false, reason: "no sign-in in progress" };

    const parsed = parseAuthCallback(rawUrl);
    if (parsed.kind === "invalid") return { ok: false, reason: parsed.reason };
    if (parsed.kind === "error") {
      return { ok: false, reason: `sign-in reported an error: ${parsed.error}` };
    }
    if (now - pending.issuedAt > this.ttlMs) {
      return { ok: false, reason: "sign-in state expired" };
    }
    if (!statesEqual(parsed.state, pending.state)) {
      return { ok: false, reason: "state mismatch" };
    }
    return { ok: true, code: parsed.code };
  }
}

/** Find a `tugpt://` deep link among process arguments (Windows/Linux). */
export function findDeepLink(argv: readonly string[]): string | null {
  for (const arg of argv) {
    if (typeof arg === "string" && arg.startsWith(`${DESKTOP_PROTOCOL}://`)) {
      return arg;
    }
  }
  return null;
}
