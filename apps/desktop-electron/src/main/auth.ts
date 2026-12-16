import {
  AuthFlow,
  buildAppUrl,
  buildRedemptionBody,
  buildSignInUrl,
  type RedemptionBody,
  type Sha256Base64Url,
} from "../shared/auth";
import type { DesktopConfig } from "./config";
import type { RedemptionOutcome, SessionCookie } from "./redemption";

/**
 * TuGPT Desktop — main-process sign-in controller.
 *
 * Electron-free by construction (every effect is injected) so the
 * whole flow is unit-testable. main.ts wires it to shell.openExternal,
 * the BrowserWindow, the redemption client and the `tugpt://`
 * protocol registration.
 *
 * Flow: begin opens the system browser at /auth/desktop carrying the
 * state and the PKCE challenge (never the verifier). The callback
 * deep link carries only the code and the state. Redemption is a
 * protected HTTPS POST from this process with the verifier in the
 * request body; the returned session cookies are transferred into
 * the Electron session, and only then does the window navigate — to
 * the Workspace URL, which carries no values at all.
 *
 * Logging discipline: log lines name events and rejection reasons
 * only. The state nonce, the one-time code and the PKCE verifier
 * NEVER appear in a log line, a thrown error or a persisted record.
 * The verifier is held only in this process's memory (inside
 * AuthFlow) between begin and redemption.
 */
export interface AuthControllerDeps {
  config: DesktopConfig;
  /** Open a URL in the system browser (shell.openExternal). */
  openExternal: (url: string) => Promise<void>;
  /** Navigate the app window (win.loadURL). */
  loadInWindow: (url: string) => void;
  /** Redeem a code via the protected HTTPS POST (redemption client). */
  postRedemption: (body: RedemptionBody) => Promise<RedemptionOutcome>;
  /** Transfer redeemed session cookies into the Electron session. */
  applySessionCookies: (cookies: SessionCookie[]) => Promise<void>;
  /** Cryptographic randomness (node:crypto randomBytes). */
  randomBytes: (n: number) => Uint8Array;
  /** SHA-256 -> base64url (node:crypto createHash), for the PKCE challenge. */
  sha256Base64Url: Sha256Base64Url;
  log?: (message: string) => void;
}

export interface AuthController {
  /** Start system-browser sign-in. Resolves false if the browser could not be opened. */
  beginSignIn: () => Promise<boolean>;
  /** Route an incoming `tugpt://` deep link. Non-callback links are ignored. */
  handleDeepLink: (rawUrl: string) => Promise<void>;
  hasPending: () => boolean;
  cancel: () => void;
}

export function createAuthController(deps: AuthControllerDeps): AuthController {
  const log = deps.log ?? (() => undefined);
  const flow = new AuthFlow(deps.randomBytes, deps.sha256Base64Url);

  return {
    async beginSignIn(): Promise<boolean> {
      const { state, codeChallenge } = flow.begin();
      const signInUrl = buildSignInUrl(deps.config.appUrl, state, codeChallenge);
      try {
        await deps.openExternal(signInUrl);
        log("auth: sign-in opened in the system browser");
        return true;
      } catch {
        flow.cancel();
        log("auth: could not open the system browser");
        return false;
      }
    },

    async handleDeepLink(rawUrl: string): Promise<void> {
      const result = flow.consume(rawUrl);
      if (!result.ok) {
        // Reasons are structural ("state mismatch", …) and never
        // contain the state, code or verifier values themselves.
        log(`auth: callback rejected (${result.reason})`);
        return;
      }
      const outcome = await deps.postRedemption(
        buildRedemptionBody(result.code, result.state, result.codeVerifier),
      );
      if (!outcome.ok) {
        log(`auth: redemption failed (${outcome.reason})`);
        return;
      }
      try {
        await deps.applySessionCookies(outcome.cookies);
      } catch {
        log("auth: could not store the redeemed session");
        return;
      }
      log("auth: sign-in redeemed; opening the Workspace");
      deps.loadInWindow(buildAppUrl(deps.config.appUrl, outcome.redirectPath));
    },

    hasPending: () => flow.hasPending(),
    cancel: () => flow.cancel(),
  };
}
