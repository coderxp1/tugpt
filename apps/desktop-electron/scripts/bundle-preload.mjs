// Bundle the preload script into a single dist/preload/preload.js.
//
// This must be ONE file: sandboxed preload scripts may only require a
// small allowlist of built-in modules ('electron', 'events', 'timers',
// 'url') and cannot require relative files — a tsc-emitted preload that
// requires ../shared/bridge would throw at load and the bridge would
// never be exposed. esbuild inlines the shared bridge contract instead.
import { build } from "esbuild";
import { mkdir } from "node:fs/promises";

await mkdir("dist/preload", { recursive: true });
await build({
  entryPoints: ["src/preload/preload.ts"],
  outfile: "dist/preload/preload.js",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "es2022",
  external: ["electron"],
  sourcemap: false,
});
console.log("preload bundled -> dist/preload/preload.js");
