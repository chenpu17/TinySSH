# TDD · 原生持久会话 v0.3

> 2026-12-12 契约冻结前修订稿；本文定义实现边界及候选恢复技术。所有 wire 字段与 GF 待冻结参数以 [WIRE-SPEC](WIRE-SPEC.md) 为准，阶段门禁见 [VALIDATION-PLAN](VALIDATION-PLAN.md)。代码证据固定到 main f2baa97（产品代码 2ef138b）。

## 1. 现有架构与增量改造

现有 [ChannelHandle](https://github.com/chenpu17/TinySSH/blob/f2baa97364c478df15087dc1e0b98e22b4301473/crates/session-api/src/transport.rs#L35) 同时承载 PTY 和 Fresh/SFTP 等连接能力，输出为可能丢块的 broadcast；[create_session_inner](https://github.com/chenpu17/TinySSH/blob/f2baa97364c478df15087dc1e0b98e22b4301473/crates/core-session/src/lib.rs#L519) 调用 SshChannel::connect，[establish](https://github.com/chenpu17/TinySSH/blob/f2baa97364c478df15087dc1e0b98e22b4301473/crates/transport-ssh/src/lib.rs#L546) 直接申请 PTY 与 shell。当前不是通用每主机共享连接池；不能声称只补一个 exec API 就完成集成。

[重连实现](https://github.com/chenpu17/TinySSH/blob/f2baa97364c478df15087dc1e0b98e22b4301473/crates/core-session/src/handle.rs#L1847) 成功后走 reset_scene_after_reconnect，按新 shell 降级现场并重注入，不能直接用于同一 PTY 的复接。

~~~mermaid
flowchart TB
  U[UI / Tauri IPC（双态流式与经典终端）] --> C[SessionManager 与人类安全护栏]
  C --> D[Direct 与 tmux 既有路径]
  C --> P[PersistentSessionAdapter]
  D --> S[现有 SSH 传输]
  P --> M[安全上下文级 Bridge Registry]
  M --> X[已认证 SSH exec 双向流]
  X --> B[远端 bridge 子进程]
  B --> I[私有 Unix IPC]
  I --> H[sessiond / PTY Holder]
  H --> T[Shell / TUI]
  P --> R[可靠输出消费器]
  R --> V[term-core / 现有 xterm UI]
  S --> F[SFTP / Fresh / Forward / Metrics]
  M -.受限复用连接能力.-> F
~~~

不重写 Direct/tmux 或本地 PTY。新增独立 crates/remote-protocol（无 UI、vault、模型或桌面平台假定，确保第二批 Android 客户端可直接复用）、crates/remote-daemon（产物 tinyssh-sessiond）、实验 harness。客户端桥注册表/复用器、会话 adapter 放独立模块，不把复杂状态继续堆进 App.tsx。M0–M2 仅原型与独立测试；M3 才接入 UI/核心。

抽象上区分 AuthenticatedSshConnection 与持久终端逻辑流；先核实 russh handle 生命周期、锁、通道窗口与 Fresh 独立通道（当前 `transport-ssh` 使用 `russh` 默认 `window_size`，bridge 通道必须显式配置有界 SSH 接收窗口并与应用层自适应 `STREAM_CREDIT` 联动，防止输出洪峰在 SSH 层囤积数 MiB 缓冲）。对现有 ChannelHandle 采用增量 capability/adapter；设计区分 detach、terminate、close transport、transport reconnect、resume result，旧接口行为保持。SFTP/转发/监控仍通过原 SSH 功能，不变成助手 RPC。

## 2. Bridge 与身份

OpenSSH MaxSessions 默认 10，按 SSH 网络连接而非主机计。现有 [pane_open_failure](https://github.com/chenpu17/TinySSH/blob/f2baa97364c478df15087dc1e0b98e22b4301473/crates/transport-ssh/src/lib.rs#L917) 已认识该限制。每个已认证安全上下文默认一条 Bridge（无 PTY），多会话共享，分片与公平性由 wire 层定义。不是整个物理主机只有一个连接。

BridgeKey 包括规范化连接目标、SSH 用户、已核验主机密钥/信任域、认证身份引用、完整跳板路径及信任、认证/转发政策、会话权限域和客户端本地实例。凭据引用不含私钥明文。任一身份/策略变化时旧 Bridge 不复用；每次新 SSH transport 仍执行现有认证、主机密钥、2FA。禁止为省通道跨安全上下文合并。服务器同 UID 是天然共享信任域，本地 policy 不是远端强隔离。

默认一个 Bridge；未来允许隔离重负载的多个 Bridge（每个流仍独立 attachment）。普通模式、SFTP、监控等现有连接按预算调度，不强行共享。若 MaxSessions=1：Bridge 能工作，其他 session channel 可能必须排队或使用单独经过认证和授权的连接；禁止通过自动大量连接绕过服务端策略。明确展示资源限制、可取消，不盲目提高 sshd 配置。

每远端 PTY 使用随机 session_id + 随机 session_epoch，持久身份再与主机信任及远端 UID 绑定；每次 attach 有新 attachment_id 和 stream_id。Daemon manager instance 只标识管理层生命周期，若 holder 独立存活，manager 重启不能将同一 session_epoch 判为丢失。PID 不作认证身份。客户端存档稳定 RemoteSessionRef，不存连接临时 stream_id/lease。

## 3. 进程、资源与生命周期

~~~mermaid
flowchart LR
  A[已授权的 SSH bridge] --> M[每 UID manager]
  M --> H1[Holder A / PTY]
  M --> H2[Holder B / PTY]
  H1 --> S1[Shell A]
  H2 --> S2[Shell B]
  H1 -.可选 ring 与模式状态.-> R1[有界状态]
  H2 -.可选 ring 与模式状态.-> R2[有界状态]
~~~

上图是故障隔离候选；M0 同时对照单 manager 持有全部 PTY 和每会话 holder。首选从简单可测的单进程开始，但协议不暴露拓扑。若 manager 挂掉会造成多会话死亡，则不得声称 crash-safe；独立 holder 需要验证单实例目录锁、PID 复用、身份重发现、跨版本管理、IPC 权限与总预算。不同进程故障域并不等同于能抵抗 UID/cgroup/OOM 或服务器重启。

PTY holder 负责 fork/exec 或 portable-pty、setsid/controlling tty、termios、前台进程组、窗口尺寸、child wait/reap 和 FD 清理；bridge 的 EOF/SSH close 仅分离。远端生存验证覆盖 PAM、logind KillUserProcesses、容器、禁写 HOME、noexec/ForceCommand；不绕过企业政策。需要用户级服务时单独审批，不自动启用 lingering 或修改系统配置。远端重启/OOM/holder 丢失明确 Lost 或 Unknown。

终止必须与 session_epoch 原子核验；先温和退出，再按用户授权升级信号；明确是 PTY/job-control 范围而非承诺杀掉脱离会话的所有子进程。活动无输出不等于空闲可杀；GC 只回收已退出会话和无活会话的管理进程。退出 tombstone/请求幂等账本有界，失去证据时返回 Unknown，绝不将丢失身份当作新建许可。

候选预算：单会话原始 ring 8 MiB（惰性）、UID 全局 ring 256 MiB、50 活会话/Bridge 的规模实验，控制/事件日志及队列另计。总 RSS/PSS、FD、线程、活进程限制必须单独测。压力时按公平份额及有界事件保留策略回收最旧连续区间；不会为了慢消费者等待或杀活 PTY，报告 GAP。分离与终止不依赖前端存在。

## 4. 终端恢复技术（关键未决）

### 4.1 已确认的限制

[ScreenModes / ScreenCheckpoint](https://github.com/chenpu17/TinySSH/blob/f2baa97364c478df15087dc1e0b98e22b4301473/crates/session-api/src/lib.rs#L1188) 只有四个模式，title 恒 None；[screen.rs checkpoint](https://github.com/chenpu17/TinySSH/blob/f2baa97364c478df15087dc1e0b98e22b4301473/crates/term-core/src/screen.rs#L665) 非活动 buffer 导出空形；[UI applyCheckpoint](https://github.com/chenpu17/TinySSH/blob/f2baa97364c478df15087dc1e0b98e22b4301473/ui/src/terminal/checkpoint.ts#L77) 用控制序列重放活动网格，不是 parser 完整反序列化。鼠标/焦点、应用键盘、滚动区、tabs、字符集、保存光标、当前 SGR、部分 CSI/OSC/DCS 与 UTF-8/编码状态均不足；恢复 Vim 后退出到主屏可能丢失原主屏。不得仅加四个模式字段就称完整。

### 4.2 三类恢复与 Gap 高频路径

在 8 MiB/会话的回放预算下，“合盖过夜 + 训练/构建持续刷日志”这类核心主场景几分钟就会冲穿 ring，**Gap 在主场景下是高频常规路径而非罕见异常**。因此不能只按“环内连续”设计体验，必须同步验证 Gap 后的可见画面与 TUI 可用性。

| 类别 | 可信起点 | 策略与承诺 |
|---|---|---|
| Warm | 同 epoch 且原核心 parser 连续状态仍在 | A0 原始事件增量，环内可验证连续；UI reload 单独验证 |
| Cold | 同设备持久的可信状态 + 后续事件，或远端权威快照 | A1 增强 checkpoint / journal 或 B 远端权威状态快照；只有验证通过的状态/功能可标记完整 |
| Fresh | 新设备/无可信本地状态 | 若从创建起全部事件可重放，则精确重建；否则 A2 模式辅助或 B 远端状态快照，标明恢复质量 |
| Gap（高频路径） | 所需数据/事件或状态已缺 | 暂停输入，明确缺口；若采用 B 可切入远端权威快照重建可见屏，否则仅能经受限重绘/模式恢复或保持分离 |

环内连续字节只是必要条件，还需要同一几何、字符集、解析器和全部相关有序事件。重连不将历史回放直接交给新 terminal 当实时输出。

### 4.3 候选路线与决策

| 路线 | 状态位置 | 验证任务 |
|---|---|---|
| A0 | 客户端原内存状态 | 最小 holder、可靠热续流（所有路线的共同热路径） |
| A1 | 客户端增强 checkpoint / journal | 保留完整双缓冲和 parser 所需状态；或从可信起点记录并重放事件，含 resize/初始化；评估 alacritty_terminal 0.26 非活动缓冲不可读缺口的补齐成本 |
| A2 | 远端有界 Mode Tracker（不维护网格） | 跟踪 DECSET/DECRST、备用屏、DECSTBM、G0/G1、tab、SGR、保存光标、RIS/DECSTR、尺寸、标题和解析残片；只声明已经正确维护的子集，无法恢复 Gap 后的网格内容 |
| B | 远端轻量化 headless 终端状态（**M2 正式对照组**） | 维护远端双缓冲/有限 scrollback/模式与可信重同步快照（合成 VT 重同步序列或分块结构化快照），实时仍透传原始字节；实测远端产物增量体积、高吞吐日志解析 CPU/RSS、无端查询（DA/DSR）与双缓冲保真 |

**M2 路线对比原则**：A1+A2 与 B 在 M2 作为**平级正式对照组**同台实测（对照 Direct 与优化 tmux B2），在 G1 二选一收敛，**避免在 M3 同时背负三套状态机**。A1 与 B 在底层共同面对完整终端状态序列化的核心缺口（`alacritty_terminal 0.26` 非活动缓冲与解析中间态）；B 的额外代价集中在远端产物体积与高吞吐解析 CPU，但能一并覆盖主场景 Gap、Cold 与 Fresh 画面恢复。若 M2 实测 B 的体积（≤5 MiB）与高吞吐 CPU 达标，优先收敛为 **A0 热续流 + B 远端权威快照**，省去客户端复杂 A1 本地内容持久化与 A2 模式跟踪。A2 不假定“几百字节、几乎零 CPU”，对未支持操作或不确定状态一律标 invalid/subset，不把 SIGWINCH 当通用重绘保证；前导序列只在客户端恢复路径生成，不自动向远端 PTY 注入 Ctrl-L/Enter。

### 4.4 状态边界与回放

~~~mermaid
sequenceDiagram
  participant D as Holder
  participant C as Client core
  participant U as xterm
  D->>C: ATTACHED 同 epoch / 事件范围
  C->>C: 验证可信 checkpoint 与 cursor
  D->>C: REPLAY_BEGIN / 有序 DATA + RESIZE
  C->>C: 去重、解析；禁历史副作用
  C->>U: 可信状态及连续更新
  D->>C: REPLAY_END(cutover)
  C->>C: 核心状态确认
  C->>U: renderer 消费完成及状态确认
  C->>D: 申请写入租约
~~~

远端模式快照绑定精确 (event_seq, output_offset, geometry, parser_version)。模式在 N 时刻的快照只能用于 N 之后的事件，不能从更早位置重复应用。历史数据与 resize 采用统一事件顺序；持久化含相同水位、数据来源、parser/schema 版本、可信程度。解析器中间态无法序列化时仅在已证实的安全边界保存，或从完整可信基线 journal 重建；读取块/UTF-8 边界不等同 VT 安全边界。检查点原子加密落盘成功才推进 durable cursor。

现有 Rust→UI SeqFrame/可丢广播继续作为渲染通知层；在它之前增加可靠的协议→核心消费层，核心已经实际解析连续事件才 ACK。UI lag 走既有 resync 或明确降级；本地 seq 不与远端 offset 混用。禁止因 UI 接收排队就推进核心水位。恢复期间用户 resize 暂缓，只有写入者获 lease 后才修改远端几何；实际应用尺寸事件与 PTY 读取串行记录，标明它是观测/操作顺序而非任意程序内部因果证明。

历史 BEL、OSC52、通知、图像外部资源访问、终端 DA/DSR 查询等不得重复触发；既有权限门仍有效。命令块、审计、记录按 session_epoch+事件位置去重，历史归因不冒充实时人类执行。无客户端时应用可能等待终端查询；A2 不默认代答，无法确定是否为待响应查询时不重放副作用。若确需答复，单独验证查询身份、能力与光标语义，不能伪造状态；这是 B 的评估项。

## 5. 创建环境与认证资源

CREATE 环境来自当前已认证 bridge 的白名单实际环境与远端系统账户信息，避免首次 daemon 环境污染后续 shell。HOME/USER/SHELL 由远端账号解析，PATH/登录 rc 走远端登录语义；LANG/LC_* 按白名单，TERM/COLORTERM 按协商能力，值长度及 NUL 检查。忽略客户端提供的任意 LD_*、启动脚本路径、密码/token 等变量；不将环境拼成命令。SSH_CONNECTION 等只表示创建时上下文，不能假装随 reattach 变成当前连接；DISPLAY、X11/Wayland/agent 等连接相关资源不默认复制。保留用户自己合法的远端登录环境，不无条件覆盖其远端 Agent。

现有 [Agent 登录认证](https://github.com/chenpu17/TinySSH/blob/f2baa97364c478df15087dc1e0b98e22b4301473/crates/transport-ssh/src/lib.rs#L659) 不等于 Agent Forwarding。相关源码未发现完整 forwarding 实现；首版不新增 forwarding，不承诺转发 socket 断线后持续可用。若以后支持，必须默认关闭且有显式授权；按会话及授权身份建立稳定私有代理 socket，绑定当前有效 writer 的连接及代际，不以全局可变软链接把 A 会话身份替换为 B；断线/撤权立即停止新签名请求，待连接恢复并重新确认才切换。代理路径、symlink/peer/UID/生命周期与签名访问另作威胁审计。同 UID/远端 root 不属安全隔离边界。

## 6. 安装、分发、版本与威胁模型

~~~mermaid
flowchart LR
  A[用户选择安装] --> B[探测 OS/arch/ABI]
  B --> C[缓存 / 可信下载 / 离线导入]
  C --> D[签名 manifest + hash + 版本检查]
  D --> E[私有临时文件 SFTP 上传]
  E --> F[远端校验和原子提交]
  F --> G[固定路径启动与 HELLO]
  G --> H[安装成功 / 明确失败]
~~~

独立 tinyssh-sessiond release 产物（Linux x86_64/aarch64）；优先静态 musl 可行性验证，明确内核/ABI/动态依赖、HOME/noexec 等边界。按需下载、本地缓存和离线导入；不强制把全部架构捆进桌面安装包。远端不访问网络下载。签名基础设施是 G2 的前置工作：[现有 release.yml](https://github.com/chenpu17/TinySSH/blob/f2baa97364c478df15087dc1e0b98e22b4301473/.github/workflows/release.yml) 已有 Tauri updater 签名与 SHA256SUMS，不等于助手签名清单。评审确认可信公钥/轮换、签名权限与产物生成流程；不访问 secrets 内容、不复用私钥用途而未经审查。

建议签名 manifest 覆盖 schema_version、助手版本、发布序号、目标 OS/arch/ABI、大小、SHA256、兼容协议范围、build commit、可信 key_id。签名对原始 manifest bytes 或冻结的 canonical 编码进行验证；禁止重新序列化歧义。验证顺序：可信根与签名→解析 schema/大小→版本/降级策略→本地实际文件 hash→远端实际文件 hash→原子安装→握手；缓存/离线导入同样校验；TLS 或未签名 SHA256 列表不足以单独证明来源。候选签名格式/轮换/撤销策略 M-1 审查，生产安装链必须通过 G2；实验仅允许明确指定且可追溯的本地测试构建。

私有目录示例 ~/.tinyssh/sessiond/versions/<version>/<target>/；socket/lock 位于安全的 UID 私有 0700 运行目录（Linux 优先可信 XDG_RUNTIME_DIR 或安全创建私有目录；验证注销生命周期，不能依赖目录永久存在），socket 0600、SO_PEERCRED；不信任可写共享目录、预先存在 symlink、恶意版本/路径。远端执行固定绝对路径且安全引用，不拼接任意用户 shell 文本。安装采用同目录独占临时文件、权限/owner 检查、无跟随 symlink 的安全操作或拒绝无法安全处理的环境、校验后原子 rename；SFTP 服务能力不足时不能伪称原子，拒绝安装或有经评审的安全替代。远端 root/同 UID 可篡改该账号内容，远端 hash 不是抵抗恶意远端主机的证明。

升级/卸载先检查活 session、持有生命周期锁、防并发 CREATE；活任务默认保留原二进制/协议版本，先不实现热升级 holder。**版本指针与兼容窗口**：目录维护原子符号链接 `current` 指向当前运行中版本；当远端仍有活会话时，`current` 保持指向运行中旧版本（新客户端按 `current` 拉起对应旧 bridge 并通过 `HELLO` 协商旧 `major`），直到无活会话且无并发 CREATE 后才原子切换 `current` 并清理旧版。正式发布后客户端至少同时兼容 **`N` 与 `N-1`** 两个稳定协议 `major`（常规演进优先走 `HELLO` `caps` 扩展，尽量不升 `major`）。若远端版本仍超出客户端支持窗口，UI 明确展示远端运行版本与客户端支持范围，提示原 session 仍存活，提供“保留任务并使用兼容版本接入”或“经明确确认后结束任务并升级”两类操作，禁止为升级隐式杀任务。清除只涉及确认的应用私有目录，不删除用户其他文件。网络端口新增=0，无 root；审计安装/终止/授权/结果未知，不记录认证明文或终端历史到诊断日志。

## 7. 集成检查清单

| 模块 | 变更边界 |
|---|---|
| transport-ssh | 无 PTY 双向 exec 读写/EOF/status、连接能力与 Bridge 生命周期、bridge 专用有界 `russh` 通道窗口 |
| core-session/session-api | RemoteSessionRef、能力、resume outcome、可靠消费、detach/terminate、对接 2.0 拆分后的 `SessionBackend` 与人类安全护栏 |
| term-core / UI checkpoint | A1/A2 的必要扩展以实验为准；可靠 core 与 UI resync 独立，不直接给所有旧模式改 wire |
| vault/workspace | 版本化结构与可选加密内容，恢复失败保留身份；迁移原子、旧设置兼容 |
| src-tauri/UI | 安装/管理/恢复状态，新增命令与 wire/demo 同步；无助手路径零副作用 |
| CI/release | 两架构产物、签名、原生门禁，依赖 #76；M-1 不更改发布密钥 |

现有工作 #75（统一现场恢复）是 M3 集成前置协调点；#77（网络重连）复用调度，不另建全局网络系统；#74（SFTP 目标冻结）约束新连接复用；#82 共用性能环境。先冻结接口，按 M-1/M0–M2 开独立 PR；G1 前不修改产品路径。
