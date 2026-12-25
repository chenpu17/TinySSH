# TinySSH

[![ci](https://github.com/chenpu17/TinySSH/actions/workflows/ci.yml/badge.svg)](https://github.com/chenpu17/TinySSH/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/chenpu17/TinySSH)](https://github.com/chenpu17/TinySSH/releases/latest)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

**把本地终端、SSH 与远端持久会话收进同一个原生桌面工作台。** 按主机整理标签，断网或合盖不断远端任务，多台设备自动同步会话并清晰区分观察与控制，支持同窗分屏看日志、SFTP 传文件与远端编辑。

[English](README.md) · **中文** · [项目主页](https://chenpu17.github.io/TinySSH/)

![TinySSH v2.1 主工作台：深色东京夜、按主机分组标签与持久会话树](website/img/ui-workbench.png)

## 界面一览

| 流式视图（OSC 133 命令块 & 可点击文件路径） | 持久会话管理（`tinyssh-sessiond` & CLI Agent） |
|---|---|
| ![流式视图](website/img/ui-stream.png) | ![持久会话管理](website/img/ui-persistent.png) |

| 同窗左右分屏（多主机并行排障） | SFTP 远端文件管理与批量传输 |
|---|---|
| ![同窗左右分屏](website/img/ui-splits.png) | ![SFTP 文件面板](website/img/ui-files.png) |

| 多机监控大屏（通用资源 + Ascend NPU） | 19 套配色族（浅色护眼 · 4.5:1 对比度守护） |
|---|---|
| ![多机监控大屏](website/img/ui-monitor.png) | ![浅色护眼外观](website/img/ui-theme-light.png) |

> 以上截图均在演示模式下由合成数据采集，不含任何真实主机信息。

## v2.1 核心能力

1. **本机与 SSH 平起平坐**：打开「本机」或添加 SSH 主机（支持 `~/.ssh/config` 解析、TOFU 首次指纹核验、跳板机与 2FA）。普通 SSH 连接无需安装任何远端程序。
2. **原生远端持久会话（`tinyssh-sessiond`）**：首次连接已保存的 Linux 主机（`x86_64` / `aarch64`）时，可显式授权安装当前用户态静态助手 `tinyssh-sessiond`（≤5 MiB，Ed25519 清单验签）。此后该主机的新会话、分屏与项目终端在合盖或断网后仍继续运行——关闭时选「断开连接」可随时从左栏接回，选「结束会话」才停止远端任务；需要临时直连时右键主机选「新建普通 SSH」。
3. **跨设备自动同步、观察模式与一键接管**：当多台设备（如 macOS 与 Windows）接入同一主机时，左侧导航树会自动发现并同步远端运行中的持久会话。若另一端正在控制该会话，新接入端会自动进入琥珀色**观察模式**（实时同步画面、锁定输入），并在对端断开后支持一键**接管控制**。
4. **经典终端与流式视图双态切换**：全屏交互工具使用经典终端（19 套配色族、13 种字体、Unicode 11 宽度、4.5:1 对比度守护、Sixel / iTerm2 内联图片）；Shell 集成（OSC 133）就绪后可切换到流式视图，按命令块浏览输出、`Ctrl+R` 模糊搜历史，并直接点击文件链接预览。
5. **原生承载你的 CLI Agent**：直接在本地或远端持久终端里运行 Claude Code、Codex、agy 等命令行工具。登录态、权限与对话由各 CLI 自行管理，TinySSH 不内置模型服务。
6. **SFTP、远端编辑、分屏与加密保险库**：内置可取消/重试/校验的 SFTP 传输队列、带冲突保护的外部编辑器远端编辑、原生分屏与 tmux 复用、端口转发、广播输入（自动跳过观察中会话），以及由系统钥匙串保护的本地 XChaCha20-Poly1305 加密凭据库（schema 10）。

## 下载

[下载最新稳定版（v2.1.4）](https://github.com/chenpu17/TinySSH/releases/latest) · [查看全部版本](https://github.com/chenpu17/TinySSH/releases)

| 平台 | 产物 |
|---|---|
| Windows 10/11 x64 | `TinySSH_<ver>_windows_x64_portable.exe`（单文件便携，仅依赖系统自带 WebView2）+ `tinyssh-cli_<ver>_windows_x64.exe` |
| macOS（Apple Silicon 与 Intel） | `TinySSH_<ver>_macos_<arch>.dmg` 或 `.app.zip` + `tinyssh-cli_<ver>_macos_<arch>.tar.gz` |
| Linux amd64 | `TinySSH_<ver>_linux_amd64.deb`（自动拉依赖，内含 CLI）或 `.tar.gz`（需 `libwebkit2gtk-4.1-0`） |
| Android 7.0+ arm64 | `TinySSH_<ver>_android_arm64.apk`（签名 APK；移动端 v1 覆盖 SSH + tmux） |
| 远端持久会话助手（可选） | `tinyssh-sessiond_<ver>_linux_<arch>_musl` + `.manifest.json` / `.manifest.json.sig`（用户授权后自动拉取验签） |

macOS 与 Windows 桌面版支持应用内**签名自动更新**（设置 → 关于）。桌面安装包暂未购买商业代码签名/公证，安装前请先核对同页 `SHA256SUMS.txt`；Windows SmartScreen 选「更多信息 → 仍要运行」，macOS 将 `TinySSH.app` 拖入「应用程序」后首次右键 →「打开」。

### 校验下载与从 1.1.4 / 2.0 Beta 升级

1. **核对校验和**：从同一发布页下载安装包和 `SHA256SUMS.txt`，在 Windows PowerShell 运行 `Get-FileHash -Algorithm SHA256 FILE`、macOS 运行 `shasum -a 256 FILE`、Linux 运行 `sha256sum FILE`，比对完整摘要无误后再安装。
2. **数据库自动备份（schema 9 → 10）**：TinySSH 2.1 使用 Vault schema 10。首次正常打开 v9 数据库时，程序会在升级前通过 `VACUUM INTO` 自动在同目录生成 `<库路径>.v9.bak`（Unix 权限 `0600`），生成失败则中止升级不改原库。如需手动留档，也可先退出旧版，用旧版 CLI 执行 `tinyssh --db <旧库> vault backup before-2.1.db`。
3. **回退旧版**：2.1 之前的客户端无法打开 schema 10 数据库。如需回退，先退出 TinySSH 并保留 v10 库副本，再使用**旧版 CLI** 执行 `tinyssh vault restore <备份文件>`（2.1 CLI 执行 restore 会把备份迁移到 v10）。
4. **与 2.0 Beta 共存**：独立安装的 Beta 使用 `~/.tinyssh-beta/tinyssh.db`，正式版 v2.1 使用 `~/.tinyssh/tinyssh.db`，互不覆盖。

## 从源码构建

需要 Rust（≥ 1.86）、Node.js 22 或更新版本，以及 [Tauri 系统依赖](https://v2.tauri.app/start/prerequisites/)。从仓库根目录运行。浏览器演示使用模拟数据，运行桌面端时请保持开发服务器开启，在另一终端执行 Cargo 命令。

```bash
npm --prefix ui ci
npm --prefix ui run dev
cargo run --locked -j 4 -p tinyssh-app
```

```bash
npm --prefix ui run test:isolated
cargo test --workspace --locked -j 4
npm --prefix ui run build -- --mode native
cargo build --locked -j 4 -p tinyssh-app --release --features custom-protocol
```

## 文档与贡献

[架构蓝图](docs/architecture/v2.0-blueprint.md) · [2.1 审计与兼容说明](docs/architecture/v2.1-audit.md) · [已知问题](docs/known-issues.md)

## 许可

Apache-2.0。基于 [russh](https://github.com/Eugeny/russh)、[portable-pty](https://github.com/wez/portable-pty)、[alacritty_terminal](https://github.com/alacritty/alacritty)、[xterm.js](https://github.com/xtermjs/xterm.js)、[Tauri](https://github.com/tauri-apps/tauri)。
