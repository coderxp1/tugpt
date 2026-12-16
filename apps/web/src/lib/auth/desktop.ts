/**
 * Desktop sign-in, server side (Wave 3, Part B2) — the endpoints Agent 7's
 * Electron shell was built against (AGENT7-WAVE2-REPORT, D2):
 *
 *   1. The shell generates a 32-byte `state` nonce plus a PKCE verifier, and
 *      opens GET /auth/desktop?state=…&code_challenge=…&code_challenge_method=S256
 *      in the SYSTEM browser (lib/auth/desktop.server.ts binds these handlers).
 *   2. With a dashboard session already present, a one-time code is issued
 *      immediately. Without one, the (state, challenge) pair is parked in the
 *      code store, the state rides in the __Host-tugpt_desktop cookie, and the
 *      browser is sent through the ordinary website sign-in; /auth/complete
 *      then lands back here (see lib/sso/routes.ts) and the code is issued.
 *   3. Issuance redirects the browser to tugpt://auth/callback?state=…&code=…
 *      That callback carries ONLY the state and the code — never the verifier.
 *      The shell validates scheme/state/TTL on its side, then redeems from its
 *      MAIN PROCESS: POST /auth/desktop-callback with a JSON body
 *      { code, state, code_verifier } (see desktopRedeem below).
 *   4. The redemption verifies the PKCE verifier against the challenge bound
 *      at issuance, creates a dashboard session for the identity the code was
 *      issued to, and sets the session cookie ON THE REDEMPTION RESPONSE
 *      (the desktop layer never receives, stores or logs a token or
 *      password). The shell issues the POST through its window session's
 *      fetch, so the cookie lands in that session's jar; it then navigates
 *      the window to /workspace itself.
 *
 * Verifier transport (ChatGPT review correction, 2026-12-15): the verifier
 * must never appear in a URL — not the custom-URI callback, not a query
 * string, not navigation history, not referrer headers, not logs. The first
 * version of this flow presented it as a query parameter on a GET exchange
 * navigation; that put it in the webview's navigation history and in the
 * request URL (server/proxy logs) and is removed. The verifier now travels
 * exactly once, in the body of an HTTPS POST from the desktop main process.
 *
 * Proof of possession (why PKCE, and why it is mandatory here): the tugpt://
 * redirect transits an OS protocol handler — any application that registers
 * the scheme, or anything that can read the URL, learns state + code. The
 * verifier never leaves the desktop instance (it is generated there, only
 * its SHA-256 challenge crosses the wire at begin, and the verifier itself is
 * presented once, over HTTPS, in the redemption request body). An
 * intercepted code without the verifier is therefore worthless, exactly as
 * in RFC 7636 / OAuth 2.1 for native apps. On top of that: codes are
 * single-use, live at most CODE_TTL_MS, and are bound to the state digest,
 * the authorizing identity (subject + auth_session) and that session's
 * deadline. Replay, expiry and state mismatch all fail closed.
 *
 * Redemption ordering (migration 044, AGENT4-PKCE-HARDENING-REVIEW.md §6):
 * redemption is ONE atomic store operation — the code row is locked, the
 * bindings are validated, and consumption plus session creation happen in
 * the same step. The earlier burn-before-verify ordering (migration 038's
 * take, the only read, destroyed the code before any check) let an
 * intercepted code presented with a wrong verifier destroy the legitimate
 * user's code: a denial of service on that login attempt, though never a
 * session for the attacker. That ordering is gone. A binding failure is
 * now counted against the code and burns it only at five failed attempts;
 * guessing stays bounded by that counter, the per-code attempt throttle
 * below, and the code TTL. Success, expiry and the authorizing-session
 * outcomes still consume the code exactly once. Migration 038's take /
 * create-session RPCs remain in the database, retained deliberately; this
 * handler no longer calls them. Nothing in this file (or the proxy, or
 * the production binding) logs request bodies: the verifier exists only
 * in the parsed body local and the digest/challenge computations.
 *
 * Persistence: the store is a port. The production binding
 * (desktop.server.ts) calls the sso-schema RPCs specced in
 * WAVE3-DESKTOP-AUTH-AGENT4.md (migration 038) and, for redemption,
 * MIGRATION-044-REPORT.md (migration 044); until those migrations land
 * those calls fail and every handler answers 503 — fail closed, never a
 * fallback store. The in-memory store below exists ONLY for tests.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  cookie, cookieValue, digest, opaque, safeHeaders, SsoError,
  SESSION_COOKIE, type AppSession,
} from '@/lib/sso/core';

/**
 * Holds ONLY the desktop sign-in state nonce while sign-in is in progress;
 * never a credential. Defined here, not in lib/sso/core.ts: that file is
 * byte-exact frozen (lib/sso/guard-integrity.test.ts).
 */
export const DESKTOP_COOKIE = '__Host-tugpt_desktop';

/** Spec (Agent 7, D2): a code lives at most 5 minutes. */
export const CODE_TTL_MS = 5 * 60_000;
/** How long a parked (state, challenge) pair waits for sign-in to complete. */
export const PENDING_TTL_MS = 10 * 60_000;

/** The shell's state is a 32-byte nonce, base64url (the opaque() shape). */
const STATE = /^[A-Za-z0-9_-]{43}$/;
/** An S256 challenge is base64url(SHA-256(verifier)): also 43 chars. */
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
/** Codes are opaque() values. */
const CODE = /^[A-Za-z0-9_-]{43}$/;
/**
 * No local verifier format check: the redemption compares the presented
 * verifier's SHA-256 challenge against the stored challenge inside the
 * atomic store operation, so any string that is not the exact verifier
 * (malformed, wrong, or absent) fails as the same counted mismatch.
 */

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface DesktopPending { readonly challenge: string; readonly expiresAt: number }

export interface DesktopCodeRecord {
  readonly stateHash: string;
  readonly challenge: string;
  readonly subject: string;
  readonly authSession: string;
  /** ISO expiry of the authorizing dashboard session; the exchanged session may not outlive it. */
  readonly sessionDeadline: string;
  readonly expiresAt: number;
}

/** What the atomic redemption decided; mirrors sso.desktop_auth_redeem_code's outcomes (migration 044). */
export type DesktopRedeemResult =
  | { readonly outcome: 'redeemed'; readonly expiresAt: string }
  | { readonly outcome: 'not_found' }
  | { readonly outcome: 'expired' }
  | { readonly outcome: 'mismatch'; readonly mismatchKind: 'state' | 'verifier'; readonly failedAttempts: number }
  | { readonly outcome: 'session_expired' }
  | { readonly outcome: 'session_invalid' };

export interface DesktopRedeemInput {
  readonly codeHash: string;
  readonly stateHash: string;
  /** Stored-form PKCE challenge, base64url(SHA-256(verifier)). The verifier itself never reaches the store. */
  readonly challenge: string;
  /** Digest of the new dashboard session token; the raw token never reaches the store either. */
  readonly sessionHash: string;
  /**
   * The handler's clock (ms epoch). The production RPC decides expiry on
   * the database clock and ignores this; it exists so the in-memory test
   * store reproduces the RPC's time semantics deterministically.
   */
  readonly now: number;
}

/**
 * Persistence port for desktop sign-in. `takePending` is an ATOMIC consume:
 * the record is removed as it is read, so a second take of the same key
 * always misses. `redeemCode` is the redemption as ONE atomic operation
 * (migration 044): the code's bindings are validated under a lock, a
 * binding failure is counted against the code (which is burned only at
 * five failed attempts), and on success the code is consumed and the
 * exchanged session created in the same step. Implementations must
 * preserve those semantics (the production RPC locks the row FOR UPDATE,
 * mirroring sso.consume_ticket).
 */
export interface DesktopAuthStore {
  /** Park a pending (state → challenge). False when the state is already parked (replay/supersede attempt). */
  putPending(stateHash: string, pending: DesktopPending): Promise<boolean>;
  takePending(stateHash: string): Promise<DesktopPending | null>;
  putCode(codeHash: string, record: DesktopCodeRecord): Promise<void>;
  /** Atomically validate and redeem a code; see DesktopRedeemResult. */
  redeemCode(input: DesktopRedeemInput): Promise<DesktopRedeemResult>;
}

/** Test-only in-memory store. Never wire this into a route: it is per-process and loses state on restart. */
export function createMemoryDesktopStore(): DesktopAuthStore & { readonly sessions: Map<string, DesktopCodeRecord> } {
  const pending = new Map<string, DesktopPending>();
  const codes = new Map<string, DesktopCodeRecord>();
  const failedAttempts = new Map<string, number>();
  const sessions = new Map<string, DesktopCodeRecord>();
  return {
    sessions,
    async putPending(stateHash, p) { if (pending.has(stateHash)) return false; pending.set(stateHash, p); return true; },
    async takePending(stateHash) { const p = pending.get(stateHash) ?? null; pending.delete(stateHash); return p; },
    async putCode(codeHash, record) { codes.set(codeHash, record); },
    // Mirrors sso.desktop_auth_redeem_code (migration 044) outcome for
    // outcome; the body has no awaits, so concurrent calls cannot
    // interleave — the same exactly-once guarantee the row lock gives
    // the RPC. This double has no revocation tombstones, so the
    // session_invalid outcome is production-only here.
    async redeemCode(input) {
      const record = codes.get(input.codeHash) ?? null;
      if (!record) return { outcome: 'not_found' };
      // Expiry burns, and is checked before the bindings (no counter).
      if (record.expiresAt <= input.now) { codes.delete(input.codeHash); return { outcome: 'expired' }; }
      const stateBad = !safeEqual(input.stateHash, record.stateHash);
      const verifierBad = !safeEqual(input.challenge, record.challenge);
      if (stateBad || verifierBad) {
        const n = (failedAttempts.get(input.codeHash) ?? 0) + 1;
        if (n >= 5) { codes.delete(input.codeHash); failedAttempts.delete(input.codeHash); } else failedAttempts.set(input.codeHash, n);
        return { outcome: 'mismatch', mismatchKind: stateBad ? 'state' : 'verifier', failedAttempts: n };
      }
      if (Date.parse(record.sessionDeadline) <= input.now) { codes.delete(input.codeHash); return { outcome: 'session_expired' }; }
      codes.delete(input.codeHash);
      failedAttempts.delete(input.codeHash);
      sessions.set(input.sessionHash, record);
      return { outcome: 'redeemed', expiresAt: record.sessionDeadline };
    },
  };
}

export interface DesktopDeps {
  readonly store: DesktopAuthStore;
  readonly loadSession: (cookieHeader: string | null) => Promise<AppSession | null>;
  readonly now: () => number;
  /** Shared rate limiter (sso limit_request); must fail closed. */
  readonly limit: (bucket: string, max: number) => Promise<boolean>;
  readonly dashboardOrigin: string;
  readonly siteOrigin: string;
}

function failure(e: unknown): Response {
  const err = e instanceof SsoError ? e : new SsoError(503, 'temporarily_unavailable');
  return new Response(JSON.stringify({ error: err.code }), { status: err.status, headers: { ...safeHeaders, 'Content-Type': 'application/json' } });
}

function redirect(location: string, cookies: string[] = []): Response {
  const h = new Headers(safeHeaders);
  h.set('Location', location);
  for (const c of cookies) h.append('Set-Cookie', c);
  return new Response(null, { status: 303, headers: h });
}

/** Same ingress discipline as lib/sso/routes.ts complete(): dashboard host over https, no cross-site fetch. */
function ingress(request: Request, deps: DesktopDeps): void {
  if (request.headers.get('host') !== new URL(deps.dashboardOrigin).host
    || request.headers.get('x-forwarded-proto') !== 'https'
    || request.headers.get('sec-fetch-site') === 'cross-site') throw new SsoError(403, 'origin_denied');
}

/**
 * Redemption-only ingress, on top of ingress(): the redemption is a
 * machine-to-machine POST from the desktop main process, never a browser
 * navigation, so any Origin/Referer it carries must be the dashboard
 * origin itself. Both headers are legitimately ABSENT for the main-process
 * session fetch, so absence is allowed; presence with any other value is
 * rejected (403, before any code is touched). This also refuses a
 * redemption that some intermediary redirected in from another origin:
 * a redirected cross-origin POST either loses its body or arrives with
 * the foreign Origin, and both shapes fail here or at body validation.
 */
function redeemIngress(request: Request, deps: DesktopDeps): void {
  ingress(request, deps);
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== deps.dashboardOrigin) throw new SsoError(403, 'origin_denied');
  const referer = request.headers.get('referer');
  if (referer !== null && referer !== `${deps.dashboardOrigin}/` && !referer.startsWith(`${deps.dashboardOrigin}/`)) {
    throw new SsoError(403, 'origin_denied');
  }
}

/** Hand the browser back to the shell with an error instead of a code (spec: an error= redirect is supported). */
function shellError(state: string, code: string): Response {
  return redirect(`tugpt://auth/callback?state=${encodeURIComponent(state)}&error=${code}`);
}

async function issueCode(deps: DesktopDeps, session: AppSession, state: string, challenge: string, clearPendingCookie: boolean): Promise<Response> {
  if (!await deps.limit(`desktop:${session.subject}:${session.auth_session}`, 10)) throw new SsoError(429, 'rate_limited');
  const code = opaque();
  await deps.store.putCode(digest(code), {
    stateHash: digest(state), challenge,
    subject: session.subject, authSession: session.auth_session,
    sessionDeadline: session.expires_at, expiresAt: deps.now() + CODE_TTL_MS,
  });
  return redirect(`tugpt://auth/callback?state=${encodeURIComponent(state)}&code=${code}`,
    clearPendingCookie ? [cookie(DESKTOP_COOKIE, '', 0)] : []);
}

/**
 * GET /auth/desktop — begin (shell, with state + challenge in the query) or
 * resume (after /auth/complete, state in the pending cookie only).
 */
export async function desktopBegin(request: Request, deps: DesktopDeps): Promise<Response> {
  try {
    ingress(request, deps);
    if (!await deps.limit('desktop:global', 120)) throw new SsoError(429, 'rate_limited');
    const url = new URL(request.url);
    const qState = url.searchParams.get('state');
    const session = await deps.loadSession(request.headers.get('cookie'));

    if (qState !== null) {
      const challenge = url.searchParams.get('code_challenge');
      const method = url.searchParams.get('code_challenge_method');
      if (!STATE.test(qState) || !challenge || !CHALLENGE.test(challenge) || (method !== null && method !== 'S256')) {
        // A well-formed state can still be answered through the shell; anything else is a plain bad request.
        if (STATE.test(qState)) return shellError(qState, 'invalid_request');
        throw new SsoError(400, 'invalid_request');
      }
      if (session) return await issueCode(deps, session, qState, challenge, false);
      // No session yet: park the pair and send the browser through the normal sign-in.
      const parked = await deps.store.putPending(digest(qState), { challenge, expiresAt: deps.now() + PENDING_TTL_MS });
      if (!parked) return shellError(qState, 'invalid_request');
      return redirect(`${deps.siteOrigin}/login.html?dashboard=1`, [cookie(DESKTOP_COOKIE, qState, PENDING_TTL_MS / 1000)]);
    }

    // Resume: /auth/complete sent the browser here after sign-in.
    const cookieState = cookieValue(request.headers.get('cookie'), DESKTOP_COOKIE);
    if (!cookieState) throw new SsoError(400, 'invalid_request');
    if (!session) return redirect(`${deps.siteOrigin}/login.html?dashboard=1`);
    const pending = await deps.store.takePending(digest(cookieState));
    if (!pending) return shellError(cookieState, 'invalid_request');
    if (pending.expiresAt <= deps.now()) return shellError(cookieState, 'expired');
    return await issueCode(deps, session, cookieState, pending.challenge, true);
  } catch (e) { return failure(e); }
}

/**
 * The redemption core, shared by the HTTP handler below. Returns the cookie
 * headers for the redemption response. The redemption itself is a single
 * atomic store call (migration 044): bindings validated under the code
 * row's lock, consumption and session creation in the same step — there
 * is no take-then-check window. A binding failure leaves the code alive
 * (counted by the store, burned at five), so an intercepted code presented
 * with a wrong verifier cannot destroy the legitimate redemption; every
 * other outcome consumes the code exactly once.
 */
async function performRedemption(
  deps: DesktopDeps,
  code: string | null,
  state: string | null,
  verifier: string | null,
): Promise<string[]> {
  if (!code || !CODE.test(code)) throw new SsoError(400, 'invalid_request');
  // Per-code attempt throttle (bucket keyed by the code DIGEST, never the
  // code): the app-layer half of the failed-attempt rate limit. The store
  // counts binding failures against the code and burns it at five, but a
  // failed attempt leaves the code alive, so this bucket plus the counter
  // bound guessing together. A throttled presentation never reaches the
  // store, so it neither redeems nor counts against the code. A legitimate
  // redemption presents a code exactly once, far under the cap.
  if (!await deps.limit(`desktop-redeem:code:${digest(code)}`, 5)) throw new SsoError(429, 'rate_limited');
  // Only digests and the stored-form challenge cross to the store — never
  // the raw code, state or verifier. An absent state or verifier digests /
  // challenges the empty string, which matches no issued binding and is
  // counted by the store as a failed attempt of that kind (state is
  // checked first, as before): the same 401 the pre-044 handler reported,
  // now without destroying the code.
  const raw = opaque();
  const result = await deps.store.redeemCode({
    codeHash: digest(code),
    stateHash: digest(state ?? ''),
    challenge: pkceChallenge(verifier ?? ''),
    sessionHash: digest(raw),
    now: deps.now(),
  });
  switch (result.outcome) {
    case 'redeemed': {
      const age = (Date.parse(result.expiresAt) - deps.now()) / 1000;
      return [cookie(SESSION_COOKIE, raw, age), cookie(DESKTOP_COOKIE, '', 0)];
    }
    case 'not_found': throw new SsoError(401, 'code_invalid');
    case 'expired': throw new SsoError(401, 'code_expired');
    // A threshold burn is reported as the same mismatch: no lockout signal.
    case 'mismatch': throw new SsoError(401, result.mismatchKind === 'state' ? 'state_mismatch' : 'verifier_mismatch');
    case 'session_expired': throw new SsoError(401, 'session_expired');
    case 'session_invalid': throw new SsoError(401, 'session_invalid');
  }
}

/** Redemption bodies are tiny: three short strings in JSON. Anything larger is not a redemption. */
const REDEEM_BODY_MAX = 4096;

/**
 * POST /auth/desktop-callback — the redemption, issued by the desktop MAIN
 * PROCESS (never a window navigation). Body: JSON
 * { code, state, code_verifier }. The verifier is accepted ONLY here, in a
 * request body over HTTPS: query-string parameters are ignored entirely, so
 * a verifier (or code) placed in a URL is not a transport. Success answers
 * 200 { ok: true, redirect: '/workspace' } with the session cookie on the
 * response and no Location header; the response body echoes neither the
 * code nor the verifier. The desktop layer never sees a credential beyond
 * the verifier it generated itself.
 */
export async function desktopRedeem(request: Request, deps: DesktopDeps): Promise<Response> {
  try {
    redeemIngress(request, deps);
    if (request.method !== 'POST') throw new SsoError(405, 'method_not_allowed');
    if (!await deps.limit('desktop-redeem:global', 120)) throw new SsoError(429, 'rate_limited');
    const contentType = request.headers.get('content-type') ?? '';
    if (!/^application\/json(\s*;.*)?$/i.test(contentType)) throw new SsoError(400, 'invalid_request');
    const text = await request.text();
    if (text.length > REDEEM_BODY_MAX) throw new SsoError(400, 'invalid_request');
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw new SsoError(400, 'invalid_request'); }
    if (typeof body !== 'object' || body === null) throw new SsoError(400, 'invalid_request');
    const fields = body as Record<string, unknown>;
    const field = (name: string): string | null => (typeof fields[name] === 'string' ? fields[name] : null);
    const cookies = await performRedemption(deps, field('code'), field('state'), field('code_verifier'));
    const h = new Headers({ ...safeHeaders, 'Content-Type': 'application/json' });
    for (const c of cookies) h.append('Set-Cookie', c);
    return new Response(JSON.stringify({ ok: true, redirect: '/workspace' }), { status: 200, headers: h });
  } catch (e) { return failure(e); }
}
