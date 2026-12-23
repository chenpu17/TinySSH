# TinySSH

[![ci](https://github.com/chenpu17/TinySSH/actions/workflows/ci.yml/badge.svg)](https://github.com/chenpu17/TinySSH/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/chenpu17/TinySSH)](https://github.com/chenpu17/TinySSH/releases/latest)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

**一个把本地终端和 SSH 会话放在一起的桌面工作台。** 按主机整理标签，在同一个窗口分屏看日志、传文件，或接回仍在服务器上运行的任务。

[English](README.md) · **中文** · [项目主页](https://chenpu17.github.io/TinySSH/)

## 开始工作

1. 打开「本机」或添加一台 SSH 主机。首次连接时核对主机指纹。普通连接无需安装远端程序。
2. 首次连接已保存且支持的 Linux 主机时，可同意安装并启用当前用户的 `tinyssh-sessiond`。此后该主机的新会话、分屏和项目终端默认保持运行。关闭时选「断开连接」可从左栏接回，选「结束会话」会停止远端任务。已有普通 SSH 任务不会迁移。要临时直连，右键主机选「新建普通 SSH」。
3. 用经典视图运行全屏程序。Shell 集成就绪后，可以切到流式视图，按命令查看输出和搜索历史。
4. 在终端里直接使用自己安装的 Claude Code、Codex 等命令行工具。工具的登录、权限与对话由各自的 CLI 管理。

桌面端还提供 SFTP、端口转发、主机搜索和加密凭据库。退出后可以恢复已保存的工作区。普通终端重新建立连接，持久任务需要远端进程仍然存活。

## 下载

[下载稳定版](https://github.com/chenpu17/TinySSH/releases/latest) · [查看预发布版](https://github.com/chenpu17/TinySSH/releases)

这里介绍的是开发分支中的功能。预发布版需手动安装，稳定版自动更新不会推送预发布版。

| 平台 | 产物 |
|---|---|
| Windows 10/11 x64 | `TinySSH_<ver>_windows_x64_portable.exe`——单文件，仅依赖系统自带 WebView2 |
| macOS（Apple Silicon 与 Intel） | `TinySSH_<ver>_macos_<arch>.dmg` 或 `.app.zip` |
| Linux amd64 | `TinySSH_<ver>_linux_amd64.deb`（自动装依赖）或 `.tar.gz`（需 libwebkit2gtk-4.1） |
| Android arm64 | 以对应版本的发布附件为准，移动端功能与桌面端有差异 |

Windows 便携包和 macOS 本地构建可能没有发行签名或公证。先核对下载来源和校验和。macOS 将应用拖入「应用程序」，首次启动时确认钥匙串访问请求来自 TinySSH。

### 1.1.4 与 Beta 同时运行

桌面端可以保留 1.1.4。macOS 安装 `TinySSH Beta.app`，Windows 保留两个带版本号的便携文件，Linux 安装 `tinyssh-beta` 或解压运行 `tinyssh-beta-app`。Android 仍覆盖升级。

- 独立安装的 Beta 使用 `~/.tinyssh-beta/tinyssh.db`。每次启动时从 `~/.tinyssh/tinyssh.db` 单向导入主机和凭据。1.1.4 和 Beta 1–3 都使用后一个路径。请使用相同系统账户与原钥匙串或口令。首次导入也会带上收藏状态。
- 在正式版新增或修改主机后，重启 Beta 查看。Beta 的编辑和删除会保留。已信任指纹变化、凭据或跳板冲突时跳过相关主机。删除不会跨版本传播，撤销凭据时请检查两边。连接、历史、设置和工作区各自独立。
- 切回 1.1.4 直接打开原应用即可。Beta 新增内容留在 Beta 库中。备份时先退出对应应用，macOS 和 Linux 的 Beta CLI 名为 `tinyssh-beta`。手动指定 `TINYSSH_DB` 或 CLI 的 `--db` 时不自动导入，同一库只允许一个写入者。

### 校验下载与从 1.1.4 升级

1. 从同一发布页下载安装包和 `SHA256SUMS.txt`。将以下命令中的 `FILE` 换成实际文件名，在 Windows PowerShell 运行 `Get-FileHash -Algorithm SHA256 FILE`，macOS 运行 `shasum -a 256 FILE`，Linux 运行 `sha256sum FILE`。比对清单中同名文件的完整摘要，若不一致请停止安装。
2. 桌面端先退出 TinySSH，用 1.1.4 的 CLI 运行 `tinyssh vault backup before-2.db`。请使用未占用的文件名，并保管好备份、原安装包和原设备钥匙串或口令。备份中不包含解密主密钥。使用自定义库时，确保 CLI 和桌面端使用相同的 `TINYSSH_DB`。
3. 以下恢复步骤仅适用于原库就地升级。使用独立库的 Beta 可以直接切回 1.1.4。安装 2.0 后，核对主机和登录凭据。要回退时，先退出应用，用 2.0 CLI 执行 `tinyssh vault backup after-2.db` 留存新增数据，再执行 `tinyssh vault restore before-2.db`。确认成功后再启动 1.1.4。恢复会替换当前库，自动生成的 `.pre-restore.bak` 只保留上一次状态。
4. Android 的 Beta 会覆盖同一应用，降级可能需要卸载并清空数据。桌面 CLI 备份流程不适用于 Android，建议在测试设备上试用。

## 从源码构建

需要 Rust、Node.js 22 或更新版本，以及 [Tauri 系统依赖](https://v2.tauri.app/start/prerequisites/)。从仓库根目录运行。浏览器演示使用模拟数据，运行桌面端时请保持开发服务器开启，在另一终端执行 Cargo 命令。测试时先停止其他构建任务。

```bash
npm --prefix ui ci
npm --prefix ui run dev
cargo run --locked -j 4 -p tinyssh-app
```

```bash
npm --prefix ui run test:isolated
cargo test --workspace --locked -j 4
npm --prefix ui run build
cargo build --locked -j 4 -p tinyssh-app --release --features custom-protocol
```

## 文档与贡献

[设计蓝图](docs/architecture/v2.0-blueprint.md) · [发布清单](docs/architecture/v2.0-release-checklist.md) · [已知问题](docs/known-issues.md)

## 许可

Apache-2.0。基于 [russh](https://github.com/Eugeny/russh)、[portable-pty](https://github.com/wez/portable-pty)、[alacritty_terminal](https://github.com/alacritty/alacritty)、[xterm.js](https://github.com/xtermjs/xterm.js)、[Tauri](https://github.com/tauri-apps/tauri).
