# Agent Note: packaged dsh-desktop must ship a working Linux sandbox launcher

Status: implemented

English | [中文](2026-08-17-packaged-desktop-linux-sandbox.zh.md)

## Problem

The packaged dsh-desktop AppImage on Linux could not run `bash` under any
confined mode: the backend failed closed with `SandboxUnavailableError`
("no usable sandbox backend"). The `dsh-sandbox-local` Linux runner chain
prefers `bwrap` and falls back to the `landlock-run` launcher resolved
from `@deepseek-ai/node-addon-landlock-run-linux-<arch>`. The launcher
binary lives in that platform package's git-ignored `bin/` directory, built
by `native/landlock-run`'s `build:native` with a static-musl toolchain
(CI is the builder of record). A checkout that never ran `build:native`
packaged the platform package without `bin/`; the launcher path resolved to
a nonexistent file, the functional probe reported `unusable`, and with
`bwrap` absent on NixOS the whole chain failed closed. The failure surfaced
only after packaging, so `pnpm dist` produced a binary that could not
confine anything.

## Decision

`apps/electron/scripts/ensure-landlock.mjs` runs first in `pnpm pack` and
`pnpm dist`. On Linux, when the workspace platform package's `bin/`
launcher is missing, it fetches the CI-published npm tarball for the host
architecture, verifies the fetched binary's ELF `e_machine` against the
package's declared `cpu`, and unpacks it into the git-ignored `bin/`
directory. A local `build:native` binary is left untouched and not
re-verified — local builds remain the source of record for development.
Non-Linux hosts are a no-op (no platform package exists, so nothing to
ship). This makes `pnpm dist` reproducible on any Linux host without a musl
toolchain while preserving the CI-built binary as the packaged artifact.

## Alternatives considered

**Require `build:native` before every package.** Rejected: it needs a
static-musl toolchain (`musl-tools`), which NixOS does not provide as a
wrapper binary, and CI-built binaries already exist on npm — fetching the
published artifact is more reproducible than rebuilding locally.

**Bundle the launcher via electron-builder `extraResources`.** Rejected:
the launcher path is resolved by `node-addon-landlock-run`'s
`launcherPath()` from the platform package's own `bin/` directory; an
extra resource would not be found and would duplicate the packaging concern.

## Consequences

`pnpm pack`/`pnpm dist` now produce an AppImage whose Linux backend selects
the landlock runner under `workspace-write` (verified: `probe()` returns
`full`, `confine()` picks the landlock argv). The fetch is version-pinned
to the platform package's version and architecture-checked, so a
wrong-architecture tarball fails the package instead of masquerading as a
working launcher. A checkout with a local build still uses it unchanged.

## Testing

`ensure-landlock.mjs` was exercised on this NixOS host: it fetched the
x64 tarball, installed the launcher, and `probe()` returned `full`;
re-running reported the binary already present. A fresh `pnpm pack` copied
the launcher into `app.asar.unpacked`, and the packaged
`dsh-sandbox-local` `confine()` selected the landlock runner for
`workspace-write` without throwing `SandboxUnavailableError`.
