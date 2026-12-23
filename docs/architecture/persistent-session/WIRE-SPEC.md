# Wire Spec · 持久会话复用协议 v0.3

> 状态：2026-12-12 契约冻结前修订稿（已吸收第二轮复审 8 项意见），M-1 专项评审后冻结正式协议。以下编号、容量、编码和计时为可测试的初始提案，不代表已有实现。与 PRD/TDD 同版本；wire 版本独立于产品发布版本。

## 0. GF 待冻结参数总表（速查）

| 类别 | 参数 | v0.3 候选值 | 落点 |
|---|---|---|---|
| 握手 | preface magic / 兼容窗口 | `TSSESS02`；正式版客户端至少兼容 `N` 与 `N-1` 稳定 `major` | §2 |
| 握手 | stdout 前缀对齐上限 / 超时 | 客户端 stdin 发 128-bit `handshake_nonce`，stdout 扫描 ≤8 KiB / 5s 超时 | §2 |
| 帧编码 | `len` 范围 / DATA&INPUT / JSON 上限 | `[16, 65584]`；DATA/INPUT 体 ≤64 KiB；JSON ≤64 KiB；深度 ≤16 | §2 |
| 列表 | `LIST` 单页全量上限 | 去掉分页；单 UID 候选 ≤50 活会话 + ≤50 退出摘要（稳落 64 KiB） | §4 |
| 流控 | `STREAM_CREDIT` 窗口与自适应 | 单流 32–64 KiB 起步（上限 256 KiB）；整桥硬上限 ≤4 MiB，按排空速率自适应目标队列 100–200ms；联动 `russh` 通道窗口；允许后台 `credit=0` 静音 | §6 |
| 控制面 | 并发请求 / 控制队列 | 每 bridge 最多 64 未完成请求；控制队列 ≤256 KiB | §6 |
| 写控制 | Writer Lease / 续约 / 自我接管 | TTL 15s、每 5s 续约（远端单调时钟）；`LEASE` 发内存态一次性 `takeover_token` 支持同实例自我接管 | §7 |
| 输入 | `INPUT` 流水线窗口 | 协议每写入流最多 16 帧且合计 ≤64 KiB 在途。2.0 生产客户端每流仅 1 帧在途。服务端严格顺序 **fail-stop** | §7 |
| 幂等与预算 | op 账本 / 原始 ring | 24h 或 4096 条；单会话 ring 8 MiB（惰性）、UID 全局 256 MiB | §8 / TDD §3 |

## 1. 承载与复用

使用已认证 SSH session channel 的无 PTY exec 双向字节流（RFC 4254 §5/6）。固定助手路径及 bridge 子命令；stdout 只承载协议，stderr 有界诊断（脱敏，不含数据帧）。bridge 退出仅分离，PTY 由远端 holder 持有。禁止把二进制流放进外层 PTY 或按行/字符解码；用户 Shell 的 PTY 仅在 holder 内部。

默认每独立安全上下文一条 bridge，多个逻辑 stream 共享。SFTP、fresh exec、转发仍走原 SSH 能力；连接池和预算见 TDD §2。后续可隔离高吞吐会话至多条 bridge；每条独立协商，不跨 bridge 重用 stream ID、信用额或 attachment。桥接层不是新的认证协议。

## 2. 帧格式和协商

初始握手采用**有界随机 nonce 对齐**以兼容现实主机中 Debian `.bashrc`（`SSH_SOURCE_BASHRC`）或 zsh `.zshenv` 对非交互 SSH `exec` stdout 的意外输出：
1. 客户端打开无 PTY `exec` 通道后，立即通过 **stdin** 发送 32 字节客户端 preface（**禁止**把 nonce 放进 `exec` 命令行参数 `argv`，避免暴露在 `/proc/<pid>/cmdline` 且保持固定命令串）：8 字节 ASCII magic `TSSESS02`（无 NUL）、u16 BE `min_major`、u16 BE `max_major`、u32 BE `reserved=0`、16 字节随机 `handshake_nonce`（128-bit，CSPRNG 生成）。
2. 远端 `bridge` 从 stdin 读取并校验客户端 preface 后，向 stdout 写入 32 字节服务端 preface：8 字节 ASCII magic `TSSESS02`、16 字节回显的 `handshake_nonce`、u16 BE `min_major`、u16 BE `max_major`、u32 BE `reserved=0`。
3. 客户端在 stdout 最多读取 **8 KiB**（候选上限）内查找精确字节序列 `TSSESS02 || handshake_nonce` 并完成对齐；若超限未对齐、超时（5s 候选）、magic/保留位非法或 `major` 无交集，则立即关闭连接并给出明确诊断（如“远端 shell 启动脚本向 stdout 输出过多内容”），不降级安全要求。随机 `handshake_nonce` 不可预测，有界对齐不会引入协议注入面；跳过的前缀字节仅记脱敏长度用于诊断。

**协议版本兼容窗口**：功能演进优先通过 `HELLO` 的 `caps` 能力协商向后兼容，尽量不升 `major`。预览实现支持 `major=2`（不是产品 v2.0）。正式发布后，客户端至少同时兼容 **`N` 与 `N-1`** 两个稳定 `major`（`min_major..=max_major` 覆盖），以确保升级客户端后仍可接入远端继续运行的旧版活任务（见 TDD §6）。

后续 framing 如下；len 为其后全部字节，不包括自身 4 字节。

~~~text
u32 BE len
u8     kind
u8     flags        // major 2 必须为 0
u16 BE reserved     // 必须为 0
u32 BE stream_id    // 0 为 bridge 控制流；1..2^32-1 为逻辑流
u64 BE request_id   // 请求/应答关联；异步事件为 0
bytes  payload      // len - 16
~~~

len 必须在 **[16, 65584]**（16 字节帧头 + 32 字节 DATA/INPUT 二进制子头 + 65536 字节数据体，收紧上限以压缩对端诱导大额内存分配的攻击面），在分配前检查；单 DATA/INPUT 数据体候选上限 65536 字节；其他 JSON 控制 payload ≤65536 字节；深度≤16，列表≤100 条，单字符串≤4096 UTF-8 字节（更小的字段专属上限优先）。未来若引入 B 路线大尺寸终端快照，须分块发送（每块仍 ≤64 KiB），不得放大单帧上限破坏多流公平性。无压缩。发送方分块，接收端支持任意 TCP/SSH 分片及多帧合并。解码超限、非零保留位、非法 UTF-8/重复 JSON key/整数溢出等为协议错误；未知 kind 拒绝，不以猜测方式跳过。协议扩展必须通过新 major 或明确协商且定义跳过语义的未来版本。

控制帧为严格 schema JSON object，拒绝重复 key；major 2 未知字段默认拒绝，协商扩展明确例外。u64 值用无符号十进制字符串（canonical：0 或非零开头数字），u32/u16 用整数；ID 为小写 32 位 hex（128 bit 随机 ID），无歧义。枚举值在 schema 中固定；布尔值不得接受字符串替代。DATA/INPUT 采用下文二进制编码。实现前在 remote-protocol 冻结 JSON schema/类型、错误表及测试向量；本文给出字段与行为契约，尚非可直接互操作的完整编码 fixture。

preface 后首帧 HELLO（stream 0），请求 ID 非零。HELLO_OK 确认 major、能力交集、bridge_id、daemon_instance、限制。必需 caps = mux, replay_v2, credit_v1, writer_fencing_v1；不支持任一则不得进入持久模式。可选 caps（mode_snapshot_v1、trusted_checkpoint_v1）只有两边支持且经过评审的 schema 才启用。没有完成握手不得创建/读取会话。每个方向的未完成请求 ID 不能重复；应答沿用原 ID；主动事件 request_id=0。超时不是操作未执行。

## 3. 身份、事件与游标

| 字段 | 类型 | 语义 |
|---|---|---|
| session_id | 128 bit | 稳定远端会话 ID |
| session_epoch | 128 bit | 特定 PTY 生命周期；新 PTY 必须新 epoch |
| daemon_instance | 128 bit | manager 启动代际；独立 holder 可跨其重启存活 |
| bridge_id | 128 bit | 本次 SSH bridge |
| stream_id | u32 | bridge 内由客户端单调分配，不复用；0 保留；耗尽时重连 |
| attachment_id | 128 bit | 每次 ATTACH 由服务端生成 |
| control_epoch | u64 | holder 写权限 fencing 代际；单 epoch 内单调，禁止回绕 |
| event_seq | u64 | 按 holder 事件线性化顺序，0 起，含 DATA、实际 RESIZE 等状态事件 |
| output_offset | u64 | 累计原始 PTY 输出字节数，首字节位置为 0 |
| op_id | 128 bit | 有副作用请求幂等身份（CREATE/TERMINATE） |

远端会话身份 = 已核验 SSH 安全域 + remote UID + session_id + session_epoch；不使用 PID/显示名称/主机别名认领。stream 绑定唯一 session/epoch/attachment，禁止在流内改绑。每 session 初始 cursor=(next_event=0,next_byte=0)，所有水位表示下一事件/字节，非最后一个序号。每个 DATA 事件的 offset 为首字节位置；DATA 增加 event_seq 和字节数，RESIZE 增加 event_seq 不增加字节数。控制事件也需有界保留（不能因没有输出无限积累）；回收必须保留连续事件范围和对应 byte 边界。不得把 offset 相同理解为事件相同。

DATA payload：attachment_id 16 raw bytes + u64 BE event_seq + u64 BE output_offset + 非空 bytes；单事件体≤64KiB。DATA 分帧时 event_id 即分帧后的原子事件；不对已定序事件二次切分，否则必须协商新基线。RESIZE_EVENT 的 JSON 含 attachment_id/event_seq/output_offset/cols/rows。事件只记录 holder 实际执行的 resize 与读到的输出的顺序，不能推断内核尚未读到的应用输出的因果顺序；需用测试确认该线性化满足目标终端语义。

## 4. 消息表（major 2 编号候选）

C=客户端，S=远端。请求使用非零 request_id；异步事件使用 0。响应错误 ERROR 可关联任一请求或指明 stream；除连接级错误外不关闭其他 stream。

| hex | Kind | 方向/stream | Payload / 约束 |
|---|---|---|---|
| 01/02 | HELLO/HELLO_OK | C→S/S→C, 0 | major,caps；回复 major,caps,bridge_id,daemon_instance,limits。仅双方协商到 `daemon_version_v1` 时，HELLO_OK 附带可选的 `daemon_version`，表示当前 daemon 进程编译时的版本（SemVer，最多 64 字节）。旧客户端未声明时必须省略，不发送 null。缺失或无效视为未知，不能据此决定安装或信任 |
| 03/04 | LIST/SESSIONS | C→S/S→C, 0 | 空对象 `{}`（major 2 不分页）；回复 entries（上限候选 ≤50 活会话 + ≤50 退出摘要）；每项 session_id,session_epoch,name,lifecycle,geometry；退出摘要可选 schema。仅协商 `foreground_agent_v1` 时，运行中的条目可附带 `foreground_agent`，取值限于 `codex`、`claude`、`agy`、`gemini`、`opencode`。无法确认或缺少能力时省略该字段。另协商 `agent_status_v1` 时可以附带 `agent_status`，取值为 `ready`、`busy`、`working`、`waiting` 或 `done` |
| 05/06 | CREATE/CREATED | C→S/S→C, 0 | op_id,name,cols,rows,terminal_profile；返回 session_id,session_epoch,initial cursor/geometry；创建不隐式 attach |
| 07/08 | ATTACH/ATTACHED | C→S/S→C, 新 stream | session_id,session_epoch,resume_cursor nullable,baseline_kind,baseline_geometry；回复 attachment_id,session_id,session_epoch,retained_from,current,geometry,recovery_options |
| 09 | REPLAY_BEGIN | S→C, stream | attachment_id,from,cutover,geometry_at_from；必须先于历史事件 |
| 0A | DATA | S→C, stream | §3 二进制，按 event/cursor 严格连续 |
| 0B | RESIZE_EVENT | S→C, stream | §3 JSON，实际几何事件 |
| 0C | REPLAY_END | S→C, stream | attachment_id,cutover；先于 cutover 之后的实时事件 |
| 0D | REPLAY_GAP | S→C, stream | attachment_id,requested,retained_from,current,reason；停止普通数据和输入，要求明确新基线或分离 |
| 0E | OUTPUT_ACK | C→S, stream | attachment_id,applied_cursor；客户端核心实际连续消费水位 |
| 0F | STREAM_CREDIT | C→S, stream | attachment_id,credit_total；单调累计授权事件帧字节 |
| 10/11 | ACQUIRE_WRITER/LEASE | C→S/S→C, stream | attachment_id，可选 prev_control_epoch,takeover_token（同实例自我接管）；返回 control_epoch,ttl_ms,takeover_token（仅内存态）；若跨客户端占用返回 WriterBusy |
| 12/13 | RENEW_WRITER/RENEWED | C→S/S→C, stream | attachment_id,control_epoch；回复 ttl_ms；服务端单调时钟 |
| 14/15 | RELEASE_WRITER/REVOKED | C→S/S→C, stream | attachment_id,control_epoch；回复或异步撤销 reason |
| 16/17 | INPUT/INPUT_RESULT | C→S/S→C, stream | §7 二进制；结果 input_id,status,written_bytes nullable |
| 28/17 | AGENT_INPUT/INPUT_RESULT | C→S/S→C, stream | 需同时协商 `foreground_agent_v1` 与 `agent_status_v1`。沿用 §7 的单帧输入、附件标识、写租约、输入序号与回执，仅允许固定的 Claude Code 或 Codex 临时 Hook 启动模板。双方另行协商 `codex_model_hook_v1` 后，Codex 模板额外包含 `PreModelRequest` 和 `Interrupt`。旧端仍用原五项模板。禁用自动重放 |
| 18/19 | RESIZE/RESIZED | C→S/S→C, stream | attachment_id,control_epoch,cols,rows；实际结果 event_seq 或 unchanged；仍由 RESIZE_EVENT 在数据序列中重放 |
| 1A/1B | DETACH/DETACHED | C→S/S→C, stream | attachment_id；释放 lease/stream，不终止 PTY |
| 1C/1D | TERMINATE/TERMINATE_RESULT | C→S/S→C, 0 | op_id,session_id,session_epoch,termination_policy；明确用户授权；结果 accepted/exited/unknown |
| 1E | EXIT | S→C, stream | attachment_id,final_cursor,exit_code nullable,signal nullable；须在最后事件后发送 |
| 1F/20 | PING/PONG | 双向, 0 | nonce；只证明 bridge 活性 |
| 21 | ERROR | 双向 | code,scope,retryable,detail（脱敏、限长） |
| 22/23 | QUERY_OP/OP_RESULT | C→S/S→C, 0 | op_id；回查 CREATE/TERMINATE 的结果；未知则 UnknownOperation |

cursor 的 JSON 结构 {next_event:"…",next_byte:"…"}；geometry {cols,rows}；cols/rows 初始上限 512/256、最小 1（评审参数）。terminal_profile 是协商好的 TERM/颜色等有限 schema，不传任意启动命令或环境字典；远端 bridge 读取 TDD §5 的环境白名单。name 仅显示、UTF-8 ≤128 字节、控制字符拒绝。major 2 在 ≤50 活会话 + ≤50 退出摘要的规模下（全量约 30–40 KiB，稳妥落于 64 KiB 单帧）不引入分页，降低无谓状态复杂度；未来如需突破规模再以新能力扩展。

Fresh 且完整创建以来事件可用时 resume_cursor=(0,0)，baseline_kind=initial；没有可信起点使用 null，baseline_kind=none。checkpoint 基线必须匹配 epoch、cursor、geometry 与本地验证的 schema/parser；不能仅凭 daemon 回报或 UI 截图声称可信。对 null 且历史不全时，不自动将 retained_from 作为可信起点，明确进入 Gap。可选 A2/B 需要独立评审 MODE_SNAPSHOT/CHECKPOINT/BASELINE_ACCEPT 协议扩展、版本和测试向量；在扩展冻结前不得发送这些未定义帧或假定完成精确恢复。受限重绘可以在另一个有评审的恢复子流程建立已知降级状态，不能重置原 offset 或伪造 ACK；G1 决定能否用于产品。

## 5. 续流：原子 cutover 与恢复门

~~~mermaid
sequenceDiagram
  participant C as Client mux
  participant S as Holder
  C->>S: ATTACH(stream=7, cursor=p)
  S->>S: 原子认领 stream / 检查范围 / 取 cutover=q
  S-->>C: ATTACHED
  C->>S: STREAM_CREDIT
  S-->>C: REPLAY_BEGIN(p,q)
  loop 事件游标连续至 q
    S-->>C: DATA / RESIZE_EVENT
    C->>S: CREDIT / OUTPUT_ACK
  end
  S-->>C: REPLAY_END(q)
  S-->>C: DATA / RESIZE_EVENT (q 之后)
  C->>C: 确认可信状态与 UI
  C->>S: ACQUIRE_WRITER
  S-->>C: LEASE
~~~

holder 每个会话一条有序事件日志/原始 ring，唯一读取 PTY 的路径负责定序。ATTACH 在同一串行执行域校验 epoch、cursor 是否是保留的精确事件边界、记录 q 并登记读取游标；发送循环按同一 log 连续读至 q，再转直播。无需为每客户端复制全部历史；回放期间 PTY 持续被读取，log 仍可写入与回收。若游标在发送前被淘汰，发送 REPLAY_GAP，绝不从较新 offset 默默继续。已进入发送队列的事件须受队列上限，且保持先后；若流过载可中止/重连该 attachment，不截断为假成功。

客户端对每个流维护 expected cursor；完全重复且可证明匹配的事件可丢弃（已消费范围的字节不是新事件），重叠、跳号、字节或尺寸不一致则终止该次 attach 或要求可信新基线，不依靠重新排序掩盖协议错误。ACK 只在核心 parser 实际处理完事件后推进。REPLAY_END 必须与 BEGIN 的 q 一致且消费到 q；非完整状态/Gap 不启用输入。Fresh/Cold 恢复条件见 TDD §4，UI 同步与审计去重见其 §4.4。

断线重建 bridge 后 stream_id 从新空间分配，旧 attachment/credit/lease 失效。针对原 session/epoch 逐项 ATTACH，使用各自内存可信 applied cursor 或原子 durable cursor（重启），不发 CREATE 替代。旧操作返回迟到也不能作用于新 attachment。

## 6. 流控、ACK、缓存

已扣除额度的帧与后续 REPLAY_GAP 在同一 stream 内按 FIFO 交付，不能清掉计费帧再等客户端补额。双方协商 remote_screen_v1、初次回放结束且流处于直播态时，单独的 Ctrl-C 或 Ctrl-\\ 经写租约确认 Written 后，若尚未排入发送队列的数据同时超过本流当前可用额度和初始窗口（64 KiB），可显式报告 SlowConsumerOverflow 并按既有快照流程切换到最新画面。该路径保留远端 ring，客户端回放报告显示跳过的输出量。其他按键、未确认的写入、未协商快照的客户端均不触发此路径。

四个机制严格分开：
- SSH window：网络传输背压，不能保证不同逻辑流公平；且客户端必须为 bridge 的 SSH session channel 配置有界 `russh` 接收窗口（避免 SSH 层默认 2 MiB 窗口在应用层 credit 之下额外囤积缓冲，导致低带宽下 Ctrl-C 排空耗时数十秒）。
- STREAM_CREDIT：每 attachment 的累计发送授权；credit_total 从 0 开始，按 DATA/RESIZE_EVENT 整帧编码字节（含长度字段）计费，sent_total+cost≤credit_total。服务端校验单调、不超 u64、剩余额度≤协商窗口上限（单流硬上限 256 KiB、bridge 总 outstanding 硬上限 ≤4 MiB）。**自适应窗口与移动端静音**：客户端按小初始窗口起步（候选单流 32–64 KiB），依据实测排空速率与 RTT 动态调整发放额度（目标最大排队时延候选 **100–200ms**），仅在高速链路下才向硬上限扩张，避免弱网 1 Mbps 链路积压数 MiB 拖垮 Ctrl-C 响应。客户端仅在释放有界队列/核心消费资源时补充额度；**合法静音**：客户端（如第二批 Android 切后台）可主动暂停补充 `STREAM_CREDIT`（保持可用额度为 0），服务端不得因此断开 bridge 或终止 PTY（若期间 ring 溢出则在恢复补额后正常报告 GAP）。通过客户端分配池与服务端 sum(credit_total-sent_total) 限制未用额度，客户端另限制已收未消费内存；两端不能仅看单流。
- OUTPUT_ACK：连续解析消费水位，用于 lag/诊断、测试一致性；可合并（例如 100ms 或 64KiB）；不能代替 credit，不表示磁盘持久化，不作为 GC 保留承诺，不因 ACK 删除 ring。校验 cursor 单调且不超过该流已发送的事件。
- durable cursor：客户端本地原子加密保存的可信状态水位；不依赖远端 ACK。Ring GC 仅受容量/公平策略；任何过期 cursor 明确 Gap。

控制帧不消耗事件额度，但需严格有界独立控制队列、请求并发与速率限制（候选每 bridge 64 未完成请求、控制队列 256KiB）；同一 stream REPLAY_END/EXIT 不得越过待发历史事件，紧急 GAP/REVOKED 可废止未发送数据并标注终止边界。调度采用每流 FIFO + DRR/round-robin（DATA 分块≤64KiB，优先实测 16KiB），有界控制优先权而非无限抢占，避免数据饥饿。bridge 读循环按 stream 分派，单流慢消费不得阻塞全局 demux；无信用流不入发送队列。网络写超时关闭 bridge/attachment，不关闭 holder。控制流 ACK/RENEW/PING 在背压下的延迟要测；TCP HOL 无法由应用消除。保留未来多 bridge 的能力，不为优化提前增加连接。

## 7. 单写者、输入与 resize

holder 单一串行授权域维护 writer lease，绑定 epoch/attachment/control_epoch。候选 TTL 15s、5s 续约；以远端单调时钟为准。**跨客户端冲突拒绝，同实例支持令牌自我接管**：针对客户端 keepalive（约 10s）或网络切换后 1–2s 内快速重连、而服务端默认 `ClientAliveInterval 0` 导致旧 bridge 滞留的场景，`LEASE` 下发一次性 128-bit 随机 `takeover_token`（**仅存客户端内存，严禁写入磁盘或 vault**）。同一客户端实例在新 attachment 上调用 `ACQUIRE_WRITER` 时可附带 `(prev_control_epoch, takeover_token)`：服务端经常量时间核验匹配后，原子执行自我接管——严格递增 `control_epoch`、轮换新 `takeover_token`、并向旧 attachment 发送 `REVOKED(reason=SelfTakeover)` 主动清理僵尸流。无有效令牌的跨客户端请求仍返回 `WriterBusy`，不开放跨客户端抢占；明确释放、bridge 失联或过期后亦可授新 epoch。断线时客户端立即停输入；旧控制 epoch 的 INPUT/RESIZE 在实际写入/改尺寸前核验，撤权后丢弃队列内未提交操作。PTY 写采用有界非阻塞/短分块，授权检查与实际提交原子串行；撤销需定义已提交部分不可逆，不能让无限阻塞写持锁。过期只影响未来写，不能撤回已写字节。

INPUT 二进制：attachment_id 16 bytes + u64 BE control_epoch + u64 BE input_id + 非空 bytes（≤64KiB）。input_id 在每 attachment/lease 内从 1 严格递增、禁止回绕；**有界流水线窗口与顺序 fail-stop**：协议允许每写入流最多 **16 帧且总在途输入 ≤64 KiB**，发送方还须遵守对端通告的更小限制。

**2.0 客户端策略**（[R2-03 / D10 补记](DECISIONS.md)）为每个写入流一次预留 1 帧，收到本帧完整写入确认后才继续下一块。数据体上限取本地 64 KiB、对端帧负载上限和在途字节上限的最小值。对端帧数或可用字节为零时停止发送。已写入前缀的长粘贴若后续失败，禁止整体重发。仅在同一活跃流明确收到 `StateBaselineRequired` 且该次请求在触及 PTY 与写租约前已被拒绝时，才允许按快照同步流程用同一 ID 有限重试。不得将超时、断线或未知结果视为此类拒绝。

服务端先核验目标/权限/严格连续的 `input_id`，再按顺序写入并在有限账本记录 `written/partial/unknown/rejected`；同一 lease 通过高水位避免重复提交，已淘汰旧 ID 返回 Unknown，不再写入。**fail-stop 硬不变量**：若某帧 `input_id=k` 发生 `partial`/`rejected` 或租约失效，服务端必须拒绝同批已在途的所有 `input_id > k`（直到客户端重新同步状态或建立新租约），绝不允许跳过失败帧继续写入后续按键。INPUT_RESULT 仅表示向 PTY 写入字节状态，不表示命令执行成功。重连从不自动重放任何未确认输入；用户确认当前现场后自行操作。历史回放触发的终端自动应答也受输入门控制；不得将查询应答当普通人工按键重放。

RESIZE 仅 writer 可请求；同一租约中有序与 INPUT 串行提交。实际尺寸变更产生 RESIZE_EVENT（与 DATA 同事件日志），RESIZED 只是请求结果、不是让 UI 再执行第二次 resize；未变化返回 unchanged。客户端先完成回放且画面状态可用，后申请控制、变更远端几何。

## 8. 幂等、生命周期与错误

CREATE/TERMINATE 含随机 op_id 及参数摘要（服务端由已验证字段计算），账本按 UID/协议操作范围保存，重复相同请求返回原结果，参数不一致拒绝。实现必须给出原子预占、spawn/kill、结果登记与崩溃窗口的证明；无法跨 manager 崩溃保证时，QUERY_OP 返回 UnknownOperation，客户端禁止自动重试 CREATE/TERMINATE，先 LIST 对账或让用户明确新建。终止绑定 session_epoch，旧 epoch 禁止命中新进程。账本有界（候选 24h/4096 条、满时拒绝新操作或显式降级）；历史 op_id 无证据后不承诺幂等，客户端不能自动重发。正常连接重复与断线重试同样按规则处理；首版默认只查结果，不自动重发有副作用请求。

ERROR code 初始集合：MalformedFrame、UnsupportedVersion、MissingCapability、Unauthorized、StreamNotFound、SessionNotFound、EpochMismatch、WriterBusy、LeaseExpired、CreditViolation、ReplayGap、StateBaselineRequired、ResourceLimit、UnknownOperation、OperationConflict、UnsupportedPlatform、InstallRequired、InternalError。认证/远端策略错误走原 SSH 层；detail 不含原始终端数据/秘密；retryable 仅表示允许重试相应的无副作用动作，不能解释为允许重放输入/创建/终止。Bridge framing/握手/身份不合法关闭桥；单 stream 状态/额度错误隔离该 stream。未知错误按安全失败处理。

退出事件携带最终 cursor 与已知退出状态；若回放缺口导致不能看到最终事件，则通过 LIST/明确 Gap 获取真实生命周期摘要，不伪造数据齐全。DETACH 无权终止，桥断开后同 session 可被未来合法连接接入。会话存在但管理层不可达显示 Unknown；明确 session/epoch 不存在才判 Lost。

## 9. 冻结前必须交付的协议证据

M-1 评审锁定 major/caps、schema、整数与帧上限、授权/请求账本、A2/B 扩展边界；M1 提供 Rust encoder/decoder 对称 golden vectors（preface、HELLO、DATA、INPUT、credit/ACK、resize、gap、unknown 错误），最小确定性状态机参考实现、随机分片/fuzz、乱序与多流公平性故障注入。任何不变量无法证明则修订 spec 先于实现，不靠兼容性例外吞掉错误。验证见 T05–T07、T13–T14、T21–T26。
