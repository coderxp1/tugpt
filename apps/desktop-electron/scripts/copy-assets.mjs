// Copy static renderer assets next to the bundled script.
import { copyFile, mkdir } from "node:fs/promises";

await mkdir("dist/renderer", { recursive: true });
await copyFile("src/renderer/fallback.html", "dist/renderer/fallback.html");
console.log("renderer assets copied -> dist/renderer/");
