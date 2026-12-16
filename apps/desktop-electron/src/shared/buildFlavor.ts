/**
 * TuGPT Desktop — build flavors (pure data, unit-tested).
 *
 * A packaged build carries its flavor in the packaged package.json
 * under the `tugpt` key, written at build time by electron-builder's
 * extraMetadata (see electron-builder.staging.yml and
 * scripts/dist-win-staging.mjs). The flavor decides which TuGPT web
 * app the shell loads, so a customer never configures anything:
 *
 *   dev        -> http://127.0.0.1:3002   (local development only)
 *   staging    -> https://staging.tugpt.pro
 *   production -> https://dashboard.tugpt.pro
 *
 * Development keeps two extra conveniences that packaged customer
 * builds do not need: the TUGPT_DESKTOP_APP_URL environment override
 * (handled in main/config.ts) and the loopback default when no flavor
 * was baked (an unpackaged `electron .` run).
 */

export type BuildFlavor = "dev" | "staging" | "production";

export const FLAVOR_APP_URLS: Record<BuildFlavor, string> = {
  dev: "http://127.0.0.1:3002",
  staging: "https://staging.tugpt.pro",
  production: "https://dashboard.tugpt.pro",
};

/** The `tugpt` block baked into a packaged build's package.json. */
export interface BakedBuildConfig {
  flavor?: unknown;
  appUrl?: unknown;
  buildId?: unknown;
}

export function parseBuildFlavor(value: unknown): BuildFlavor | null {
  return value === "dev" || value === "staging" || value === "production"
    ? value
    : null;
}

/** App URL for a flavor, or null when the flavor value is unusable. */
export function flavorAppUrl(value: unknown): string | null {
  const flavor = parseBuildFlavor(value);
  return flavor ? FLAVOR_APP_URLS[flavor] : null;
}

/** Sanitized build identity string for the About panel, or null. */
export function parseBuildId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  if (!clean || clean.length > 80 || /[\s<>"']/.test(clean)) return null;
  return clean;
}
