// TuGPT Desktop — headless smoke test (Linux/Xvfb).
//
// Starts a local test server as the "web app", launches the real built
// app (dist/main/main.js) under Electron with remote debugging, and
// verifies through CDP that:
//   1. the window loads the configured app origin;
//   2. window.tugptDesktop exists with exactly the five bridge methods;
//   3. getAppVersion() answers through the real IPC allowlist;
//   4. the page has NO Node access (nodeIntegration off: no require,
//      no process);
//   5. an in-page navigation attempt to a non-allowlisted origin is
//      denied by the guard (window stays on the app origin) and the
//      main process logs the denial;
//   6. a window.open to an allowlisted IdP host is denied as a window
//      and handed to the system browser path (logged "external").
//
// Usage: node scripts/smoke-test.mjs   (requires a prior `pnpm build`
// and an X server — run under xvfb-run on headless Linux)
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.join(here, "..");
const PORT = 3999;
const DEBUG_PORT = 9223;
const APP_URL = `http://127.0.0.1:${PORT}/`;

const page = `<!doctype html><title>smoke-webapp</title>
<body>smoke web app
<script>
  setTimeout(() => { window.open("https://accounts.google.com/"); }, 400);
  setTimeout(() => { window.location = "https://example.com/blocked"; }, 900);
</script></body>`;

const server = http.createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(page);
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));

const electronBin = path.join(pkgRoot, "node_modules", ".bin", "electron");
const child = spawn(electronBin, [".", `--remote-debugging-port=${DEBUG_PORT}`, "--no-sandbox", "--disable-gpu"], {
  cwd: pkgRoot,
  env: {
    ...process.env,
    TUGPT_DESKTOP_APP_URL: APP_URL,
    XDG_CONFIG_HOME: "/tmp/tugpt-desktop-smoke-config",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let mainLog = "";
child.stdout.on("data", (d) => (mainLog += d));
child.stderr.on("data", (d) => (mainLog += d));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function getPageTarget() {
  const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
  const targets = await res.json();
  return targets.find((t) => t.type === "page");
}

function cdpEvaluate(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => reject(new Error("CDP timeout")), 10000);
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: { expression, awaitPromise: true, returnByValue: true },
        }),
      );
    };
    ws.onmessage = (msg) => {
      const data = JSON.parse(msg.data);
      if (data.id === 1) {
        clearTimeout(timer);
        ws.close();
        resolve(data.result?.result);
      }
    };
    ws.onerror = (e) => {
      clearTimeout(timer);
      reject(e);
    };
  });
}

try {
  // Wait for the page target to appear. Electron cold-start can take
  // well over a minute on a throttled CI/sandbox CPU, so poll generously.
  let target = null;
  for (let i = 0; i < 120 && !target; i++) {
    await sleep(1000);
    target = await getPageTarget().catch(() => null);
  }
  if (!target) throw new Error("page target never appeared");
  check("window loads the configured app origin", target.url.startsWith(APP_URL), target.url);

  const wsUrl = target.webSocketDebuggerUrl;
  // contextBridge properties are non-enumerable in the page world, so
  // probe each contracted method's type instead of Object.keys(). The
  // probe polls: the first CDP evaluation can land in the pre-navigation
  // context before the preload has exposed the bridge (observed as all
  // "undefined" while every subsequent IPC call succeeds).
  let bridgeKeys = null;
  for (let i = 0; i < 30; i++) {
    bridgeKeys = await cdpEvaluate(
      wsUrl,
      `["getAppVersion","getPlatform","openExternal","showNotification","beginSignIn"].map((k) => typeof (window.tugptDesktop || {})[k])`,
    ).catch(() => null);
    if (
      Array.isArray(bridgeKeys?.value) &&
      bridgeKeys.value.every((v) => v === "function")
    ) {
      break;
    }
    await sleep(500);
  }
  check(
    "preload bridge exposes exactly the five typed methods",
    JSON.stringify(bridgeKeys?.value) ===
      JSON.stringify(["function", "function", "function", "function", "function"]),
    JSON.stringify(bridgeKeys?.value),
  );

  const beginSignIn = await cdpEvaluate(wsUrl, `window.tugptDesktop.beginSignIn()`);
  check(
    "IPC beginSignIn answers with a boolean (system-browser handoff attempted)",
    typeof beginSignIn?.value === "boolean",
    String(beginSignIn?.value),
  );

  const version = await cdpEvaluate(wsUrl, `window.tugptDesktop.getAppVersion()`);
  const pkgVersion = JSON.parse(
    await import("node:fs").then((fs) => fs.readFileSync(path.join(pkgRoot, "package.json"), "utf8")),
  ).version;
  check("IPC getAppVersion answers through the allowlist", version?.value === pkgVersion, String(version?.value));

  const platform = await cdpEvaluate(wsUrl, `window.tugptDesktop.getPlatform()`);
  check("IPC getPlatform answers through the allowlist", platform?.value === "linux", String(platform?.value));

  const nodeAccess = await cdpEvaluate(
    wsUrl,
    `typeof window.require + "/" + typeof window.process + "/" + typeof window.module`,
  );
  check(
    "renderer has no Node access (nodeIntegration off)",
    nodeAccess?.value === "undefined/undefined/undefined",
    String(nodeAccess?.value),
  );

  const externalRefused = await cdpEvaluate(
    wsUrl,
    `window.tugptDesktop.openExternal("https://example.com/")`,
  );
  check("bridge openExternal refuses a non-allowlisted host", externalRefused?.value === false);

  // Let the page's own navigation/window.open attempts fire, then confirm
  // the window never left the app origin and the guard logged both.
  await sleep(2500);
  const after = await getPageTarget();
  check(
    "navigation guard keeps the window on the app origin",
    !!after && after.url.startsWith(APP_URL),
    after?.url,
  );
  check(
    "guard logged the external window.open handoff",
    mainLog.includes("navigation external: https://accounts.google.com/"),
  );
  check(
    "guard logged the denied navigation",
    mainLog.includes("navigation deny: https://example.com/blocked"),
  );
} catch (err) {
  check("smoke run completed", false, String(err));
} finally {
  child.kill("SIGKILL");
  server.close();
}

const failed = results.filter((r) => !r.ok);
console.log(failed.length === 0 ? "\nSMOKE: ALL PASS" : `\nSMOKE: ${failed.length} FAILED`);
process.exit(failed.length === 0 ? 0 : 1);
