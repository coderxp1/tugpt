import { describe, expect, it, vi } from "vitest";
import {
  MAX_NOTIFICATION_BODY,
  MAX_NOTIFICATION_TITLE,
  sanitizeNotificationRequest,
} from "../src/shared/notifications";

const notificationInstances: Array<{
  options: { title: string; body: string };
  shown: boolean;
  click?: () => void;
  once: (event: string, listener: () => void) => void;
  show: () => void;
}> = [];

vi.mock("electron", () => ({
  app: { getVersion: () => "0.1.0-test" },
  shell: { openExternal: vi.fn(async () => undefined) },
  Notification: class {
    static isSupported(): boolean {
      return true;
    }
    options: { title: string; body: string };
    shown = false;
    click?: () => void;
    constructor(options: { title: string; body: string }) {
      this.options = options;
      notificationInstances.push(this);
    }
    once(event: string, listener: () => void): void {
      if (event === "click") this.click = listener;
    }
    show(): void {
      this.shown = true;
    }
  },
}));

import { IPC_CHANNELS } from "../src/shared/bridge";
import { createIpcHandlers } from "../src/main/ipc";

describe("sanitizeNotificationRequest", () => {
  it("normalizes whitespace and preserves plain text", () => {
    expect(
      sanitizeNotificationRequest({ title: "  Export\n ready  ", body: " Your  file is ready. " }),
    ).toEqual({ title: "Export ready", body: "Your file is ready." });
  });

  it("caps title and body without splitting into unbounded renderer text", () => {
    const result = sanitizeNotificationRequest({
      title: "t".repeat(MAX_NOTIFICATION_TITLE + 20),
      body: "b".repeat(MAX_NOTIFICATION_BODY + 20),
    });
    expect(result?.title).toHaveLength(MAX_NOTIFICATION_TITLE);
    expect(result?.title.endsWith("…")).toBe(true);
    expect(result?.body).toHaveLength(MAX_NOTIFICATION_BODY);
    expect(result?.body.endsWith("…")).toBe(true);
  });

  it("rejects malformed requests instead of accepting half of one", () => {
    expect(sanitizeNotificationRequest(null)).toBeNull();
    expect(sanitizeNotificationRequest({ title: 42 })).toBeNull();
    expect(sanitizeNotificationRequest({ title: "Ready", body: 42 })).toBeNull();
    expect(sanitizeNotificationRequest({ title: "   " })).toBeNull();
  });
});

describe("showNotification handler polish", () => {
  it("shows the sanitized notification and focuses on click", async () => {
    notificationInstances.length = 0;
    const onNotificationClick = vi.fn();
    const handler = createIpcHandlers({
      beginSignIn: async () => true,
      onNotificationClick,
    })[IPC_CHANNELS.showNotification];

    expect(await handler(null, { title: " Export  ready ", body: " Open  TuGPT. " })).toBe(true);
    expect(notificationInstances).toHaveLength(1);
    expect(notificationInstances[0].options).toEqual({
      title: "Export ready",
      body: "Open TuGPT.",
    });
    expect(notificationInstances[0].shown).toBe(true);
    notificationInstances[0].click?.();
    expect(onNotificationClick).toHaveBeenCalledTimes(1);
  });
});
