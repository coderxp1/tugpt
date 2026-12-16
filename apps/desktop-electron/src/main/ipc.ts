import { app, shell, Notification } from "electron";
import {
  IPC_CHANNELS,
  isAllowedChannel,
  type IpcChannel,
} from "../shared/bridge";
import { isExternalOpenAllowed } from "../shared/navigation";
import { sanitizeNotificationRequest } from "../shared/notifications";

/**
 * TuGPT Desktop — IPC registration.
 *
 * Handlers exist for exactly the channels in the bridge contract. The
 * registrar refuses to register anything else, and every handler
 * validates its arguments in the main process (the renderer is never
 * trusted, including our own web app).
 */

export interface IpcMainLike {
  handle: (
    channel: string,
    listener: (event: unknown, ...args: unknown[]) => unknown,
  ) => void;
}

/** Effects the shell injects into the handler set (D2 sign-in). */
export interface IpcDeps {
  /** Start the system-browser sign-in flow (see main/auth.ts). */
  beginSignIn: () => Promise<boolean>;
  /** Focus the main window when the user activates a notification. */
  onNotificationClick?: () => void;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export type IpcHandlers = Record<
  IpcChannel,
  (event: unknown, ...args: unknown[]) => unknown
>;

export function createIpcHandlers(deps: IpcDeps): IpcHandlers {
  return {
    [IPC_CHANNELS.getAppVersion]: () => app.getVersion(),

    [IPC_CHANNELS.getPlatform]: () => process.platform,

    [IPC_CHANNELS.openExternal]: async (_event, ...args) => {
      const url = asString(args[0]);
      if (!url || !isExternalOpenAllowed(url)) return false;
      await shell.openExternal(url);
      return true;
    },

    [IPC_CHANNELS.showNotification]: (_event, ...args) => {
      const request = sanitizeNotificationRequest(args[0]);
      if (!request || !Notification.isSupported()) return false;
      const notification = new Notification({
        title: request.title,
        body: request.body,
      });
      // Activating a notification should return the user to TuGPT, not
      // merely dismiss the banner. The callback is main-process owned;
      // no new IPC channel or renderer argument is involved.
      const maybeNotification = notification as typeof notification & {
        once?: (event: "click", listener: () => void) => void;
      };
      if (deps.onNotificationClick && typeof maybeNotification.once === "function") {
        maybeNotification.once("click", deps.onNotificationClick);
      }
      notification.show();
      return true;
    },

    // D2: no renderer-supplied arguments are read at all — the main
    // process builds the sign-in URL from its own configuration.
    [IPC_CHANNELS.beginSignIn]: async () => deps.beginSignIn(),
  };
}

/** Register exactly the allowlisted handlers; throws on any other channel. */
export function registerIpcHandlers(ipcMain: IpcMainLike, handlers: IpcHandlers): void {
  for (const [channel, handler] of Object.entries(handlers)) {
    if (!isAllowedChannel(channel)) {
      throw new Error(`Refusing to register non-allowlisted IPC channel: ${channel}`);
    }
    ipcMain.handle(channel, handler);
  }
}
