/**
 * TuGPT Desktop — branding and About metadata (pure data, unit-tested).
 *
 * This module is the shell's single source of truth for the product
 * identity it presents to the operating system: window and menu names,
 * the Windows AppUserModelID grouping, the About panel, and installer
 * metadata that must agree with electron-builder.yml. It contains no
 * credentials, endpoints or user data.
 */

export const APP_NAME = "TuGPT";
export const APP_DISPLAY_NAME = "TuGPT Desktop";
export const APP_ID = "pro.tugpt.desktop";
export const APP_PUBLISHER = "Paul-Hartmann GmbH";
export const APP_COPYRIGHT = "Copyright © 2026 Paul-Hartmann GmbH";
export const APP_WEBSITE_URL = "https://tugpt.pro";
export const APP_DESCRIPTION =
  "TuGPT Desktop — secure Electron shell for the TuGPT web application (same backend, auth and conversations as web).";

export interface AboutMetadata {
  applicationName: string;
  applicationVersion: string;
  version: string;
  copyright: string;
  websiteURL: string;
  credits: string;
}

/**
 * Build the values passed to Electron's About panel. The version is
 * supplied by the main process from app.getVersion(), which reads the
 * packaged package.json — it is never duplicated as a literal here, so
 * the About panel cannot drift from the shipped version.
 */
export function buildAboutMetadata(
  version: string,
  buildId?: string | null,
): AboutMetadata {
  const cleanVersion = version.trim() || "unknown";
  const cleanBuildId = buildId?.trim();
  const buildLine = cleanBuildId ? ` Build: ${cleanBuildId}.` : "";
  return {
    applicationName: APP_NAME,
    applicationVersion: cleanVersion,
    version: cleanVersion,
    copyright: APP_COPYRIGHT,
    websiteURL: APP_WEBSITE_URL,
    credits: `${APP_DISPLAY_NAME} by ${APP_PUBLISHER}.${buildLine} Unsigned development build: no code-signing certificate is configured.`,
  };
}
