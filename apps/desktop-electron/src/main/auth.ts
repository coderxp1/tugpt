import {
  AuthFlow,
  buildCallbackCompletionUrl,
  buildSignInUrl,
} from "../shared/auth";
import type { DesktopConfig } from "./config";

/**
 * TuGPT Desktop — main-process sign-in controller.
 *
 * Electron-free by construction (every effect is injected) so the whole
 * flow is unit-testable. main.ts wires it to shell.openExternal, the
 * BrowserWindow and the `tugpt://` protocol registration.
 *
 * Logging discipline: log lines name events and rejection reasons only.
 * The state nonce and the one-time code NEVER appear in a log line, a
 * thrown error or a persisted record.
 */
export interface AuthControllerDeps {
  config: DesktopConfig;
  /** Open a URL in the system browser (shell.openExternal). */
  openExternal: (url: string) => Promise<void>;
  /** Navigate the app window (win.loadURL). */
  loadInWindow: (url: string) => void;
  /** Cryptographic randomness (node:crypto randomBytes). */
  randomBytes: (n: number) => Uint8Array;
  now?: () => number;
  log?: (message: string) => void;
}

export interface AuthController {
  /** Start system-browser sign-in. Resolves false if the browser could not be opened. */
  beginSignIn: () => Promise<boolean>;
  /** Route an incoming `tugpt://` deep link. Non-callback links are ignored. */
  handleDeepLink: (rawUrl: string) => void;
  hasPending: () => boolean;
  cancel: () => void;
}

export function createAuthController(deps: AuthControllerDeps): AuthController {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => undefined);
  const flow = new AuthFlow(deps.randomBytes);

  return {
    async beginSignIn(): Promise<boolean> {
      const state = flow.begin(now());
      const signInUrl = buildSignInUrl(deps.config.appUrl, state);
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

    handleDeepLink(rawUrl: string): void {
      const result = flow.consume(rawUrl, now());
      if (!result.ok) {
        // Reasons are structural ("state mismatch", "expired", …) and
        // never contain the state or code values themselves.
        log(`auth: callback rejected (${result.reason})`);
        return;
      }
      log("auth: callback accepted; completing sign-in in the window");
      deps.loadInWindow(buildCallbackCompletionUrl(deps.config.appUrl, result.code));
    },

    hasPending: () => flow.hasPending(),
    cancel: () => flow.cancel(),
  };
}
