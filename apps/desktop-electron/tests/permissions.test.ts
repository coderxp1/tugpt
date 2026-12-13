import { describe, expect, it } from "vitest";
import { isPermissionAllowed } from "../src/shared/permissions";

describe("isPermissionAllowed", () => {
  it("allows only notifications (the HTML5 Notification path)", () => {
    expect(isPermissionAllowed("notifications")).toBe(true);
  });

  it("denies every device/sensor/data permission by default", () => {
    for (const p of [
      "media",
      "geolocation",
      "midi",
      "sensors",
      "clipboard-read",
      "clipboard-sanitized-write",
      "fullscreen",
      "pointerLock",
      "unknown-permission",
      "",
    ]) {
      expect(isPermissionAllowed(p)).toBe(false);
    }
  });
});
