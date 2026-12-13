import { describe, expect, it } from "vitest";
import { DEFAULT_APP_URL, resolveConfig } from "../src/main/config";

describe("resolveConfig", () => {
  it("defaults to the loopback staging URL", () => {
    const config = resolveConfig({});
    expect(config.appUrl).toBe(new URL(DEFAULT_APP_URL).toString());
    expect(config.appOrigin).toBe("http://127.0.0.1:3002");
  });

  it("honours the TUGPT_DESKTOP_APP_URL override", () => {
    const config = resolveConfig({ TUGPT_DESKTOP_APP_URL: "https://staging.tugpt.pro" });
    expect(config.appOrigin).toBe("https://staging.tugpt.pro");
  });

  it("rejects invalid and non-http(s) URLs", () => {
    expect(() => resolveConfig({ TUGPT_DESKTOP_APP_URL: "not a url" })).toThrow();
    expect(() => resolveConfig({ TUGPT_DESKTOP_APP_URL: "file:///etc/passwd" })).toThrow();
  });
});
