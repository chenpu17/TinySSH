# 贡献指南

感谢你愿意改进 TinySSH。它是一个以「免费、开源、轻量、顺手、可靠的 SSH 客户端」为目标的桌面与移动终端；AI 助手是可选能力，不是贡献的前提。

## 开始之前

- 先读 [L0 系统设计](docs/architecture/l0-system-design.md) 与 [L1 组件设计](docs/architecture/l1-component-design.md) 的相关章节；
- 查一下 [已知问题](docs/known-issues.md) 与现有 issue，避免重复工作；
- 较大的功能或跨 crate 契约改动，先开 issue 对齐范围，再动代码。

## 开发环境

需要 Rust ≥ 1.86、Node ≥ 22。

```bash
# 前端 demo（纯浏览器，不需要 Rust）
cd ui && npm ci && npm run dev     # http://localhost:5183
npm test                           # UI 全量（headless Playwright）
npm run build                      # tsc + vite build

# 桌面应用（需要上面的 ui dev server）
cargo run -p tinyssh-app
cargo test --workspace -j 4        # Windows 上 -j 4 可避免页面文件耗尽

# 发布构建（必须带 custom-protocol）
cargo build -p tinyssh-app --release --features custom-protocol
```

端到端测试需要 docker sshd：

```bash
scripts/dev-sshd.sh
TINYSSH_E2E_SSHD=1 cargo test --workspace
```

## 提交前门禁

至少跑与改动相关的门禁；跨 crate 或命令契约改动请跑全量相关项：

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace -j 4
cargo test -p session-api --tests       # 命令契约 / 版本一致性
cd ui && npm run build && npm test
```

- 新增或改名 Tauri command 必须同步 `ui/src/adapter/bridge.ts` 的 `CmdArgs`/`CmdRet`；`command_parity` 会拦单边改动。
- 改后端行为必须同步 `ui/src/demo.ts` 的镜像语义，否则 UI 回归跑在错误世界上。
- 版本号三源同升（根 `Cargo.toml`、`src-tauri/tauri.conf.json`、`ui/package.json`），并刷新 `Cargo.lock`。

## 代码约定

- **模块边界**：`src-tauri/src/lib.rs` 只留装配、启动与窗口事件；新命令按域放进 `src-tauri/src/commands/`；`core-session/lib.rs` 的新纯逻辑优先落独立子模块。
- **终端真源**：终端状态以 `term-core` 为唯一真源，前端不自行推导。
- **审批链**：Agent 与人类共用同一张危险形态规则表；传输必审；不要新增绕过路径。
- **本地优先**：不引入强制云账号、遥测或未说明的数据上传。
- **跨平台**：Windows 是第一平台；移动端代码经 `platform-api` 注入，核心域不写 `cfg`。

## 提交信息

一句话中文摘要，可带冒号分类前缀，密度向既有 `git log` 看齐：

```text
修复 SFTP 批量下载跨会话错投
重构:标签身份改为稳定 tab_id
```

不要在一个提交里混入无关重构。提交信息不需要署名工具或生成器。

## 机密与隐私

- 测试凭据只通过 `TINYSSH_LIVE_*` 环境变量传入，绝不写进仓库任何文件（含文档、fixture、脚本）。
- 不要在 issue、PR、日志或截图中放入私钥、口令、vault 数据库、真实主机地址或会话记录原文。
- 需要附诊断信息时，使用应用内脱敏诊断包，并先自行检查。

## Pull Request

请说明：

- 改动解决什么问题，用户可见行为有什么变化；
- 复现步骤与验证命令/结果（包括未验证项）；
- 涉及的平台与主题（浅色/深色、窄窗、移动端）；
- 如改 UI，附真实运行截图，不用设计示意冒充实测。

CI 必须保持绿色。评审通过后会由维护者合并；发布节奏由维护者决定。
