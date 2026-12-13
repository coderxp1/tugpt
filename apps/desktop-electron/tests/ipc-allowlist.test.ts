import { describe, expect, it, vi } from "vitest";
import {
  ALL_IPC_CHANNELS,
  IPC_CHANNELS,
  isAllowedChannel,
} from "../src/shared/bridge";

// electron is not available in the unit-test environment; stub the parts
// ipc.ts touches at module scope of the handlers.
vi.mock("electron", () => ({
  app: { getVersion: () => "0.1.0-test" },
  shell: { openExternal: vi.fn(async () => undefined) },
  Notification: class {
    static isSupported(): boolean {
      return false;
    }
    show(): void {}
  },
}));

import { createIpcHandlers, registerIpcHandlers } from "../src/main/ipc";

const EXPECTED_CHANNELS = [
  "tugpt:get-app-version",
  "tugpt:get-platform",
  "tugpt:open-external",
  "tugpt:show-notification",
  "tugpt:begin-sign-in",
].sort();

describe("IPC allowlist", () => {
  it("contains exactly the five bridge channels", () => {
    expect([...ALL_IPC_CHANNELS].sort()).toEqual(EXPECTED_CHANNELS);
  });

  it("recognises allowlisted channels and rejects everything else", () => {
    for (const channel of ALL_IPC_CHANNELS) {
      expect(isAllowedChannel(channel)).toBe(true);
    }
    expect(isAllowedChannel("tugpt:read-file")).toBe(false);
    expect(isAllowedChannel("tugpt:exec")).toBe(false);
    expect(isAllowedChannel("tugpt:get-session-token")).toBe(false);
    expect(isAllowedChannel("shell:open")).toBe(false);
    expect(isAllowedChannel("")).toBe(false);
  });

  it("has a handler for every allowlisted channel and no others", () => {
    const handlers = createIpcHandlers({ beginSignIn: async () => true });
    expect(Object.keys(handlers).sort()).toEqual(EXPECTED_CHANNELS);
  });

  it("registers exactly the allowlisted channels", () => {
    const registered: string[] = [];
    registerIpcHandlers(
      {
        handle: (channel) => {
          registered.push(channel);
        },
      },
      createIpcHandlers({ beginSignIn: async () => true }),
    );
    expect(registered.sort()).toEqual(EXPECTED_CHANNELS);
  });

  it("getAppVersion / getPlatform handlers answer from the shell", async () => {
    const handlers = createIpcHandlers({ beginSignIn: async () => true });
    expect(await handlers[IPC_CHANNELS.getAppVersion](null)).toBe("0.1.0-test");
    expect(await handlers[IPC_CHANNELS.getPlatform](null)).toBe(process.platform);
  });

  it("openExternal refuses non-allowlisted and non-https URLs", async () => {
    const handler = createIpcHandlers({ beginSignIn: async () => true })[
      IPC_CHANNELS.openExternal
    ];
    expect(await handler(null, "https://example.com/")).toBe(false);
    expect(await handler(null, "http://accounts.google.com/")).toBe(false);
    expect(await handler(null, 42)).toBe(false);
    expect(await handler(null, "https://accounts.google.com/")).toBe(true);
  });

  it("showNotification refuses malformed requests", async () => {
    const handler = createIpcHandlers({ beginSignIn: async () => true })[
      IPC_CHANNELS.showNotification
    ];
    expect(await handler(null, null)).toBe(false);
    expect(await handler(null, { title: 7 })).toBe(false);
    // Notification unsupported in the stub -> false, never a throw.
    expect(await handler(null, { title: "Hi", body: "there" })).toBe(false);
  });

  it("beginSignIn delegates to the injected flow and reads NO renderer arguments", async () => {
    const beginSignIn = vi.fn(async () => true);
    const handler = createIpcHandlers({ beginSignIn })[IPC_CHANNELS.beginSignIn];
    // Even a hostile renderer passing a URL must be ignored: the main
    // process constructs the sign-in destination itself.
    expect(await handler(null, "https://evil.example.com/auth")).toBe(true);
    expect(beginSignIn).toHaveBeenCalledTimes(1);
    expect(beginSignIn).toHaveBeenCalledWith();
  });
});
