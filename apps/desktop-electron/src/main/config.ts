import {
  flavorAppUrl,
  parseBuildFlavor,
  parseBuildId,
  type BakedBuildConfig,
  type BuildFlavor,
} from "../shared/buildFlavor";

/**
 * TuGPT Desktop — shell configuration.
 *
 * The only configuration the shell has is where the TuGPT web app
 * lives. There are no API keys, tokens or credentials here by design:
 * the web app owns authentication, and the shell reuses its session
 * cookies.
 *
 * Resolution order (first match wins):
 *   1. TUGPT_DESKTOP_APP_URL environment override — a development
 *      convenience; customers never need it.
 *   2. The app URL baked into the packaged build (extraMetadata).
 *   3. The URL of the flavor baked into the packaged build.
 *   4. The dev flavor default (loopback) for unpackaged runs.
 *
 * Build flavors are produced as documented in the README: the staging
 * preview is built with electron-builder.staging.yml through
 * `pnpm dist:win:staging`, which bakes flavor + build identity into
 * the artifact.
 */

export interface DesktopConfig {
  /** Full URL the main window loads. */
  appUrl: string;
  /** Origin derived from appUrl — the only origin allowed in-window. */
  appOrigin: string;
  /** Build flavor this instance resolved to. */
  flavor: BuildFlavor;
  /** Baked build identity (source commit + flavor), when packaged. */
  buildId: string | null;
}

/** Dev flavor default: the loopback web app on the dev/staging host. */
export const DEFAULT_APP_URL = "http://127.0.0.1:3002";

export function resolveConfig(
  env: NodeJS.ProcessEnv,
  baked: BakedBuildConfig = {},
): DesktopConfig {
  const bakedFlavor = parseBuildFlavor(baked.flavor);
  const envOverride = (env.TUGPT_DESKTOP_APP_URL ?? "").trim();
  const bakedUrl = typeof baked.appUrl === "string" ? baked.appUrl.trim() : "";
  const raw =
    envOverride || bakedUrl || flavorAppUrl(baked.flavor) || DEFAULT_APP_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`TuGPT desktop app URL is not a valid URL: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`TuGPT desktop app URL must be http(s), got: ${parsed.protocol}`);
  }
  return {
    appUrl: parsed.toString(),
    appOrigin: parsed.origin,
    flavor: envOverride ? "dev" : (bakedFlavor ?? "dev"),
    buildId: parseBuildId(baked.buildId),
  };
}
