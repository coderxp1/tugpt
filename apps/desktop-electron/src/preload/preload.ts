import { contextBridge, ipcRenderer } from "electron";
import { IPC_CHANNELS, type TugptDesktopBridge } from "../shared/bridge";

/**
 * TuGPT Desktop — preload bridge.
 *
 * Runs in the isolated preload context (the window has contextIsolation
 * on, nodeIntegration off and the sandbox on). Exposes exactly the typed
 * bridge contract — nothing else. No Node APIs, no ipcRenderer object,
 * no filesystem or shell surface reaches the page.
 *
 * Build note: this file is bundled by esbuild into a single
 * dist/preload/preload.js (scripts/bundle-preload.mjs). Sandboxed
 * preloads cannot require relative files, so the shared contract must
 * be inlined — never emit this file with plain tsc.
 */
const bridge: TugptDesktopBridge = {
  getAppVersion: () => ipcRenderer.invoke(IPC_CHANNELS.getAppVersion),
  getPlatform: () => ipcRenderer.invoke(IPC_CHANNELS.getPlatform),
  openExternal: (url: string) => ipcRenderer.invoke(IPC_CHANNELS.openExternal, url),
  showNotification: (request) =>
    ipcRenderer.invoke(IPC_CHANNELS.showNotification, request),
  beginSignIn: () => ipcRenderer.invoke(IPC_CHANNELS.beginSignIn),
};

contextBridge.exposeInMainWorld("tugptDesktop", bridge);
