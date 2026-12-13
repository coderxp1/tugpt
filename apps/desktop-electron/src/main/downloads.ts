import { isDownloadAllowed } from "../shared/navigation";
import type { DesktopConfig } from "./config";

/**
 * TuGPT Desktop — download handling (D3).
 *
 * Electron-free by construction (session and dialog are injected) so
 * the policy is unit-testable. Behaviour:
 *  - Only downloads whose source URL is on the configured app origin
 *    proceed; anything else is cancelled before it touches disk.
 *  - The user chooses the destination through the OS save dialog
 *    (seeded with the server-provided filename, sanitized of any path
 *    separators) — the shell never writes to a renderer-chosen path.
 *  - Cancelling the dialog cancels the download.
 */

export interface DownloadItemLike {
  getURL: () => string;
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

/** Strip any directory components a server filename might smuggle in. */
export function sanitizeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\0-\x1f\x7f]/g, "").trim();
  return cleaned.length > 0 ? cleaned : "download";
}

export function handleWillDownload(
  item: DownloadItemLike,
  deps: DownloadDeps,
): void {
  const log = deps.log ?? (() => undefined);
  const url = item.getURL();
  if (!isDownloadAllowed(url, deps.config.appUrl)) {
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
