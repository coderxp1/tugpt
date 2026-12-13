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
- Downloads are accepted only from the app origin and always go
  through the OS save dialog.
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
