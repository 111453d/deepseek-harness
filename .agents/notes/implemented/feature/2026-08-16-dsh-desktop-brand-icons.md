# Agent Note: dsh-desktop ships the grey-black DeepSeek mark as its app icon

Status: implemented

English | [中文](2026-08-16-dsh-desktop-brand-icons.zh.md)

## Problem

The dsh-desktop Electron shell packaged with electron-builder's default Electron icon and opened its BrowserWindow without an icon, so the taskbar, window chrome, and app bundle all showed a generic placeholder instead of the product's mark. The mark itself existed only as the web favicon (`apps/web/public/favicon.svg`), a 50×50 SVG whose single path is transparent in light scheme and white in dark scheme — unusable as a static desktop icon without re-rendering.

## Decision

`apps/electron/scripts/generate-icons.mjs` renders the mark from `apps/web/public/favicon.svg` into a transparent, grey-black (`#1a1a1a`) icon set under `apps/electron/build/`, using sharp from the pnpm store: `icon.png` (1024px master), `icons/{16..512}x{size}.png` for Linux, a PNG-compressed `icon.ico` (16–256px) for Windows, and a PNG-chunk `icon.icns` (16–1024px) for macOS. The mark is trimmed to its content box and laid out at 94% of each canvas so system masks never clip it. `pnpm icons` regenerates the set.

electron-builder picks the files up from the standard `build/` locations without an explicit `icon` field. The BrowserWindow sets `icon` to `build/icon.ico` on Windows and `build/icon.png` elsewhere (macOS uses the bundle ICNS), and both files are included in the packaged `files` so the path resolves inside the asar.

## Alternatives considered

**Point electron-builder's `icon` field at the single PNG.** Rejected: it would re-derive ICO/ICNS during every package run instead of shipping the checked-in, pre-rendered formats, and it would shadow the per-platform native files.

**Add an electron-builder icon-conversion step to `dist`.** Rejected: the generated multi-size ICO and ICNS are valid directly, so a conversion step adds build time and toolchain risk for no output change.

**Reuse the dark-mode white variant or the blue PWA fallback.** Rejected: the desktop icon must stay visible on both light and dark shells; the grey-black mark is the brand's static form.

## Consequences

Packaged Linux apps get the mark in the desktop entry, AppImage, and window; Windows gets it in the installer, exe, and taskbar; macOS gets it in the bundle and dock. The icon set is generated, so a favicon change regenerates it with `pnpm icons`; the script needs sharp, which is only a transitive workspace dependency, so it resolves it from the pnpm store with a plain `require('sharp')` fallback first.
