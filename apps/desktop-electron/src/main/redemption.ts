import { REDEMPTION_PATH, type RedemptionBody } from "../shared/auth";

/**
 * TuGPT Desktop — authorization-code redemption client (main process).
 *
 * The PKCE verifier leaves the desktop instance exactly once: as JSON
 * in the body of this HTTPS POST to the redemption endpoint on the
 * app origin. It never appears in a URL, a navigation, a redirect, a
 * cookie or a log line. The POST is issued with redirect:"manual"
 * and any 3xx answer is treated as failure (addendum v3): the server
 * never redirects redemption, so a redirect means interception.
 * On success the endpoint answers with the web
 * app's session cookie(s) in Set-Cookie headers; this client parses
 * them into records the main process transfers into the Electron
 * session (session.cookies.set) before navigating to the Workspace.
 *
 * Electron-free by construction (fetch is injected) so the client and
 * the cookie parser are unit-testable.
 */

export interface SessionCookie {
  name: string;
  value: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  /** Epoch seconds, when the server set an expiry. */
  expirationDate?: number;
  sameSite?: "unspecified" | "no_restriction" | "lax" | "strict";
}

export type RedemptionOutcome =
  | {
      ok: true;
      /** Session cookies parsed from the response, when exposed. The
       *  session jar (the request is issued through the window
       *  session's fetch) is authoritative; these are belt-and-braces
       *  for an explicit transfer by the caller. */
      cookies: SessionCookie[];
      /** Same-origin path the server asked the shell to open. */
      redirectPath: string;
    }
  | { ok: false; reason: string };

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  headers: {
    getSetCookie?: () => string[];
    get: (name: string) => string | null;
  };
  json: () => Promise<unknown>;
}

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    /** Addendum v3: the redemption POST must never follow a redirect. */
    redirect: "manual";
  },
) => Promise<FetchResponseLike>;

/** Parse one Set-Cookie header value into a SessionCookie record. */
export function parseSetCookieHeader(header: string, nowMs: number): SessionCookie | null {
  const parts = header.split(";");
  const first = parts[0]?.trim() ?? "";
  const eq = first.indexOf("=");
  if (eq <= 0) return null;
  const cookie: SessionCookie = {
    name: first.slice(0, eq).trim(),
    value: first.slice(eq + 1).trim(),
    path: "/",
    secure: false,
    httpOnly: false,
  };
  for (const attr of parts.slice(1)) {
    const [rawKey, ...rest] = attr.split("=");
    const key = rawKey.trim().toLowerCase();
    const value = rest.join("=").trim();
    if (key === "path" && value) cookie.path = value;
    else if (key === "secure") cookie.secure = true;
    else if (key === "httponly") cookie.httpOnly = true;
    else if (key === "expires" && value) {
      const parsed = Date.parse(value);
      if (!Number.isNaN(parsed)) cookie.expirationDate = Math.floor(parsed / 1000);
    } else if (key === "max-age" && value) {
      const seconds = Number.parseInt(value, 10);
      if (Number.isFinite(seconds)) {
        cookie.expirationDate = Math.floor(nowMs / 1000) + seconds;
      }
    } else if (key === "samesite" && value) {
      const v = value.toLowerCase();
      if (v === "lax" || v === "strict" || v === "none") {
        cookie.sameSite = v === "none" ? "no_restriction" : v;
      }
    }
  }
  return cookie;
}

export interface RedemptionClientDeps {
  appOrigin: string;
  fetchFn: FetchLike;
  now?: () => number;
}

export function createRedemptionClient(deps: RedemptionClientDeps): {
  redeem: (body: RedemptionBody) => Promise<RedemptionOutcome>;
} {
  const now = deps.now ?? (() => Date.now());
  return {
    async redeem(body: RedemptionBody): Promise<RedemptionOutcome> {
      let response: FetchResponseLike;
      try {
        response = await deps.fetchFn(`${deps.appOrigin}${REDEMPTION_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify(body),
          // Addendum v3 (Agent 4 hardening review): Electron's session
          // fetch follows redirects by default; the redemption POST
          // must not. The server never answers 3xx on redemption, so
          // a redirect means something intercepted the request.
          redirect: "manual",
        });
      } catch {
        return { ok: false, reason: "redemption request failed" };
      }
      if (response.status >= 300 && response.status < 400) {
        // Defense in depth alongside redirect:"manual": any 3xx (or
        // an opaque-redirect status 0) is a failure, never followed.
        return { ok: false, reason: `redemption answered a redirect (${response.status})` };
      }
      if (response.status === 0) {
        return { ok: false, reason: "redemption response was opaque (redirect blocked)" };
      }
      if (!response.ok) {
        // Surface only the server's structural error code, never a value.
        let detail = "";
        try {
          const data = (await response.json()) as { error?: unknown };
          if (typeof data?.error === "string" && /^[a-z_]{1,64}$/.test(data.error)) {
            detail = `: ${data.error}`;
          }
        } catch {
          // Non-JSON error body: status alone is the reason.
        }
        return { ok: false, reason: `redemption rejected (${response.status}${detail})` };
      }
      // Addendum v2 success contract: HTTP 200 with a JSON body of
      // {"ok":true,"redirect":"/workspace"} and the session cookie on
      // the response. The cookie lands in the window session's jar
      // because the request is issued through that session's fetch;
      // any Set-Cookie headers also exposed to us are returned for an
      // explicit transfer as a second, idempotent path.
      let data: { ok?: unknown; redirect?: unknown };
      try {
        data = (await response.json()) as { ok?: unknown; redirect?: unknown };
      } catch {
        return { ok: false, reason: "redemption response was not JSON" };
      }
      if (data?.ok !== true) {
        return { ok: false, reason: "redemption response did not confirm success" };
      }
      const setCookies =
        response.headers.getSetCookie?.() ??
        (response.headers.get("set-cookie") ? [response.headers.get("set-cookie")!] : []);
      const cookies = setCookies
        .map((header) => parseSetCookieHeader(header, now()))
        .filter((c): c is SessionCookie => c !== null);
      return {
        ok: true,
        cookies,
        redirectPath: typeof data.redirect === "string" ? data.redirect : "/workspace",
      };
    },
  };
}
