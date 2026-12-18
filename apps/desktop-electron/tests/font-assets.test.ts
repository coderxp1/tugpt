import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Hard constraint (owner direction, 2026-12-16): the disputed
 * ManyChat Gravity and Rooftop font assets must never be distributed
 * in a desktop build. The shell renders the hosted web UI, which
 * brings its own fonts from the app origin at runtime; the shell's
 * one native surface (the fallback page) uses the design-token font
 * STACKS with system fallbacks and embeds no font files. This test
 * makes the constraint mechanical: no font file may exist anywhere in
 * the package's sources, and the builder configs' artifact whitelist
 * may only ever ship dist/** and package.json, so nothing else can
 * leak into a packaged artifact either.
 */
const pkgRoot = path.join(__dirname, "..");
const FONT_EXTENSIONS = [".woff", ".woff2", ".ttf", ".otf", ".eot"];

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full));
    else out.push(full);
  }
  return out;
}

describe("desktop package font-asset constraint", () => {
  it("contains no font files in its sources, scripts or assets", () => {
    const offenders: string[] = [];
    for (const sub of ["src", "scripts", "assets"]) {
      let files: string[] = [];
      try {
        files = collectFiles(path.join(pkgRoot, sub));
      } catch {
        files = []; // assets/ is generated locally and may be absent
      }
      for (const file of files) {
        if (FONT_EXTENSIONS.some((ext) => file.toLowerCase().endsWith(ext))) {
          offenders.push(path.relative(pkgRoot, file));
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("ships only dist/** and package.json in both builder configs", () => {
    for (const config of ["electron-builder.yml", "electron-builder.staging.yml"]) {
      const text = readFileSync(path.join(pkgRoot, config), "utf8");
      const filesBlock = text.match(/^files:\n((?:\s+- .*\n)+)/m);
      expect(filesBlock, `${config} has a files whitelist`).not.toBeNull();
      const entries = [...filesBlock![1].matchAll(/^\s+- (.+)$/gm)].map((m) => m[1].trim());
      expect(entries).toEqual(["dist/**", "package.json"]);
    }
  });
});
