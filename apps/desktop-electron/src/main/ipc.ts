import { app, shell, Notification } from "electron";
import {
  IPC_CHANNELS,
  isAllowedChannel,
  type IpcChannel,
  type NotificationRequest,
} from "../shared/bridge";
import { isExternalOpenAllowed } from "../shared/navigation";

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
}

const MAX_NOTIFICATION_TITLE = 120;
const MAX_NOTIFICATION_BODY = 400;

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
      const request = args[0] as Partial<NotificationRequest> | undefined;
      const title = asString(request?.title)?.slice(0, MAX_NOTIFICATION_TITLE);
      const body = asString(request?.body)?.slice(0, MAX_NOTIFICATION_BODY);
      if (!title || !Notification.isSupported()) return false;
      new Notification({ title, body: body ?? "" }).show();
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
