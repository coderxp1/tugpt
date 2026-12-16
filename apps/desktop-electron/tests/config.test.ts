import { readFileSync } from "node:fs";
import { join } from "node:path";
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

  it("resolves the baked staging flavor with no environment variable", () => {
    const config = resolveConfig({}, { flavor: "staging", buildId: "abc123+staging" });
    expect(config.appUrl).toBe("https://staging.tugpt.pro/");
    expect(config.appOrigin).toBe("https://staging.tugpt.pro");
    expect(config.flavor).toBe("staging");
    expect(config.buildId).toBe("abc123+staging");
  });

  it("resolves the baked production flavor to the dashboard origin", () => {
    const config = resolveConfig({}, { flavor: "production" });
    expect(config.appOrigin).toBe("https://dashboard.tugpt.pro");
    expect(config.flavor).toBe("production");
  });

  it("a baked explicit appUrl wins over the flavor default", () => {
    const config = resolveConfig(
      {},
      { flavor: "staging", appUrl: "https://staging.tugpt.pro" },
    );
    expect(config.appOrigin).toBe("https://staging.tugpt.pro");
  });

  it("the environment override still wins over a baked flavor (dev convenience)", () => {
    const config = resolveConfig(
      { TUGPT_DESKTOP_APP_URL: "http://127.0.0.1:3002" },
      { flavor: "staging" },
    );
    expect(config.appOrigin).toBe("http://127.0.0.1:3002");
    expect(config.flavor).toBe("dev");
  });

  it("the staging builder config bakes the staging flavor and stays unsigned", () => {
    const yml = readFileSync(join(process.cwd(), "electron-builder.staging.yml"), "utf8");
    expect(yml).toContain("flavor: staging");
    expect(yml).toContain("appUrl: https://staging.tugpt.pro");
    expect(yml).toContain("TuGPT-Portable-Staging-");
    expect(yml).not.toContain("CSC_LINK");
    expect(yml).not.toContain("publish:");
  });

  it("ignores unusable baked values instead of failing startup", () => {
    const config = resolveConfig({}, { flavor: "nightly", buildId: "has spaces" });
    expect(config.appOrigin).toBe("http://127.0.0.1:3002");
    expect(config.flavor).toBe("dev");
    expect(config.buildId).toBeNull();
  });
});
