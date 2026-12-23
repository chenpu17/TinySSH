# CLAUDE.md

面向 coding agent 的项目工作手册。介绍见 [README](README.zh-CN.md)，当前模块和验证边界见 [2.1 架构与审计](docs/architecture/v2.1-audit.md)。L0、L1 中的内置 Agent、MCP 和协作审批链属于 1.x 历史设计。

## 项目是什么

TinySSH 2.1 是基于 Tauri v2 的 SSH 和本地终端工作台。Codex、Claude Code、agy 由用户在本地或远端终端运行。项目不内置模型服务。提交信息、文档和注释用中文。

- `src-tauri/src/commands` 连接桌面和移动端命令。参数和结果契约在 `ui/src/adapter/bridge.ts`，浏览器模拟实现在 `ui/src/demo.ts`。
- `crates/core-session` 管理连接、会话、命令和传输，`session-api` 提供接口和类型，`transport-ssh` 和 `transport-pty` 处理 SSH 和本机终端。
- `remote-daemon` 维护远端 PTY，`remote-protocol` 管理回放、流控和写租约，`term-core` 处理屏幕与终端语义。
- `vault` 管理 SQLite 和凭据，`platform-api`、`platform-android` 提供平台能力，`cli`、`testbed` 分别提供命令行和测试支持。完整清单见根 Cargo.toml。

## 常用命令

```bash
# 前端 demo（纯浏览器，无需 Rust）
cd ui && npm ci && npm run dev        # http://localhost:5183
npm test                              # 已有开发服务器时运行
npm run test:isolated -- 197- 198-    # 另起独立端口，按文件名筛选
npm run build                         # 浏览器版
npm run build -- --mode native        # 原生内嵌资源，排除 demo
cd ..

# 桌面 / Rust
cargo run -p tinyssh-app                      # dev（需 ui dev server）
cargo test --workspace -j 4                   # 并行过高会页面文件耗尽 os error 1455
cargo build -p tinyssh-app --release --features custom-protocol   # 便携 exe（必须带 feature，否则 localhost 拒连）
# tauri.conf.json 不要再写 build.windows.staticVCRuntime：cargo-tauri 2.10.1 的 schema
# 直接报 Additional properties 拒掉（android 构建同一条校验）；crt-static 由 .cargo/config.toml
# 的 rustflags 提供，是全部 cargo 调用的真实链路源

# e2e（docker sshd）
TINYSSH_E2E_SSHD=1 cargo test --workspace

# Android（移动端 v1：SSH + tmux）
cargo tauri android build --target aarch64 --apk --debug --ci -f mobile   # 必须显式 -f mobile
bash scripts/android.sh devices                                          # SDK 里的 adb（PATH 通常没有）
(cd src-tauri/gen/android && ./gradlew :app:lintUniversalDebug)          # CI 同款 lint 门（需 ANDROID_HOME）
```

UI 测试环境：`TINYSSH_UI_CHROME` 指向 Edge/Chrome（如 `C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe`）、`TINYSSH_UI_BASE=http://127.0.0.1:5183`，在 `ui/` 下跑 `node test/run.cjs`。**跑全套前先杀 tinyssh-app（逐帧采样怕负载）；cargo 与 Playwright 永不并发。** `ui/` 唯一依赖是 playwright-core。

真机验证：`TINYSSH_WEBVIEW_ARGS="--remote-debugging-port=<port>"` 起应用，CDP 接入；DEV 构建页面有 `__t_terms` 助手（release 走 `__TAURI_INTERNALS__.invoke`）。

Android 模拟器验证：装 `adb install -r src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk` 后起 `com.tinyssh.app/.MainActivity`；WebView 调试端口走 `adb shell cat /proc/net/unix | grep webview_devtools_remote_` + `adb forward tcp:9333 localabstract:…`，Playwright `connectOverCDP` 在 Android WebView 上不支持（Browser context management is not supported），用原生 WebSocket 发 CDP `Runtime.evaluate`。触摸长按用 `input motionevent DOWN/UP`（`input swipe` 同点零距离会提前松手，长按根本不触发）。**用完必须 `adb emu kill`**——模拟器空转吃满 CPU（历史 bug）。

## 硬性约定

- **提交与推送仅在用户明确要求时进行**；`.zcode/` 永不入库（`git add -A && git reset -q -- .zcode/`）。
- **机密纪律**：测试凭据只经 `TINYSSH_LIVE_*` 环境变量传入，绝不写进仓库任何文件（含文档、fixture、探针脚本）。
- **安全边界**：主机指纹与跳板按实际目标验证。高危粘贴需确认，Agent 链接按原会话解析，回放和未确认输入不得触发自动重发。
- **终端真源**：终端状态以 term-core 为唯一真源，前端不自行推导。
- **demo 域保真**：`ui/src/demo.ts` 是后端行为的镜像（含 `new_session` 幂等合并等语义）；改后端行为必须同步 demo（实锤：#29 删除曾拿「是否目录键」判目录，把指向目录的符号链接误判成目录，与后端 lstat `kind` 口径分叉）。
- **模块边界**：`src-tauri/src/lib.rs` 只留装配、启动与窗口事件（`main.rs` 是 `run()` 的薄壳，移动端复用 lib）；新 Tauri command 按域放进 `src-tauri/src/commands/`，并在 `commands/mod.rs` 声明/重导出。`core-session/lib.rs` 新增纯逻辑优先落独立子模块。
- 用户反馈与待排期问题记录在 [docs/known-issues.md](docs/known-issues.md)；修完补「验证方式」再关闭。
- **本机条目**：`local` 主机不可编辑/删除（`LocalHostImmutable`），唯一生成/复活途径是 `ensure_local_host`。
- 改 UI 后先 `npm run build` 再打 release；版本号三源同升（根/tauri.conf/ui package.json，build.rs 注入编译时间），`cargo test -p session-api --tests` 的 `version_consistency` 会拦漏改。
- 新增/改名 Tauri command 必须同步 `ui/src/adapter/bridge.ts` 的 `CmdArgs`/`CmdRet`；`cargo test -p session-api --tests` 的 `command_parity` 会拦单边改动。真正的单一真源仍待 ts-rs/specta 代码生成，方案见 [contract-codegen](docs/architecture/contract-codegen.md)。
- 提交信息风格：一句话中文摘要（可带冒号分类前缀），密度向既有 git log 看齐。

## 数据兼容

2.1 使用 Vault schema 10。正常打开 v9 库时先自动生成 `<库路径>.v9.bak`，失败则不迁移。旧快照可能包含明文终端输出，须妥善保管。也可在升级前用 `tinyssh --db <旧库> vault backup <新路径>` 另存副本。旧程序不能读取升级后的库。调试和原生冒烟用隔离目录、测试库和临时密钥。详见[兼容说明](docs/architecture/v2.1-audit.md)。

## wry 本地补丁

`vendor/wry` 是 wry 0.57.0 的本地副本，只改 `src/android/main_pipe.rs`（KI-129：Android 主线程管道 bounded→unbounded + 写端 O_NONBLOCK），根 `Cargo.toml` 以 `[patch.crates-io] wry = { path = "vendor/wry" }` 接入。**升级 tauri/wry 时必须同步升级该副本并重打 `vendor/wry/ki-129-main-pipe.patch`**，流程与回归方式见 `vendor/wry/TINYSSH.md`；漏掉会让导航形态切换的黑屏 ANR 回归。

## CI（.github/workflows/ci.yml）

push/PR 双跑：ubuntu（fmt + clippy + 除 `tinyssh-app` 外全 crate 测试 + ui build——tauri 壳在 linux 需 webkit2gtk 系统库，故排除）与 windows（全工作区测试 + ui build）。tier2（PR/手动）加 UI specs；tier3（手动）docker e2e。本地同款门禁：`scripts/ci/run.sh`。

## 语言与编码坑

- Rust 字节字面量 `b""` 不能含非 ASCII——中文测试数据用 `"…".as_bytes()`。
- PowerShell prompt 读状态码必须首条语句（`$?` 会被赋值语句置 true）。
- wmic `format:list` 的 CommandLine 与 ProcessId 分两行。
- 含反斜杠的代码写文件用工具（Edit/Write），别走 shell heredoc（会被吞一层）。
