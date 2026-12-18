import { app, BrowserWindow, dialog, ipcMain, session, shell } from "electron";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { resolveConfig, type DesktopConfig } from "./config";
import type { BakedBuildConfig } from "../shared/buildFlavor";
import { createIpcHandlers, registerIpcHandlers } from "./ipc";
import { createAuthController, type AuthController } from "./auth";
import { createRedemptionClient, type FetchResponseLike } from "./redemption";
import { installDownloadHandler } from "./downloads";
import { installApplicationMenu } from "./menu";
import { APP_ID, APP_NAME, buildAboutMetadata } from "../shared/branding";
import { decideNavigation } from "../shared/navigation";
import { retryDelayMs } from "../shared/loadRecovery";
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
 *    one-time code through the registered tugpt:// callback (code +
 *    state only), validates it (state, single use) and redeems it
 *    from this process via a protected HTTPS POST whose body carries
 *    the PKCE verifier — the verifier never appears in any URL,
 *    navigation or log; the desktop layer never handles a token or
 *    password
 *  - the only IPC surface is the typed preload bridge (see ipc.ts)
 */

app.setName(APP_NAME);
if (process.platform === "win32") {
  // Stable Windows identity so notifications and taskbar grouping stay
  // attached to TuGPT rather than to a generic Electron host.
  app.setAppUserModelId(APP_ID);
}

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

/**
 * Read the build flavor baked into the packaged package.json by
 * electron-builder's extraMetadata (the `tugpt` key). Unpackaged runs
 * have no such key and resolve to the dev flavor. Any read or parse
 * failure resolves to no baked config — never a startup failure.
 */
function readBakedBuildConfig(): BakedBuildConfig {
  try {
    const raw = fs.readFileSync(path.join(app.getAppPath(), "package.json"), "utf8");
    const pkg = JSON.parse(raw) as { tugpt?: BakedBuildConfig };
    return pkg.tugpt ?? {};
  } catch {
    return {};
  }
}

/**
 * Navigation log lines must never carry query values on auth paths.
 * The redemption design keeps every secret out of URLs entirely
 * (verifier in a POST body, code in the deep link only); this
 * redaction stays as defense in depth for the auth routes.
 */
function redactedForLog(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (url.pathname.startsWith("/auth/")) return `${url.origin}${url.pathname}`;
    return rawUrl;
  } catch {
    return rawUrl;
  }
}

function focusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

function handleDeepLink(rawUrl: string): void {
  focusMainWindow();
  void auth?.handleDeepLink(rawUrl);
}

function attachNavigationGuard(win: BrowserWindow, config: DesktopConfig): void {
  const guard = (rawUrl: string): void => {
    const decision = decideNavigation(rawUrl, config.appUrl, {
      fallbackPathname: FALLBACK_PATHNAME,
    });
    // Decision log: the shell's only navigation audit trail (no URLs with
    // credentials are ever loaded in-window; external URLs are the web
    // app's own outbound links).
    console.log(`[tugpt-desktop] navigation ${decision.action}: ${redactedForLog(rawUrl)}`);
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
    title: APP_NAME,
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

  // Load recovery (policy in shared/loadRecovery.ts): consecutive
  // failures drive an exponential-backoff retry, and the fallback page
  // is told the error code and attempt count so it can show the state
  // that matches the failure. The failure count — and any pending
  // retry — resets only when a navigation actually COMMITS
  // (did-navigate to a non-file URL). did-finish-load cannot be used
  // for this: Chromium fires it for the failed load's error page (with
  // the failed URL current) and for the fallback page itself, so
  // resetting there cancels the very retry the fallback is announcing.
  // That was the pre-existing behaviour's defect — its fixed 5-second
  // retry was cleared by the error page's did-finish-load moments
  // after being scheduled, so automatic recovery never fired and the
  // user was left on a static page (verified by event tracing and by
  // a runtime probe against the built shell).
  let consecutiveLoadFailures = 0;
  let retryTimer: NodeJS.Timeout | null = null;
  const clearRetryTimer = (): void => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };
  win.webContents.on("did-fail-load", (_event, errorCode, _desc, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 /* ERR_ABORTED */) return;
    if (validatedURL.startsWith("file:")) return;
    consecutiveLoadFailures += 1;
    const attempt = consecutiveLoadFailures;
    void win.loadFile(FALLBACK_PAGE, {
      query: { target: config.appUrl, error: String(errorCode), attempt: String(attempt) },
    });
    clearRetryTimer();
    const delay = retryDelayMs(attempt);
    if (delay !== null) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!win.isDestroyed()) void win.loadURL(config.appUrl);
      }, delay);
    }
  });
  win.webContents.on("did-navigate", (_event, url) => {
    if (url.startsWith("file:")) return;
    consecutiveLoadFailures = 0;
    clearRetryTimer();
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
    const config = resolveConfig(process.env, readBakedBuildConfig());
    hardenSession(config);

    // Addendum v2: the redemption POST is issued through the window
    // session's own fetch, so the response's Set-Cookie lands in
    // that session's cookie jar — a fetch outside the session would
    // not persist the session cookie where the window can use it.
    const redemption = createRedemptionClient({
      appOrigin: config.appOrigin,
      fetchFn: async (url, init) =>
        (await session.defaultSession.fetch(url, init)) as unknown as FetchResponseLike,
    });

    auth = createAuthController({
      config,
      openExternal: (url) => shell.openExternal(url),
      loadInWindow: (url) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          void mainWindow.loadURL(url);
        }
      },
      postRedemption: (body) => redemption.redeem(body),
      // Second, idempotent path: the session jar already received
      // the cookie via session.fetch; explicitly setting any cookie
      // the response also exposed keeps the transfer certain.
      applySessionCookies: async (cookies) => {
        for (const cookie of cookies) {
          await session.defaultSession.cookies.set({
            url: `${config.appOrigin}${cookie.path}`,
            name: cookie.name,
            value: cookie.value,
            path: cookie.path,
            secure: cookie.secure,
            httpOnly: cookie.httpOnly,
            expirationDate: cookie.expirationDate,
            sameSite: cookie.sameSite,
          });
        }
      },
      randomBytes: (n) => randomBytes(n),
      sha256Base64Url: (input) =>
        createHash("sha256").update(input, "utf8").digest("base64url"),
      log: (message) => console.log(`[tugpt-desktop] ${message}`),
    });

    app.setAboutPanelOptions(buildAboutMetadata(app.getVersion(), config.buildId));
    registerIpcHandlers(
      ipcMain,
      createIpcHandlers({
        beginSignIn: auth.beginSignIn,
        onNotificationClick: focusMainWindow,
      }),
    );
    installApplicationMenu(() => mainWindow);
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
