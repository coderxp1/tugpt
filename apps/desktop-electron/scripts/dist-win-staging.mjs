// Build the Windows STAGING portable preview.
//
// Stamps the exact source commit into the packaged build identity
// (extraMetadata.tugpt.buildId, shown in the About dialog) and builds
// only the portable target from electron-builder.staging.yml.
// Unsigned: no certificate is configured anywhere in this path.
// Run through pnpm (`pnpm dist:win:staging`) so electron-builder is
// resolved from this package's node_modules/.bin.
import { execFileSync } from "node:child_process";

let commit = "unknown";
try {
  commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
} catch {
  // Build identity falls back to "unknown"; the build itself proceeds.
}
const buildId = `${commit.slice(0, 12)}+staging`;
console.log(`dist-win-staging: buildId=${buildId}`);

execFileSync(
  process.platform === "win32" ? "electron-builder.cmd" : "electron-builder",
  [
    "--win",
    "portable",
    "--config",
    "electron-builder.staging.yml",
    `-c.extraMetadata.tugpt.buildId=${buildId}`,
  ],
  { stdio: "inherit" },
);
