/**
 * TuGPT Desktop — system-browser sign-in flow (pure logic, unit-tested).
 *
 * D2 design (paul's specification: system-browser OAuth, secure callback
 * handling, no plaintext credential storage, no token handling in the
 * desktop layer):
 *
 *   1. The shell generates a random `state` nonce and a PKCE (RFC 7636,
 *      S256) verifier/challenge pair, and asks the OS to open
 *      `<appOrigin>/auth/desktop?state=<state>&code_challenge=<challenge>
 *      &code_challenge_method=S256` in the SYSTEM browser. Only the
 *      challenge crosses at this point; the verifier never leaves the
 *      desktop instance until the exchange in step 4.
 *   2. The web app runs its normal sign-in there (Google / GitHub through
 *      the existing TuGPT authentication system — the desktop shell is
 *      not involved and never sees a provider page or credential).
 *   3. The web app binds the state to the resulting session server-side
 *      and redirects the browser to
 *      `tugpt://auth/callback?state=<state>&code=<one-time code>`.
 *   4. The shell validates the callback (scheme, host, path, state,
 *      single use — deliberately NOT age: the code's 5-minute TTL runs
 *      from server-side issuance, after browser sign-in completes, so
 *      a shell clock started at begin cannot measure it; expiry is
 *      enforced by the server handler, whose take burns the code
 *      either way). The callback carries ONLY the code and the state.
 *   5. The main process then redeems the code through a protected
 *      HTTPS POST to the redemption endpoint, with the code, the
 *      state and the PKCE verifier in the request BODY — never in
 *      any URL, navigation, browser history, referrer header or log
 *      (security correction, 2026-12-15: a verifier in a navigation
 *      URL would leak into exactly those places). The web app
 *      verifies the proof of possession, burns the code, and returns
 *      its session cookie(s) on that response; the shell transfers
 *      them into its own session and only then navigates the window
 *      to the Workspace, with no values in the URL. An intercepted
 *      code is worthless without the verifier, which appears in no
 *      redirect and no server-side record (the store holds only the
 *      challenge and the code's SHA-256 digest).
 *
 * The desktop layer therefore never receives, stores or transmits an
 * access token, refresh token or password. The one-time code is
 * redeemed exactly once, by the main process's own HTTPS POST to the
 * app origin it was issued for, and it is never logged or persisted.
 *
 * Server-side contract the shell depends on (web app, Agent 4 scope;
 * DESKTOP-AUTH-SHELL-ADDENDUM-V2.md):
 *   - GET /auth/desktop?state=…&code_challenge=…&code_challenge_method=S256
 *     — starts the normal web sign-in and records the pending desktop
 *     state + challenge against the eventual session.
 *   - The tugpt:// redirect is issued only after a completed sign-in;
 *     `code` is single-use, short-lived (≤ 5 minutes from issuance,
 *     enforced server-side) and bound to the state; an abandoned or
 *     failed sign-in may redirect with `error=…` instead of `code`.
 *   - POST /auth/desktop-callback — the redemption endpoint (POST
 *     only, query parameters ignored). JSON body {code, state,
 *     code_verifier}; success is 200 {"ok":true,"redirect":…} with
 *     the session cookie on the response and no Location header.
 */

export const DESKTOP_PROTOCOL = "tugpt";
export const AUTH_CALLBACK_HOST = "auth";
export const AUTH_CALLBACK_PATH = "/callback";
/**
 * The server-side authorization-code TTL (5 minutes from issuance),
 * enforced by the web app's exchange handler — NOT a shell check.
 * The shell must not pre-filter callbacks by age (see AuthFlow).
 */
export const AUTH_CODE_TTL_MS = 5 * 60 * 1000;

const CODE_MIN_LENGTH = 16;
const CODE_MAX_LENGTH = 512;
const CODE_PATTERN = /^[A-Za-z0-9\-._~+/=]+$/;

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** URL the system browser is asked to open to begin sign-in. */
export function buildSignInUrl(
  appUrl: string,
  state: string,
  codeChallenge: string,
): string {
  const url = new URL("/auth/desktop", appUrl);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

/** Path of the redemption endpoint on the app origin. */
export const REDEMPTION_PATH = "/auth/desktop-callback";

/**
 * The redemption request body. This is the ONLY place the PKCE
 * verifier is ever transmitted: as JSON in the body of a protected
 * HTTPS POST issued by the main process. It must never be placed in
 * a URL, a navigation, a redirect or a log line.
 */
export interface RedemptionBody {
  code: string;
  state: string;
  code_verifier: string;
}

export function buildRedemptionBody(
  code: string,
  state: string,
  codeVerifier: string,
): RedemptionBody {
  return { code, state, code_verifier: codeVerifier };
}

/** URL the shell's window is navigated to after a successful redemption. Carries no values. */
export function buildWorkspaceUrl(appUrl: string): string {
  return new URL("/workspace", appUrl).toString();
}

/**
 * Resolve a server-provided post-redemption redirect path against
 * the app origin. Only a same-origin absolute path is honored;
 * anything else (protocol-relative, absolute URL, empty) falls back
 * to the Workspace. The path is expected to carry no query values —
 * a query string, if one ever appears, is dropped by construction
 * here because only the pathname is taken.
 */
export function buildAppUrl(appUrl: string, path: string): string {
  if (!/^\/(?!\/)/.test(path)) return buildWorkspaceUrl(appUrl);
  let pathname: string;
  try {
    pathname = new URL(path, "https://placeholder.invalid").pathname;
  } catch {
    return buildWorkspaceUrl(appUrl);
  }
  return new URL(pathname, appUrl).toString();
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
  | { ok: true; code: string; state: string; codeVerifier: string }
  | { ok: false; reason: string };

export interface AuthBeginResult {
  state: string;
  /** base64url(SHA-256(verifier)) — the only PKCE value sent at begin. */
  codeChallenge: string;
  /** The PKCE verifier itself; main-process memory only, never logged. */
  codeVerifier: string;
}

/** SHA-256 of a string, returned base64url-encoded (injected: node:crypto in main, a fake in tests). */
export type Sha256Base64Url = (input: string) => string;

/**
 * The pending-sign-in state machine. At most one sign-in may be pending;
 * beginning a new one invalidates the old. A callback consumes the
 * pending state whether it succeeds or fails, so a captured callback can
 * never be replayed and a rejected state cannot be probed twice.
 */
export class AuthFlow {
  private pending: { state: string; codeVerifier: string } | null = null;

  constructor(
    private readonly randomBytes: (n: number) => Uint8Array,
    private readonly sha256Base64Url: Sha256Base64Url,
  ) {}

  begin(): AuthBeginResult {
    const state = toBase64Url(this.randomBytes(32));
    // RFC 7636: 32 random bytes -> a 43-char base64url verifier.
    const codeVerifier = toBase64Url(this.randomBytes(32));
    const codeChallenge = this.sha256Base64Url(codeVerifier);
    this.pending = { state, codeVerifier };
    return { state, codeChallenge, codeVerifier };
  }

  hasPending(): boolean {
    return this.pending !== null;
  }

  cancel(): void {
    this.pending = null;
  }

  consume(rawUrl: string): AuthConsumeResult {
    const pending = this.pending;
    this.pending = null; // single-use, whatever happens next
    if (!pending) return { ok: false, reason: "no sign-in in progress" };

    const parsed = parseAuthCallback(rawUrl);
    if (parsed.kind === "invalid") return { ok: false, reason: parsed.reason };
    if (parsed.kind === "error") {
      return { ok: false, reason: `sign-in reported an error: ${parsed.error}` };
    }
    // No age check here, by design (Agent 4 shell addendum): the
    // code's TTL runs from server-side issuance — after the browser
    // sign-in, which may itself take minutes — and the exchange
    // handler enforces it, burning the code on take either way. A
    // shell-side age pre-filter would only produce false rejections
    // of codes the server would have accepted.
    if (!statesEqual(parsed.state, pending.state)) {
      return { ok: false, reason: "state mismatch" };
    }
    return {
      ok: true,
      code: parsed.code,
      state: pending.state,
      codeVerifier: pending.codeVerifier,
    };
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
