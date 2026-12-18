# TuGPT Desktop (Electron)

TuGPT's own desktop application: a secure Electron shell around the
TuGPT web application. It uses the **same** backend, authentication,
organizations, conversations and integrations as the web app — there is
no second database, auth system or token store. Sign-in is the web
app's own flow; its cookies live in the Electron session, so work
started in the browser continues in the desktop app.

> This package is the desktop product. The historical `apps/desktop`
> Tauri placeholder is a different, unrelated experiment and is not
> built on here.

## Status

- **D1 — Foundation:** branded window, secure shell, navigation guard,
  typed IPC bridge, offline fallback page, packaging configuration.
- **D2 — Authentication (shell complete, live round trip gated on
  staging):** system-browser sign-in — the shell opens the web app's
  `/auth/desktop` page in the system browser and receives a one-time
  code back through the registered `tugpt://auth/callback` deep link
  (state-validated, single-use, 5-minute TTL), then hands the code to
  the web app by navigation. No token or password ever touches the
  desktop layer. Organization selection stays in the web app (shared
  backend). The web-side endpoints are the remaining contract — see
  `src/shared/auth.ts` for the exact server-side requirements.
- **D3 — Workspace shell support:** session persistence across restarts
  (the web session lives in the disk-persistent default session),
  native notifications via the standard HTML5 Notification path (the
  one granted page permission), app-origin-only downloads through the
  OS save dialog, and drag-and-drop that reaches the web app's own
  handlers (arbitrary `file:` navigation is denied).
- **D4 — Shell polish (Wave 3):** one branding source
  (`src/shared/branding.ts`) drives the app name, About metadata,
  Windows AppUserModelID and fallback page; the icon is regenerated
  deterministically by `scripts/make-icon.py` (512×512, unchanged hash
  when the mark does not change). A native menu provides reviewed
  keyboard shortcuts from `src/shared/shortcuts.ts` (Back/Forward,
  Reload/Force Reload, Zoom, Full Screen, Minimize, Close, Quit) as
  menu accelerators only — no global shortcuts and no developer-tools
  or execution commands. Notifications are whitespace-normalized and
  length-capped in the main process, and clicking one focuses the main
  window. Download handling was reviewed and hardened: filenames are
  neutralized for Windows device names, trailing dots/spaces, leading
  dots and excessive length, and a download is cancelled when any URL
  in its redirect chain leaves the app origin.
- **D5 — later:** signed Windows installer, macOS build, verified
  auto-update. Builds before D5 are **unsigned**; no signing
  certificate or paid service is configured. A prepared GitHub Actions
  workflow for the Windows build lives at
  `.github/workflows/desktop-windows.yml` (manual dispatch; landing it
  needs the GitHub App workflows permission or the owner's hand).

## Develop

```bash
pnpm --filter @tugpt/desktop-electron build   # compile + bundle
pnpm --filter @tugpt/desktop-electron test    # unit tests (guard + IPC)
pnpm --filter @tugpt/desktop-electron start   # build and launch
```

The window loads `http://127.0.0.1:3002` by default (staging loopback).
Point it elsewhere with:

```bash
TUGPT_DESKTOP_APP_URL=https://staging.tugpt.pro pnpm --filter @tugpt/desktop-electron start
```

## Build flavors

Which web app a build loads is decided at packaging time, never by
the customer. The flavor is baked into the packaged `package.json`
under a `tugpt` key (electron-builder `extraMetadata`) and read by
the main process at startup (`src/main/config.ts`,
`src/shared/buildFlavor.ts`). Resolution order: the
`TUGPT_DESKTOP_APP_URL` environment override (a development
convenience only), then the baked app URL, then the baked flavor's
URL, then the dev default.

| Flavor | Default app URL | How it is produced |
|---|---|---|
| dev | `http://127.0.0.1:3002` | unpackaged runs and `electron-builder.yml` builds |
| staging | `https://staging.tugpt.pro` | `pnpm dist:win:staging` (uses `electron-builder.staging.yml`, stamps the source commit into the About build identity) |
| production | `https://dashboard.tugpt.pro` | prepared in the flavor table; no production build is produced yet |

The staging preview therefore opens the staging Workspace with no
environment variable, no settings file and no first-run prompt.

## Security posture

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`,
  `webSecurity: true`, insecure content refused.
- Navigation guard: only the configured app origin renders in-window;
  allowlisted https hosts (identity providers, TuGPT sites) open in
  the system browser; everything else is denied.
- IPC is an allowlist of exactly five channels behind a typed preload
  bridge: app version, platform, allowlisted open-external,
  notifications, and begin-sign-in (which takes no arguments — the main
  process constructs the sign-in URL itself). No filesystem, shell,
  credential or token surface.
- Page permission requests are denied by default; the single reviewed
  exception is `notifications` (see `src/shared/permissions.ts`).
- Downloads are accepted only from the app origin — including every
  URL in the redirect chain, when Electron provides one — and always
  go through the OS save dialog, seeded with a sanitized filename.
- Keyboard shortcuts are application-menu accelerators from a reviewed
  catalog (`src/shared/shortcuts.ts`): navigation, zoom and standard
  window actions only. No global shortcuts, no developer-tools command
  and no shell or filesystem command exists in the menu.
- Notification text is normalized and length-capped in the main
  process before it reaches the OS; clicking a notification only
  focuses the existing window.
- Strict CSP on the local fallback page (the remote web app serves its
  own headers).
- No embedded credentials or provider keys anywhere in the shell.

## Packaging

`electron-builder.yml` targets Windows (NSIS + portable) first, then
macOS (dmg/zip, unsigned until signing exists) and Linux
(AppImage/zip). Packaging tool: **electron-builder**, chosen because it
is the monorepo-consistent, config-only route to NSIS/portable Windows
artifacts from a plain `tsc` build — no additional bundler framework
(Forge) needs to be adopted by the repo for a shell whose renderer is
the hosted web app plus one bundled fallback page.

### NSIS installer — the exact remaining route

The NSIS installer cannot be produced in the Linux sandbox:
electron-builder runs the NSIS packaging step under Wine, and Wine is
not installed there (the portable target does not need that step,
which is why the portable exe exists). The installer is produced by
either of these routes, with no code change required:

1. **GitHub Actions (preferred):** land
   `.github/workflows/desktop-windows.yml` (owner route: grant the
   Muse GitHub App *Workflows: Read and write* for `coderxp1/tugpt`
   only, or add the file in the GitHub web editor), then run the
   workflow manually (`workflow_dispatch`). It runs on
   `windows-latest`, builds and tests the package, runs
   `electron-builder --win nsis portable --x64` with certificate
   discovery disabled, and uploads `TuGPT-Setup-0.1.0-win-x64.exe`,
   `TuGPT-Portable-0.1.0-win-x64.exe` and `CHECKSUMS.txt`, all
   **unsigned**.
2. **A Windows machine:** clone the repo, run
   `pnpm install --frozen-lockfile`, then
   `pnpm --filter @tugpt/desktop-electron dist:win:installer`.
   Expect the SmartScreen first-run warning until a signing
   certificate exists (purchase not authorized).

   For the staging flavor specifically,
   `pnpm dist:win:staging:installer` (in this package) runs
   `scripts/dist-win-staging-installer.mjs`, the NSIS counterpart of
   the staging portable script: same staging config and commit-stamped
   build identity, producing `TuGPT-Setup-Staging-0.2.0-win-x64.exe`.
   It checks for the generated `assets/icon.png` first and names the
   remediation (`python3 scripts/make-icon.py`) when it is missing.
   Both installer commands are prepared and script-checked; neither
   has been run yet, because both routes above are where they must
   execute.

### macOS preparation

The builder config now declares dmg and zip targets for both `x64`
and `arm64`, dark-mode support, the productivity category, and bundle
display/copyright metadata, with no device-permission purpose strings
(the shell requests none) and no signing, hardened-runtime
entitlements or notarization configured. macOS artifacts are **not**
built in this sandbox — electron-builder's macOS targets require a
macOS host. On a Mac: `pnpm install --frozen-lockfile`, then
`pnpm --filter @tugpt/desktop-electron dist:mac`. The result is an
unsigned build that Gatekeeper will warn about; signing and
notarization remain a separate D5 decision.
