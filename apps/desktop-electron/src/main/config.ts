/**
 * TuGPT Desktop — shell configuration.
 *
 * The only configuration the shell has is where the TuGPT web app lives.
 * There are no API keys, tokens or credentials here by design: the web
 * app owns authentication, and the shell reuses its session cookies.
 *
 * Override with the TUGPT_DESKTOP_APP_URL environment variable, e.g.
 *   TUGPT_DESKTOP_APP_URL=https://staging.tugpt.pro
 */

export interface DesktopConfig {
  /** Full URL the main window loads. */
  appUrl: string;
  /** Origin derived from appUrl — the only origin allowed in-window. */
  appOrigin: string;
}

/** Staging runs loopback-only on the staging host; this is the dev default. */
export const DEFAULT_APP_URL = "http://127.0.0.1:3002";

export function resolveConfig(env: NodeJS.ProcessEnv): DesktopConfig {
  const raw = (env.TUGPT_DESKTOP_APP_URL ?? "").trim() || DEFAULT_APP_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`TUGPT_DESKTOP_APP_URL is not a valid URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`TUGPT_DESKTOP_APP_URL must be http(s), got: ${parsed.protocol}`);
  }
  return { appUrl: parsed.toString(), appOrigin: parsed.origin };
}
