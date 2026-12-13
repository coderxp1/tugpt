/**
 * TuGPT Desktop — navigation policy (pure logic, unit-tested).
 *
 * The desktop window may only ever display the configured TuGPT web-app
 * origin. Every other destination is either handed to the system browser
 * (https + allowlisted host, e.g. the identity providers the web app's
 * OAuth flow links out to) or denied outright. There is no third option
 * and no wildcard: a host is on the list, in writing, or it is denied.
 */

export type NavigationDecision =
  | { action: "allow" }
  | { action: "external"; url: string }
  | { action: "deny"; reason: string };

/**
 * Hosts that may be opened in the system browser from inside the app.
 * Identity-provider hosts are listed because the web app's sign-in flow
 * links to them; opening them in the system browser (never in-app) is
 * also the required posture for the D2 system-browser OAuth milestone.
 */
export const EXTERNAL_OPEN_HOSTS: readonly string[] = [
  "accounts.google.com",
  "login.microsoftonline.com",
  "tugpt.pro",
  "www.tugpt.pro",
  "dashboard.tugpt.pro",
  "staging.tugpt.pro",
];

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** True when `url` parses and its host is on the external-open allowlist. */
export function isExternalOpenAllowed(rawUrl: string): boolean {
  const url = parseUrl(rawUrl);
  if (!url) return false;
  if (url.protocol !== "https:") return false;
  return EXTERNAL_OPEN_HOSTS.includes(url.hostname);
}

/**
 * Decide what the shell does when the loaded web app tries to navigate
 * the main window (will-navigate / will-redirect) or open a new window
 * (setWindowOpenHandler).
 *
 * @param rawUrl  destination the page wants to reach
 * @param appUrl  the configured TuGPT web-app URL; its origin is the only
 *                origin allowed to render inside the window
 */
export interface NavigationOptions {
  /**
   * Pathname of the shell's own fallback page. When provided, `file:`
   * navigation is allowed ONLY to that exact page — an arbitrary local
   * file (e.g. one dropped onto the window, which Chromium would
   * otherwise navigate to) is denied, so drag-and-drop reaches the web
   * app's own drop handlers instead of replacing the app with the file.
   * When omitted (unit tests of the basic policy), any file: URL is
   * treated as a local shell page.
   */
  fallbackPathname?: string;
}

export function decideNavigation(
  rawUrl: string,
  appUrl: string,
  options?: NavigationOptions,
): NavigationDecision {
  const target = parseUrl(rawUrl);
  if (!target) return { action: "deny", reason: "unparseable URL" };

  if (target.protocol === "file:") {
    if (options?.fallbackPathname === undefined) return { action: "allow" };
    return target.pathname === options.fallbackPathname
      ? { action: "allow" }
      : { action: "deny", reason: "file URL is not the shell fallback page" };
  }

  const app = parseUrl(appUrl);
  if (!app) return { action: "deny", reason: "misconfigured app URL" };

  if (target.origin === app.origin) return { action: "allow" };

  if (isExternalOpenAllowed(rawUrl)) return { action: "external", url: target.toString() };

  return { action: "deny", reason: `origin not allowlisted: ${target.origin}` };
}

/**
 * Download policy (D3): the shell only saves files that come from the
 * configured app origin — the web app's own artifact/export downloads.
 * A download triggered by any other origin (an embedded frame, a stray
 * redirect) is cancelled before anything touches disk.
 */
export function isDownloadAllowed(rawUrl: string, appUrl: string): boolean {
  const target = parseUrl(rawUrl);
  const app = parseUrl(appUrl);
  if (!target || !app) return false;
  return target.origin === app.origin;
}
