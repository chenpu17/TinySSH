# 远端会话守护进程（规划建议书）

> 日期：2026-12-11 · 状态：提案（未排期）· 相关：`crates/cli`、`crates/transport-ssh`、`crates/transport-pty`、`crates/core-session`

## 1. 问题

tmux 目前承担两件事：

1. **保活**：连接断开后远端 shell/TUI 不退出，回来还能 attach；
2. **多路复用**：窗口、分屏、多客户端。

其中只有第 1 件不可替代，而第 2 件本项目已有独立实现（标签、分屏、tmux 原生视图）。第 1 件恰是体验代价的来源：

- tmux 是「终端里的终端」，应用每一帧先被 tmux 解析进自己的屏幕缓冲，再向客户端重绘一次——全屏 TUI 的绘制量翻倍；
- `escape-time`（默认 500ms）拦截 Esc/Alt，TUI 按键迟滞；
- 内层 `TERM`（screen-256color / tmux-256color）能力降级，真彩、焦点、OSC 通知/进度、passthrough 走不同分支。

**断线的本质不是连接丢失，而是 sshd 在通道关闭时向会话进程组发 SIGHUP，PTY master 随通道销毁。** 因此 keepalive、ControlMaster、自动重连、TCP roaming 都救不了远端进程；必须有一个不依附 sshd 的 PTY 持有者。

## 2. 目标与非目标

### 目标

- 去掉对 tmux 的**强制**依赖，提供内置保活；
- 断网 / 切 Wi-Fi / 休眠 / App 退出后重连：字节级续流，不整屏重绘、不丢滚动历史；
- 单次渲染：无 tmux 二次重绘、无 escape-time、无 TERM 降级；
- 多端（桌面 + 手机 + Agent）attach 同一会话，输入仲裁复用现有 `ControlOwner` / 接管语义；
- 兼容不回退：助手不可用时按 `daemon → tmux → 直连` 降级，已有 tmux 会话照常 attach。

### 非目标

- 不做窗口/分屏/布局管理（交给现有标签与分屏）；
- 不做云端会话托管、跨主机迁移；
- 不替代既有 tmux 用户的工作流，只新增一种会话后端；
- 不在 v1 做 mosh 式预测回显（P2 可选）。

## 3. 方案总览

**同一个 `tinyssh` 二进制的第二个角色**：`tinyssh daemon`。

```text
TinySSH UI
   │  SSH exec 通道（无 PTY，双向流）
   ▼
tinyssh daemon attach <id>        ← 由 SSH 认证/加密，不监听网络
   │  Unix socket（0600，SO_PEERCRED 校验同 uid）
   ▼
tinyssh daemon（每用户一个，随首个会话拉起）
   │  PTY（portable-pty；Windows 远端走 ConPTY）
   ▼
shell / agy / vim / htop …
```

核心取舍：

- 守护进程**只持有 PTY、维护 64 位序号与有界字节环（建议 4–8MB）**，不做屏幕模型、不拦截输入、不改写字节——这是与 tmux 的本质区别，也是体验收益的来源；
- 传输走 SSH `exec` 的 stdin/stdout，**无额外端口**；`attach` 子进程把 stdio 桥接到本机 Unix socket；
- 首次使用时经现有 SFTP 上传助手到 `~/.tinyssh/bin/`，校验 App 内置 SHA-256、`chmod 700`，版本握手不符即拒用；安装是显式开启的能力。

## 4. 协议与状态机（粗）

长度前缀帧，最小集合：

| 帧 | 方向 | 说明 |
|---|---|---|
| `HELLO{ver, caps}` | C→S | 版本与能力协商（min/max 版本，防旧版误解帧） |
| `ATTACH{id, cols, rows, last_seq}` | C→S | 续流点；`last_seq=0` 为全新 attach |
| `DATA{seq, bytes}` | S→C | 原始 PTY 输出，连续序号 |
| `INPUT{bytes}` / `RESIZE{cols, rows}` | C→S | 键入与尺寸（不经任何解释） |
| `DETACH` / `PING` / `LIST` / `KILL` | 双向 | 生命周期 |

行为约定：

- attach 时环内 `seq > last_seq` 的字节按序补发，然后转直播；缺口超出环形缓冲 → 发终端重置（RIS）+ `SIGWINCH`，由应用自行重绘；
- 网络中断：客户端指数退避重连；守护进程与 PTY 不受影响；
- 单会话默认单写者；多端 attach 的输入放行由现有控制权模型决定（与 Agent 接管同一套）；
- 记录/审计口径不变：字节仍经 SessionManager 记账，序号用于断线续传去重，避免重复记账。

## 5. 与现有代码的落点

| 位置 | 改动 | 说明 |
|---|---|---|
| `crates/transport-ssh` | 新增 `open_exec_stream`（`channel_open_session` + `exec`，不申请 PTY，保留双向写端） | **唯一硬缺口**；现有 `exec_fresh` 不能持续写 stdin，PTY 通道会被行规程改写二进制帧 |
| `crates/cli` | `daemon serve \| attach \| list \| kill` 子命令 | 同一二进制，随 App 打包 |
| `crates/core-session` | 会话后端抽象 `AttachBackend { Direct, Tmux, Daemon }`；重连分支走 attach | 断线重连不再重建 shell |
| `src-tauri/src/commands` | 助手部署状态、远端会话列表、attach/kill | 需同步 `bridge.ts` 与 demo |
| `ui/` | 设置项「会话保活：内置助手 / tmux / 关闭」+ 助手版本与状态；复用现有 reconnect/checkpoint UI | 不新增渲染路径 |
| `crates/term-core` | v1 不参与；P1 若需跨尺寸完美恢复，再评估远端 checkpoint | 避免过早引入服务端屏幕模型 |
| `crates/platform-api` | 无改动；ConPTY 差异由 `transport-pty` 吸收，核心域不写 `cfg` | 守住既有模块边界 |

## 6. 部署、回退与安全

- **目标矩阵**：Linux x86_64/aarch64（musl 静态）、macOS x86_64/arm64；Windows 远端（ConPTY）放 P2；
- **部署**：按 `uname -sm` 选择资源 → SFTP 上传 → SHA-256 校验 → 版本握手；失败不阻断连接；
- **回退顺序**：内置助手 → 已存在的 tmux → 直连（无保活，UI 如实标注）；
- **安全**：无网络监听；socket `0600` + `SO_PEERCRED`；不落任何凭据；部署与 kill 记审计事件；企业禁写 `$HOME` 时明确提示并回退；
- **运维**：`daemon list/kill`；空闲 GC；无会话 7 天自退；`HELLO` 强制 min 版本，禁止跨大版本混跑。

## 7. 里程碑与验收

| 阶段 | 范围 | 验收 |
|---|---|---|
| **P0**（约 2–3 周） | Linux/macOS 助手 + exec 流 + 序号续流 + 自动重连 + 降级链 | 断网 30s 重连零丢失（环内）；agy/vim/htop/less 矩阵不崩、无误渲染；attach 首字节 < 300ms（局域网）；助手不可用时正确回退 |
| **P1**（1–2 周） | App 重启后远端会话列表与恢复；多端 + 控制权；空闲 GC | 退出 App 再启动可 attach 回原会话；桌面与手机同会话输入仲裁符合 `ControlOwner` |
| **P2** | Windows 远端 ConPTY；可选预测回显 | Windows 远端矩阵通过；预测回显仅在普通字符、term-core 对账，失败自动关闭 |

验收通用口径：不整屏重绘（抓包/录屏确认重连只补差异字节）、滚动历史连续、记录不重复、无新增网络监听端口。

## 8. 风险

1. **回放保真**：alt-screen 应用在尺寸变化后依赖自身重绘；`RIS + SIGWINCH` 的覆盖率需真机矩阵（agy/vim/htop/less/tmux 内再开）。
2. **安装阻力与供应链**：向生产机写二进制必须可关闭、可审计、哈希固定；企业环境可能禁止。
3. **僵尸守护**：GC、`list/kill`、崩溃自愈（socket 残留清理）。
4. **新攻击面**：本地 IPC 需按新面走查（socket 权限、同 uid、环境变量注入）。
5. **协议演进**：`HELLO` 版本门与向前兼容成本，需在 P0 就定死。

## 9. 待拍板

1. 内置助手默认开还是默认关（建议：首次连接时询问，之后记住选择）；
2. Windows 远端是否提前到 P1；
3. 多端默认输入语义：最后写者胜，还是显式控制权锁（建议后者，与 Agent 接管一致）；
4. 是否投入预测回显（收益取决于目标网络 RTT，复杂度显著）；
5. 现有 tmux 会话不做自动迁移（技术上是不同 PTY，只能新会话使用新后端），是否接受。

## 参考思路（不引入依赖）

mosh（PTY 持有 + 序号续流 + 预测回显）、Eternal Terminal（远端守护 + 重连回放）、abduco/dtach（最小 detach/attach）。本方案只取「序号续流 + 最小 PTY 持有者」，不引入其终端状态模型或许可证约束。
