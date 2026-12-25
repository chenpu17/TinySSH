// R10 统一 wire DTO——与 crates/session-api/src/lib.rs 序列化形态逐字段对齐。
// 本文件是前端唯一的 wire 类型来源；App/demo 不得各自再声明同形类型。
// 枚举一律后端 serde 实际线格式：PascalCase 单元变体（无 rename_all）直接
// PascalCase 字符串；结构变体 externally tagged（如 ForwardSpec/IdentityReq）。

export type HostId = string;
export type SessionId = string;
export type IdentityId = string;
export type TransferId = string;
export type ForwardId = string;
export type ExecId = string;

// 以下五个类型由 ts-rs 从 crates/session-api 生成（PoC）：
// Host / HostDraft / AuthDraft / AuthType / Charset。
// 生成命令：cargo run -p session-api --features ts --example export-wire
import type { AuthType, AuthDraft, Charset, Host, HostDraft } from "./generated/wire.generated";
export type { AuthType, AuthDraft, Charset, Host, HostDraft };
/** C3（R24）：shell 集成态——Ready≠集成就绪，独立于 SessionState。 */
export type IntegrationState = "Disabled" | "Pending" | "Ready" | "Unavailable";
export type SessionState =
  | "Connected" | "Degraded" | "Reconnecting" | "Disconnected" | "Reconfirming" | "Closed";
export type HostKeyIssue = "FirstSeen" | "Changed";
export type TransferKind = "Upload" | "Download";
export type IdentityKind = "Ed25519" | "Rsa" | "Ecdsa" | "Password";
export type KeyKind = "Ed25519" | "Rsa";

export type IdentityReq =
  | { Generate: { label: string; kind: KeyKind } }
  | { Import: { label: string; pem: string; passphrase: string | null } }
  | { Password: { label: string; password: string } };

export interface IdentityMeta {
  id: IdentityId;
  label: string;
  kind: IdentityKind;
  fingerprint: string;
}

export type SshUnsupportedLevel = "Blocking" | "Warning";

export interface SshUnsupportedDirective {
  directive: string;
  level: SshUnsupportedLevel;
  line: number;
}

export type SshSkipReason = "Duplicate" | "Blocked";

export interface SshConfigPreview {
  name: string;
  address: string;
  port: number;
  username: string;
  has_identity: boolean;
  already_imported: boolean;
  /** 溯源：来自哪个 config 文件哪一行 */
  source_file: string;
  source_line: number;
  /** 未支持指令分级（阻断=不可直接导入；警告=连通性无关仅提示） */
  unsupported: SshUnsupportedDirective[];
  /** 无阻断项且 User 已指定才可直接导入（DF7.5 不静默 root） */
  directly_importable: boolean;
  user_specified: boolean;
}

export interface SshImportOutcome {
  name: string;
  host_id: HostId | null;
  error: string | null;
  /** 跳过原因：Duplicate=同名或同地址+端口+用户；Blocked=含阻断级指令 */
  skipped_reason: SshSkipReason | null;
}

export interface LocalSshSyncHostPreview {
  host_id: HostId;
  name: string;
  address: string;
  port: number;
  username: string;
  auth_type: AuthType;
  jump_host_id: HostId | null;
  jump_host_name: string | null;
  synced: boolean;
  alias: string;
  missing_credential: boolean;
}

export interface LocalSshSyncPreview {
  key_path: string;
  key_exists: boolean;
  key_fingerprint: string | null;
  needs_passphrase_pubkey: boolean;
  managed_config_path: string;
  ssh_config_path: string;
  hosts: LocalSshSyncHostPreview[];
}

export interface LocalSshSyncSelection {
  host_id: HostId;
  alias?: string | null;
}

export type LocalSshKeyAction =
  | "added"
  | "already_present"
  | "removed"
  | "not_present"
  | "local_only";

export interface LocalSshSyncOutcome {
  host_id: HostId;
  host_name: string;
  alias: string;
  ok: boolean;
  key_action: LocalSshKeyAction | null;
  error: string | null;
}

export interface LocalSshSyncReport {
  key_path: string;
  key_fingerprint: string | null;
  key_generated: boolean;
  managed_config_path: string;
  outcomes: LocalSshSyncOutcome[];
}

export interface SessionInfo {
  end_on_close?: boolean;
  persistent_read_only?: boolean;
  /** sessiond identity, never a lease or a takeover token */
  persistent?: [string, string] | null;
  id: SessionId;
  host_id: HostId;
  host_name: string;
  /** "local" | "ssh" */
  kind: string;
  state: SessionState;
  /** 会话**真实创建时刻**（非查询时刻）。 */
  created_at: string;
  /** C3（R24）：shell 集成态——Ready≠集成就绪，独立字段。 */
  integration: IntegrationState;
  /** 十八轮：会话日志记录中（真实核心 SessionInfo.logging；缺省=旧后端视为关）。 */
  logging?: boolean;
  /** tmux 联动：远端 tmux 状态（仅 SSH 会话下发；缺省 = 非 SSH/未探测/旧后端）。 */
  tmux?: TmuxStatus | null;
  /** tmux 联动二：主视图此刻接着的 tmux 会话名（事实记录：tmux 服务器的客户端清单里
   * tty 等于本视图主 PTY 的那个客户端所接的会话；缺省=在 shell 里/旧后端）。 */
  tmux_attached?: string | null;
  /** tmux 联动二·绑定：本视图上一次接着的 tmux 会话名——属于**这个视图**（不是主机），
   * 跨重连存活，是「恢复现场」自动接回的唯一依据；重连成功后 tmux_attached 清空而它
   * 还在 = 有现场待恢复（用户不等恢复自己开始敲键即作废）。用户显式分离后为空
   * （缺省=从未接着/旧后端）。 */
  tmux_bound?: string | null;
  /** tmux 面板（一标签多 tmux 会话）：会话内附加交互通道格子，顺序=格子顺序（缺省=无/旧后端）。 */
  panes?: PaneInfo[];
  /** 本地终端建会话时选的 shell 路径（仅本机、显式选过；存档按标签记它）。 */
  local_shell?: string | null;
  /** 标签自定名（KI-103，`set_tab_name` 同步到会话句柄）。WebView 内容进程被系统
   *  回收后 Tauri 自动 reload 页面时，前端内存态丢失而核心会话仍在——列表带出的
   *  名字用于回填，缺省（旧后端）= 未改名。 */
  tab_name?: string | null;
  /** 主视图的稳定身份（`set_view_id` 同步）。重载后按它把活会话对回工作空间存档的
   *  标签/面板（名字、顺序、收纳）。缺省 = 旧前端/旧后端。 */
  view_id?: string | null;
}

/** tmux 面板：单个格子快照。pane_id 会话内单调（重建换新号——id 变即换装信号）；
 * alive=false=掉线死亡待重连重建（格子保留旧画面加遮罩）。 */
export interface PaneInfo {
  pane_id: number;
  tmux_session: string;
  alive: boolean;
}

// ---- tmux 联动：远端 tmux 状态与恢复现场计划（GUI 专用三命令） ----

/** 远端单个 tmux 会话快照（`tmux ls -F` 探针产物）。id=不可变会话标识（`$N`，
 * 改名不换）——面板按 id 认会话、名字随探针刷新（id 对账在核心侧，前端不消费；
 * 旧 core 无此字段时为 undefined）。server_pid=id 的来源纪元：tmux 服务器重启后
 * id 从 $0 重排，跨纪元的 id 不可信（0=拿不到）。 */
export interface TmuxSession {
  name: string;
  windows: number;
  attached: number;
  id?: string;
  server_pid?: number;
}

/** 远端 tmux 可用性与会话清单。available=false 含「无 tmux」与「从未探测」两种，
 * UI 同样降级为普通重连呈现，不区分。 */
export interface TmuxStatus {
  available: boolean;
  version: string | null;
  sessions: TmuxSession[];
}

/**
 * 恢复现场计划。target = 这次要接回去的会话：
 * - 调用方传了会话名：按名解析（离开期间被改名时核心按 id 找回，给的是当下名）；
 * - 没传（自动恢复）：只认**本视图绑定过的**会话（SessionInfo.tmux_bound）。没有绑定
 *   或绑定的会话已不在 → target=null：没有现场可恢复，按普通会话呈现（sessions 仍
 *   是服务器上的清单，用户可在横幅里显式点一个接上）。此前「服务器上恰好一个会话
 *   就接」会让同一主机的另一个没接 tmux 的标签把别人的现场认作自己的。
 * history 为目标窗格近史（带 ANSI）——前端先写入本地 scrollback 再触发 attach。
 */
export interface TmuxRestorePlan {
  sessions: TmuxSession[];
  target: TmuxSession | null;
  history: string | null;
}

/**
 * 主视图接入 tmux 会话的回执（tmux_attach）。confirmed = tmux 服务器已在客户端清单里
 * 登记本视图落在 session 上（是事实，不是「命令发出去了」）；confirmed=false 时 note
 * 说明原因（前台有程序占着提示符、读不到清单、正在输入本次未接入）——界面的成功
 * 反馈只能跟在 confirmed=true 之后，session 字段此时是服务器回包里的当下名。
 */
export interface TmuxAttachOutcome {
  confirmed: boolean;
  session: string;
  note?: string | null;
}


// ---- tmux 会话大屏（监控墙）：全部会话只读快照墙（GUI 专用命令） ----

/** 大屏抓取目标：id 在手用 id 选择器（`$N`，改名不跟丢），否则退化按名
 *  （tmux ≥3.1 精确 `=名`）。 */
export interface TmuxWallTarget {
  id: string;
  name: string;
}

/** 大屏单格快照（capture-pane 当前屏，顺序与请求 targets 一一对应）。
 *  ok=false=该目标抓取失败（会话大概率已消失）——呈现离线遮罩，其余格照常
 *  （照片墙容忍个别拍坏）。text 行以 \n 分隔、可含 ANSI 属性。rows=远端 pane
 *  可见高度（#{pane_height}，当前屏行数；快照恒多抓 40 行历史，没有它就不知
 *  道末尾几行是当前屏）——「当前屏完整可见」高度约束的度量源，0=退化按宽缩放。 */
export interface TmuxWallCell {
  ok: boolean;
  text: string;
  rows?: number;
}

/** 大屏 pane 贴格子请求：格子像素预算换算的字符尺寸。核心侧守卫（单窗格；
 *  attach 客户端在场照样贴——主视图 attach+大屏同看是主场景）+ 钳位；失败被
 *  contain 缩放兜底吸收。 */
export interface TmuxWallFit {
  id: string;
  name: string;
  cols: number;
  rows: number;
}

/** 贴格子的原样回执：resize 前的窗口尺寸与 window-size 选项值。前端留存，
 *  关大屏时原样交还恢复命令（resize-window 把 window-size 钉成 manual 粘住，
 *  不还原=用户布局永久变形）。 */
export interface TmuxWallFitResult {
  id: string;
  name: string;
  orig_w: number;
  orig_h: number;
  /** 空=原本未设（恢复时 unset 回去）。 */
  orig_ws: string;
}

/** 关墙恢复项：留存的原样回执原样交回。id 优先寻址（改名跟随——墙开着改名后
 *  按旧名恢复会静默落空）。 */
export interface TmuxWallRestoreItem {
  id: string;
  name: string;
  cols: number;
  rows: number;
  ws: string;
}

/**
 * R41（§6.6/S09）连接详情：**连接当时**的身份快照 + 运行时态。
 *
 * 与 `SessionInfo` 分开：地址/端口/用户/认证类型/指纹/编码取自建会话时对 Host 的
 * 快照（§6.1「删除配置不停止已存在会话，在活动标签保留连接时的主机信息」），
 * 主机配置此后被编辑/删除都不影响本值。
 */
export interface SessionDetail {
  id: SessionId;
  host_id: HostId;
  host_name: string;
  /** "local" | "ssh" */
  kind: string;
  state: SessionState;
  created_at: string;
  integration: IntegrationState;
  address: string;
  port: number;
  username: string;
  auth_type: AuthType;
  identity_id: string | null;
  jump_host_id: string | null;
  jump_chain?: Pick<Host, "id" | "address" | "port" | "username" | "auth_type" | "identity_id" | "fingerprint" | "jump_host_id">[];
  /** 连接时已信任的主机指纹；null = 首连确认前/未记录（不虚构）。 */
  fingerprint: string | null;
  charset: Charset;
}

// ---- R26（§6.4）会话状态事件：断线/自动重连次数/重确认即时推送 ----

export interface SessionStateEvent {
  session_id: SessionId;
  state: SessionState;
  attempt?: number | null;
  max_attempts?: number | null;
  detail?: string | null;
}

// ---- C1 建连尝试（R19）----

export type AttemptId = string;

export type AttemptPhase =
  | "Connecting"
  | "TrustRequired"
  | "Authenticating"
  | "ChallengeRequired"
  | "Ready"
  | "Failed"
  | "Cancelled"
  | "CancelCloseFailed";

/** wire 错误载荷（kind 与 WireError.kind 同表）。 */
export interface ErrorPayload {
  kind: string;
  message: string;
  detail?: unknown;
}

export interface AttemptInfo {
  attempt_id: AttemptId;
  host_id: HostId;
  /** "human" | "agent:<client_id>" */
  actor: string;
  phase: AttemptPhase;
  session_id: SessionId | null;
  created_at: string;
  error: ErrorPayload | null;
}

export interface BeginConnectionOpts {
  restoring?: boolean;
  local_cwd?: string;
  /** 显式绕过 (host_id, actor) 幂等合并（DC1.5）。 */
  new_session?: boolean;
  /** 本地会话指定 shell 可执行路径（本机条目用；缺省=默认解析 $SHELL → powershell.exe）。 */
  local_shell?: string | null;
}

/** 本机可用 shell（list_local_shells；本地终端一等公民轮）。integrable=false 表示
 *  该 shell 无 preexec 钩子（cmd/WSL）——命令块/现场延续不可用，如实标注。 */
export interface LocalShell {
  id: string;
  name: string;
  path: string;
  integrable: boolean;
}

export type CancelOutcome =
  | { outcome: "cancelled" }
  | { outcome: "already_ready"; session_id: SessionId }
  | { outcome: "cancel_close_failed"; session_id: SessionId }
  | { outcome: "not_found" };

export interface ConnectionEvent {
  attempt_id: AttemptId;
  phase: AttemptPhase;
  session_id: SessionId | null;
  error: ErrorPayload | null;
}

export interface ExecResult {
  exec_id: ExecId;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  has_binary: boolean;
  truncated: boolean;
  /** serde Duration：{secs, nanos} */
  duration: { secs: number; nanos: number };
}

/** FR-10 V2（P1-b）：命令块查询行（read_blocks，最近 N 条旧→新）。
 *  source 为 BlockSource::describe()：human / replay；
 *  exit_code null=断线强制收尾/未完成（如实未知）。 */
export interface BlockInfo {
  command: string;
  start: string | null;
  end: string | null;
  exit_code: number | null;
  source: string;
  exec_id: string | null;
  /** 块输出文本（P2：OSC 133 标记跨度采集，渲染后文本已剥 ANSI，≤8KB 保尾；无数据为空串） */
  output: string;
  /** 2.0 Stream Console 彩色渲染文本（保留安全 CSI SGR `\x1b[...m`；纯文本块省略） */
  output_ansi?: string | null;
  /** true = 完整输出超 8KB，头部被裁（保留尾部） */
  output_truncated: boolean;
  interactive_screen?: boolean;
}

/** P2-b 输出触发器：规则（匹配按完整行、剥 ANSI、冷却节流）。 */
export type TriggerAction = "Notify";
export interface TriggerRule {
  id: string;
  name: string;
  pattern: string;
  action: TriggerAction;
  keys: string | null;
  enabled: boolean;
  cooldown_secs: number;
}

/** 2.0 稳定远端持久会话身份（不含临时 stream_id / lease / takeover_token） */
export interface RemoteSessionRef {
  foreground_agent?: string;
  host_id: HostId;
  remote_uid: number | null;
  session_id: string;
  session_epoch: string;
  name: string;
  cols: number;
  rows: number;
  last_cursor_event: number;
  last_cursor_byte: number;
}

/** 2.0 持久会话协议与助手能力元数据 */
export interface PersistentDaemonInfo {
  protocol_major: number;
  min_supported_major: number;
  max_supported_major: number;
  route_b_enabled: boolean;
  install_requires_explicit_consent: boolean;
}

/** 2.0 远端持久会话环境探测结果 */
export interface DaemonUsage { cpu_percent: number; rss_kib: number }

export interface DaemonRestartReport {
  restarted: boolean;
  active_sessions: number;
  running_version: string | null;
}

export interface RemoteDaemonProbe {
  target_os: string;
  target_arch: string;
  target_abi: string;
  remote_uid: number | null;
  remote_home: string;
  supported: boolean;
  installed: boolean;
  installed_version: string | null;
  target_version: string;
  version_state: "unknown" | "current" | "older" | "newer" | "incompatible";
  install_dir: string;
  detail: string | null;
}

/** 2.0 显式授权安装远端助手的校验与原子提交报告 */
export interface RemoteDaemonInstallReport {
  version: string;
  target_triple: string;
  remote_binary_path: string;
  current_symlink_path: string;
  sha256: string;
  size_bytes: number;
}

export type PersistentResumeQuality =
  | "exact_warm"
  | "remote_authoritative_snapshot"
  | "degraded_gap"
  | "lost"
  | "unknown";

export interface PersistentResumeReport {
  session_id: string;
  session_epoch: string;
  quality: PersistentResumeQuality;
  replayed_events: number;
  replayed_bytes: number;
  skipped_stdout_prefix_bytes: number;
  detail: string | null;
}

export interface OpenPersistentResult {
  session_id: SessionId;
  report: PersistentResumeReport;
}

/** C3（R24）：shell 能力只读查询。 */
export interface ShellCapability {
  integration_present: boolean;
  prompt_ready: boolean;
  host_setting: boolean;
}

export interface PendingHostKey {
  id: string;
  host_id: HostId;
  host_name: string;
  address: string;
  port: number;
  issue: HostKeyIssue;
  fingerprint: string;
  previous_fingerprint: string | null;
  created_at: string;
  attempt_id?: AttemptId | null;
  /** ProxyJump：该门挂在跳板机上（「第N跳」）；null/缺省 = 目标主机自身门。 */
  jump_note?: string | null;
}

export interface PendingAuthPrompt {
  id: string;
  /** R23（R21-L6 勘误闭环）：gatesBusy 按主机精确判他机门；旧载荷无此字段 */
  host_id?: string;
  host_name: string;
  name: string;
  instructions: string;
  prompt: string;
  echo: boolean;
  created_at: string;
  /** C1：门所属 attempt（旧载荷无此字段）；ProxyJump 跳板门按 attempt 归属判定 */
  attempt_id?: AttemptId | null;
  /** ProxyJump：该门挂在跳板机上（「第N跳」）；null/缺省 = 目标主机自身门。 */
  jump_note?: string | null;
}

export interface ScreenSnapshot {
  cols: number;
  rows: number;
  /** 渲染后文本（含 scrollback） */
  text: string;
  cursor_row: number;
  cursor_col: number;
  alt_screen: boolean;
}

export interface TransferHandle {
  id: TransferId;
  session_id: SessionId;
  kind: TransferKind;
  local: string;
  remote: string;
}

// ---- C5（R32）任务注册表：查询/事件统一载荷 ----

/** §6.5 生命周期；Committing/AwaitingDecision/OutcomeUnknown 为前向占位
 * （R33/R34 启用——旧 UI 收到未知状态按「进行中」同待） */
export type TransferStatus =
  | "Queued"
  | "Running"
  | "Committing"
  | "Succeeded"
  | "Failed"
  | "Cancelled"
  | "Cancelling"
  | "AwaitingDecision"
  | "OutcomeUnknown"
  | "Skipped"
  | "Interrupted";

/** C6/R34：冲突裁决（MCP collision 参数同形小写） */
export type CollisionDecision = "skip" | "overwrite" | "keepboth";

/** C6/R34：冲突询问载荷（仅 AwaitingDecision 态非空；reason=target_exists |
 * stat_changed_since_preflight——原因可查落字段 C-04） */
export interface DecisionPrompt {
  target_path: string;
  target_stat?: { size?: number | null; mtime?: number | null } | null;
  reason: string;
}

/** revision 单调递增（事件可合并可丢，按 id+revision 幂等对账；漏收由
 * list_transfers 查询兜底——UI 重挂后对账的权威面） */
export interface TransferTask {
  id: TransferId;
  session_id: SessionId;
  kind: TransferKind;
  source: string;
  dest: string;
  status: TransferStatus;
  bytes_done: number;
  total?: number | null;
  revision: number;
  created_at: number;
  finished_at?: number | null;
  error?: string | null;
  retry_of?: TransferId | null;
  /** C6/R34：冲突裁决（决定提交后随任务留存；serde default 兼容旧载荷） */
  collision_decision?: CollisionDecision | null;
  /** C6/R34：冲突询问（仅待决态非空） */
  decision_prompt?: DecisionPrompt | null;
}

export function transferTerminal(s: TransferStatus): boolean {
  return s === "Succeeded" || s === "Failed" || s === "Cancelled" || s === "OutcomeUnknown"
    || s === "Skipped" || s === "Interrupted";
}

/** 条目种类（C4 R30）：null = 旧载荷/服务端未报（升级兼容） */
export type EntryKind = "dir" | "file" | "symlink" | "other";

export interface DirEntryS {
  name: string;
  is_dir: boolean;
  kind?: EntryKind | null;
  /** Windows Hidden 属性；POSIX 点文件由名称前缀兼容识别 */
  hidden?: boolean | null;
  /** 未知为 null/缺省（§352 不伪造零值，UI 显「—」） */
  size?: number | null;
  mtime?: number | null;
}

// ---- C4（R30）路径规范化与条目元数据 ----

export interface PathResolved {
  canonical: string;
}

export interface EntryStat {
  /** realpath 不可得为 null（严格实现的悬空链接等；OpenSSH 宽容实现返回归一化目标——服务端依赖，前端两态同待） */
  canonical: string | null;
  kind?: EntryKind | null;
  is_dir: boolean;
  size?: number | null;
  mtime?: number | null;
  /** 仅 kind=symlink 时可能存在 */
  symlink_target?: string | null;
}

export type ForwardSpec =
  | { Local: { listen_addr: string; listen_port: number; target_host: string; target_port: number } }
  | { Remote: { listen_addr: string; listen_port: number; target_host: string; target_port: number } }
  | { Dynamic: { listen_addr: string; listen_port: number } };

export interface ForwardInfo {
  id: ForwardId;
  spec: ForwardSpec;
  /** PascalCase："Listening" | "Degraded" | "Failed" */
  state: string;
  error: string | null;
}

/** 输出通道实况（R11 起带 seq 帧头）：通道送 <u64 LE seq（8 字节头）><原始字节>；
 *  Resync 提示走 window "resync" 事件 {session_id, from_seq, subscription_id}。 */
export type OutputChannelMessage = Uint8Array;

// ---------------------------------------------------------------------------
// C10 输出订阅恢复（R11）
// ---------------------------------------------------------------------------

/** 颜色规格。None（默认色）= null；Indexed = 256 色；Rgb = 真彩色。 */
export type ColorSpec = { Indexed: number } | { Rgb: [number, number, number] };

/** 单元格属性位集（与 session_api::cell_flags 一一对应）。 */
export const CELL_FLAGS = {
  BOLD: 1 << 0,
  DIM: 1 << 1,
  ITALIC: 1 << 2,
  UNDERLINE: 1 << 3,
  DOUBLE_UNDERLINE: 1 << 4,
  STRIKEOUT: 1 << 5,
  INVERSE: 1 << 6,
  HIDDEN: 1 << 7,
} as const;

/** 同属性连续单元格 run。宽字符只出现一次（spacer 省略）；行尾默认属性空格已裁。 */
export interface CellRun {
  text: string;
  fg: ColorSpec | null;
  bg: ColorSpec | null;
  flags: number;
}

export interface BufferCheckpoint {
  lines: CellRun[][];
}

export interface CursorState {
  x: number;
  y: number;
  visible: boolean;
  /** "block" | "underline" | "beam" */
  style: string;
}

export interface ScreenModes {
  autowrap: boolean;
  application_cursor: boolean;
  bracketed_paste: boolean;
  origin_mode: boolean;
  mouse?: { protocol: 0 | 1000 | 1002 | 1003; sgr: boolean; alternate_scroll: boolean };
}

/** 恢复载体（DF10.4）。buffers 恒 [主, 备]；active_buffer ∈ {0,1}。
 *  边界：非活动缓冲当前为核心侧空形（alacritty 0.26 无公开访问器，登记偏差）。 */
export interface ScreenCheckpoint {
  cols: number;
  rows: number;
  buffers: [BufferCheckpoint, BufferCheckpoint];
  active_buffer: 0 | 1;
  cursor: CursorState;
  modes: ScreenModes;
  title: string | null;
}

/** subscribe_output 返回（DF10.2）：订阅身份 + 原子捕获的检查点与水位。 */
export interface AttachOutput {
  subscription_id: string;
  checkpoint: ScreenCheckpoint;
  start_seq: number;
}

export interface SeqFrame {
  seq: number;
  data: Uint8Array;
}

/** resync_output 响应（DF10.3）：serde tag="kind" snake_case。 */
export type ResyncOutput =
  | { kind: "replayed"; subscription_id: string; events: SeqFrame[]; end_seq: number }
  | { kind: "checkpointed"; subscription_id: string; checkpoint: ScreenCheckpoint; end_seq: number };

/** P3 会话现场恢复：一条快照（主机身份 + C10 屏幕检查点；加密存于 vault KV，随凭据库同盘）。 */
export interface RestoreEntry {
  local_cwd?: string;
  /** sessiond identity, never a lease or a takeover token */
  persistent?: [string, string] | null;
  host_id: string;
  /** 快照时刻 RFC3339（恢复按钮与公告行引用） */
  saved_at: string;
  /** 快照时主视图 attach 的 tmux 会话名（#26）；旧快照/未接 tmux = null */
  tmux_session?: string | null;
  /** 快照时 tmux 面板格子里的会话名，顺序=格子顺序（#26）；旧快照 = 空 */
  tmux_panes?: string[];
  /** 快照时用户给标签起的自定名（KI-103）；恢复后回填，名字不再因重建新 sid 丢失。旧快照/未改名 = null */
  tab_name?: string | null;
  /** 本机标签建会话时选的 shell（仅 local；恢复时原样新开）。旧快照/非本机 = null */
  local_shell?: string | null;
  /** 快照时这个面板主视图的稳定 id（前端经 set_view_id 同步到会话句柄）。恢复按
   *  身份把快照认回面板——同主机分屏两半结构签名全等时，结构认不出谁是谁；
   *  旧快照/旧前端无此字段，退回结构签名认领。 */
  view_id?: string | null;
  checkpoint: ScreenCheckpoint;
}


/** debug_subscriptions 返回（P6 测量口径）。 */
export interface DebugSubscriptions {
  active_count: number;
  per_session: { session_id: SessionId; subscription_ids: string[] }[];
}

/** output_activity 返回的一项（KI-148）：会话距最近一次输出多久（毫秒；尚无输出则距建连）。 */
export interface OutputActivity {
  session_id: SessionId;
  idle_ms: number;
}

// ---------------------------------------------------------------------------
// C8 偏好与主机元数据（R15；与 session-api 同名类型逐字段对齐）
// ---------------------------------------------------------------------------

/** 工作区偏好（ui.v2.workspace blob，DF8.1）：整取整存原子写；不含秘密。 */
export interface Workspace {
  schema_version: number;
  /** 应用外观 dark | light（DF8.3 由终端主题映射的镜像字段） */
  chrome: string;
  /** 主机栏开合与宽度；null = 尚未写入（R12 localStorage 暂存迁入） */
  hostbar: HostbarPrefs | null;
  /** 终端偏好（R25 §318）；null = 尚未写入，消费方按全默认解释 */
  terminal?: TerminalPrefs | null;
  /** 传输偏好（R33 §355）；null = 尚未写入，下载落系统默认目录 */
  transfers?: TransferPrefs | null;
  /** 会话域（十五轮）：上次运行打开的主机清单（去重有序）；null = 尚未写入 */
  sessions?: SessionPrefs | null;
  /** 标签结构域：标签、分屏、面板按结构存档，两个恢复入口共用同一个恢复事务照它
   * 重建（sessions 域按主机记，表达不了同主机多标签与分屏，降级兼容期由它派生）；
   * null = 尚未写入 */
  tabs?: WorkspaceTabs | null;
}

/** 标签结构域的形状版本（Rust `WORKSPACE_TABS_V`）：不认识的版本核心整域读成 null */
export const WORKSPACE_TABS_V = 1;

export interface WorkspaceTabs {
  v: number;
  /** 有序标签；空 = 上次全部关闭 */
  tabs: WorkspaceTab[];
  /** 上次的活动标签下标；null = 不记得 */
  active?: number | null;
  /** 写入时刻（Unix 毫秒） */
  saved_at?: number;
}

/** 一个标签：单面板（普通标签）或两面板（分屏标签）。单面板标签的自定名记在
 * `title`、面板 `title` 为空；分屏标签的 `title` 是组名，成员自定名在各自面板。 */
export interface WorkspaceTab {
  /** 标签身份（前端生成，跨重启不变）：恢复后同一张标签沿用同一 id。旧档无此字段 = null */
  tab_id?: string | null;
  title?: string | null;
  /** null = 单面板 */
  split?: WorkspaceSplit | null;
  /** 恢复按此序建连：第一个面板是分屏的主格 */
  panels: WorkspacePanel[];
  /** 收纳（暂不关注）：胶囊缩短并排到右侧；缺省 = 未收纳（旧档天然兼容） */
  collapsed?: boolean | null;
}

export interface WorkspaceSplit {
  /** 左右 / 上下 */
  dir: "lr" | "tb";
  /** 主格占比 */
  frac: number;
  /** 最大化中的面板："main" | "second"；null = 无 */
  maximized?: "main" | "second" | null;
  /** 上次落焦的面板："main" | "second"；null = 不记得 */
  focus?: "main" | "second" | null;
}

/** 一个面板 = 一条连接上的视图集合：主视图（接着 shell 或某个 tmux 会话）加若干
 * tmux 面板窗格。`layout` 叶子键是 `:main` / tmux 会话名（同 `HostPaneCombo`）。 */
export interface WorkspacePanel {
  /** sessiond identity, never a lease or a takeover token */
  persistent?: [string, string] | null;
  host_id: string;
  /** 成员自定名（同 `RestoreEntry.tab_name`） */
  title?: string | null;
  /** 主视图接着的 tmux 会话名；null = 主视图是普通 shell */
  tmux?: string | null;
  /** tmux 面板窗格的会话名，顺序 = 格子顺序 */
  panes: string[];
  layout?: PaneLayoutNode | null;
  /** 最大化中的叶子键（`:main` 或 tmux 会话名）；整个工作空间同时至多一格 */
  zoom?: string | null;
  /** 上次落焦的叶子键；null = 主视图 */
  focus?: string | null;
  /** 本机面板的 shell 选择（仅 host_id=local 且显式选过；恢复时原样新开）。旧档/未选 = null */
  shell?: string | null;
  /** 面板主视图的稳定 id（前端生成、核心随会话记一份、快照带回）。恢复按它把滚回
   *  认回面板；旧档无此字段时退回结构签名认领。 */
  view_id?: string | null;
}

export interface HostbarPrefs {
  open: boolean;
  width: number;
}

/** 终端偏好（R25 §318）：粘贴保护默认开；选中即复制/响铃通知默认关（十五/十六轮）；
 * osc52 = 远端写剪贴板策略（P2-c，缺省/"ask" 外非法值均按 ask 解释） */
export interface TerminalPrefs {
  paste_guard: boolean;
  copy_on_select?: boolean;
  bell_notify?: boolean;
  osc52?: string;
}

/** 会话域（十五轮）：「重连上次会话」记忆 */
export interface SessionPrefs {
  /** 上次运行仍打开会话的主机 ID（去重、按标签序）；空数组 = 上次全部关闭 */
  last: string[];
  /** tmux 工作空间组合（工作空间轮）：每主机的面板记忆；空数组 = 上次没用 tmux 面板 */
  panes?: HostPaneCombo[];
}

/** 一台主机在上次运行里的 tmux 面板组合（格子会话名有序 + 布局树 + 主视图 attach）。 */
export interface HostPaneCombo {
  host_id: string;
  /** tmux 会话名，顺序 = 格子顺序（愿望清单序）；恢复时按此序逐格开 */
  sessions: string[];
  /** 主视图 attach 的 tmux 会话名；null = 主视图没 attach */
  attached?: string | null;
  /** 用户拖拽布局树（pane-grid PaneNode 的 JSON 形）；null = 没拖过，恢复落自动平铺 */
  layout?: PaneLayoutNode | null;
}

/** 布局树节点（pane-grid PaneNode 的持久化形）：叶 = {key,w}，容器 = {dir,w,kids}
 * （容器无键——TS 容器变体 key 为 undefined、JSON 化缺席，Rust 侧 serde default 兜底，
 * Rust 读回时容器带空串 key，消费方按 kids 有无判别、不看 key）。
 * 消费方（App 恢复）自行做形状校验，非法即弃用落自动平铺。 */
export interface PaneLayoutNode {
  key?: string;
  w: number;
  dir?: string | null;
  kids?: PaneLayoutNode[] | null;
}

/** 传输偏好（R33 §355）：下载默认目录记忆（首次=系统 Downloads；另存为后更新） */
export interface TransferPrefs {
  /** 上次下载目录（本地绝对路径；null = 未记忆，落系统默认） */
  download_dir: string | null;
}

/** 主机元数据（DF8.2 host_metadata 表行）。 */
export interface HostMeta {
  host_id: HostId;
  favorite: boolean;
  /** RFC3339；null = 从未连接 */
  last_connected_at: string | null;
}

/** 最近连接（DF8.5）：sessions 派生、排除 local、每主机最近一次、倒序上限 5。 */
export interface RecentHost {
  host_id: HostId;
  host_name: string;
  connected_at: string;
}

// 自身开销监控（本轮）：tinyssh-app 进程级资源快照（read_self_metrics）。
// cpu_pct null=首样基线未立；非 Windows 核心恒 null/0（FE 据此整块隐藏）。
export interface SelfMetrics {
  cpu_pct: number | null;
  ws_mb: number;
  commit_mb: number;
}

/** 粘贴危险形态命中（P0 终端品质轮）：命中段 + 原因（内置 deny 表）。 */
export interface PasteHit {
  segment: string;
  reason: string;
}

/** 发布轮：应用内版本检查（check_update）。任何网络/解析失败都折算为
 * hasUpdate=false + error（一句中文），绝不抛 Err、绝不误报升级。 */
export interface UpdateCheck {
  current: string;
  latest: string | null;
  hasUpdate: boolean;
  url: string | null;
  error: string | null;
}

/** 自动更新能力面（updater_info）：configured=构建带真公钥；supported=可自动更新
 * （未配公钥的构建 / Linux 走 check_update + 发布页）。demo 域默认 null（按钮
 * 不出现）；?autoupdater 测试场景例外（回 supported 的便携镜像）。 */
export interface UpdaterInfo {
  configured: boolean;
  supported: boolean;
  platform: string;
  /** 更新通道："plugin"=macOS 插件、"portable"=Windows 便携自替换、""=不可用。 */
  channel: string;
}

export type ProjectAction = "agy_history" | "agy_hub" | {agy_conversation:string} | "shell" | "codex" | "claude" | "agy" | "codex_resume" | "claude_resume"
  | "codex_status" | "claude_status" | "codex_resume_status" | "claude_resume_status";
export interface ProjectLaunch {
  action: ProjectAction;
  path: string;
  route: NonNullable<SessionDetail["jump_chain"]>;
}

export type GitAction = {kind:"status"} | {kind:"trees"} |
  {kind:"diff"; file:string; staged:boolean} |
  {kind:"create"; branch:string; target:string; base:string};
export type GitRequest = Pick<ProjectLaunch,"path"|"route"> & {action: GitAction};
export interface GitFile { path:string; index:string; working:string; preview:boolean }
export interface GitTree { path:string; head:string; branch:string; locked:boolean; prunable:boolean }
export type GitResponse =
  | {kind:"status"; files:GitFile[]; limited:boolean; skipped:number}
  | {kind:"diff"; text:string; summary:"binary"|"empty"|"large"|"encoding"|null}
  | {kind:"trees"; trees:GitTree[]; head:string|null}
  | {kind:"created"};
