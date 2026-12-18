// Build the Windows STAGING NSIS installer (preparation).
//
// Mirrors scripts/dist-win-staging.mjs (the portable) for the `nsis`
// target of electron-builder.staging.yml: stamps the exact source
// commit into the packaged build identity (extraMetadata.tugpt.buildId,
// shown in the About dialog) and produces
// TuGPT-Setup-Staging-<version>-win-x64.exe, a per-user installer that
// registers the tugpt:// sign-in protocol, shortcuts and an uninstaller
// from the builder config.
//
// Unsigned: no certificate is configured anywhere in this path, and
// none may be added without the owner's explicit approval. Expect the
// SmartScreen first-run warning until signing exists.
//
// This script is READY TO RUN where the NSIS packaging step works:
// a Windows machine, or a host with Wine (electron-builder runs the
// NSIS step under Wine on Linux/macOS). It cannot complete in the
// Linux sandbox, which has no Wine — that is why only the portable
// artifact exists today. Run through pnpm
// (`pnpm dist:win:staging:installer`) so electron-builder is resolved
// from this package's node_modules/.bin.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// The builder config points win.icon at assets/icon.png, which is
// generated (scripts/make-icon.py) and not committed. Fail with the
// exact remediation instead of an obscure electron-builder error.
if (!existsSync(path.join(pkgRoot, "assets", "icon.png"))) {
  console.error(
    "dist-win-staging-installer: assets/icon.png is missing. " +
      "Generate it first: python3 scripts/make-icon.py (requires Pillow).",
  );
  process.exit(1);
}

let commit = "unknown";
try {
  commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: pkgRoot,
    encoding: "utf8",
  }).trim();
} catch {
  // Build identity falls back to "unknown"; the build itself proceeds.
}
const buildId = `${commit.slice(0, 12)}+staging`;
console.log(`dist-win-staging-installer: buildId=${buildId}`);

execFileSync(
  process.platform === "win32" ? "electron-builder.cmd" : "electron-builder",
  [
    "--win",
    "nsis",
    "--config",
    "electron-builder.staging.yml",
    `-c.extraMetadata.tugpt.buildId=${buildId}`,
  ],
  { cwd: pkgRoot, stdio: "inherit" },
);
