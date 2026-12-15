# TinySSH

[![ci](https://github.com/chenpu17/TinySSH/actions/workflows/ci.yml/badge.svg)](https://github.com/chenpu17/TinySSH/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/chenpu17/TinySSH)](https://github.com/chenpu17/TinySSH/releases/latest)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

**人机协同终端。** SSH 客户端 + 一等公民本地终端 + 内置 AI Agent，一个应用搞定——Windows、macOS、Linux，以及 Android。Agent 内核是姊妹项目 [TinyAgent](https://github.com/chenpu17/TinyAgent)；TinySSH 把它接到真实会话上，全程有审批、审计与显式的控制权交接。

[English](README.md) · **中文** · [品牌主页](https://chenpu17.github.io/TinySSH/)

为同时打理几台到十几台服务器的开发者而做：连接开箱即用、终端手感对路、需要时能传文件、可以把任务交给 Agent——但不必把钥匙也交出去。

## 为什么选它

- **人机同一条审批链。** Agent 执行命令走的是和人类粘贴 `rm -rf /` 同一张危险形态表。传输必审，逐条确认。
- **显式的控制权交接。** Agent 只有在你委派后才驱动会话；随时一键接管。
- **自主模式可选且可见。** 按会话开关，跳过逐条审批，但对危险形态与传输仍硬拦截；状态有横幅提示，带急停开关。仅内存态——重启即失效。
- **一切皆有记录。** 加密的执行记录（含拒绝），保留 30 天，你和 Agent 都可查询，落在双层泳道时间线上。
- **开源。** Apache-2.0，单文件便携，凭据进加密保险库。

| | TinySSH | 传统 SSH（XShell、Termius…） | AI 终端（Warp…） |
|---|---|---|---|
| 许可 | Apache-2.0 | 多为闭源 | 多为闭源 |
| 范围 | SSH + 本地 + 文件 + 监控 | 以 SSH 为主 | 以本地 shell 为主 |
| Agent 操作你的服务器 | 支持——审批 + 审计 + 交接 | 不支持 | 少有逐动作审批 |
| 可扩展性 | 内置 MCP server（24 工具） | 插件 | 有限 |

## 下载

[下载稳定版](https://github.com/chenpu17/TinySSH/releases/latest) · [查看 2.0 预发布版](https://github.com/chenpu17/TinySSH/releases)

本分支介绍 2.0。Beta 需要手动安装，稳定版自动更新不会推送 Beta。

| 平台 | 产物 |
|---|---|
| Windows 10/11 x64 | `TinySSH_<ver>_windows_x64_portable.exe`——单文件，仅依赖系统自带 WebView2 |
| macOS（Apple Silicon 与 Intel） | `TinySSH_<ver>_macos_<arch>.dmg` 或 `.app.zip` |
| Linux amd64 | `TinySSH_<ver>_linux_amd64.deb`（自动装依赖）或 `.tar.gz`（需 libwebkit2gtk-4.1） |
| Android 7.0+（arm64） | `TinySSH_<ver>_android_arm64.apk`——**release 签名**，侧载安装；移动端 v1 覆盖 SSH + tmux |

每个 release 还附带 `tinyssh` CLI 与 `SHA256SUMS.txt`。Windows 是第一验证平台；macOS Apple Silicon 已真机验证；Intel macOS 与 Linux 为 CI 构建并跑单元测试。Android APK 经模拟器实测、用 release keystore 签名（不上架 Play、无应用内自动更新——下载新 APK 覆盖安装即升级，需保持同一签名身份）。

### 1.1.4 与 2.0 Beta 4 同时运行

桌面端可以保留 1.1.4。macOS 安装 `TinySSH Beta.app`，Windows 保留两个带版本号的便携文件，Linux 安装 `tinyssh-beta` 或解压运行 `tinyssh-beta-app`。Android 仍覆盖升级。

- Beta 4 使用 `~/.tinyssh-beta/tinyssh.db`。每次启动时从 `~/.tinyssh/tinyssh.db` 单向导入主机和凭据。1.1.4 和 Beta 1–3 都使用后一个路径。请使用相同系统账户与原钥匙串或口令。首次导入也会带上收藏状态。
- 在正式版新增或修改主机后，重启 Beta 查看。Beta 的编辑和删除会保留。已信任指纹变化、凭据或跳板冲突时跳过相关主机。删除不会跨版本传播，撤销凭据时请检查两边。连接、历史、设置和工作区各自独立。
- 切回 1.1.4 直接打开原应用即可。Beta 新增内容留在 Beta 库中。备份时先退出对应应用，macOS 和 Linux 的 Beta CLI 名为 `tinyssh-beta`。手动指定 `TINYSSH_DB` 或 CLI 的 `--db` 时不自动导入，同一库只允许一个写入者。

### 校验下载与从 1.1.4 升级

1. 从同一发布页下载安装包和 `SHA256SUMS.txt`。将以下命令中的 `FILE` 换成实际文件名，在 Windows PowerShell 运行 `Get-FileHash -Algorithm SHA256 FILE`，macOS 运行 `shasum -a 256 FILE`，Linux 运行 `sha256sum FILE`。比对清单中同名文件的完整摘要，若不一致请停止安装。
2. 桌面端先退出 TinySSH，用 1.1.4 的 CLI 运行 `tinyssh vault backup before-2.db`。请使用未占用的文件名，并保管好备份、原安装包和原设备钥匙串或口令。备份中不包含解密主密钥。使用自定义库时，确保 CLI 和桌面端使用相同的 `TINYSSH_DB`。
3. 以下恢复步骤仅适用于原库就地升级。使用独立库的 Beta 4 可以直接切回 1.1.4。安装 2.0 后，核对主机和登录凭据。要回退时，先退出应用，用 2.0 CLI 执行 `tinyssh vault backup after-2.db` 留存新增数据，再执行 `tinyssh vault restore before-2.db`。确认成功后再启动 1.1.4。恢复会替换当前库，自动生成的 `.pre-restore.bak` 只保留上一次状态。
4. Android 的 Beta 会覆盖同一应用，降级可能需要卸载并清空数据。桌面 CLI 备份流程不适用于 Android，建议在测试设备上试用。

### 桌面端首次启动

Windows 便携版没有代码签名证书，macOS 使用临时签名且未经公证。请先确认下载来源和校验结果，再处理系统提示。

- **macOS**——把 `TinySSH.app` 拖进 `/Applications`，然后**右键 → 打开 → 打开**（不要双击）。或 系统设置 → 隐私与安全性 → **仍要打开**，或 `xattr -cr /Applications/TinySSH.app`。随后可能弹出钥匙串提示（保险库主密钥存在那里）——选「允许」。
- **Windows**——SmartScreen：**更多信息 → 仍要运行**。
- **Linux**——无隔离机制；`.deb` 直接装，`.tar.gz` 解压即用。

## 功能

- **SSH + 本地终端，平起平坐**——置顶的「本机」条目开机自动打开；本地会话享有和远程一样的标签、分屏、命令块、搜索与文件浏览。
- **会话活跃度一眼可见**——正在输出的会话，标签状态点泛同色光环；在后台 30 分钟既无输出也没被切到的，状态点变空心环并提示「N 分钟无输出」。没切到前台的会话同样记账，会话菜单行与标签同一口径。
- **标签开多了，也不必关**——暂时不关注的标签可一键收纳成「状态点 + 两个首字」的短胶囊，稳定排到标签条右侧；点击仍会切到该视图并保持短胶囊，悬停显示完整名称。分隔钮 `│N` 一键全部展开，支持批量收纳/展开与撤销，收纳状态随工作空间存档跨重启保留；移动端标签条为切换器形态，不出现收纳入口。
- **主机工作区**。在左侧选择主机，右侧用标签切换连接。流式视图按命令整理输出，Vim 等全屏程序使用经典终端。
- **Linux 持久会话**。普通 SSH 无需安装助手。要在断线后接回任务，可在「持久会话」中授权部署 `tinyssh-sessiond`。离线安装需要同一次发布、同一架构的 Linux x86_64 或 aarch64 二进制、`.manifest.json` 和 `.manifest.json.sig`。客户端会验签。主机重启或系统回收进程会结束任务。
- **已有 tmux 会话**。在设置中开启「旧版 tmux 兼容模式」继续使用。切换模式不会把 tmux 中的任务迁入助手。
- **内置 AI Agent**——按会话聊天，支持 markdown / Mermaid / KaTeX 与内联审批卡片；8 个 SSH 工具（`exec`、`read_screen`、`read_blocks`、`wait_output`、`upload`、`download`、`transfer_status`、`send_keys`）；提示词与技能可定制。
- **机群编排**——把自包含任务并行派发给各会话 Agent；派发者本身不碰机器，每个目标各自保留审批。
- **命令块**——OSC 133 shell 集成把每条命令变成一个块，带退出码、耗时与输出；可复制、重跑、定位。
- **广播输入**——打一次，发到多个会话（iTerm 风格）；粘贴与重跑永不广播。
- **输出触发器**——正则规则触发通知或经审批的按键序列；绝不静默自动执行。
- **监控**——按会话的资源条 + 全屏多机仪表盘（CPU/内存/磁盘/网络、昇腾 NPU）；采样可选，本机走原生 API。
- **SFTP + 传输队列**——浏览远端文件、上传 / 下载、新建文件夹、重命名、删除；取消、重试、对未知结果重新校验、完成后在资源管理器中显示 / 打开。
- **主题与可读性**——18 套配色族（明/暗）含护眼与墨水屏；UI 字号 80–125%、两档密度、13 种终端字体；逐格 4.5:1 对比度守护。
- **终端品质**——Unicode 11 宽度（中日韩/emoji 对齐）、sixel 与 iTerm2 内联图片、OSC 52 剪贴板策略、可点击文件路径、macOS 输入法修复。
- **会话恢复**——正常退出时加密快照，下次启动经完整 TOFU/2FA 流程回放。
- **内置 MCP server**——24 个工具、可订阅资源与提示词，跑在 `127.0.0.1`；任何支持 MCP 的 Agent 即插即用（自助文档在 `/integration.md`）。
- **双语界面**——English / 中文（简体），即时切换不打断会话。
- **Android，口袋里的 SSH**——触屏助力球（方向键/Home/End/PgUp/PgDn/^B、字号缩放、拖动换位），横屏/平板/外接键盘优先，有活动会话或传输时前台保活；启动失败有原生恢复页，可显式重置本地数据。
- **便携、私密、自更新**——Windows 单 exe；凭据、密钥、记录与快照加密进保险库；应用内自动检测更新，macOS / Windows 一键签名自动更新（下载并重启）；Linux / Android 从发布页手动下载。

## 截图

内置浏览器 demo 模式——假会话、明确标注，UI 与真应用一致。暗色 **Tokyo Night**（出厂默认）。

| 终端 + 主机栏 | Agent 内联审批 |
|---|---|
| ![终端](docs/img/readme-terminal.png) | ![Agent](docs/img/readme-agent.png) |
| **tmux 并排面板** | **多机监控（含 NPU）** |
| ![tmux](docs/img/readme-tmux.png) | ![监控](docs/img/readme-monitor.png) |
| **机群——一个对话，多台主机** | **记录——泳道审计时间线** |
| ![机群](docs/img/readme-fleet.png) | ![记录](docs/img/readme-records.png) |

## 从源码构建

前置：Rust ≥ 1.86，Node ≥ 22。

```bash
# 前端 demo——纯浏览器即可跑，无需 Rust
cd ui && npm ci && npm run dev      # http://localhost:5183
npm test                            # UI 套件（headless Playwright）
npm run build                       # tsc + vite

# 桌面应用（Tauri v2；需上面的 ui dev server）
cargo run -p tinyssh-app
cargo test --workspace -j 4         # -j 4 避免 Windows 页面文件耗尽

# Release 构建（custom-protocol 内嵌前端；静态 CRT，无需 VC++ 运行库）
cargo build -p tinyssh-app --release --features custom-protocol

# e2e（需 docker sshd 容器：scripts/dev-sshd.sh）
TINYSSH_E2E_SSHD=1 cargo test --workspace
```

## 文档与贡献

设计文档为中文：[L0 系统设计](docs/architecture/l0-system-design.md) · [L1 组件设计](docs/architecture/l1-component-design.md) · [PRD](docs/prd.md) · [UX-R1 重构](docs/ux/ssh-client-ux-refactor.md) · [已知问题](docs/known-issues.md)。

欢迎 PR——CI 须保持绿（fmt、clippy、双平台测试）。提交信息：一句话中文摘要，密度向既有 git log 看齐。架构决策先读 L0/L1；跨 crate 契约改动需 ADR。内置 Agent 是 [TinyAgent](https://github.com/chenpu17/TinyAgent)，以钉 rev 的 git 依赖引入。

## 许可

Apache-2.0。基于 [russh](https://github.com/Eugeny/russh)、[portable-pty](https://github.com/wez/portable-pty)、[alacritty_terminal](https://github.com/alacritty/alacritty)、[xterm.js](https://github.com/xtermjs/xterm.js)、[Tauri](https://github.com/tauri-apps/tauri)、[rmcp](https://github.com/modelcontextprotocol/rust-sdk) 与 [TinyAgent](https://github.com/chenpu17/TinyAgent) 构建。