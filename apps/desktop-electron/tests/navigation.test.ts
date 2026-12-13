import { describe, expect, it } from "vitest";
import {
  decideNavigation,
  isDownloadAllowed,
  isExternalOpenAllowed,
} from "../src/shared/navigation";

const APP = "http://127.0.0.1:3002";

describe("decideNavigation", () => {
  it("allows navigation inside the app origin", () => {
    expect(decideNavigation("http://127.0.0.1:3002/workspace", APP)).toEqual({
      action: "allow",
    });
    expect(decideNavigation("http://127.0.0.1:3002/auth/callback?code=x", APP)).toEqual({
      action: "allow",
    });
  });

  it("allows the local fallback page", () => {
    expect(decideNavigation("file:///app/dist/renderer/fallback.html", APP)).toEqual({
      action: "allow",
    });
  });

  it("with a fallback pathname, allows ONLY that page from disk", () => {
    const opts = { fallbackPathname: "/app/dist/renderer/fallback.html" };
    expect(
      decideNavigation("file:///app/dist/renderer/fallback.html?target=x", APP, opts),
    ).toEqual({ action: "allow" });
    // A dropped file (or any other local file) must never replace the app.
    expect(decideNavigation("file:///home/user/Downloads/evil.html", APP, opts).action).toBe(
      "deny",
    );
    expect(decideNavigation("file:///etc/passwd", APP, opts).action).toBe("deny");
  });

  it("sends allowlisted https identity-provider hosts to the system browser", () => {
    const d = decideNavigation("https://accounts.google.com/o/oauth2/auth", APP);
    expect(d.action).toBe("external");
    const m = decideNavigation("https://login.microsoftonline.com/common/oauth2/authorize", APP);
    expect(m.action).toBe("external");
  });

  it("denies non-allowlisted origins outright", () => {
    expect(decideNavigation("https://evil.example.com/phish", APP).action).toBe("deny");
    expect(decideNavigation("https://127.0.0.1:3002.evil.example.com/", APP).action).toBe(
      "deny",
    );
  });

  it("denies non-http(s) schemes and unparseable URLs", () => {
    expect(decideNavigation("javascript:alert(1)", APP).action).toBe("deny");
    expect(decideNavigation("data:text/html,<h1>x</h1>", APP).action).toBe("deny");
    expect(decideNavigation("not a url", APP).action).toBe("deny");
  });

  it("treats a different port on the same host as a different origin", () => {
    expect(decideNavigation("http://127.0.0.1:3001/", APP).action).toBe("deny");
  });

  it("respects a configured https staging origin", () => {
    const staging = "https://staging.tugpt.pro";
    expect(decideNavigation("https://staging.tugpt.pro/workspace", staging)).toEqual({
      action: "allow",
    });
    expect(decideNavigation("http://127.0.0.1:3002/workspace", staging).action).toBe(
      "deny",
    );
  });
});

describe("isDownloadAllowed", () => {
  it("allows downloads from the app origin only", () => {
    expect(isDownloadAllowed("http://127.0.0.1:3002/api/files/1", APP)).toBe(true);
    expect(isDownloadAllowed("https://127.0.0.1:3002/api/files/1", APP)).toBe(false);
    expect(isDownloadAllowed("http://127.0.0.1:3001/api/files/1", APP)).toBe(false);
    expect(isDownloadAllowed("https://evil.example.com/x.exe", APP)).toBe(false);
    expect(isDownloadAllowed("not a url", APP)).toBe(false);
  });
});

describe("isExternalOpenAllowed", () => {
  it("allows https on allowlisted hosts only", () => {
    expect(isExternalOpenAllowed("https://accounts.google.com/")).toBe(true);
    expect(isExternalOpenAllowed("http://accounts.google.com/")).toBe(false);
    expect(isExternalOpenAllowed("https://accounts.google.com.evil.example/")).toBe(false);
    expect(isExternalOpenAllowed("https://example.com/")).toBe(false);
    expect(isExternalOpenAllowed("not a url")).toBe(false);
  });
});
