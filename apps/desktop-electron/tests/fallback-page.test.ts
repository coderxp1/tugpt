import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The fallback page is the shell's one native surface, so it is held to
 * the shared design-token system (apps/web/src/styles/design-tokens.css)
 * by pin: the values below are the token values for the dark surface
 * the page renders, and the deviating pre-token values must never come
 * back. The page cannot load the token stylesheet (it is shown
 * precisely when the web app is unreachable), so its inline copy of
 * the values is what this test guards.
 */
const html = readFileSync(
  path.join(__dirname, "..", "src", "renderer", "fallback.html"),
  "utf8",
);

describe("fallback page design tokens", () => {
  it("uses the token values for the dark surface", () => {
    for (const value of [
      "#0f0f0f", // --tugpt-ink-deep (page background)
      "#171715", // --tugpt-ink (button text)
      "#fff100", // --tugpt-yellow-signal (dark-surface accent)
      "#ffe436", // --tugpt-yellow (primary button + focus ring on dark)
      "#ffed78", // --tugpt-yellow-hover
      "#f4f4ef", // --tugpt-text-on-dark
      "#8d8f8a", // --tugpt-text-muted-on-dark
    ]) {
      expect(html).toContain(value);
    }
  });

  it("uses the token font stacks", () => {
    expect(html).toContain("'Gravity'"); // --tugpt-font-display
    expect(html).toContain("'Rooftop'"); // --tugpt-font-body
    expect(html).toContain("'Cofo'"); // --tugpt-font-mono
  });

  it("never brings back the pre-token deviating values", () => {
    for (const deviating of ["#101014", "#f5c518", "#f5f2e8", "#b9b4a4", "system-ui"]) {
      expect(html).not.toContain(deviating);
    }
  });

  it("keeps the strict CSP unchanged", () => {
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("script-src 'self'");
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
  });
});
