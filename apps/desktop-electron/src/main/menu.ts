import { app, BrowserWindow, dialog, Menu, shell } from "electron";
import {
  APP_DISPLAY_NAME,
  APP_NAME,
  APP_WEBSITE_URL,
  buildAboutMetadata,
} from "../shared/branding";
import { isExternalOpenAllowed } from "../shared/navigation";
import { shortcutFor, type ShellShortcutAction } from "../shared/shortcuts";

/**
 * TuGPT Desktop — native application menu and keyboard shortcuts.
 *
 * Every accelerator comes from the reviewed SHELL_SHORTCUTS catalog.
 * These are menu accelerators only, never globalShortcut registrations:
 * they work while TuGPT is focused and have no effect in other apps.
 * Commands are limited to navigation, zoom, and standard window/app
 * actions. There is no developer-tools, shell, filesystem or credential
 * command in this menu.
 */

function runWindowAction(
  getWindow: () => BrowserWindow | null,
  action: ShellShortcutAction,
): void {
  if (action === "quit") {
    app.quit();
    return;
  }
  const win = getWindow() ?? BrowserWindow.getFocusedWindow();
  if (!win || win.isDestroyed()) return;

  switch (action) {
    case "back":
      if (win.webContents.navigationHistory.canGoBack()) {
        win.webContents.navigationHistory.goBack();
      }
      break;
    case "forward":
      if (win.webContents.navigationHistory.canGoForward()) {
        win.webContents.navigationHistory.goForward();
      }
      break;
    case "reload":
      win.webContents.reload();
      break;
    case "force-reload":
      win.webContents.reloadIgnoringCache();
      break;
    case "zoom-in":
      win.webContents.setZoomLevel(win.webContents.getZoomLevel() + 0.5);
      break;
    case "zoom-out":
      win.webContents.setZoomLevel(win.webContents.getZoomLevel() - 0.5);
      break;
    case "zoom-reset":
      win.webContents.setZoomLevel(0);
      break;
    case "toggle-full-screen":
      win.setFullScreen(!win.isFullScreen());
      break;
    case "minimize":
      win.minimize();
      break;
    case "close-window":
      win.close();
      break;
  }
}

function item(
  getWindow: () => BrowserWindow | null,
  action: ShellShortcutAction,
): Electron.MenuItemConstructorOptions {
  const shortcut = shortcutFor(action);
  return {
    label: shortcut.label,
    accelerator: shortcut.accelerator,
    click: () => runWindowAction(getWindow, action),
  };
}

export function installApplicationMenu(getWindow: () => BrowserWindow | null): void {
  const about = buildAboutMetadata(app.getVersion());
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: APP_NAME,
      submenu: [
        {
          label: `About ${APP_DISPLAY_NAME}`,
          click: () => {
            void dialog.showMessageBox({
              type: "info",
              title: `About ${APP_DISPLAY_NAME}`,
              message: `${APP_DISPLAY_NAME} ${about.applicationVersion}`,
              detail: `${about.credits}\n${about.websiteURL}`,
            });
          },
        },
        {
          label: "TuGPT Website",
          click: () => {
            if (isExternalOpenAllowed(APP_WEBSITE_URL)) {
              void shell.openExternal(APP_WEBSITE_URL);
            }
          },
        },
        { type: "separator" },
        item(getWindow, "quit"),
      ],
    },
    {
      label: "Navigation",
      submenu: [
        item(getWindow, "back"),
        item(getWindow, "forward"),
        { type: "separator" },
        item(getWindow, "reload"),
        item(getWindow, "force-reload"),
      ],
    },
    {
      label: "View",
      submenu: [
        item(getWindow, "zoom-in"),
        item(getWindow, "zoom-out"),
        item(getWindow, "zoom-reset"),
        { type: "separator" },
        item(getWindow, "toggle-full-screen"),
      ],
    },
    {
      label: "Window",
      submenu: [item(getWindow, "minimize"), item(getWindow, "close-window")],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
