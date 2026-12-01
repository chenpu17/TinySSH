// R10 统一错误映射（FE 侧）：后端以结构化 {kind, message, detail} 过桥
// （src-tauri WireError），本模块是前端唯一的错误归一出口。

/** wire 错误 kind 契约值。前 16 = session-api::Error 现有变体；§11 ADR-15 的
 * 11 个新 kind 为前向预留（真实后端实现前不会出现，但 demo 会以它们模拟目标
 * 行为，如 sftp_list 的 path_not_found）；kind 为开放集合——未知值原样保留、
 * 落 "unknown" 语义由调用方兜底。 */
export const WIRE_ERROR_KINDS = [
  // session-api::Error 现有 16 变体
  "approval_denied",
  "control_taken_by_human",
  "voided_by_handback",
  "reconfirming_pending",
  "session_not_found",
  "session_closed",
  "auth_failed",
  "connect_failed",
  "host_key_rejected",
  "exec_timeout",
  "cancelled",
  "queue_busy",
  "invalid_actor",
  "invalid_input",
  "storage",
  "io",
  // r03-contracts §11 ADR-15 前向预留（后端未实现前不会出现）
  "shell_integration_unavailable",
  "identity_in_use",
  // 本地终端一等公民轮：「本机」内置条目不可编辑/删除（SessionApi 单点守卫）
  "local_host_immutable",
  "collaboration_disabled",
  "conflict_detected",
  "replace_unsupported",
  "stale_decision",
  "invalid_transfer_state",
  "stale_plan",
  "path_not_found",
  "permission_denied",
  "symlink_loop",
  // C4（R30）后端真实变体（session-api::Error 增量；前向预留 path_not_found/
  // permission_denied 属 R03 契约轮的命名，实际落地为 sftp_ 前缀）
  "sftp_path_not_found",
  "sftp_permission_denied",
  // R40（§6.6/D02）转发监听失败——field 定位到表单字段（"listen"/"target"）
  "forward_listen_failed",
  // 视图占用冲突：「同一会话不做两路视图」被拒（同一主机的另一个标签正看着它，或
  // 本标签的面板格里已有它）。规则拒绝而不是操作失败——提示方式不同（见 isViewConflict）
  "view_conflict",
] as const;

export type WireErrorKind = (typeof WIRE_ERROR_KINDS)[number] | (string & {});

export interface ApiError {
  kind: WireErrorKind;
  message: string;
  detail?: unknown;
}

/** 任意 rejection（结构化 wire 错误对象 / Error / 字符串）→ ApiError。 */
export function parseWireError(raw: unknown): ApiError {
  if (raw && typeof raw === "object" && typeof (raw as { message?: unknown }).message === "string") {
    const o = raw as { kind?: unknown; message: string; detail?: unknown };
    return {
      kind: typeof o.kind === "string" ? o.kind : "unknown",
      message: o.message,
      detail: o.detail,
    };
  }
  return { kind: "unknown", message: String(raw) };
}

/** 取人话文案（term.write / connError.detail 等只要 message 的位点用）。 */
export function errMsg(raw: unknown): string {
  return parseWireError(raw).message;
}

/** 规则拒绝（不是操作失败）：要接入的视图此刻由同一主机的另一个标签占着，或本标签
 *  的面板格里已有它——「同一会话不做两路视图」。命令没出错，是这件事不允许：手动
 *  操作按错误提示；自动恢复被拒也如实说一句（info），不像失败那样静默。 */
export function isViewConflict(raw: unknown): boolean {
  return parseWireError(raw).kind === "view_conflict";
}

/** demo 后端构造与 wire 同形的错误（demo 不绕过错误契约）。 */
export function apiError(kind: WireErrorKind, message: string, detail?: unknown): ApiError {
  return detail === undefined ? { kind, message } : { kind, message, detail };
}
