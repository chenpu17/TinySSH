# DECISIONS · 专家评审处置与待决项 v0.3

> 日期：2026-12-12（分支 `feat/v2.0`）。维护者接受第二轮复审意见并启动 2.0 特性开发线；以下记录两轮复审闭环与 GF 冻结前决策状态。保留 v0.1 历史记录。D01–D17 为当前编号，引用须带版本。

## 1. 评审意见逐条闭环

### 1.1 第一轮评审意见（v0.1 → v0.2）

| ID | 专家意见 | 处置 | 依据/落点 |
|---|---|---|---|
| E01 | tinysshd 与既有 SSH server 同名 | 采纳；改 tinyssh-sessiond；客户端品牌重名独立议题 | README / TDD §6；https://tinyssh.org/ |
| E02 | MaxSessions=10，避免每会话 exec+bridge | 采纳并细化：每独立认证/信任上下文一 bridge，而非整个物理主机；现有普通标签可能各自连接 | TDD §1–2 / Wire §1–6 / T21–T23 |
| E03 | ScreenCheckpoint 不足 | 采纳，确认为源码缺口；另发现非活动缓冲为空形 | TDD §4.1；session-api L1188–1208、screen.rs L665–735 |
| E04 | 增加仅模式跟踪的候选 | 采纳候选 A2；不假定几百字节或近零 CPU，也不把 SIGWINCH 当通用完整重绘 | TDD §4.2–4.4 / T24–T25 |
| E05 | CREATE 当前环境与稳定 SSH_AUTH_SOCK | 部分采纳：白名单和独立认证资源；不采用全局可变 symlink，Agent Forwarding 默认不新增 | TDD §5 / T27 |
| E06 | ACK 用途不清楚 | 采纳：消费观测水位，独立 credit，GC 不受 ACK 保证；持久水位在本地 | Wire §6 |
| E07 | 17–29 人天偏乐观 | 采纳；35–57 人天，技术验证 19–31；B 另估 | Validation §4 |
| E08 | 长稳日历时间及签名基础设施 | 采纳；24/168h 单列；Tauri updater 签名不等于助手 manifest | TDD §6 / Validation §4–5 |
| E09 | 三类恢复表四行、锚点不一致 | 采纳；三种恢复类型+Gap 异常，统一固定 main f2baa97 的代码证据，修正 ScreenCheckpoint 锚点 | TDD §1/4 |
| E10 | 文档过长、重复 | 采纳；PRD/TDD/Wire/验证/决策分开，README 导航 | 本目录 |
| E11 | 内置双架构体积与 Tiny 矛盾 | 采纳；按需下载+缓存+离线导入，签名校验一致 | TDD §6 / T28 |
| E12 | 优先拍板复用、冷恢复、命名 | 名称与复用确定为设计方向；冷恢复以 A1+A2 实验、B 后备，不先假定成功 | 下表 |

补充设计评审（E13）：多会话共享桥导致公平性与 HOL 风险；单 UID manager 与独立 holder 的故障域；单 output_offset 不能表示 resize 事件，加入独立 event_seq；可靠核心消费不能直接使用现有可丢 broadcast。以上已写入 TDD/Wire/Validation，不是已复现代码缺陷。

### 1.2 第二轮专家复审意见（v0.2 → v0.3，2026-12-12）

| ID | 复审意见 | 处置与细化 | 依据/落点 |
|---|---|---|---|
| R2-01 | 8 MiB ring 下过夜跑日志等主场景 Gap 是常态，B 路线应提前评估 | 采纳：将 B 路线（远端轻量化 headless 终端状态）提为 **M2 正式对照组**，在 G1 与 A1+A2 二选一收敛；同时标明 `alacritty_terminal 0.26` 非活动缓冲共享缺口及 B 的远端 CPU/体积实测门槛 | TDD §4.2–4.3 / Validation §1,§2(T24),§4–5 / D06–D07 |
| R2-02 | Debian `.bashrc` / zsh `.zshenv` 污染非交互 SSH `exec` stdout 会致握手失败 | 采纳并加固：改为客户端经 **stdin**（不放 `argv`）发 128-bit 随机 `handshake_nonce`，远端输出 `magic + nonce`，客户端在 ≤8 KiB 有界前缀内对齐，超限明确诊断 | Wire §0,§2 / Validation T01 |
| R2-03 | `INPUT` 仅允许 1 项在途在高延迟下打字发卡 | 采纳并补硬不变量：协议允许有界流水线窗口（≤16 帧 / ≤64 KiB），2.0 生产发送策略见下方 2026-12-16 补记，服务端严格顺序 **fail-stop**（某帧失败则拒绝同批后续已在途帧），重连仍零重发 | Wire §0,§7 / Validation T07 |
| R2-04 | 整桥 4 MiB 在途在 1 Mbps 弱网下按 Ctrl-C 需等 ~32s | 采纳并双层联动：`STREAM_CREDIT` 改小初始窗口（32–64 KiB）按排空速率/RTT 自适应（目标 100–200ms 队列），联动 `russh` bridge 通道窗口；T22 增加 `cat 大文件 → Ctrl-C → 画面停止` 时延指标 | Wire §0,§6 / TDD §1,§7 / Validation T22,§3 |
| R2-05 | 客户端 keepalive ~10s / 快速重连后受 15s 不可抢占租约阻塞打字 | 采纳：`LEASE` 下发仅存客户端内存的一次性 `takeover_token`，允许同实例自我接管（递增 `control_epoch` 并 `REVOKED` 旧僵尸流）；跨客户端仍返回 `WriterBusy` | Wire §0,§4,§7 / Validation T07,T14 |
| R2-06 | 协议版本兼容窗口未定义 | 采纳并补版本指针规则：优先 `HELLO` `caps` 演进，正式版客户端至少兼容 `N` 与 `N-1` 稳定 `major`；有活任务时 `current` 指针不切，超窗口明确引导不杀活任务 | Wire §0,§2 / TDD §6 / Validation T17 |
| R2-07 | 帧长上限 1 MiB 过宽；≤50 会话下 `LIST` 分页过度设计 | 采纳：帧 `len` 上限收紧至 `65584` 字节（大快照未来分块传输）；major 2 去掉 `LIST` 分页（上限 ≤50 活会话 + ≤50 退出摘要） | Wire §0,§2,§4 / Validation T26 |
| R2-08 | Android 恰是最常断线场景，需明确后续定位与协议前提 | 采纳：PRD 明确将 **Android 列为第二批**；GF 检查 `remote-protocol`/状态机零桌面假定，且协议明确允许切后台 `credit=0` 静音流控不断连 | PRD §2 / TDD §1 / Wire §6 / Validation T26,§4 |
| R2-09 | 文档过密、“候选”数值分散，且工作量需随 B 对照与主干体量重估 | 采纳：Wire §0 新增一页纸 **GF 待冻结参数总表**；工期校准为 49–74 人天（M-1～M2 为 27–40 人天，Android 第二批另计 8–14 人天） | Wire §0 / Validation §4 / README |

## 2. 决策表

| ID | 决策 | 状态 |
|---|---|---|
| D01 | 默认 Direct；助手可选，普通 SSH/tmux 不回退 | 硬约束 |
| D02 | 标准 SSH exec 无外层 PTY + 私有 IPC、无新增网络监听 | 硬约束 |
| D03 | 独立 Rust 远端二进制 tinyssh-sessiond，协议 crate 独立 | 名称/方向确定；依赖体积待实测 |
| D04 | 原生多流复用，按安全上下文；默认一 bridge | 方向确定；wire 候选待 GF |
| D05 | A0 热续流，event_seq + output_offset，明确 Gap | 正确性约束 |
| D06 | A1+A2 与 B（远端轻量化 headless 状态）在 M2 并列作为正式对照组 | M2 实测，G1 二选一收敛 |
| D07 | 若 B 在体积（≤5 MiB）与高吞吐 CPU 达标，M3 收敛为 A0+B，砍掉复杂 A1 内容持久化与 A2 模式跟踪 | G1 决策，禁止 M3 并存三套状态机 |
| D08 | 签名助手按需取得、缓存、离线导入；有活任务时 `current` 指针不切 | 方向确定；签名具体标准待 GF |
| D09 | ACK 仅消费水位/观测，不表示持久化或 GC 保证 | 协议约束 |
| D10 | 自适应 `STREAM_CREDIT`（联动 `russh` 窗口 + 支持 `credit=0` 静音）、有界流水线 fail-stop `INPUT`（2.0 客户端每写入流仅 1 帧在途）、单写者 fencing + 内存态 `takeover_token` 自我接管 | 协议约束；参数待测 |
| D11 | 白名单环境，连接认证资源隔离；首版不新增 agent forwarding | 范围约束 |
| D12 | 单 manager 与独立 holder 的故障域/升级成本实验；拓扑与 wire 解耦 | M0 决策 |
| D13 | stdin 随机 `handshake_nonce` + stdout 有界（≤8 KiB）前缀对齐；帧 `len` 上限 `65584`；major 2 去掉 `LIST` 分页 | 协议约束，待 GF 冻结 |
| D14 | 协议演进优先 `caps`，正式版客户端至少兼容 `N` 与 `N-1` 稳定 `major` | 兼容约束，待 GF 冻结 |
| D15 | Android 客户端明确列为第二批；GF 验证协议/状态机零桌面假定 | 产品与架构约束 |
| D16 | 2.0 彻底移除内置 AI Agent / MCP / Fleet / 重型审批与泳道记录，保留人类轻量安全护栏；Phase 0 先减法拆壳再进持久会话验证 | 2.0 总体战略约束（见 [v2.0-blueprint.md](../v2.0-blueprint.md)） |
| D17 | 2.0 升级双态无缝流式对话终端（基于 OSC 133 回合卡片 + 现代 Composer + 活块直通/全屏 TUI 自动切换）与全链路 SSH 视觉体验 | 2.0 UX 架构约束（见 [v2.0-stream-console-and-visual.md](../../ux/v2.0-stream-console-and-visual.md)） |

## 3. 第二轮专家复审问题

请逐项填写通过/有条件通过/退回，阻塞/非阻塞，依据、反例、建议和最小验证方法。GF 前收敛 Q01–Q05/Q07/Q09/Q11；技术结论不能以意见替代实验。

| Q | 评审问题 | 需要的结论 |
|---|---|---|
| Q01 | PRD 是否符合可选安装、自然交互、无需 tmux 的用户目标 | 最小产品范围及拒绝/失败路径 |
| Q02 | 增量接入的连接能力/终端生命周期拆分是否合理 | 现有 ChannelHandle、旧模式的最小变更与零影响边界 |
| Q03 | 每安全上下文复用 key、MaxSessions/跳板/权限是否闭合 | 反例、限额行为和多 bridge 演进 |
| Q04 | Wire framing、事件/字节游标、cutover、credit/ACK、resize、错误是否闭合 | schema、状态机反例、golden vectors |
| Q05 | A1 状态缺口与 A2 mode-only 能恢复哪些真实 TUI | 最小可信状态、部分解析/双缓冲/重绘反例；B 触发条件 |
| Q06 | 历史副作用、无端查询与新输出如何区分 | 能否安全处理、不能处理时可接受边界 |
| Q07 | 单写者 fencing、提交窗口、幂等账本过期/崩溃 | 竞态证明、Unknown 处理、权限隔离 |
| Q08 | 公平调度、缓存/credit/日志预算、进程拓扑 | 资源曲线、爆炸半径及故障实验 |
| Q09 | 安装签名、缓存、离线导入、升级卸载与环境安全 | 可信根/轮换、同 UID 边界、系统政策、无隐式身份替换 |
| Q10 | B2 对照与产品体验判定是否充分 | 具体性能/恢复门槛及 No-Go |
| Q11 | 工作量、日历时间、签名/真机/CI 依赖 | 关键路径、投入与降范围方案 |
| Q12 | 跨设备/平台、冷恢复技术预览的发布限制 | 真实支持声明、后续能力边界 |

优先再请协议专家评 Q03/Q04/Q07，终端/PTY 专家评 Q05/Q06/Q08，安全与发布专家评 Q09。名称不再阻塞技术验证。

## 4. 风险与决策门

| 风险 | 等级 | 对应验证 |
|---|---|---|
| 跨流输入/数据错投、未确认输入重放、错误 kill | P0 | T07/T14/T23/T26，GF/G1 |
| 冷恢复模式或网格错误、历史副作用 | P0 | T08–T12/T24–25，G1 |
| 助手被篡改、签名失效、越权安装、跨身份复用 | P0 | T15–17/T23/T27–28，GF/G2 |
| 单 manager 故障/登录策略杀进程 | P1（必须明确限制） | T02/T15/T18/T20，G0 |
| 多路复用互相阻塞、内存超预算 | P1 | T13/T21–22，G1 |
| 相比优化 tmux 无体验改善 | P1（产品价值门） | 四组对照，G1 |
| 未安装用户受影响 | P0 | T19，G2 |
| 供应链/真机不可用、开发范围膨胀 | P1 | 阶段门、重新估算 |

当前仍需维护者确认：Beta 冷恢复最低矩阵、本地内容检查点默认和保留期限、G2 签名可信根/轮换、M0 测试主机授权、产品发布版本。协议数字和具体 schema 在 GF 评审后冻结；不因文档合入 main 即宣称生产就绪。

后续记录格式：日期 | 决策 ID | 状态（Accepted/Experiment/Rejected/Superseded） | 依据（源码/测试/专家意见） | 责任人 | 关联 PR | 下一门禁。设计变更先更新相应权威文档；保留历史与不兼容原因，避免多个文档成为重复真源。

## 5. Phase 1（GF / G0 / M1 / M2）实测证据与 G1 收敛结论

| 日期 | 决策 ID | 状态 | 实测依据（`feat/v2.0`，macOS arm64 本地独立验证） | 下一门禁 |
|---|---|---|---|---|
| 2026-12-12 | D04 / D13 / D14 / D15 | Accepted (GF) | `crates/remote-protocol` 零 UI/vault/tokio/桌面依赖实现全量 35 种帧类型（`0x01`–`0x23`）、`TSSESS02` stdin nonce + ≤8 KiB stdout 对齐、`len∈[16,65584]`、严格 JSON 重复 key（含 `\uXXXX` 转义）/深度/数组/字符串/canonical u64 校验；12/12 套件通过（含 golden vectors、T26 负例及 3,000 次固定种子 `0x5453534553530002` 故障注入） | M3 接入 |
| 2026-12-12 | D02 / D11 / D12 | Accepted (G0/M1) | `crates/remote-daemon`（`tinyssh-sessiond`）通过 6/6 集成测试：真实 `/bin/sh` PTY 在 bridge `SIGKILL` 后以同 `(session_id, session_epoch)` 存活并精确续流（含变量、`stty size` resize、Ctrl-C 作业控制、`TERMINATE`/`EXIT`）；4 KiB `.bashrc` 噪声对齐成功、9 KiB 超限明确失败；0700/0600 私有目录 + symlink/0755 拒绝 + `getpeereid`/`SO_PEERCRED` 校验；`takeover_token` 自我接管秒级撤销旧流 vs 跨客户端 `WriterBusy`；5 流多路复用与 `credit=0` 静音不断连。（注：真实 Linux x86_64/aarch64 musl 交叉产物与真机 sshd/logind 矩阵留待 M4/CI 补齐） | M4 Linux 真机复验 |
| 2026-12-12 | D06 / D07 | **Accepted (G1 收敛为 A0 + Route B)** | `remote-daemon --features remote-screen`（`alacritty_terminal` 轻量 headless 状态 + alt-screen 进入前主屏快照）实测：**① 体积**：strip 后 `tinyssh-sessiond` 无 B = `1,788,552 B`（1.71 MiB），含真实启用 B = `2,007,464 B`（1.91 MiB），**增量仅 +218.9 KiB**（远低于 ≤5 MiB 门槛）；**② 吞吐**：9 MiB 彩色 ANSI 洪峰解析 **96.0 MiB/s**（93.79 ms）；**③ 快照体积**：双缓冲完整 VT 重同步流仅 **522 B**（稳落单帧 ≤64 KiB）；**④ 过夜 >8 MiB Gap TUI 恢复**：A1+A2 网格匹配 **0%**，Route B 备用屏/光标/模式 **100%** 且退出 TUI 后主屏 **100%** 还原；**⑤ T22 弱网 1 Mbps/100ms Ctrl-C 止停**：固定 4 MiB 窗 ~33.6s vs 自适应 credit 窗（31.25 KiB）**350 ms**。据此 G1 拍板收敛为 **A0 热续流 + Route B 远端权威快照**，M3 不再背负 A1 本地内容持久化与 A2 模式跟踪两套状态机 | Phase 2（M3 接入） |

## 2026-12-13 · T22 中断后的直播积压

沿用既有 SlowConsumerOverflow 与 remote_screen_v1，帧格式不变。单流计费帧按顺序发完，已确认中断后超过一个最大窗口的直播积压显式走快照，见 WIRE-SPEC §6。按中断确认、后续命令确认、结果可见分别计时，使用多轮独立输出标记避免命令回显造成假阳性。

## 2026-12-16 · R2-03 / D10 生产发送策略补记

2.0 生产客户端每个写入流最多 **1 帧在途**。建立流和重新获得写租约时，`PersistentChannelHandle` 使用 `InputPipelineWindow::new(1, MAX_DATA_BODY_LEN)`。写入逐块等待确认，优先避免后续按键越过失败帧。中途取消后遗留的预留不能据此认定输入未写入。

[Wire §0、§7](WIRE-SPEC.md) 仍规定每流不超过 16 帧且合计不超过 64 KiB。线上协议及握手上限没有改变。多帧顺序和 fail-stop 继续作为协议测试要求，单帧生产路径无法证明这些要求全部成立。

这项收紧可能让连续输入逐批等待 RTT。按 [T07](VALIDATION-PLAN.md) 在 100 ms 和 200 ms RTT 复测，保留延迟目标。任何扩大生产窗口的提案须先证明按序确认、失败后阻断、取消、过期租约、断线和重复输入安全，再用同一负载比较手感。

### 2.1 预览分支 · 高延迟下合并尚未发送的文字

生产通道维持一帧在途。流锁空闲时直接发送首键，无定时等待。前一帧等待确认时，只合并同一持久会话连续的人类可打印 UTF-8 输入，每个事件最多 64 字节，每组最多 32 个事件、512 字节。回车、控制键、非人类写入及大段粘贴划分边界。取走一组后才分配协议输入 ID。每一组共用该次写入结果。

等待者在取走前取消、写入失败或连接换代时，废弃原代次的等待输入。对已经交给传输层的内容保持原有未确认语义。不能将合并视为新的重发机制。此实现及开发测量不改变 2.0 发布候选的状态。
