import { app, BrowserWindow, dialog, ipcMain, session, shell } from "electron";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import { resolveConfig, type DesktopConfig } from "./config";
import { createIpcHandlers, registerIpcHandlers } from "./ipc";
import { createAuthController, type AuthController } from "./auth";
import { installDownloadHandler } from "./downloads";
import { decideNavigation } from "../shared/navigation";
import { isPermissionAllowed } from "../shared/permissions";
import { DESKTOP_PROTOCOL, findDeepLink } from "../shared/auth";

/**
 * TuGPT Desktop — main process.
 *
 * A secure shell around the TuGPT web application: the window loads the
 * configured web-app URL and nothing else. The web app owns sign-in,
 * organizations, conversations and integrations; its cookies live in
 * the default (disk-persistent) Electron session, so a conversation
 * started on web continues here against the same backend with no second
 * auth system, and the session survives app restarts until the web app
 * itself signs the user out.
 *
 * Security posture (paul's D1 specification, extended by D2/D3):
 *  - contextIsolation: true, nodeIntegration: false, sandbox: true
 *  - webSecurity on, no insecure content, no shell execution surface
 *  - navigation guard on will-navigate / will-redirect / window-open:
 *    only the app origin renders in-window; allowlisted https hosts go
 *    to the system browser; everything else is denied — including
 *    arbitrary file: URLs (a dropped file must reach the web app's own
 *    drop handlers, never replace the app); only the shell's own
 *    fallback page may render from disk
 *  - page permission requests denied by default; the single reviewed
 *    exception is `notifications` (the standard HTML5 Notification
 *    path, D3 — see shared/permissions.ts)
 *  - downloads only from the app origin, always via the OS save dialog
 *  - sign-in (D2) happens in the SYSTEM browser; the shell receives a
 *    one-time code through the registered tugpt:// callback, validates
 *    it (state, freshness, single use) and hands it to the web app by
 *    navigation — the desktop layer never handles a token or password
 *  - the only IPC surface is the typed preload bridge (see ipc.ts)
 */

const FALLBACK_PAGE = path.join(__dirname, "..", "renderer", "fallback.html");
const FALLBACK_PATHNAME = pathToFileURL(FALLBACK_PAGE).pathname;

// Register the tugpt:// deep-link protocol for the D2 sign-in callback.
// In a packaged app the OS registration ships via electron-builder's
// `protocols` block; setAsDefaultProtocolClient covers development runs
// and per-user registration where the installer did not.
if (process.defaultApp && process.argv.length >= 2) {
  app.setAsDefaultProtocolClient(DESKTOP_PROTOCOL, process.execPath, [
    path.resolve(process.argv[1]),
  ]);
} else {
  app.setAsDefaultProtocolClient(DESKTOP_PROTOCOL);
}

// Refuse second instances so session/cookie state stays singular; a
// deep link that launched the second instance is forwarded instead.
const gotSingleInstanceLock = app.requestSingleInstanceLock();

let mainWindow: BrowserWindow | null = null;
let auth: AuthController | null = null;

function focusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

function handleDeepLink(rawUrl: string): void {
  focusMainWindow();
  auth?.handleDeepLink(rawUrl);
}

function attachNavigationGuard(win: BrowserWindow, config: DesktopConfig): void {
  const guard = (rawUrl: string): void => {
    const decision = decideNavigation(rawUrl, config.appUrl, {
      fallbackPathname: FALLBACK_PATHNAME,
    });
    // Decision log: the shell's only navigation audit trail (no URLs with
    // credentials are ever loaded in-window; external URLs are the web
    // app's own outbound links).
    console.log(`[tugpt-desktop] navigation ${decision.action}: ${rawUrl}`);
    if (decision.action === "external") {
      void shell.openExternal(decision.url);
    }
  };

  win.webContents.on("will-navigate", (event, url) => {
    if (
      decideNavigation(url, config.appUrl, { fallbackPathname: FALLBACK_PATHNAME })
        .action !== "allow"
    ) {
      event.preventDefault();
      guard(url);
    }
  });

  win.webContents.on("will-redirect", (event, url) => {
    if (
      decideNavigation(url, config.appUrl, { fallbackPathname: FALLBACK_PATHNAME })
        .action !== "allow"
    ) {
      event.preventDefault();
      guard(url);
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    guard(url);
    return { action: "deny" };
  });
}

function createWindow(config: DesktopConfig): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: "TuGPT",
    icon: path.join(__dirname, "..", "..", "assets", "icon.png"),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });
  mainWindow = win;
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });

  attachNavigationGuard(win, config);

  let retryTimer: NodeJS.Timeout | null = null;
  win.webContents.on("did-fail-load", (_event, errorCode, _desc, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 /* ERR_ABORTED */) return;
    if (validatedURL.startsWith("file:")) return;
    void win.loadFile(FALLBACK_PAGE, {
      query: { target: config.appUrl, error: String(errorCode) },
    });
    // Bounded auto-retry: the staging web app may still be starting.
    retryTimer = setTimeout(() => {
      if (!win.isDestroyed()) void win.loadURL(config.appUrl);
    }, 5000);
  });
  win.webContents.on("did-finish-load", () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  });

  void win.loadURL(config.appUrl);
  return win;
}

function hardenSession(config: DesktopConfig): void {
  // Permission policy: denied by default; only `notifications` (the
  // HTML5 Notification path) is granted — see shared/permissions.ts.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(isPermissionAllowed(permission));
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
    return isPermissionAllowed(permission);
  });

  installDownloadHandler(session.defaultSession, {
    config,
    downloadsDir: app.getPath("downloads"),
    joinPath: (dir, name) => path.join(dir, name),
    showSaveDialog: (defaultPath) => {
      const result = dialog.showSaveDialogSync({ defaultPath });
      return result; // string | undefined
    },
    log: (message) => console.log(`[tugpt-desktop] ${message}`),
  });
}

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    focusMainWindow();
    const link = findDeepLink(argv);
    if (link) handleDeepLink(link);
  });

  // macOS delivers deep links here (and the app may not be running yet;
  // the event is buffered by Electron until a listener attaches).
  app.on("open-url", (event, url) => {
    event.preventDefault();
    handleDeepLink(url);
  });

  app.whenReady().then(() => {
    const config = resolveConfig(process.env);
    hardenSession(config);

    auth = createAuthController({
      config,
      openExternal: (url) => shell.openExternal(url),
      loadInWindow: (url) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          void mainWindow.loadURL(url);
        }
      },
      randomBytes: (n) => randomBytes(n),
      log: (message) => console.log(`[tugpt-desktop] ${message}`),
    });

    registerIpcHandlers(ipcMain, createIpcHandlers({ beginSignIn: auth.beginSignIn }));
    createWindow(config);

    // Cold start via deep link (Windows/Linux): the OS may have
    // launched us with the callback as an argument.
    const coldLink = findDeepLink(process.argv);
    if (coldLink) handleDeepLink(coldLink);

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow(config);
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
