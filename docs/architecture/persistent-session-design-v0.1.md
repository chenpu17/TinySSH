# TinySSH 原生持久会话

## 产品设计与技术方案设计 v0.1（专家评审稿）

| 项目 | 内容 |
|---|---|
| 产品名称 | TinySSH Persistent Session（原生持久会话） |
| 远端组件暂定名 | `tinysshd`（轻量远端会话守护进程，非 SSH Server） |
| 文档版本 | v0.1 / 2026-12-11 |
| 状态 | Draft · 待独立专家评审；尚未实施或验证原型 |
| 仓库 | [chenpu17/TinySSH](https://github.com/chenpu17/TinySSH) |
| 设计基线 | main `2ef138b`（v1.1.4）；原始提案位于 `release/1.1.4`，提交 `40bb5ad` |
| 首批目标 | Linux x86_64 / aarch64 远端；TinySSH 桌面客户端；单写者；可选安装 |
| 评审对象 | 产品/UX、SSH/PTY/终端、分布式协议、系统与安全、测试与性能专家 |

> **产品主张：连接可以断开，工作不必因此中断。** 用户登录 SSH 后，可选择安装一个轻量远端助手；以后新建的持久会话尽量保持原生 SSH 的操作手感，断线后重新接入原进程。未安装助手的服务器完全不受影响。
>
> “体验强于 tmux”是待证实的产品目标，不是已经取得的性能或兼容性结论。原始字节透传不等于完整终端状态恢复；远端进程保活也不等于进程能跨服务器重启存活。本稿不授权立即改造现有主架构。

---

## 0. 执行摘要与评审结论请求

建议批准一个受限的技术验证专项，而不是立即批准全量产品开发。

| 决策 | 建议 | 理由 / 边界 |
|---|---|---|
| D01 产品定位 | SSH-first，守护进程完全可选 | 不要求用户或企业统一安装；拒绝安装后仍是完整 SSH 客户端 |
| D02 架构策略 | 增量接入，保持标准 SSH | 复用现有认证、跳板、SFTP、终端渲染、工作空间；只扩展会话持有及恢复链路 |
| D03 远端实现 | 独立 Rust 二进制 `tinysshd`、独立协议 crate | 不把完整 CLI、Vault、MCP、AI 依赖部署到服务器 |
| D04 传输 | SSH 已认证连接内的无 PTY 双向 exec 流 + 本机 IPC | 不增加网络监听端口，不引入新的远程认证或加密协议 |
| D05 恢复 | 先做热恢复；冷恢复必须有可信状态基线；缺口显式降级 | 不能只凭 8 MiB 字节环保证任意画面恢复 |
| D06 控制 | 远端单写者租约，客户端 Human/Agent 仍独立仲裁 | 防止两台客户端同时写入或互相改变 PTY 尺寸 |
| D07 持久化 | 远端默认内存有界缓存；本地加密检查点可选 | 敏感终端内容不可默认长期落远端磁盘 |
| D08 范围 | Linux 优先；保留 tmux；多端无损接力、预测回显后置 | 先证实增益，控制工作量与产品风险 |

三道决策门：**G0** 最小 PTY 保活成立；**G1** 续流与终端保真成立，证明相对 tmux 的体验价值；**G2** 产品集成、发布与非安装用户回归通过。任何阶段均可停止而不影响现有产品。专家应优先否决错误的恢复、安全或生命周期假设，而不是只审核实现语言。

## 第一部分 · 产品设计（PRD）

## 1. 背景与目标用户

TinySSH 已支持普通 SSH、tmux、标签/分屏、专注模式、静林护眼主题、SFTP、主机监控及本地终端。当前产品战略是免费、开源、轻量、舒适、可靠地服务人类 SSH 用户；AI 相关能力不作为本专项建设重点。

大量交互式工作（远程编辑、Shell、Claude Code、Codex、Antigravity CLI 等）持续时间较长。普通 SSH 连接关闭后，依赖其 PTY 的任务可能退出；tmux 可以让任务独立于连接继续运行，但引入一层终端解析/输出重构、按键处理、终端能力协商及额外的会话学习成本。具体延迟和兼容性取决于 tmux 版本、配置与应用，不能预先假定其绘制量一定翻倍或 Esc 延迟一定为 500ms。[S4]

核心用户：高频 SSH 的开发者、运维工程师、AI 研发人员及多服务器用户。典型需求：切换网络、电脑休眠、客户端退出后，重新进入原先的远端工作进程，尽量保留原始终端体验。

### 1.1 用户价值与非目标

| 用户需求 | 目标体验 |
|---|---|
| 防止断线丢工作 | 受支持环境中，远端 PTY 与程序不随 SSH 传输关闭而退出 |
| 不学习 tmux | TinySSH 原生标签、分屏和命名管理持久会话 |
| TUI 手感与保真 | 不嵌套 tmux；尽量接近原生 SSH，保留 ANSI/真彩/鼠标/IME 等语义 |
| 安装自主 | 仅对明确同意的主机/账号部署助手；无 root、无额外网络端口 |
| 随时回去 | 重连原会话，清楚显示历史恢复质量与输入是否可用 |
| 企业限制 | 禁止执行助手、禁写目录、只允许 SFTP/强制命令等时，按既有权限正常使用原功能 |

非目标：替代 sshd；重写 SSH 协议；替代 tmux 的全部窗口、插件与共享能力；跨主机迁移进程；跨服务器重启/内核崩溃恢复内存进程；后台服务绕过管理员安全策略；云托管、强制账号、遥测；第一版预测回显、多端并发写、任意新客户端无损还原全部历史。

## 2. 产品范围与三种模式

| 能力 | 普通 SSH（Direct） | 现有 tmux | 原生持久会话（Daemon） |
|---|---|---|---|
| 是否安装助手 | 否 | 否；依赖远端 tmux | 用户明确同意后安装 |
| 远端 PTY 持有者 | sshd 会话路径 | tmux | tinysshd |
| 正常操作 | 原有语义 | 原有语义 | 原生字节流；现有 UI |
| 关闭连接 | 原行为 | 原行为 | detach，保留远端会话 |
| 重新进入原进程 | 不保证 | tmux attach | 有效身份匹配后 attach |
| 画面恢复 | 原有快照/新 shell | tmux 能生成当前屏幕 | 热恢复无损条件成立时增量回放；其他情形见 §8 |
| 默认策略 | 不变 | 不变 | 默认关闭、按主机/账号启用 |

这三种模式共存，同一台主机可以有不同类型的会话。存量 Direct/tmux 不改变；创建时确定会话后端，不将一个正在运行的普通 SSH PTY 无声迁移进助手，不迁移已有 tmux。用户仍可在 Daemon shell 中自行运行 tmux，但这不是原生持久化依赖。

### 2.1 首次使用：安装授权与能力探测

设计优先：普通 SSH 首连不因助手探测、下载、安装或失败而阻塞。只有已完成主机指纹校验与 SSH 用户认证的连接才能启动安装流程。

- 新用户默认普通 SSH；已连接后可用非模态提示引导；不自动上传、执行安装脚本、修改 shell 启动文件或系统配置。可选的只读探测需要产品明确披露，若用户选择不提醒则不后台探测助手。
- 若用户在创建会话前显式选中持久模式，则认证成功后、创建交互 Shell 之前完成探测与同意流程；取消即返回普通 SSH 创建路径或取消连接（由用户选择）。
- 若普通 Shell 已经运行，提示“为此主机启用；新建持久会话生效”，不替换现有 Shell、不销毁任务。若用户需要，可保留原标签并新开持久标签。
- 用户可选择“安装并启用”“暂不安装”“此主机不再提醒”。后两者不改变现有会话。已安装也不代表所有标签自动使用助手；按主机偏好/单次覆盖选择。
- 企业环境可设置全局禁用远端助手（包括部署/升级/自动探测）；所有高级功能入口保持可达，普通 SSH 不受影响。

**概念线框 A：首次连接提示（非实测截图）**

```text
┌─ 已连接 dev-server · SSH ────────────────────────────────────┐
│ ● 已认证 · Linux aarch64                                    │
│                                                              │
│ 让新的 SSH 会话在断线后继续运行                               │
│ 安装 TinySSH 轻量远端助手，可在支持的主机上保留远端工作。      │
│ 无需 root，不开放额外网络端口；仅安装到当前用户目录。          │
│                                                              │
│ 安装位置：~/.tinyssh/…    版本 / 大小 / 来源：[查看详情]       │
│ 当前已打开的普通 SSH 会话不会改变。                           │
│ [安装并新建持久会话]  [暂不安装]  [此主机不再提醒]            │
└──────────────────────────────────────────────────────────────┘
```

```mermaid
flowchart TD
  A[按现有流程验证主机指纹与 SSH 用户] --> B{用户已启用持久模式}
  B -->|否| C[普通 SSH / 原有 tmux 路径]
  C --> D[可选安装引导 非阻塞]
  B -->|是| E[探测远端环境与助手版本]
  D -->|明确同意| E
  D -->|拒绝或忽略| C
  E --> F{兼容助手已验证}
  F -->|否| G[确认安装 / 升级]
  G --> H{成功且可保活}
  H -->|是| I[新建 / 选择远端持久会话]
  H -->|否| J[如实说明原因 用户选择重试或普通 SSH]
  F -->|是| I
  I --> K[原生终端工作区]
```

### 2.2 日常使用：连接与会话分离

概念线框 B：主机与会话状态仍在现有终端/专注态呈现，不添加巨大管理面板；从现有命令面板、标签右键和主机详情进入持久会话列表。

```text
┌─ TinySSH  dev-server [持久] ●  logs [持久] ○  test [普通] ● ─┐
│  dev@server:~/workspace $                                    │
│  … 正常终端内容 …                                             │
│                                                              │
│  状态：持久会话 · 已连接  /  断线 · 远端状态待核实            │
└──────────────────────────────────────────────────────────────┘
标签右键：分离（保留远端会话） / 结束远端会话… / 会话详情
主机右键：新建普通 SSH / 新建持久会话 / 已存在的持久会话…
```

| 操作 | 持久模式语义 | 保护要求 |
|---|---|---|
| 正常关闭 App | detach；可保存本地加密检查点 | 不等待远端任务完成，不主动 kill |
| 网络中断/休眠 | attachment 断开；远端任务可能仍存活 | 未重新验证前不宣称远端存活；不接受排队命令 |
| 关闭持久标签 | 默认分离，首次解释；可明确选择结束 | 关闭 UI 不等于杀任务；不改变旧模式的 × 行为 |
| 选择原会话/恢复现场 | 重新认证、核验身份，attach | 不创建替代 shell 冒充原现场 |
| 明确结束 | 终止该助手管理的会话，并核实退出 | 显示主机、账号、会话名、可能影响；破坏性确认 |
| 卸载助手 | 列出正在运行的会话，默认不终止 | 有活会话时拒绝卸载或用户逐项明确结束；禁止任意 kill |

对远端 `exit` 或前台进程正常退出，显示退出状态；终止管理会话并不保证已自行脱离其进程组/会话的后台任务全部结束，不做超出权限的清理。

### 2.3 断线时的 UX

采用现有状态栏、通知与专注模式语言，不打断其他工作。

| UI 状态 | 用户可见文案（示例） | 可操作性 |
|---|---|---|
| 活跃连接 | 持久会话 · 已连接 | 正常输入 |
| 断线/休眠 | 连接中断，远端状态待核实 | 保留历史画面、只读；重试/停止 |
| 恢复中 | 正在恢复原会话与缺失输出… | 禁止新输入，显示进度（已知时） |
| 原会话 + 完整热恢复 | 已接回原会话 | 确认控制权后输入 |
| 原会话 + 历史缺口 | 原会话仍在，但部分终端历史缺失 | 明确重绘/恢复方式，用户确认继续 |
| 原会话 + 无可信画面基线 | 已接回原进程，当前画面待恢复 | 不能把未知画面当准确画面；引导用户明确重绘 |
| 助手/会话不存在 | 原持久会话已不可恢复（证据明确时） | 重试 / 主动新建；不自动替换 |
| 无控制权 | 会话已被其他客户端接入 | 首版拒绝并发写；后续可只读/显式接管 |

### 2.4 安装、升级与管理入口

主机详情或设置显示：未安装、已安装但未启用、版本、协议兼容性、最近检查、活会话数、受限原因。允许手动检查、启用/关闭新建持久会话、更新、卸载。关闭偏好不终止已有任务；卸载和终止必须单独确认。

默认不自动升级正在持有活跃 PTY 的 daemon；新版二进制可旁路安装，旧实例继续使用原协议，待无活会话后再切换。不能安全并存时延迟升级。第一版不追求热迁移 PTY FD 或在运行中替换持有者。

## 3. 发布范围与产品成功指标

| 阶段 | 范围 |
|---|---|
| 技术原型 M0–M2 | Linux x86_64/aarch64；单客户端；独立 harness；现有客户端原则上不改 |
| Beta M3–M4 | Windows/macOS/Linux 桌面按验证平台开放；Linux 远端；显式安装、列出/新建/分离/结束、热恢复、同设备重启后有条件恢复；普通 SSH/tmux 零回归 |
| 后续 | Android 客户端适配、macOS 远端；多端观察/接力、不同尺寸；Windows 远端 ConPTY、预测回显仅经需求验证后立项 |

用户不统一安装是常态：必须实测助手不存在/拒绝/禁用/不兼容、已安装的混合主机库，不得让助手成为连接前置条件。产品成功定义：无需学习 tmux 即可可靠保留工作进程，日常体验接近原生 SSH，在真实 TUI 的交互、恢复、可读性上有可重复的综合优势；不是以功能数量取胜。

---

## 第二部分 · 技术方案（TDD）

## 4. 现有架构约束、复用与改造范围

原始提案：[remote-session-daemon.md](https://github.com/chenpu17/TinySSH/blob/40bb5ad8009bd079c4dd3aa2f0aa2d3884ca78b9/docs/architecture/remote-session-daemon.md) [S1]。以下基于同提交源码静态走查，不代表功能已实现。

- `session-api::transport::ChannelHandle` 已封装 write/resize/exec_fresh/signal/reconnect/close/SFTP/forward，`subscribe_output` 目前是可丢块的 `broadcast::Receiver<Vec<u8>>`，不能直接承担可靠远端续流；现有 `output_seq` 是客户端本地输出路径的编号，不能当作远端 byte offset。[S2]
- `transport-ssh::establish` 当前认证后建立 PTY、`request_shell`；已有 fresh exec 和交互通道实现，应新增复用已认证连接的双向无 PTY exec stream。不要再建完整认证栈。[S2]
- `core-session::on_transport_reconnect` 当前重连成功进入 reset_scene_after_reconnect，重置现场并重新注入 shell integration；Daemon 接回原进程时不能盲目 reset/reinject（命令可能正处于运行或 TUI 中）。[S2]
- `term-core` 使用终端解析模型，已有 `ScreenCheckpoint` 及 UI `applyCheckpoint`/`createOutputFeed`；当前快照可帮助显示，不等于完整 parser state 序列化。已有工作空间身份和恢复机制继续沿用。[S2]
- `tinyssh` 完整 CLI 引入 core-session、Vault、MCP、审批、审计、HTTP 等依赖，远端应独立编译最小子集。[S2]

```mermaid
flowchart TB
  subgraph Client[现有 TinySSH 客户端]
    UI[React UI / xterm.js / 标签与分屏]
    W[Workspace / 既有会话身份与恢复]
    SM[Session Manager / 现有审批与审计]
    TC[term-core / 本地终端语义真源]
    UI --> SM
    W --> SM
    SM <--> TC
    TC --> UI
    SM --> D[Direct adapter 原路径]
    SM --> T[tmux 原路径]
    SM --> P[PersistentSession adapter 新增]
    D --> SSH[现有 SSH 认证/跳板/连接管理]
    T --> SSH
    P --> RS[Remote protocol / 续流接收]
    RS --> SSH
    FS[SFTP / Fresh exec / Forward / 监控] --> SSH
  end
  subgraph Host[远端主机 · 当前 Unix 用户]
    SD[sshd]
    BR[stdio attach/control bridge 无 PTY]
    IPC[私有 Unix socket]
    DS[tinysshd · 会话目录与 PTY 持有]
    B[有界原始输出环]
    PTY[独立 PTY / 子进程组]
    Shell[Shell / TUI / 交互程序]
    SD --> BR --> IPC --> DS
    DS --> B
    DS <--> PTY <--> Shell
  end
  SSH <-->|标准 SSH 加密会话| SD
```

图中 Direct/tmux 为逻辑路径，不要求将现有 tmux 实现改写成独立传输系统。SSH 连接层与 PTY 持有方式正交；同一认证连接上 Fresh exec、SFTP、转发继续走原协议。Daemon 不是 sshd，也不是 Shell 中嵌套的终端模拟器。

### 4.1 模块责任与仓库布局（建议）

```text
crates/
  remote-protocol/          # 新增，纯帧编码/解码/状态/测试向量
  remote-daemon/            # 新增，tinysshd，PTY/IPC/会话资源与协议
  transport-ssh/            # 现有；共享认证连接 + exec stream + daemon adapter
  core-session/             # 现有；持久会话编排、生命周期、审计、续流接收
  session-api/              # 现有；向后兼容 capability/type/操作契约
  term-core/                # 现有；回放/检查点与状态恢复扩展
  vault/                    # 现有；用户偏好、加密检查点引用等
src-tauri/src/commands/     # 现有；安装/列举/新建/分离/结束
ui/                         # 现有；轻量设置、提示与状态；不另建终端渲染器
```

| 模块 | 变更程度 | 约束 |
|---|---|---|
| remote-daemon、remote-protocol | 独立新增 | 禁止依赖 GUI、完整 CLI、MCP、Vault、AI；可用 portable-pty 或经评审的薄 POSIX 实现 |
| transport-ssh、core-session | 重点增量 | 复用原认证；持久模式新增分支；不重新实现 Direct/tmux |
| session-api、term-core、workspace | 局部扩展 | 兼容老客户端/存档，稳定远端身份，明确序号与恢复质量 |
| UI、Tauri command | 小幅增量 | 复用现有主题/标签/分屏/命令面板/原生终端 |
| SFTP、监控、Vault、审批、转发 | 原则上复用 | 不假定复用无需改动；检查会话与连接生命周期、权限、路径上下文及失败处理 |

建议新增语义接口（伪 Rust，不冻结现有 trait ABI）：

```rust
// 连接仍由现有 SSH 层持有；本接口只描述交互终端的接入语义。
trait PersistentTerminal {
    async fn attach(&self, request: AttachRequest) -> Result<AttachResult>;
    async fn write_input(&self, lease: Lease, bytes: &[u8]) -> Result<InputOutcome>;
    async fn resize(&self, lease: Lease, size: TerminalSize) -> Result<()>;
    async fn detach(&self) -> Result<DetachOutcome>;
    async fn terminate(&self, confirmed: TerminationIntent) -> Result<TerminateOutcome>;
}
```

不要把 `ChannelHandle::close/force_close/signal(Kill)` 无声映射成远端 terminate。显式区分 `disconnect_transport`、`detach_session`、`terminate_session`，保留旧模式语义；SSH EOF/桥接进程退出仅触发 detach。持久会话不因丢失 `ChannelHandle` 引用而主动 kill。Managed Shell exec 不自动重新执行；新开 fresh exec、SFTP、转发的连接/认证语义仍为现有 SSH 能力，不承诺其任务随 PTY 保活。CWD 失效或不可核实时不能用陈旧目录进行文件操作（关联 #74）。已有 Agent 审批/审计和人类粘贴防护仍经过核心，不允许 Daemon 路径形成旁路。

## 5. 远端进程模型、会话身份与生命周期

### 5.1 进程模型

M0 推荐每 Unix 用户一个 on-demand daemon（同一 `tinysshd` 二进制具有 serve、bridge/control 等角色），各会话独立 PTY、子进程组、读写任务、字节环与生命周期。该选择最简单，但 daemon 本身是故障域：一个进程崩溃可能使全部 PTY 丢失。M2 评审对比独立 per-session holder + 轻量目录/代理方案；只有在故障隔离、升级收益明确时引入，不在 M0 同时实现两套。

- 由用户授权的 SSH exec 启动/复用助手，Unix 本机 IPC 负责协商与转发；PTY master 的唯一持有者不在短命 exec bridge 中。fork/setsid、controlling tty、正确的 session/process group、继承 FD 清理、stdin/stdout/stderr 分离、child wait/reap、EIO/EOF 均需要真实系统验证。子 Shell 登录语义、rc、locale、TERM、terminfo、HOME、cwd 与直接 SSH 对齐；termios 初始值来自协商/系统合理默认并实测 Ctrl-C/Ctrl-Z、作业控制、密码输入和前台进程组。不要将环境全量继承或上传凭据；SSH_AUTH_SOCK、DISPLAY、端口转发、PAM 环境等可能随连接失效，显示真实边界。
- daemon 启动须有单实例/锁与 ready 握手；陈旧 socket 需确认所有权和实例身份，不能仅凭 PID 或连接失败就删除活实例。IPC 路径应为用户私有、本机文件系统，实际验证 Unix socket 长度、NFS HOME、XDG_RUNTIME_DIR 退出清理行为；不允许退回公开可写目录。
- Linux `KillUserProcesses`、session scope、容器生命周期、管理员策略可能终止整组进程。[S5] 先测试实际保活能力；不自动启用 linger、不改 logind、不修改管理员配置或规避策略。受限时显示“此主机无法可靠保持会话”，普通 SSH 正常可用。可选合规用户服务启动方式需独立评审和授权。
- 无客户端时继续排空 PTY 并缓存，不因慢客户端阻塞全局；PTY 输出持续消耗有界内存，旧数据可显式淘汰。默认不因静默或长期 detached 而杀活会话（训练任务可能数小时无输出）。只清理已退出会话的元数据/缓存及无活会话的空 daemon；可选退出后保留期限。远端重启、daemon 崩溃、OOM、管理员 kill 可能丢任务；不得暗中重建同名任务。

### 5.2 身份模型（v0.1）

| 标识 | 作用 |
|---|---|
| `HostRef` | 客户端主机条目 + 已校验 SSH 主机身份/账号；跳板链/集群地址变化须核验实际服务端 |
| `DaemonInstanceID` | daemon 启动时生成随机实例 UUID；不依赖 PID 或主机名 |
| `RemoteSessionID` | 创建远端持久会话时的随机 UUID，不依赖用户可修改的显示名称 |
| `SessionEpoch` | 每次 PTY/进程生命周期的随机代际；禁止沿用旧 offset 解释新进程 |
| `CreateRequestID` | 客户端随机幂等键；同 daemon 实例内重复 CREATE 不重复 spawn |
| `AttachmentID` | 每次接入实例的唯一身份 |
| `WriterLease/ControlEpoch` | 单写者租约与单调 fencing 代际，过期/旧控制者不能写入或 resize |
| `TabID / ViewID` | 沿用本地工作空间标识；只引用 remote identity，不充当远端身份 |

远端恢复 key = 已验证的主机/账号 + DaemonInstanceID + RemoteSessionID + SessionEpoch。缓存/检查点、审计和工作空间引用均绑定此 key。远端身份不匹配或创建结果未知时明确对账（LIST/查询 CREATE），不按照主机名、标签名或 PID 猜测接入另一会话。用户确认主机指纹更换后仍需单独确认原会话身份，不自动认领。

### 5.3 两条独立状态机

```mermaid
stateDiagram-v2
  [*] --> Creating
  Creating --> Running: PTY与子进程建立
  Creating --> Failed: 创建失败
  Running --> Exiting: 明确结束或Shell退出
  Exiting --> Exited: 已核实退出状态
  Running --> Lost: daemon或主机生命周期丢失
  Exited --> Collected: 退出记录保留期届满
  Failed --> Collected
```

```mermaid
stateDiagram-v2
  [*] --> Attaching
  Attaching --> Replaying: 身份匹配且有基线
  Attaching --> Degraded: 缺口或无基线
  Attaching --> Conflict: 写者冲突
  Replaying --> Live: 顺序边界已核对且获租约
  Replaying --> Degraded: 无法连续恢复
  Live --> TransportLost: 网络或桥接断开
  TransportLost --> Attaching: 重新认证后重接入
  Live --> Detached: 用户分离
  Degraded --> Live: 明确恢复或用户确认可继续
  Conflict --> Attaching: 释放后重试
  Detached --> Attaching: 用户重新接入
```

远端生命周期是远端事实；本地 transport/attachment 状态不可替代它。断线显示 Unknown（待核实），而非直接假定 Running/Lost；只有证据确认不存在或 epoch 变化才判定原会话丢失。用户停止重连不终止远端任务。

## 6. 传输与协议设计

### 6.1 通道选择

RFC 4254 已定义 session channel、exec、data、extended data、流控及关闭。[S3] 通过现有 SSH 认证连接开无 PTY 的 exec 双向流，stdout 仅承载二进制协议，stderr 为有界诊断；PTY 在远端助手内部创建。无需监听新的 TCP/UDP 端口，也不修改 sshd 或网络安全组。检测远端 shell startup banner/强制命令污染 stdout，握手不合法立即失败；不能扫描任意字节尝试伪造合法帧。

桥接进程仅处理 stdio 与私有 IPC，退出不终止远端 PTY。复用 SSH 通道流控，新增 `open_exec_stream` 支持持续 stdin 写、数据/EOF/close/exit 区分与取消。stdin 只用于协议，不拼接用户命令为本地 shell 字符串；启动命令固定且安全引用已验证助手绝对路径，用户输入经 INPUT 帧送 PTY。

### 6.2 Wire v0.1（提案，评审后冻结）

固定 framing、可增量解码、严格长度上限。建议二进制 DATA/INPUT 快路径 + 小型 JSON 控制 payload（仅明确 schema，64 位数值使用定宽二进制或十进制字符串，禁止 JS 浮点精度丢失）。

```text
u32 BE frame_len          // 后续 header + payload 的长度，不含此字段
u8     kind
u8     flags              // v1 未协商的 flag 必须拒绝
u16 BE reserved           // v1 必须为 0
u64 BE request_id         // 关联请求/应答，主动流事件可为 0
bytes  payload
```

建议帧长最大 1 MiB、DATA/INPUT 单帧不超过 64 KiB、普通控制帧不超过 64 KiB；在分配内存前校验长度/枚举/类型，限制 JSON 深度与字符串长度、集合项数；数据按需分片，不使用无限队列。HELLO 固定初始 framing（含协议 magic/版本范围/caps），双方协商交集；无交集返回 `UnsupportedVersion`，不得在未协商状态下猜测消息。协议兼容测试向量跨版本固定；不允许通过未授权降级绕过必要安全能力。数字上限及编码选择属于待评审参数。

| 帧 | 方向 | 核心语义 |
|---|---|---|
| HELLO / HELLO_OK | 双向请求/应答 | 版本区间、能力、daemon 实例身份、资源约束 |
| CREATE / CREATED | C→S / S→C | create_request_id、初始尺寸、TERM 等受限选项；返回 session/epoch；重发幂等 |
| LIST / SESSIONS | C→S / S→C | 分页返回本用户助手管理的会话，非任意远端进程列表 |
| ATTACH / ATTACHED | C→S / S→C | 完整 session identity、resume_offset（nullable）、期望尺寸、恢复能力、lease、环范围 |
| REPLAY_BEGIN / END | S→C | `from` 与 `cutover`，明确回放/直播边界 |
| DATA | S→C | `offset:u64` + 原始 bytes；offset 为首字节位置，长度推导 end |
| ACK | C→S | `next_applied_offset`，已安全消费的下一字节位置；不代表已持久化 |
| REPLAY_GAP | S→C | requested/oldest/next、原因；不静默跳过 |
| INPUT / INPUT_RESULT | C→S / S→C | attachment、control epoch、input id、bytes；写入结果或 Unknown；不代表命令成功 |
| RESIZE / RESIZED | C→S / S→C | lease、合法 cols/rows；实际生效几何、控制事件序号/输出边界 |
| LEASE / REVOKED | S→C | 取得/续约/撤销，fencing 代际；首版单写者冲突拒绝 |
| PING / PONG | 双向 | 活性，不视为业务执行确认 |
| DETACH / DETACHED | C→S / S→C | 释放 attachment，不影响 PTY |
| TERMINATE / EXIT | C→S / S→C | 明确授权结束；退出码/信号或未知状态；关联请求 |
| ERROR | 双向 | 结构化错误、可重试性、可安全展示的简明原因 |

每个 attach 流在握手后绑定一个 session/epoch；所有写入及 resize 必须校验已绑定 attachment 和远端 lease。控制通道只承载受限 CREATE/LIST/TERMINATE 等协议操作，不暴露随意执行其他进程的 RPC。任何 stdin 字节最终执行 Shell 的能力只在该用户显式创建的 PTY、既有权限范围内。

### 6.3 输出 offset 与续流不变量

采用 64 位累计字节偏移而非帧序号，区间均为半开 `[start,end)`。`next=0` 表示新 PTY 尚无输出；“无恢复基线”用 `resume_offset=None` 区分，不将 0 当缺省哨兵。

- daemon 单一有序 PTY 读路径为输出定序者，`next_offset` 只随真实读入字节增长；ring 保有 `[oldest,next)`。offset 不因分块方式、重连、重复 ACK 变化。新 PTY 必须新 epoch。溢出或超界明确失败，不允许回绕。
- ATTACH 检查 session identity 与 `requested`。若 `oldest <= requested <= next` 且客户端有合法基线，锁内记录 `cutover=next`、注册读取游标，按序送 `[requested,cutover)`，发 END，再从 `cutover` 继续直播。采用一个连续游标/有界流而非“回放线程+直播线程”无序拼接。不能为慢客户端无限 pin ring；若追赶期间淘汰未读字节，发 GAP 并暂停正常恢复，严禁漏字后继续宣称完整。
- 客户端维护 `expected_next`：`end<=expected` 为重复（忽略），部分重叠仅取未消费后缀；`start>expected` 立即判 gap/重试；校验帧长度、身份和顺序。检查点与 replay 边界须使用同一 offset 坐标。
- ACK 仅表示客户端核心已经连续、安全地应用输出；不能在网络收包、加入 xterm 异步队列或落盘未完成时将其当作已消费。Rust 核心的 `applied_offset` 与前端的本地消费位置分开；前端掉帧优先用既有 core checkpoint/resync。若核心解析状态也丢失，则重新从可信基线恢复。持久化的 `durable_offset` 仅随原子保存成功推进；App 重启不得使用仅存在内存的 ACK 点。
- `term-core` 前的远端 DATA 流使用可检测缺口的有界队列/连续 offset 接收器。不得直接经过当前可丢 `broadcast<Vec<u8>>` 后宣称无损；原 UI fanout 保留其 resync 模型。历史/实时标记必须贯穿语义、审计与回放副作用控制。

```mermaid
sequenceDiagram
  participant C as TinySSH 核心
  participant R as tinysshd
  participant P as PTY
  C->>R: ATTACH(session,epoch,next_applied=1000)
  R->>R: 校验身份并原子登记游标/cutover=1800
  R-->>C: ATTACHED + REPLAY_BEGIN(1000,1800)
  P-->>R: 新输出追加至 ring
  R-->>C: DATA(1000, ...)
  R-->>C: DATA(..., 到1800)
  C->>C: 连续应用到 term-core，抑制历史副作用
  R-->>C: REPLAY_END(1800)
  R-->>C: DATA(1800, ... 实时)
  C->>R: ACK(next_applied)
  Note over C,R: 任意追赶过程若游标被淘汰：GAP，不静默跳字
```

### 6.4 输入与控制权：安全优先

断线时禁用输入、终端自动响应及粘贴提交，不保留待执行命令队列。`INPUT_RESULT` 表示字节写入 PTY 的已知状态（Accepted / Partial / Rejected / Unknown），不是远端命令恰好执行一次；客户端不得自动重发 Unknown/Partial 输入，即使相同 input_id。可在 daemon 实例内维护有界 input-id 去重作为防重复保护，但不承诺跨崩溃 exactly-once。响应丢失应提示用户检查现场再决定；不能自动重复提交 Ctrl-C、Enter 或危险命令。对已排队但未写的旧代际输入，控制权转移后必须撤销；已写进 PTY 的输入不能撤回。

远端在单会话串行状态机/锁内校验 writer lease 与 control epoch，再实际执行 INPUT/RESIZE；不能先校验后异步无保护写入。租约仅由已认证同 UID 的 attachment 获得；心跳续期、明确 detach 或确认连接断开释放；租约超时与抢占需原子 fencing。初期建议心跳 5s、租约 20s（待测）；正常网络丢失可在 lease 到期后接回。第一版并发第二写者拒绝并解释，不默认“最后写者胜”。后续允许显式接管与只读观察；先解决新端基线与授权问题。Human/Agent 的本地 ControlOwner 是内层授权，不代替远端 writer lease；同 UID 的其他本地程序不构成新的安全隔离域。

PTY 真实尺寸仅由当前 writer 设置；掉线时保留最后已确认尺寸，UI 缓存用户新窗口大小，在完成可信回放后再 apply resize。未确认的历史 resize 需通过 geometry/事件边界或明确降级对账，避免按新尺寸重放旧数据。多端不同窗口尺寸不争抢远端 PTY。终端侧响应（DA/DSR 等）仅由合法实时写者在非回放态发送。

## 7. 缓存与资源预算

初始设计：单会话 8 MiB 输出环（惰性分配），可配置 4/8/16/32 MiB；每用户全局默认预算候选 256 MiB，最多 50 活会话候选。全局压力下按照公平策略缩减 ring 的历史保留量，明确暴露 oldest_offset / gap，不杀任务、不默默扩大内存。是否采用 256 MiB 与 50 的组合，须在压力测试后冻结，不能承诺每个会话同时拥有完整 8 MiB。限制 session/attachment 数量、控制帧、慢客户端队列、日志、空闲连接及子进程资源；达到预算时拒绝新建或按明确策略降级，不默认关闭活任务。

| 持续输出速率 | 8 MiB 理论保留时长 | 32 MiB 理论保留时长 |
|---:|---:|---:|
| 10 KiB/s | 819.2 s（约 13.7 分钟） | 3276.8 s（约 54.6 分钟） |
| 100 KiB/s | 81.92 s | 327.68 s |
| 1 MiB/s | 8 s | 32 s |
| 10 MiB/s | 0.8 s | 3.2 s |

计算为 `容量 / 持续输出速率`，不含元数据与共享预算淘汰；不是实测。50 会话各占满 8 MiB 时仅 ring 就有 400 MiB，因此必须提供全局预算。内存 ring 是短时恢复缓冲，不是可靠无限日志。默认远端不保存持久化终端内容；后续若提供磁盘 spool，须明确同意、加密/权限、配额、过期、磁盘满与敏感数据治理，不把它作为首版默认。崩溃或机器重启会丢内存环及活 PTY。

## 8. 终端保真与恢复——核心技术门禁

**恢复原进程、字节连续、屏幕状态正确、历史完整是四个不同的事实，必须分别报告。** 无完整终端基线时，原始尾部字节可能依赖早先的 ANSI/DEC 模式、备用屏、字符集、光标、部分转义序列或 UTF-8 decoder 状态。`RIS + SIGWINCH` 不是通用无损恢复；RIS 是终端侧重置语义，不能当作远端键入，重绘也未必能重建 scrollback。[S7]

### 8.1 三类恢复及承诺

| 类型 | 前提 | 策略 | 质量声明 |
|---|---|---|---|
| Warm Resume | 同一 core parser 状态/epoch/已应用 offset；环内连续；尺寸边界可对账 | 从 applied offset 补传，严格顺序转 live；重放完成才 resize/放行输入 | 满足条件才可称字节无损；画面仍需保真门禁 |
| Cold Resume | 同设备重启，存在可信且可恢复的本地检查点与 durable offset | 恢复 core 与 xterm 状态，再补增量；旧尺寸回放后按新窗口调整 | 条件成立时完整；快照缺失、过旧或不完整时显式降级 |
| Fresh Attach | 新设备/客户端状态丢失 | 若仍有从已知 reset 起的完整字节+尺寸/事件历史，可无副作用重放；否则需要检查点/应用重绘 | 首版不承诺任意新端无损；可接入原进程但画面/历史可能不完整 |
| Gap Recovery | requested 已被淘汰，或状态/尺寸不可信 | 显示缺口；请求可信基线，或用户明确选择刷新画面/重绘/重新接入 | 不隐瞒历史缺失，不假称恢复正确 |

```mermaid
flowchart TD
  A[重新接入同一远端身份] --> B{有可信本地终端基线}
  B -->|有| C{offset在环内 且尺寸边界可信}
  C -->|是| D[连续增量回放]
  D --> E{核心状态验证成功}
  E -->|是| F[转实时并放行输入]
  E -->|否| G[明确降级]
  C -->|否| G
  B -->|无| H{完整起点历史或受验证检查点可用}
  H -->|是| D
  H -->|否| G
  G --> I[提示原进程/历史/画面各自状态]
  I --> J[用户确认重绘或重试 不自动注入命令]
```

### 8.2 现有 ScreenCheckpoint 复用的验证计划

检查 `ScreenCheckpoint` 是否能恢复两套 buffer、scrollback、cursor、attrs、tab stops、scroll region、DEC/鼠标/粘贴模式、字符集、编码器残片、UTF-8 片段、parser 未完成 CSI/OSC/DCS、图像协议与终端查询等。现有 `applyCheckpoint` 本身采用重放序列和 resize 门，不能证明 Rust 解析器完全可重建。[S2]

候选 A（优先验证）：客户端可信检查点 + 有界原始尾流。只在解析安全边界保存检查点，附 parser/version、尺寸与 event cursor；如果现有 checkpoint 无法完整恢复解析状态，扩展必要字段或保存从可信基线开始的有界 raw journal，再重建 core 与 UI。安全边界不能简单假设每个 read() 或 UTF-8 边界就是 VT 边界。保存成功才推进 durable offset；快照缺失时保留原远端会话身份但显示恢复质量降低。

候选 B（条件性后备）：远端 headless terminal parser 只生成有界可信 checkpoint/响应必要查询，实时路径仍原始字节透传，不像 tmux 那样重绘输出。它会增加远端 CPU/内存、协议与状态模型复杂度；只有 A 无法达到关闭客户端后高频 TUI 恢复的产品门槛时，在 M2 单独评审是否引入。不能宣称“远端绝不解析”同时要求任意新客户端在有限历史下完美恢复。若两条方案均不能满足目标，保留 tmux 路径，不推广不成熟的新模式。

本地数据：正常退出/分离时可保存用户明确启用的加密检查点（复用现有 Vault 策略，独立 remote identity、offset、schema、geometry）；建议安装引导明确说明“为了重启后恢复屏幕，是否在本机加密保存最近终端内容”。允许关闭与清除，关闭时仍保活但历史可能不全。周期性 crash-safe checkpoint 首版作为受限实验，默认不额外长期保存；证明成本及隐私后再决定周期。结构记录与内容分开，失败时如实报告，不因快照超限丢会话引用（与 #75 协同）。不要使用数据库复制就宣称跨设备凭据/检查点可解密。

### 8.3 回放副作用与离线终端查询

历史输出可能包含 BEL、OSC 52 剪贴板、通知、URL/文件动作、shell integration 标记、设备状态查询与图像协议。回放必须在 core 与 UI 共用明确 ReplayContext：保留重建状态必要的字节语义，禁止重复外部副作用（剪贴板写、通知、声音、自动点击、重复命令触发、对 PTY 的历史查询答复等）；审计按远端身份/offset 去重，不把旧命令块当新执行。新设备没有历史命令归因时如实标记，不能从屏幕猜执行事实。Raw journal、session logs 的持久化去重与提交边界需单独验证，不能承诺跨崩溃严格 exactly-once 审计。

断线期间程序可能等待 DA/DSR/颜色查询等终端回复。纯字节 PTY holder 不知道终端状态，可能使程序停顿。M2 必须覆盖该场景，不能一律自动伪造终端回答；仅在已证明安全、状态一致的前提下评估受限答复能力，否则标记限制或选择候选 B。历史重放与新产生的待响应查询要有清楚的区分；无法可靠区分时不自动答复旧查询，用户明确恢复后验证应用可继续。对持续输出、备用屏、尺寸变化、查询、程序退出分别建立真机基线。

---

## 9. 部署、升级、卸载及安全设计

### 9.1 安装事务

1. 通过现有 TOFU/2FA/SSH 认证；按主机账号记录用户授权范围。选择受支持 OS/arch/ABI（初版 Linux x86_64/aarch64，静态 musl 为候选，需验证真实系统与 Shell/NSS 行为）。不得根据未经约束的远端文本拼任意命令或下载 URL。
2. 从 TinySSH 可信发布流程获取与客户端配套的助手资源（优先打包随客户端发布；后续可签名 manifest 获取，不能下载任意第三方二进制）。记录版本、平台、SHA-256、来源；校验可信 manifest/签名，再校验本地产物。
3. 在当前用户私有目录创建安装临时路径，检查所有者、权限、符号链接、目录/文件类型；安全上传，校验实际远端文件字节（回读或经验证的远端哈希能力），原子发布版本化路径，限制执行权限（700）。拒绝覆盖不可信现有文件/软链接；无 root，不改 shell rc，不改 sshd/systemd 配置。取消、失败清理仅本次创建的临时文件。
4. 执行受控的 probe/HELLO，验证 daemon 协议及生命周期能力；若服务端策略禁止、不允许执行、资源不足或探测结果不可信，助手标记不可用；用户可继续 Direct/tmux 原路径。校验防止传输损坏与供应链误用，不代表已被攻陷的远端账号/主机可信。
5. 用户明确选择新建持久会话/恢复原会话。首次安装不自动终止普通 Shell，也不后台启动无关程序；日志只记录必要的安装结果、版本与错误类别，不输出终端内容或凭据。

```mermaid
sequenceDiagram
  participant U as 用户
  participant C as TinySSH
  participant S as 已认证SSH/SFTP
  participant H as 远端助手
  U->>C: 安装并启用
  C->>S: 探测平台与已有版本
  C->>C: 验证签名manifest与本地hash
  C->>S: 上传私有临时文件
  C->>S: 校验远端字节与权限
  C->>S: 原子发布版本化二进制
  C->>H: 启动/HELLO/能力核验
  alt 成功
    H-->>C: 版本与实例身份
    C-->>U: 可创建持久会话
  else 失败/不兼容
    C-->>U: 真实原因，重试或选择原有SSH
  end
```

升级采用版本化目录（示例 `~/.tinyssh/bin/<version>/tinysshd`，真实路径由安全评审冻结）。与在运行的 daemon 协商兼容协议；新版 bridge 如不能兼容旧实例，则保留旧 bridge/提示延后。单 daemon 活会话时不替换进程、不断开 PTY；无活会话时再安全启新版本。卸载先 LIST + 原子检查无活会话，若有则默认拒绝；用户确需结束需逐项确认，检查与卸载之间封禁新建防竞态。只删自己的已验证路径，不按用户拼出的任意路径递归删除。

### 9.2 威胁模型与边界

| 威胁 | 必须的防护 |
|---|---|
| 不同 Unix 用户访问 IPC | 私有目录 0700、socket 0600、Linux SO_PEERCRED 核验 uid；macOS 后续使用对应 peer credential；拒绝异常路径/所有者 |
| 同 UID 其他进程 | 同 UID 本身是 OS 信任边界，可控制其自身进程；租约防并发误写不是强隔离/防同用户恶意。共享 SSH 账号场景明确说明 |
| 远端恶意内容/帧 | 长度与类型校验、预算、模糊测试、明确协议错误；终端控制序列经既有安全策略，回放抑制副作用 |
| 错主机/账号/会话 | TOFU/2FA 不绕过、identity/epoch 严格匹配；创建/终止/文件操作冻结目标 |
| 旧客户端/竞态 | lease/epoch fencing；未授权或失效的 INPUT/RESIZE 零写入；创建幂等，终止状态对账 |
| 供应链与二进制替换 | 可信构建与签名manifest、平台哈希、远端实际字节校验、原子安装/版本回退；不自动执行未知现有 helper |
| 远端资源耗尽 | 每用户与会话预算、队列限额、慢客户端隔离、fuzz、限速；保持 PTY drain，明确 gap |
| 敏感信息泄露 | 不收集 SSH 密钥/密码/模型凭据；远端默认无持久终端内容；本地按现有加密/授权；诊断和审计脱敏，禁记录完整协议数据 |
| 强制命令/合规策略 | 不绕开 ForceCommand、权限、session scope、审计或企业安装限制；不可用即退回原能力 |

不新增任何网络监听端口；Unix socket 为本机 IPC 而非网络服务。SSH 通道仍是唯一远端进入路径；不建立新的远端授权系统，不把 daemon 暴露给未经认证的外部网络。安全评审必须在安装/自动恢复开放前完成。

## 10. 与现有 TinySSH 的兼容性与故障处理

### 10.1 现有功能复用清单

| 功能 | 兼容要求 |
|---|---|
| 普通 SSH / tmux / 本地 PTY | 默认路径不变；原测试及真实 e2e 不回退 |
| 主机指纹/认证/2FA/跳板 | 沿用现有认证与安全门；每次重连真实验证，不为无感体验绕过 |
| SFTP / 文件面板 | 基于现有 SSH 连接与明确 cwd；PTY 保活不等于传输保活；网络中断如实反馈 |
| Fresh exec / 监控 / 端口转发 | 复用现有通道；断开可重新建立转发但非自动恢复其业务状态，遵守既有暴露确认 |
| Shell integration / 命令块 | 创建时正常初始化；续流原进程时不盲注入；历史输出不重复产生副作用/执行记录 |
| 主题 / 专注 / 标签 / 分屏 | 不新增渲染分支，新增持久状态、身份与动作；不同模式可混用 |
| 工作空间 | 引用稳定远端身份；结构与内容恢复质量分离；旧存档可读，不改变 tmux 绑定规则 |
| Agent / MCP | 不扩张本专项范围；沿用现有能力及审批，未实现的持久模式能力明确拒绝，不能出现静默 bypass |

### 10.2 回退矩阵

| 故障/场景 | 新建连接 | 恢复原持久会话 |
|---|---|---|
| 用户拒绝/禁用安装 | Direct 或用户原来选择的 tmux | 不自动上传或变更用户选择；说明需要助手 |
| 助手不存在/平台不支持/不可执行 | 说明原因，用户选 Direct/tmux | 明确恢复失败，重试/检查，不假装恢复成功 |
| 安装/升级失败 | 保留现有可用版本或原模式 | 原活实例可兼容则继续，否则提示延后/手动处理 |
| 网络暂不可达 | 既有连接反馈 | 退避重连；待核实远端，保留标签，不重放输入 |
| Ring 缺口 | 无影响 | 原进程可能在，历史缺失；按 §8 降级 |
| 协议不兼容/身份不符 | 可选原模式 | 拒绝 attach；提供真实错误，不自动切换后端 |
| 原 session 已退出/daemon 丢失 | 可新建 | 显示终止/丢失；新会话必须由用户明确发起 |

自动重连建议复用 #77 调度方案（网络恢复、指数退避+jitter、全局并发预算、可取消），但新增“attach 已存在 session”分支。网络故障与 daemon 不可用是不同错误，不将一次探测失败解释成会话死亡。已有 #75 的工作空间恢复事务不应被本专项重写；先约定稳定身份字段与失败模型。#74 文件操作目标冻结及 #76 发布门禁是产品集成的相关前置。

## 第三部分 · 研发、验证与专家评审

## 11. 验证方案：以真实体验决定是否替代 tmux

### 11.1 实验对照组与公平性

| 组别 | 路径 | 用途 |
|---|---|---|
| A | TinySSH Direct SSH | 原生性能、终端协议保真度基准 |
| B1 | TinySSH + 远端默认 tmux | 常见用户实际体验 |
| B2 | TinySSH + 合理优化配置 tmux | 公平技术对照：记录 tmux 版本、escape-time、TERM、truecolor 等配置 |
| C | TinySSH Daemon | 验证实际收益、保活、续流与资源开销 |

M0–M2 可用独立 harness（同一终端解析/同一测试负载）对照原生 SSH 与 tmux；M3 后必须在真实 TinySSH 客户端重跑，不能拿 CLI microbenchmark 直接声称产品 UI 获益。对照条件统一：远端机型、CPU 核/内存、OS、SSH/加密、客户端版本、TUI 程序版本、字体、窗口尺寸、终端能力、网络 RTT/带宽/丢包、日志速率、预热与测试次数。固定测试脚本、采集原始数据、版本 SHA；重复运行并记录 P50/P95/P99 及分布，明确失效样本和环境差异。

### 11.2 测试矩阵（必测项）

| 编号 | 场景 | 预期 / 可观测证据 |
|---|---|---|
| T01 | Linux x86_64/aarch64 普通 Shell；Bash、Zsh；真实 sshd 与跳板 | 持久 PTY、登录环境、终端尺寸、termios/作业控制、Ctrl-C/Ctrl-Z、认证流程正确 |
| T02 | SSH channel close、断网 5/30/120s、切换 Wi-Fi/VPN、休眠、桥进程被终止 | 同一 RemoteSessionID/epoch/PTY/进程仍在（受支持环境），网络恢复后明确 attach；不用 PID 单独判身份 |
| T03 | 受控退出 App 后重新启动；同主机多个同名标签 | 正确持久会话身份；若可信检查点与 ring 可用，恢复状态与参考一致；失败项不串台 |
| T04 | APP 强退、core 崩溃、WebView reload、检查点写失败/磁盘满 | 不主动终止远端 PTY；保留已验证的 durable offset；如无可信基线显示降级，不静默跳字 |
| T05 | 在帧头、payload、UTF-8、CSI/OSC/DCS 序列任意字节位置断开；输出重叠/重复/乱序 | 可重复 seed；参考完整 byte stream 与连续消费字节 hash 对比；零漏字/重复（环内且状态完整） |
| T06 | 回放期间远端继续高吞吐输出、ring 覆盖游标、客户端读取慢 | 连续游标正确；超环明示 REPLAY_GAP；无全局阻塞、无无界队列 |
| T07 | 断在 INPUT 之前/中途/写 PTY 后但 ACK 前；重复输入 ID；租约过期/竞态 | 不自动重放未确认输入；计数器测试无意外重复执行，部分结果/未知结果真实反馈；过期写者零写入 |
| T08 | Vim、htop、less、Claude Code、Codex、Antigravity CLI（实际可用环境） | 正常输入、Esc/Alt、颜色/反显、动态更新、备用屏、退出回到 shell；与 Direct/tmux 同条件比较 |
| T09 | 终端 DA/DSR 等查询期间断线、重新连接 | 识别应用是否停顿；不重复历史答复，不伪造能力/状态；可恢复或明确受限 |
| T10 | 中英文/IME、CJK/emoji、宽字符、鼠标、焦点、bracketed paste、OSC、sixel/iTerm2 图像 | 功能与 Direct 基线对照，记录 renderer 与远端 terminfo 限制；不夸大支持范围 |
| T11 | 断线期间本机 resize、检查点回放中 resize、旧窗口尺寸与新设备不同 | 回放几何一致、尺寸事件有序；不能证明状态则降级；不出现循环 resize |
| T12 | 历史 BEL/OSC52/通知/终端查询/命令记录 | 回放不重复剪贴板写、声音、通知、命令副作用或审计；实时正常安全策略仍有效 |
| T13 | 10/30/50 会话、持续日志、慢客户端；全局内存预算 | 测 CPU/RSS/PSS、每会话与 ring 增量、FD/线程、网络字节数、队列峰值；内存有界、活任务不因缓存压力被杀 |
| T14 | 同 UID 两个 attachment 与不同 UID IPC 访问、过期控制权、租约竞争 | 第二写者被拒、失效代际无法写/resize；跨 UID 无授权不可访问；同 UID 安全边界如实说明 |
| T15 | 安装拒绝/取消、架构不支持、禁写 HOME、noexec、ForceCommand、logind session scope | 普通 SSH/tmux 不回退；不可用原因如实提示；不改系统政策、不绕过认证 |
| T16 | 错哈希/错误版本/损坏帧、超大长度、symlink 安装、并发启动、残留 socket | 安全失败、无任意命令执行/越权文件覆盖、无凭据泄露、单实例无竞态；fuzz 与 fault injection |
| T17 | 新旧客户端/助手组合、升级时有活任务、卸载时新会话并发创建 | 版本协商正确；活会话不被升级杀死；无活任务时才能安全替换/卸载；操作结果对账 |
| T18 | daemon crash/kill、主机重启、OOM、服务器身份改变 | 旧 session 明确 Lost/Unknown；不自动重建替代 Shell、不重用 offset/epoch；展示真实恢复边界 |
| T19 | SFTP/Fresh exec/端口转发/监控、现有 Human/Agent 审批、混合主机模式 | 未安装用户的既有功能完整；安全门不绕过，连接与 PTY 生命周期区分；真实端到端回归 |
| T20 | 24h 快门与 168h 定期长稳 | 多次断线与重连、频繁建/分离/终止、空闲/突发输出；资源无异常累积、无错投/误杀、报告恢复质量 |

TUI 正确性不能只用“进程仍活着”或截图看起来相似作为通过标准。构造确定性 VT 输出夹具，以不间断参考解析作为 oracle；比较 core grid、主/备用 buffer、scrollback 尾部、cursor、模式、几何及后续输入行为。真实交互 TUI 再补录屏、可重复操作序列、截图与人工评审。对非确定性内容（时钟/随机日志）明确归一化规则，不用宽松图片 diff 掩盖状态错误。

### 11.3 量化目标（提案目标，非当前实测）

| 指标 | 建议初始门槛 | 测量口径 |
|---|---|---|
| 远端助手 Linux release 二进制 | ≤5 MiB | strip 后单架构产物，不含完整客户端；若达不到，给依赖/构建分析并评审 |
| 单用户空 daemon 基础内存 | RSS ≤10 MiB 候选 | 不含 sshd/子 Shell；同时报告 PSS 与有会话时增量、ring 实占 |
| 空闲 CPU | 接近 0，候选 ≤0.1 个逻辑核百分点（0.1% 单核） | 60s 稳态均值，明确采样噪声；不将无客户端心跳算成业务输出 |
| 单会话输出缓存 | 默认 8 MiB，受全局预算约束 | 惰性分配；明确 ring range 和 gap，压力下不无限增长 |
| 额外本地桥接输入延迟 | 相比 Direct P95 增量 ≤2ms | 同机/低 RTT 受控回显，分别测传输与真实 UI，不含人工输入及程序处理 |
| 已认证后 attach 首字节 | LAN P95 ≤300ms（有可用输出时） | 从已认证连接发 attach 到首个有效回放/实时数据；另报认证、安装、回放完成时间 |
| 热恢复完整性 | 环内、同身份、可信状态与尺寸条件下 100% | 每次比较无断线参考字节 hash；至少 1000 次自动化断点/随机序列组合；零静默 gap |
| 用户命令安全 | 零自动重放 Unknown/Partial 输入；零错投/未授权写 | 故障注入与双主机/多 attachment 计数器 |
| 未安装用户回归 | 所有现有必需测试通过 | Direct/tmux/本地终端、SFTP、审批、跨平台 smoke；禁用时不增加后台探测/远端文件 |
| TUI 体验 | 至少两个代表性场景有可重复的用户可感知改善，无重要功能回退 | 相比合理配置 tmux B2；量化 Esc/Alt、P95 响应、帧/字节/CPU、恢复操作时间与用户走查，不预设宣传百分比 |
| 长稳/规模 | 10/30/50 会话；24h / 168h | 报告成功率、gap 次数、失活与错误分类、进程/FD/RSS 曲线；168h 为发布推广前的周期性门禁 |

`0.1%` 空闲 CPU 和 `≤2ms` 等为严格的候选设计目标，不是已验证的保证，G1 根据统一基准确认是否合理。任何性能目标未达时，应提供证据、修正目标或停止方案；不能降低数据正确性及安全硬门槛换取性能。

## 12. 开发路线、Go / No-Go 与工作量

| 里程碑 | 交付 | 估算传统工程人天 | 依赖 |
|---|---|---:|---|
| M0 | 独立 tinysshd、最小协议草案、PTY/exec bridge 原型、测试 harness、Linux 两架构 | 2–4 | D01–04 评审；不改现有客户端默认路径 |
| M1 | 连续 offset、ACK/回放边界、ring/全局预算、幂等 CREATE、输入与单写者 fencing、fault injection | 3–5 | G0 |
| M2 | SSH/tmux/Daemon 对照；恢复矩阵、离线查询、A/B checkpoint 取舍、性能与安全初评 | 3–5 | M1 |
| M3 | 增量接入 transport/core/term/workspace；可选安装、列表/attach/detach/terminate、同端重启恢复、混合模式 | 5–8 | G1；#74/#75/#77 接口协调 |
| M4 | 安全安装/更新/卸载、发布签名与版本矩阵、原生 UI、真实 e2e、性能/长稳、文档与灰度开关 | 4–7 | M3；#76 质量门 |
| 合计 | 首个受限 Linux 远端 Beta，不含任意新设备无损恢复、Windows 远端 | 17–29 | 见下方不确定性 |

估算沿用前期讨论的量级；不是排期承诺，不是 Agent 实际运行时，也不包括其他 SSH 品质专项。M0–M2 约 8–14 人天为优先批准范围。如果 M2 证明必须新增远端 headless checkpoint、完整持久 journal 或复杂的每会话 holder 热升级，须重新估算，而非塞进原 17–29 人天；真机可用性、跨平台编译、兼容测试可能成为关键路径。

```mermaid
flowchart LR
  A[专家评审 v0.1] --> M0[M0 最小保活]
  M0 --> G0{G0}
  G0 -->|通过| M1[M1 续流正确性]
  M1 --> M2[M2 保真与性能]
  M2 --> G1{G1}
  G1 -->|通过| M3[M3 可选客户端集成]
  M3 --> M4[M4 安全与品质]
  M4 --> G2{G2}
  G2 -->|通过| B[受限 Beta]
  G0 -->|失败| X[停止或修订设计]
  G1 -->|失败| X
  G2 -->|失败| Y[关闭功能开关 保留原路径]
```

**G0 — 远端保活可行性。** Linux x86_64/aarch64 至少各一处真实可控测试环境；正常 disconnect/SSH bridge 退出、无 root、无额外网络端口、符合主机政策、正常 job control；明确受限环境。原型依赖/二进制/资源有数据，守护进程不自动终止活任务。失败则不开始集成。

**G1 — 产品价值与关键正确性。** M1 的环内字节连续、gap 可见、零未授权写/输入误重放、回放副作用控制为硬门；关键 TUI（至少 Shell、Vim、htop/less、实际可用 coding CLI）经过真实测试；同一客户端重启后高频场景具备可接受且可说明的恢复体验；与合理配置 tmux B2 有可重复改善且不引入高频交互/画面回退。若无可信 cold recovery 基线，不得以“无损重启恢复”发布；由专家决定先限于技术预览，还是采用候选 B 后复测。仅进程保活、没有更好用户体验，不足以推进大规模集成。

**G2 — 发布安全与兼容。** 用户显式授权、可靠安装与回退、协议版本兼容、活任务升级保护、混合模式、Vault 隐私、原有 Direct/tmux/SFTP/审批测试均通过；24h 快门及要求的周期性长稳有数据；发布产物同 SHA 通过 #76 门禁；每个宣称支持的平台有对应原生证据。风险未关则保持实验开关默认关闭，不将技术预览作为成熟功能。

## 13. 多 Agent 分工与工程治理

| 角色 | 唯一主要责任域 | 交付物 |
|---|---|---|
| Lead / 架构负责人 | 设计契约、决策记录、边界冻结、阶段门与集成 | ADR、wire spec、兼容矩阵、合并决策 |
| A 远端系统 Agent | `remote-daemon` | PTY、IPC、进程生命周期、预算、安装/启动系统原型 |
| B 协议 Agent | `remote-protocol`、续流参考实现 | framing、offset/ACK、gap、lease、幂等、测试向量 |
| C 客户端集成 Agent | `transport-ssh`/`core-session` 的新增 adapter、对应 UI/工作空间契约 | M0–M2 仅梳理/制定接口，G1 后分步接入 |
| D 测试与评审 Agent | 独立 harness/fixture、基准、负向与安全测试 | 原始日志、可重复命令、故障注入、Go/No-Go 证据；不以实现方自测代替独立评审 |

A/B/D 可在初始 wire 最小契约冻结后并行；C 在早期不重写 SessionManager/App.tsx。跨 crate 协议变更必须先更新契约与测试向量；新代码尽量独立，既有模块用最少适配接入。遵守仓库 CLAUDE.md：安全纪律、demo/真实域一致、wire 兼容、CI、人工确认后提交/推送。每阶段独立 PR、可撤销 feature flag；不能以临时跳过测试作为解决方式。协议库与远端助手独立 release 兼容策略需在 M1 冻结。

## 14. 风险登记与待决问题

| 风险 | 影响 | 优先级 | 缓解/决策依据 |
|---|---|---|---|
| 有限字节环不能恢复任意终端状态 | 产品核心体验不成立 | P0 | §8 A/B 取舍，真实 TUI 与状态 oracle |
| 离线终端查询导致应用停滞 | 进程存活但工作停止 | P0 | T09；不伪造响应；必要时评估 headless parser |
| SSH logout policy 清理进程 | 保活失败 | P0 | 实际主机生命周期测试；不规避管理员政策 |
| 输入重放、会话错投或重复审计 | 不可逆操作或错误记录 | P0 | identity/lease、Unknown 不重试、回放去重/隔离 |
| 旧 client/daemon 升级导致活任务退出 | 远端任务丢失 | P0 | 版本化安装、兼容矩阵、活实例不强替换 |
| SSH bridge 断线被错误映射为 kill | 违背产品承诺 | P0 | 明确 detach/terminate API、异常注入 |
| 恢复原进程时复用 reset/reinject | TUI 被注入命令或清空 | P0 | 独立 reconnect 分支、不盲注入 |
| 远端安装及 IPC 攻击面 | 供应链、跨 UID、资源消耗 | P0 | §9 威胁模型、安全评审、fuzz |
| 助手过重、输出缓存增长 | 违背 Tiny 轻量目标 | P1 | 依赖隔离、全局 budget、规模测试 |
| 比优化 tmux 无明显收益 | 投入价值不够 | P1 | B2 公平对照，M2 Go/No-Go |
| 原有用户不安装时出现 UI/连接回退 | 影响核心产品 | P0 | 默认路径零回归，禁用即不探测/部署 |
| 单 daemon 故障影响多个会话 | 故障爆炸半径大 | P1（推广前复审） | M2 评估 per-session holder；不声称 crash-safe PTY |

## 15. 专家评审清单（请独立填写，不以“同意整体方向”代替技术结论）

评审输出建议：结论 `通过 / 有条件通过 / 退回修订`；逐项标注 `阻塞 / 非阻塞 / 建议`，引用章节、证据或可执行反例，给出替代方案及最小验证方法。

| ID | 评审问题 | 当前建议 | 期望专家给出的结果 |
|---|---|---|---|
| Q01 | 该产品是否真正解决“不想使用 tmux 但需要会话保活”的高频痛点？ | SSH-first，可选安装 | 核心任务、易用性边界与最低产品价值门槛 |
| Q02 | 普通 SSH、tmux、Daemon 共存的设计是否足够解耦？ | 不重构原传输栈，增量 adapter | 对当前代码的最小改造范围、隐藏耦合及回退 |
| Q03 | 最小 PTY holder 是否足以满足 Shell/TUI 断线保活？ | 先每用户 daemon；独立进程故障域待测 | POSIX session/job control、logind/PAM/容器边界，替代启动模型 |
| Q04 | wire framing、offset、ACK、cutover、gap 语义是否闭合？ | 半开区间与单游标、持久化水位独立 | 竞态、反例、幂等、边界、协议兼容及测试向量 |
| Q05 | 本地 ScreenCheckpoint 能否作为可信 cold resume 基线？ | 先验证 A；必要时远端 parser B | 缺失终端状态字段、parser/尺寸/编码反例、最小正确模型 |
| Q06 | 无客户端期间终端查询、OSC 与历史回放如何安全处理？ | 回放无副作用，不自动伪造答复 | 代表性阻塞应用、受限应答或 headless 方案的技术边界 |
| Q07 | Writer lease、fencing 与输入结果未知语义是否充分？ | 远端单写者，未知输入不重放 | 原子校验点、过期并发、resize 竞态、共享 UID 威胁模型 |
| Q08 | 环大小/全局预算与慢客户端策略是否合适？ | 8 MiB/会话，256 MiB/用户候选 | 真实输出分布、内存预算、gap/背压与公平淘汰策略 |
| Q09 | 助手安装、验证、升级、卸载是否安全可用？ | 当前账号、版本化、可信 hash/signature、无 root | 文件/IPC 攻击面、同 UID 信任、合规限制、升级保持任务 |
| Q10 | 性能对照是否公平，足以支持“体验强于 tmux”？ | Direct/B1/B2/C、原生与真实 TUI | 度量口径、可感知收益门槛及 No-Go 条件 |
| Q11 | M0–M4 的工作量与依赖是否合理？ | 先 8–14 人天验证，17–29 人天受限 Beta 估算 | 关键路径、必须先冻结的契约、额外工作量与风险 |
| Q12 | macOS/Android/Windows 与多端应何时纳入？ | Linux 远端优先，多端和其他远端延后 | 平台限制、是否存在阻塞产品化的架构决定 |

**本轮希望专家重点回答的三件事：**（1）字节透传 + 有界历史是否足以兑现用户的“关闭客户端再回来继续工作”，最小必须增加何种终端状态能力？（2）不安装的用户能否真正零影响，现有代码最小接入点是什么？（3）什么实验证据可以证明它值得替代用户使用 tmux 保活，而不是又增加一个需要维护的组件？

### 15.1 需要维护者确认的决策（尚未冻结）

- 首次提示触发时机与默认策略：建议首连后非阻塞提示、默认普通 SSH，按主机/账号 opt-in；已运行的普通 Shell 不迁移。
- 命名：产品 “原生持久会话”，远端 `tinysshd` 与现有同名/近名开源软件需检查命名冲突（尤其避免让用户误以为它是 SSH Server）。
- 本地检查点保留范围、是否默认启用、正常退出/强退后的体验承诺与隐私；远端磁盘日志默认关闭。
- 是否在首个 Beta 要求冷恢复达到指定 TUI 矩阵；候选 B 远端 headless parser 是否可接受，单 daemon vs per-session holder 的选择。
- 安装产物的正式签名/manifest、支持的主机环境、是否采用用户级服务以及升级兼容窗口；资源与帧上限、lease 时间参数等经实验确定。
- 第一版由维护者决定发布门槛与版本号；不提前承诺多设备无损、Windows 远端、预测回显。

---

## 附录 A · 参考依据与项目关联

以下为审阅时已取得的项目文件及公开参考，方案是综合设计建议，不是外部项目行为的逐项实测。外部项目仅用于技术比较，不复制其代码，不预先断言许可证兼容性；若引入第三方依赖，另作许可证与供应链审核。

**[S1] 原始提案**

- [远端会话守护进程（规划建议书）](https://github.com/chenpu17/TinySSH/blob/40bb5ad8009bd079c4dd3aa2f0aa2d3884ca78b9/docs/architecture/remote-session-daemon.md)，2026-12-11，提案状态。

**[S2] 项目现有实现（固定提交 40bb5ad）**

- [ChannelHandle 与输出订阅契约](https://github.com/chenpu17/TinySSH/blob/40bb5ad8009bd079c4dd3aa2f0aa2d3884ca78b9/crates/session-api/src/transport.rs#L35)
- [SSH 连接建立、PTY 请求与 shell](https://github.com/chenpu17/TinySSH/blob/40bb5ad8009bd079c4dd3aa2f0aa2d3884ca78b9/crates/transport-ssh/src/lib.rs#L546)
- [重连与 reset_scene_after_reconnect](https://github.com/chenpu17/TinySSH/blob/40bb5ad8009bd079c4dd3aa2f0aa2d3884ca78b9/crates/core-session/src/handle.rs#L1847)
- [现有 ScreenCheckpoint 数据结构](https://github.com/chenpu17/TinySSH/blob/40bb5ad8009bd079c4dd3aa2f0aa2d3884ca78b9/crates/session-api/src/lib.rs#L1172)
- [term-core screen checkpoint](https://github.com/chenpu17/TinySSH/blob/40bb5ad8009bd079c4dd3aa2f0aa2d3884ca78b9/crates/term-core/src/screen.rs#L671)
- [UI checkpoint / replay / resize](https://github.com/chenpu17/TinySSH/blob/40bb5ad8009bd079c4dd3aa2f0aa2d3884ca78b9/ui/src/terminal/checkpoint.ts)
- [现有 CLI Cargo 依赖](https://github.com/chenpu17/TinySSH/blob/40bb5ad8009bd079c4dd3aa2f0aa2d3884ca78b9/crates/cli/Cargo.toml)

**[S3] SSH 通道标准**：[RFC 4254, The Secure Shell (SSH) Connection Protocol](https://www.rfc-editor.org/rfc/rfc4254)，重点 §5、§6.2、§6.5–6.10。

**[S4] tmux**：[上游 options-table.c](https://github.com/tmux/tmux/blob/master/options-table.c) 与 [CHANGES](https://github.com/tmux/tmux/blob/master/CHANGES)。较新源码默认 escape-time 为 10ms；因此实验需要记录实际版本与配置，不沿用固定 500ms 的假设。

**[S5] Linux 会话生命周期**：[systemd logind.conf — KillUserProcesses](https://www.freedesktop.org/software/systemd/man/262/logind.conf.html#KillUserProcesses=)。注销 session scope 时可能终止其进程；单纯脱离 controlling terminal 不一定足够。具体行为以主机策略为准。

**[S6] 技术对照**：[Mosh](https://mosh.org/)（SSH 初始化后 UDP 通道、roaming/预测回显）；[Eternal Terminal](https://eternalterminal.dev/)（可自动恢复远程 Shell 连接）。本方案继续使用标准 SSH 承载，不引入额外监听端口。

**[S7] 最小 PTY detach/attach 的先例**：[dtach 项目说明](https://dtach.sourceforge.net/)。dtach 不维护完整屏幕状态，重新显示依赖应用重绘能力；这也是本方案必须显式处理 cold recovery 的原因。

**现有品质计划依赖：** [#74 SFTP 操作目标冻结](https://github.com/chenpu17/TinySSH/issues/74)；[#75 tmux 与工作现场恢复](https://github.com/chenpu17/TinySSH/issues/75)；[#76 发布质量门禁](https://github.com/chenpu17/TinySSH/issues/76)；[#77 连接重连](https://github.com/chenpu17/TinySSH/issues/77)；[#82 性能与长稳](https://github.com/chenpu17/TinySSH/issues/82)。均为相关需求，不代表已完成。原生持久会话专项不能把现有 SSH/tmux 修复计划取消或替换。

## 附录 B · 评审后更新方式

v0.1 仅作为独立评审输入，不替换原始提案、不改变 GitHub 仓库。专家意见收齐后形成 v0.2，逐条记录接受/拒绝/待实验及理由；冻结 M0 最小范围、协议不变量和验证方法后才开始开发。G1 通过前不向现有用户宣称已获得优于 tmux 的体验，不承诺普适无损恢复。
