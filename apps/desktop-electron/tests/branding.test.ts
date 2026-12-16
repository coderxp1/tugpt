import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  APP_COPYRIGHT,
  APP_DESCRIPTION,
  APP_DISPLAY_NAME,
  APP_ID,
  APP_NAME,
  APP_PUBLISHER,
  APP_WEBSITE_URL,
  buildAboutMetadata,
} from "../src/shared/branding";

// Package scripts and Vitest run with this package as the working
// directory (pnpm --filter does the same in CI).
const packageJson = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
  author?: { name?: string };
  description?: string;
  homepage?: string;
  version?: string;
};
const builderYml = readFileSync(join(process.cwd(), "electron-builder.yml"), "utf8");

describe("desktop branding", () => {
  it("uses one product identity across the shell and package metadata", () => {
    expect(APP_NAME).toBe("TuGPT");
    expect(APP_DISPLAY_NAME).toBe("TuGPT Desktop");
    expect(APP_ID).toBe("pro.tugpt.desktop");
    expect(APP_PUBLISHER).toBe("Paul-Hartmann GmbH");
    expect(packageJson.author?.name).toBe(APP_PUBLISHER);
    expect(packageJson.description).toBe(APP_DESCRIPTION);
    expect(packageJson.homepage).toBe(APP_WEBSITE_URL);
    expect(builderYml).toContain(`appId: ${APP_ID}`);
    expect(builderYml).toContain(`productName: ${APP_NAME}`);
    expect(builderYml).toContain(`copyright: ${APP_COPYRIGHT}`);
  });

  it("prepares macOS Intel and Apple silicon targets without signing claims", () => {
    expect(builderYml).toContain("target: dmg");
    expect(builderYml).toContain("target: zip");
    expect(builderYml).toContain("- x64");
    expect(builderYml).toContain("- arm64");
    expect(builderYml).toContain("gatekeeperAssess: false");
    expect(builderYml).not.toContain("notarize:");
    expect(builderYml).not.toContain("CSC_LINK");
  });

  it("builds About metadata from the packaged version and states unsigned status", () => {
    expect(buildAboutMetadata(" 0.1.0 ")).toEqual({
      applicationName: APP_NAME,
      applicationVersion: "0.1.0",
      version: "0.1.0",
      copyright: APP_COPYRIGHT,
      websiteURL: APP_WEBSITE_URL,
      credits: expect.stringContaining("Unsigned development build"),
    });
    expect(buildAboutMetadata("").applicationVersion).toBe("unknown");
    expect(packageJson.version).toBe("0.2.0");
  });

  it("includes the baked build identity in the About credits when present", () => {
    const about = buildAboutMetadata("0.2.0", "f06ea6fd473e+staging");
    expect(about.credits).toContain("Build: f06ea6fd473e+staging.");
    expect(buildAboutMetadata("0.2.0").credits).not.toContain("Build:");
    expect(buildAboutMetadata("0.2.0", "  ").credits).not.toContain("Build:");
  });

  it("keeps the company publisher off the fallback screen (legal metadata only)", () => {
    const fallback = readFileSync(join(process.cwd(), "src/renderer/fallback.tsx"), "utf8");
    expect(fallback).not.toContain(APP_PUBLISHER);
    expect(fallback).toContain(APP_DISPLAY_NAME);
  });
});
