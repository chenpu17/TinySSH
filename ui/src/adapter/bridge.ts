// R10 Tauri/demo 统一桥：App 的一切后端调用必须经本模块。
// - CmdMap 是命令面的唯一类型登记处（47 命令，与 src-tauri generate_handler 一致）；
//   App 调用点的命令名/实参/返回值由 TS 全量校验，demo 不再经 `as never` 绕过。
// - demo（浏览器演示后端）实现同一命令名空间；未实现命令在 demo.invoke 内显式报错。
// - 平台专属 API（clipboard/window/drag-drop/version）不属于 wire，仍在组件层直用。
import * as tauri from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { orderedInput } from "./ordered-input";
import { t } from "../i18n";
import type * as wire from "./wire";

export { listen };
export type { wire };

/** 无 Tauri 环境（纯浏览器）= 演示模式 */
export const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
// 原生构建排除浏览器模拟器。通用浏览器构建在真实 WebView 中也不加载演示模块。
const demo = import.meta.env.MODE === "native" || inTauri ? null : await import("../demo");
/** Windows 隐藏窗口在前端主题状态就绪后显示；main 与 App 共用，防字符串漂移。 */
export const APP_READY_EVENT = "tinyssh:app-ready";

export interface ArchivePreview {
  hosts: string[];
  skipped: { host: string; reason: "host_id" | "credential" | "missing_key" | "name" | "endpoint" | "jump" }[];
  credentials: string[];
  keys: number;
  token: string;
}

export interface BetaPreview {
  items: { id: string; label: string; current: string | null; action: "add" | "update" | "delete";
    conflict: boolean; blocked: boolean; requires: string[]; password_for: string[]; credential_changed: boolean }[];
  token: string;
  backup: string | null;
}

export interface WireChannel {
  onmessage?: (msg: unknown) => void;
}

export function MkChannel(): WireChannel {
  // demo.ChannelShim 的 Handler 参数型别较宽（Uint8Array 历史签名），边界处归一
  return inTauri ? new tauri.Channel<unknown>() : new demo!.ChannelShim() as unknown as WireChannel;
}

// ---------------------------------------------------------------------------
// 命令面登记（src-tauri/src/main.rs generate_handler 逐条对齐）
// ---------------------------------------------------------------------------

interface CmdArgs {
  note_terminal: { sid: string | null; focused: boolean; paneId?: number | null };
  preview_file: { sid: string; path: string };
  remote_editor: { op: "preview" | "start" | "stop" | "sync" | "retry"; sid: string; path: string; token: string };
  connection_archive: { mode: "backup" | "config" | "import"; path: string; pass: string; token?: string };
  list_hosts: undefined;
  upsert_host: { host: wire.HostDraft };
  delete_host: { id: string };
  create_identity: { req: wire.IdentityReq };
  identity_public_key: { id: string };
  upload_clipboard_png: { sid: string; png: string };
  remove_clipboard_png: { sid: string; path: string };
  list_identities: undefined;
  delete_identity: { id: string };
  ssh_config_preview: { path?: string | null };
  ssh_config_import: { path?: string | null; names: string[]; overwrite?: boolean };
  local_ssh_sync_preview: undefined;
  local_ssh_sync_apply: { selections: wire.LocalSshSyncSelection[] };
  local_ssh_sync_revoke: { hostIds: string[]; removeRemoteKey?: boolean };
  list_sessions: undefined;
  session_detail: { sid: string };
  create_session: { hostId: string };  // tauri v2 JS 侧实参为 camelCase，自动映射 rust host_id
  begin_connection: { hostId: string; opts?: wire.BeginConnectionOpts };
  begin_connection_draft: { draft: wire.HostDraft; opts?: wire.BeginConnectionOpts };
  list_local_shells: undefined;
  connection_status: { attemptId: string };
  cancel_connection: { attemptId: string };
  close_session: { sid: string };
  reconnect_session: { sid: string };
  stop_auto_reconnect: { sid: string };
  // tmux 联动（恢复现场轮）：探测/恢复/注入 attach（GUI 专用面，同 reconnect 口径）
  tmux_probe: { sid: string };
  tmux_restore: { sid: string; session?: string | null };
  tmux_attach: { sid: string; session: string; auto?: boolean };
  // 统一视图语义：主视图 × = 只分离 tmux 客户端回 shell（tmux 会话/面板不受影响）
  tmux_detach: { sid: string };
  // tmux 新建会话：远端 new-session -d（名字白名单/同名预检在 core），接入走既有链路
  tmux_session_create: { sid: string; name: string };
  // tmux 面板（一标签多 tmux 会话）：同连接附加交互通道格子
  tmux_wall_snapshot: { sid: string; targets: wire.TmuxWallTarget[] };
  tmux_wall_input: { sid: string; target: wire.TmuxWallTarget; lit: string; keys: string[] };
  tmux_wall_fit: { sid: string; fits: wire.TmuxWallFit[] };
  tmux_wall_fit_restore: { sid: string; items: wire.TmuxWallRestoreItem[] };
  tmux_pane_open: { sid: string; session: string; cols?: number; rows?: number };
  tmux_pane_close: { sid: string; paneId: number };
  tmux_pane_resize: { sid: string; paneId: number; cols: number; rows: number };
  tmux_pane_input: { sid: string; paneId: number; keys: string };
  tmux_pane_subscribe: { sid: string; paneId: number; onEvent: WireChannel };
  session_state_feed: undefined;
  resize: { sid: string; cols: number; rows: number };
  subscribe_output: { sid: string; onEvent: WireChannel };
  unsubscribe_output: { sid: string; subscriptionId: string };
  resync_output: { sid: string; subscriptionId: string; fromSeq: number | null };
  debug_subscriptions: undefined;
  output_activity: undefined;
  open_url: { url: string };
  set_system_bars_light: { light: boolean };
  // 移动端外接键盘探测（USB/蓝牙/OTG）：无参，true=硬件键盘在线（辅助键条隐藏、
  // 连上后允许自动聚焦终端）；桌面装配不会调用。
  has_hardware_keyboard: undefined;
  // 移动端自动横屏（GitHub #45）：系统旋转锁打开时也按物理朝向转屏；开关由前端
  // 持久化，启动/切换时调用。桌面装配该命令 no-op。
  set_auto_orientation: { enabled: boolean };
  // Android 保活补口（KI-059）：回前台让 Rust 立即重算一次前台服务状态，无参无返回。
  keepalive_sync: undefined;
  upload_file: { sid: string; local: string; remote: string };
  download_file: { sid: string; remote: string; local?: string | null };
  pick_upload_files: undefined;
  pick_save_file: { defaultName: string; defaultDir?: string | null };
  pick_save_dir: { defaultDir?: string | null };
  cancel_transfer: { id: string };
  retry_transfer: { id: string };
  reveal_path: { path: string };
  open_path: { path: string };
  list_transfers: undefined;
  submit_collision_decision: { id: string; decision: wire.CollisionDecision; expectRevision: number };
  reject_expired_decision: { id: string };
  verify_transfer_outcome: { id: string };
  sftp_list: { sid: string; path: string };
  sftp_resolve_path: { sid: string; path?: string | null };
  sftp_stat: { sid: string; path: string };
  sftp_delete: { sid: string; path: string };
  sftp_rename: { sid: string; path: string; newName: string };
  sftp_mkdir: { sid: string; dir: string; name: string };
  list_forwards: { sid: string };
  start_forward: { sid: string; spec: wire.ForwardSpec };
  stop_forward: { sid: string; id: string };
  get_setting: { key: string };
  set_setting: { key: string; value: string };
  // P0 终端品质轮：粘贴危险形态扫描（人类侧提示；判定在 Rust，同一张内置 deny 表）
  scan_paste_danger: { text: string };
  get_workspace: undefined;
  set_workspace: { ws: wire.Workspace };
  set_host_favorite: { hostId: string; favorite: boolean };
  list_host_metadata: undefined;
  list_recent_hosts: undefined;
  read_screen: { sid: string };
  pty_size: { sid: string };
  send_keys: { sid: string; keys: string };
  set_session_logging: { sid: string; enabled: boolean };
  session_log_path: { sid: string };
  // KI-103：标签自定名同步到会话句柄（改名即调，随退出快照带走、恢复回填）；null/空串=清除
  set_tab_name: { sid: string; name: string | null };
  // 视图身份：前端给面板主视图生成稳定 id 同步到会话句柄（随退出快照带走，恢复按 id 对齐）
  set_view_id: { sid: string; viewId: string | null };
  exec_human: { sid: string; command: string };
  // 监控条（命令框退役轮）：只读采样，核心侧固定脚本、UI 不可注入命令
  read_host_metrics: { sid: string };
  // 监控面板轮：Ascend npu-smi 原文采样，同一人类专属直连通路
  read_npu_metrics: { sid: string };
  // 版本号轮：编译时间（build.rs 注入的编译期常量，关于卡可溯源）
  reconcile_beta: { token?: string; selected: string[] };
  beta_sync_status: undefined;
  get_build_time: undefined;
  // 发布轮：版本检查 + 诊断包导出（src-tauri check_update / export_diagnostics）
  check_update: undefined;
  export_diagnostics: undefined;
  // updater 轮：能力面（无参）+ 检查并安装（成功即重启不返回；Ok(false)=已是最新）
  updater_info: undefined;
  updater_install: undefined;
  // 自身开销监控（本轮）：本进程 CPU/内存，无参只读
  read_self_metrics: undefined;
  shell_capability: { sid: string };
  project_git: {sid: string; request: wire.GitRequest};
  launch_workspace_project: { sid: string; project: wire.ProjectLaunch };
  enter_workspace_dir: { source: string; sid: string; path: string };
  session_cwd: { sid: wire.SessionId };
  // P1-b（FR-10 V2）：命令块查询（最近 N 条旧→新）
  read_blocks: { sid: string; limit?: number };
  read_triggers: Record<string, never>;
  read_restore: Record<string, never>;
  save_triggers: { rules: wire.TriggerRule[] };
  pending_host_keys: undefined;
  decide_host_key: { id: string; accept: boolean };
  pending_auth_prompts: undefined;
  answer_auth_prompt: { id: string; answer: string };
  persistent_daemon_usage: { sid: wire.SessionId };
  persistent_agents: { sid: string };
  launch_persistent_agent: { sid: string; remoteId: string; epoch: string; tool: "codex" | "claude" };
  list_remote_sessions: { hostId: wire.HostId };
  discover_remote_sessions: { sid: wire.SessionId };
  discover_remote_sessions_host: { hostId: wire.HostId; silent?: boolean };
  acquire_persistent_writer: { sid: wire.SessionId };
  set_session_retention: { sid: wire.SessionId; remoteId: string; epoch: string; keepRunning: boolean };
  terminate_attached_session: { sid: wire.SessionId; remoteId: string; epoch: string; onlyTemporary?: boolean };
  list_persistent_refs: undefined;
  save_persistent_ref: { item: wire.RemoteSessionRef };
  remove_persistent_ref: { hostId: wire.HostId; sessionId: string; epoch?: string };
  persistent_daemon_info: undefined;
  probe_persistent_host: { sid: wire.SessionId; platformOnly?: boolean };
  install_persistent_daemon: { sid: wire.SessionId; bundleDir?: string | null };
  restart_persistent_daemon: { sid: wire.SessionId; force?: boolean };
  open_persistent_session: {
    hostId: wire.HostId;
    remoteSessionId?: string | null;
    remoteSessionEpoch?: string | null;
    sessionName?: string | null;
  };
  bench_mode: undefined;
  bench_start: { onChunk: WireChannel };
  bench_report: { bytes: number; resyncs: number; seconds: number };
  quit_app: undefined;
  cancel_app_close: undefined;
}

interface CmdRet {
  note_terminal: void;
  preview_file: { text: string } | { image: string; width: number; height: number };
  remote_editor: { editable?: boolean; text?: string; local?: string; token?: string; kept?: boolean; saved?: boolean; pending?: boolean };
  connection_archive: ArchivePreview | null;
  list_hosts: wire.Host[];
  upsert_host: wire.HostId;
  delete_host: void;
  create_identity: wire.IdentityMeta;
  identity_public_key: string;
  upload_clipboard_png: string;
  remove_clipboard_png: void;
  list_identities: wire.IdentityMeta[];
  delete_identity: void;
  ssh_config_preview: wire.SshConfigPreview[];
  ssh_config_import: wire.SshImportOutcome[];
  local_ssh_sync_preview: wire.LocalSshSyncPreview;
  local_ssh_sync_apply: wire.LocalSshSyncReport;
  local_ssh_sync_revoke: wire.LocalSshSyncReport;
  list_sessions: wire.SessionInfo[];
  session_detail: wire.SessionDetail;
  create_session: wire.SessionId;
  begin_connection: wire.AttemptInfo;
  begin_connection_draft: wire.AttemptInfo;
  list_local_shells: wire.LocalShell[];
  connection_status: wire.AttemptInfo;
  cancel_connection: wire.CancelOutcome;
  close_session: void;
  reconnect_session: void;
  stop_auto_reconnect: void;
  tmux_probe: wire.TmuxStatus;
  tmux_restore: wire.TmuxRestorePlan;
  tmux_attach: wire.TmuxAttachOutcome;
  tmux_detach: void;
  tmux_session_create: void;
  tmux_wall_snapshot: wire.TmuxWallCell[];
  tmux_wall_input: wire.TmuxWallCell;
  tmux_wall_fit: wire.TmuxWallFitResult[];
  tmux_wall_fit_restore: void;
  tmux_pane_open: wire.PaneInfo;
  tmux_pane_close: void;
  tmux_pane_resize: void;
  tmux_pane_input: void;
  tmux_pane_subscribe: void;
  session_state_feed: wire.SessionStateEvent[];
  resize: void;
  subscribe_output: wire.AttachOutput;
  unsubscribe_output: void;
  resync_output: wire.ResyncOutput;
  debug_subscriptions: wire.DebugSubscriptions;
  output_activity: wire.OutputActivity[];
  open_url: void;
  set_system_bars_light: void;
  has_hardware_keyboard: boolean;
  set_auto_orientation: void;
  keepalive_sync: void;
  upload_file: wire.TransferHandle;
  download_file: wire.TransferHandle;
  pick_upload_files: string[];
  pick_save_file: string | null;
  pick_save_dir: string | null;
  cancel_transfer: void;
  retry_transfer: wire.TransferHandle;
  reveal_path: void;
  open_path: void;
  list_transfers: wire.TransferTask[];
  submit_collision_decision: wire.TransferTask;
  reject_expired_decision: void;
  verify_transfer_outcome: wire.TransferTask;
  sftp_list: wire.DirEntryS[];
  sftp_resolve_path: wire.PathResolved;
  sftp_stat: wire.EntryStat;
  sftp_delete: void;
  sftp_rename: void;
  sftp_mkdir: void;
  list_forwards: wire.ForwardInfo[];
  start_forward: wire.ForwardId;
  stop_forward: void;
  get_setting: string | null;
  set_setting: void;
  scan_paste_danger: wire.PasteHit[];
  get_workspace: wire.Workspace;
  set_workspace: wire.Workspace;
  set_host_favorite: void;
  list_host_metadata: wire.HostMeta[];
  list_recent_hosts: wire.RecentHost[];
  read_screen: wire.ScreenSnapshot;
  pty_size: [number, number];
  send_keys: void;
  set_session_logging: string | null;
  session_log_path: string | null;
  set_tab_name: void;
  set_view_id: void;
  exec_human: wire.ExecResult;
  read_host_metrics: string;
  read_npu_metrics: string;
  // 演示域无编译产物，回 null（关于卡略去「编译于」段）
  reconcile_beta: BetaPreview;
  beta_sync_status: { beta_available: true } | { added: number; updated: number; conflicts: number; needs_password: number } | { failed: true } | { missing: true } | null;
  get_build_time: string | null;
  // 发布轮：任何失败折算 hasUpdate=false + error（不误报、不抛 Err）
  check_update: wire.UpdateCheck;
  export_diagnostics: string;
  // updater 轮：能力面；安装返回 true=已装新版并即将重启 / false=已是最新
  updater_info: wire.UpdaterInfo;
  updater_install: boolean;
  read_self_metrics: wire.SelfMetrics | null;
  shell_capability: wire.ShellCapability;
  project_git: wire.GitResponse;
  launch_workspace_project: void;
  enter_workspace_dir: void;
  session_cwd: string | null;
  read_blocks: wire.BlockInfo[];
  read_triggers: wire.TriggerRule[];
  read_restore: wire.RestoreEntry[];
  save_triggers: wire.TriggerRule[];
  pending_host_keys: wire.PendingHostKey[];
  decide_host_key: void;
  pending_auth_prompts: wire.PendingAuthPrompt[];
  answer_auth_prompt: void;
  persistent_daemon_usage: wire.DaemonUsage | null;
  persistent_agents: [string, string, string | null, ("ready" | "busy" | "working" | "waiting" | "done" | null)?][] | null;
  launch_persistent_agent: void;
  list_remote_sessions: [runningVersion: string | null, sessions: wire.RemoteSessionRef[], alerts?: boolean];
  discover_remote_sessions: wire.RemoteSessionRef[] | null;
  discover_remote_sessions_host: wire.RemoteSessionRef[] | null;
  acquire_persistent_writer: boolean;
  set_session_retention: void;
  terminate_attached_session: void;
  list_persistent_refs: wire.RemoteSessionRef[];
  save_persistent_ref: wire.RemoteSessionRef[];
  remove_persistent_ref: wire.RemoteSessionRef[];
  persistent_daemon_info: wire.PersistentDaemonInfo;
  probe_persistent_host: wire.RemoteDaemonProbe;
  install_persistent_daemon: wire.RemoteDaemonInstallReport;
  restart_persistent_daemon: wire.DaemonRestartReport;
  open_persistent_session: wire.OpenPersistentResult;
  bench_mode: boolean;
  bench_start: void;
  bench_report: void;
  quit_app: void;
  cancel_app_close: void;
}

export type CmdName = keyof CmdArgs & keyof CmdRet;

const input = orderedInput(() => ({ kind: "cancelled", message: t("输入已取消，请核对终端内容") }));
export const discardInput = input.discard;

/** 唯一后端调用入口：Tauri 真核心或 demo 后端，返回值/实参按 CmdMap 校验。
 *  错误 rejection 为 wire 结构化对象（见 adapter/errors.ts parseWireError）。 */
export const invoke = async <K extends CmdName>(
  cmd: K,
  ...rest: CmdArgs[K] extends undefined ? [args?: undefined] : [args: CmdArgs[K]]
): Promise<CmdRet[K]> => {
  const args = rest[0] as Record<string, unknown> | undefined;
  if (cmd === "send_keys" || cmd === "tmux_pane_input") {
    const { sid, paneId, keys } = args as { sid: string; paneId?: number; keys: string };
    return input.send(sid, paneId, keys, (chunk) => {
      const payload = { ...args, keys: chunk };
      return inTauri ? tauri.invoke<void>(cmd, payload) : demo!.invoke(cmd, payload) as Promise<void>;
    }) as Promise<CmdRet[K]>;
  }
  if (cmd === "close_session" || cmd === "reconnect_session" || cmd === "tmux_pane_close") {
    discardInput(args!.sid as string, args!.paneId as number | undefined);
  }
  if (inTauri) return tauri.invoke(cmd, args) as Promise<CmdRet[K]>;
  return demo!.invoke(cmd, args) as Promise<CmdRet[K]>;
};

/** dev 探针（浏览器演示态专用，原生恒 false）：把 demo 某会话的「最近输出时刻」往回拨。
 *  只给 spec 模拟「没点开过的会话久未输出」用（KI-148）——真实后端没有这个口。 */
export const demoAgeOutput = (sid: string, ms: number): boolean =>
  !inTauri && demo!.demoAgeOutput(sid, ms);
