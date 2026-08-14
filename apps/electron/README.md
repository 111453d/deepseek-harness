# dsh-desktop — Electron shell for DeepSeek Harness

A thin desktop shell around the DSH web surface. The real product is the
`dsh web` backend; this package only owns the backend's process lifecycle and
hosts the web UI in a `BrowserWindow`. Plugin hot-reload (the profile-manifest
watcher in `apps/cli/src/profile-boot.ts`) keeps backend configuration live
while the window stays open.

## Layout

```
src/main.ts      Electron main process: spawns/supervises the dsh web backend,
                 waits for its HTTP surface, opens the window, tears the
                 backend down on quit.
src/preload.ts   context-isolated bridge exposing backend status to the page.
```

## How it works

1. Resolve the `dsh` backend entry:
   - `DSH_DESKTOP_BIN` env override, if set;
   - the repository source bin (`apps/cli/src/bin.ts` via tsx) in a checkout;
   - the installed `@deepseek-ai/dsh` package's `lib/bin.js` otherwise.
2. Spawn `dsh web --host 127.0.0.1 --port <DSH_DESKTOP_PORT|3080>`.
3. Poll `http://127.0.0.1:<port>/` until it answers (SPA index), then load
   the URL in a `BrowserWindow`.
4. On quit, `SIGTERM` the backend, escalate to `SIGKILL` after 3s if needed.

## Run

From a repository checkout with the workspace built (the web surface needs
the built `lib/` artifacts, including the typert-generated files):

```sh
pnpm install          # allows electron's postinstall (see pnpm-workspace.yaml)
pnpm run build:lib:host
cd apps/electron
pnpm start            # or: pnpm dev (keeps devtools workflow)
```

### NixOS / portable-Linux hosts

Electron's bundled Chromium cannot find GTK/X11/NSS system libraries without
the wrapper environment Chromium itself gets. Use the launch script:

```sh
scripts/launch-dsh-desktop-nix.sh
```

It assembles the equivalent `LD_LIBRARY_PATH` from the nix store.

## Package

```sh
cd apps/electron
pnpm dist     # electron-builder: AppImage + deb on Linux, nsis on Windows, dmg on macOS
```

## Environment variables

| Variable | Meaning | Default |
|---|---|---|
| `DSH_DESKTOP_PORT` | Backend listen port | `3080` |
| `DSH_DESKTOP_HOST` | Backend bind host | `127.0.0.1` |
| `DSH_DESKTOP_BIN` | Explicit `dsh` entry to spawn | auto-resolved |
