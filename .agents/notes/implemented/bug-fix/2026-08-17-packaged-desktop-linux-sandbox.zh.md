# Agent Note: 打包后的 dsh-desktop 必须携带可用的 Linux 沙箱启动器

Status: implemented

[English](2026-08-17-packaged-desktop-linux-sandbox.md) | 中文

## 问题

打包后的 dsh-desktop AppImage 在 Linux 上无法在任何受限模式下运行 `bash`:后端以 `SandboxUnavailableError`("无可用沙箱后端")失败关闭。`dsh-sandbox-local` 的 Linux 运行器链优先 `bwrap`,回退到从 `@deepseek-ai/node-addon-landlock-run-linux-<arch>` 解析的 `landlock-run` 启动器。启动器二进制位于该平台包被 git 忽略的 `bin/` 目录,由 `native/landlock-run` 的 `build:native` 以静态 musl 工具链构建(CI 是构建记录者)。从未运行过 `build:native` 的检出会打包出没有 `bin/` 的平台包:启动器路径解析到不存在的文件,功能探测报告 `unusable`,而在 NixOS 上 `bwrap` 缺失,整条链失败关闭。该故障只在打包后显现,因此 `pnpm dist` 产出的二进制无法约束任何命令。

## 决策

`apps/electron/scripts/ensure-landlock.mjs` 在 `pnpm pack` 和 `pnpm dist` 中首先运行。在 Linux 上,当工作区平台包的 `bin/` 启动器缺失时,它拉取 CI 发布的、与宿主架构匹配的 npm tarball,校验所得二进制的 ELF `e_machine` 与该包声明的 `cpu` 一致,再解压到被 git 忽略的 `bin/` 目录。本地 `build:native` 二进制保持原样且不再校验——本地构建仍是开发的构建记录。非 Linux 宿主为空操作(不存在平台包,无需携带)。这让 `pnpm dist` 在任何没有 musl 工具链的 Linux 宿主上可复现,同时保留 CI 构建的二进制作为打包产物。

## 备选方案

**每次打包前都要求 `build:native`。** 拒绝:它需要静态 musl 工具链(`musl-tools`),NixOS 不提供包装器二进制,而 CI 构建的二进制已存在于 npm——拉取已发布产物比本地重建更可复现。

**通过 electron-builder 的 `extraResources` 捆绑启动器。** 拒绝:启动器路径由 `node-addon-landlock-run` 的 `launcherPath()` 从平台包自身的 `bin/` 目录解析;额外资源不会被找到,还会重复打包关注点。

## 后果

`pnpm pack`/`pnpm dist` 现在产出 Linux 后端在 `workspace-write` 下选中 landlock 运行器的 AppImage(已验证:`probe()` 返回 `full`,`confine()` 选用 landlock argv)。拉取按平台包版本固定版本并按架构校验,因此错误架构的 tarball 会使打包失败,而不会伪装成可用的启动器。带本地构建的检出仍原样使用它。

## 测试

`ensure-landlock.mjs` 在本 NixOS 宿主上实际运行:拉取 x64 tarball、安装启动器、`probe()` 返回 `full`;再次运行报告二进制已存在。重新 `pnpm pack` 将启动器复制进 `app.asar.unpacked`,打包后的 `dsh-sandbox-local` `confine()` 在 `workspace-write` 下选中 landlock 运行器,不再抛出 `SandboxUnavailableError`。
