/**
 * TuGPT Desktop — typed IPC bridge contract.
 *
 * This module is the single source of truth for what the renderer may ask
 * the main process to do. The preload script exposes exactly the surface
 * declared here, and the main process registers handlers for exactly the
 * channels declared here. Anything else is rejected.
 *
 * The bridge deliberately exposes NO filesystem, shell, credential or
 * token surface. Authentication is owned by the TuGPT web application
 * (its own cookies inside the Electron session); the desktop shell never
 * sees, stores or transmits a credential.
 */

export const IPC_CHANNELS = {
  getAppVersion: "tugpt:get-app-version",
  getPlatform: "tugpt:get-platform",
  openExternal: "tugpt:open-external",
  showNotification: "tugpt:show-notification",
  beginSignIn: "tugpt:begin-sign-in",
} as const;

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

export const ALL_IPC_CHANNELS: readonly IpcChannel[] = Object.values(IPC_CHANNELS);

export function isAllowedChannel(channel: string): channel is IpcChannel {
  return (ALL_IPC_CHANNELS as readonly string[]).includes(channel);
}

export interface NotificationRequest {
  title: string;
  body: string;
}

/** The exact API surface exposed to the renderer as `window.tugptDesktop`. */
export interface TugptDesktopBridge {
  /** Desktop shell version (not a web-app or account identifier). */
  getAppVersion(): Promise<string>;
  /** OS platform of the shell, e.g. "win32" | "darwin" | "linux". */
  getPlatform(): Promise<string>;
  /**
   * Ask the OS to open a URL in the system browser. The main process only
   * honours https URLs whose host is on the external-open allowlist;
   * anything else is refused and resolves to false.
   */
  openExternal(url: string): Promise<boolean>;
  /** Show an OS notification. Title/body are length-capped by the main process. */
  showNotification(request: NotificationRequest): Promise<boolean>;
  /**
   * Begin system-browser sign-in (D2). Takes NO arguments on purpose:
   * the main process constructs the sign-in URL itself from the shell
   * configuration and a fresh random state nonce, then opens it in the
   * system browser. The renderer cannot influence the destination, and
   * no credential or token ever crosses this bridge in either direction.
   * Resolves false when the browser could not be opened.
   */
  beginSignIn(): Promise<boolean>;
}
