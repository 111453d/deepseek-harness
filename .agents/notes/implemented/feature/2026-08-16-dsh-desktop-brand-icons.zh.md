# Agent Note: dsh-desktop 以灰黑色 DeepSeek 标志作为应用图标

Status: implemented

[English](2026-08-16-dsh-desktop-brand-icons.md) | 中文

## Problem

dsh-desktop Electron 外壳打包时使用 electron-builder 默认的 Electron 图标,BrowserWindow 也未设置图标,任务栏、窗口边框与应用包都显示通用占位符而非产品标志。标志本身只以网页 favicon(`apps/web/public/favicon.svg`)形式存在,是 50×50 的 SVG:单条路径在浅色模式下透明、深色模式下白色,不重新渲染无法用作静态桌面图标。

## Decision

`apps/electron/scripts/generate-icons.mjs` 使用 pnpm store 中的 sharp,将 `apps/web/public/favicon.svg` 的标志渲染为 `apps/electron/build/` 下的透明灰黑色(`#1a1a1a`)图标集:`icon.png`(1024px 主图)、Linux 用 `icons/{16..512}x{size}.png`、Windows 用 PNG 压缩的 `icon.ico`(16–256px)、macOS 用 PNG 分块的 `icon.icns`(16–1024px)。标志先裁剪到内容边界,再按画布 94% 居中布局,避免系统遮罩裁切。`pnpm icons` 可重新生成整套图标。

electron-builder 从标准 `build/` 位置自动拾取这些文件,无需显式 `icon` 字段。BrowserWindow 在 Windows 上使用 `build/icon.ico`,其他平台使用 `build/icon.png`(macOS 使用 bundle 内的 ICNS);两个文件都加入打包 `files`,确保 asar 内路径可解析。

## Alternatives considered

**将 electron-builder 的 `icon` 字段指向单一 PNG。** 已拒绝:每次打包都会重新推导 ICO/ICNS,而不是使用已生成并提交的原生格式,还会遮蔽各平台的原生文件。

**在 `dist` 中加入 electron-builder 图标转换步骤。** 已拒绝:生成的多尺寸 ICO 与 ICNS 直接可用,转换步骤只会增加构建时间与工具链风险,输出不变。

**复用深色模式白色变体或蓝色 PWA 回退图标。** 已拒绝:桌面图标必须在浅色与深色外壳下都可见,灰黑色标志是品牌的静态形态。

## Consequences

打包后的 Linux 应用在桌面入口、AppImage 与窗口中获得标志;Windows 在安装器、exe 与任务栏中获得;macOS 在应用包与 Dock 中获得。图标集由脚本生成,favicon 变更后运行 `pnpm icons` 即可再生成;脚本依赖的 sharp 仅是工作区的传递依赖,因此脚本先从 pnpm store 解析,回退到普通 `require('sharp')`。
