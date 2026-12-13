// Bundle the React fallback page into dist/renderer/fallback.js.
import { build } from "esbuild";
import { mkdir } from "node:fs/promises";

await mkdir("dist/renderer", { recursive: true });
await build({
  entryPoints: ["src/renderer/fallback.tsx"],
  outfile: "dist/renderer/fallback.js",
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2022",
  minify: false,
  sourcemap: false,
});
console.log("renderer fallback bundled -> dist/renderer/fallback.js");
