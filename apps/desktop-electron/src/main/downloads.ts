import { isDownloadAllowed } from "../shared/navigation";
import type { DesktopConfig } from "./config";

/**
 * TuGPT Desktop — download handling (D3).
 *
 * Electron-free by construction (session and dialog are injected) so
 * the policy is unit-testable. Behaviour:
 *  - Only downloads whose source URL, and every URL in its redirect
 *    chain when Electron provides one, are on the configured app origin
 *    proceed; anything else is cancelled before it touches disk. This
 *    is the authorized-download mechanism paul specified: artifacts are
 *    fetched same-origin through the web app's authenticated session
 *    (its cookies ride the default session), never from unrestricted
 *    external destinations. A server that wants to hand out an artifact
 *    serves it, or redirects within, the app origin.
 *  - The user chooses the destination through the OS save dialog
 *    (seeded with the server-provided filename, sanitized of any path
 *    separators) — the shell never writes to a renderer-chosen path.
 *  - Cancelling the dialog cancels the download.
 */

export interface DownloadItemLike {
  getURL: () => string;
  /** Optional in test doubles; Electron supplies the full redirect chain. */
  getURLChain?: () => string[];
  getFilename: () => string;
  setSavePath: (path: string) => void;
  cancel: () => void;
  once: (event: "done", listener: (_e: unknown, state: string) => void) => void;
}

export interface SessionLike {
  on: (
    event: "will-download",
    listener: (event: { preventDefault: () => void }, item: DownloadItemLike) => void,
  ) => void;
}

export interface DownloadDeps {
  config: DesktopConfig;
  /** Synchronous save dialog; returns the chosen path or undefined on cancel. */
  showSaveDialog: (defaultPath: string) => string | undefined;
  /** Join a directory and a filename (node:path join). */
  joinPath: (dir: string, name: string) => string;
  /** The user's downloads directory (app.getPath("downloads")). */
  downloadsDir: string;
  log?: (message: string) => void;
}

const WINDOWS_RESERVED_STEMS = new Set([
  "AUX",
  "CON",
  "NUL",
  "PRN",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

const MAX_FILENAME_LENGTH = 180;

/**
 * Make a server-provided filename safe as a save-dialog seed on every
 * desktop platform. This strips directory components and control
 * characters, removes trailing dots/spaces that Windows discards,
 * neutralizes Windows device names and leading-dot names, and caps the
 * length while preserving a short extension. It does not choose the
 * destination: the user still does that in the OS save dialog.
 */
export function sanitizeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  let cleaned = base.replace(/[\0-\x1f\x7f]/g, "").trim().replace(/[. ]+$/g, "");
  if (!cleaned) return "download";
  if (cleaned.startsWith(".")) cleaned = `_${cleaned}`;

  const firstDot = cleaned.indexOf(".");
  const stem = firstDot === -1 ? cleaned : cleaned.slice(0, firstDot);
  if (WINDOWS_RESERVED_STEMS.has(stem.toUpperCase())) cleaned = `_${cleaned}`;

  if (cleaned.length > MAX_FILENAME_LENGTH) {
    const lastDot = cleaned.lastIndexOf(".");
    const extension = lastDot > 0 ? cleaned.slice(lastDot) : "";
    if (extension.length > 1 && extension.length <= 20) {
      cleaned = `${cleaned.slice(0, MAX_FILENAME_LENGTH - extension.length)}${extension}`;
    } else {
      cleaned = cleaned.slice(0, MAX_FILENAME_LENGTH).replace(/[. ]+$/g, "");
    }
  }
  return cleaned || "download";
}

export function handleWillDownload(
  item: DownloadItemLike,
  deps: DownloadDeps,
): void {
  const log = deps.log ?? (() => undefined);
  const url = item.getURL();
  const urlChain = item.getURLChain?.() ?? [];
  // Fail closed on redirects too: an app-origin URL that redirects to a
  // third-party origin must not become a desktop download merely because
  // its first hop was trusted. Signed artifact URLs therefore remain a
  // web/download-policy decision, not a silent shell exception.
  if (
    !isDownloadAllowed(url, deps.config.appUrl) ||
    urlChain.some((chainUrl) => !isDownloadAllowed(chainUrl, deps.config.appUrl))
  ) {
    item.cancel();
    log("download: cancelled (source is not the app origin)");
    return;
  }
  const filename = sanitizeFilename(item.getFilename());
  const chosen = deps.showSaveDialog(deps.joinPath(deps.downloadsDir, filename));
  if (!chosen) {
    item.cancel();
    log("download: cancelled by the user in the save dialog");
    return;
  }
  item.setSavePath(chosen);
  item.once("done", (_e, state) => {
    // Log the outcome and filename only — never the full path or URL.
    log(`download: ${state} (${filename})`);
  });
}

export function installDownloadHandler(session: SessionLike, deps: DownloadDeps): void {
  session.on("will-download", (_event, item) => {
    handleWillDownload(item, deps);
  });
}
