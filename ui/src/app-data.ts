// App 级共享数据/工具层（App.tsx 拆分①）：呈现态类型、标签字典、格式化工具、
// 终端键入辅助、搜索/分屏/字号/色板常量与主题预设、tauri 订阅兜底与弹窗焦点
// 陷阱 hook。纯函数/常量为主（唯一带 React 的是 useDialogFocus）；不含组件。
// 新增标签必须与后端审计动作同步（见 AUDIT_LABELS 注）。
import { IconPalette, IconKeyboard, IconTerminal, IconZap, IconKeyRound, IconPlug, IconHistory, IconInfo, IconSave } from "./icons"; // settingsCatIcon 图标映射用（值引用，无 JSX）
import { useEffect, type RefObject } from "react";
import { invoke, MkChannel } from "./adapter/bridge";
import { errMsg, parseWireError } from "./adapter/errors";
import { t, localeNow } from "./i18n";
import type { ApprovalItem, AuditEvent, Host } from "./adapter/wire";
// 应用版本（关于卡）：构建期从 package.json 内联（Vite JSON 具名导出 → 纯字符串），
// 真机由 tauri getVersion() 同源覆盖；此常量仅供演示模式回退，不另立第四份拷贝。
import { version as pkgVersion } from "../package.json";
export const APP_VERSION: string = pkgVersion;
/** 项目仓库地址（关于卡「打开仓库 / 一键加星」与加星提醒共用）。 */
export const GITHUB_REPO_URL = "https://github.com/chenpu17/TinySSH";

// —— 主机栏共享纯函数（五轮架构：过滤/排序/相位文案单一口径，宿主与 hostbar.tsx 共用）——
/** 主机过滤：名称/地址/用户/标签任一包含查询词（qN 已 trim+lowercase）。 */
export function hostMatches(h: Host, qN: string): boolean {
  return [h.name, h.address, h.username, ...(h.tags ?? [])].some((v) => v.toLowerCase().includes(qN));
}
/** 组内名称序（排序稳定：查询/收藏变化不抖动——sort 在过滤后一次性应用）。 */
export const byName = (a: Host, b: Host) => a.name.localeCompare(b.name, "zh", { numeric: true });
/** 相位文案（§6.2：不得猜测——只呈示核心给出的阶段）。i18n：取值函数在渲染期被调，内部 t() 安全。 */
export const phaseText = (p: string) =>
  t(p === "Connecting" ? "连接中…" : p === "TrustRequired" ? "等待指纹确认" : p === "Authenticating" ? "认证中…" : "等待验证码");

// 传输卡片是 UI 呈现态；C5（R32）起终态/进度来自任务注册表（list_transfers 查询
// + transfer-event 事件，revision 单调幂等），pending- 前缀占位卡在拿到真实
// TransferHandle 前保持本地 optimistic 呈现
export type TransferCard = {
  id: string; kind: "Upload" | "Download"; name: string; remote: string; local: string;
  status: "queued" | "running" | "committing" | "awaiting" | "unknown" | "cancelling" | "done" | "failed" | "cancelled" | "skipped" | "interrupted";
  bytes?: number; total?: number | null; error?: string;
  // C6/R34：待决卡载荷（expect_revision=rev；提示目标与原因）
  rev?: number;
  prompt?: { target_path: string; reason: string; size: number | null; mtime: number | null } | null;
  // R35：所属会话（上传「定位」只在目标会话=当前会话时可导航）
  sid?: string;
};
export function stopOutcomeText(v: unknown): { text: string; bad: boolean } {
  if (v && typeof v === "object" && "Exited" in (v as Record<string, unknown>))
    return { text: t("已停止（exit {0}）", (v as { Exited: number }).Exited), bad: false };
  if (v === "Unresponsive") return { text: t("升级后仍未停止"), bad: true };
  if (v === "Escalated") return { text: t("升级后停止"), bad: false };
  return { text: String(v), bad: false };
}
// 审批状态契约：后端 ApprovalStatus 是 PascalCase（session-api v1 冻结契约，serde 无
// rename_all——"Pending"/"ApprovedEdited"…）；UI 统一在入库时归一为 snake_case 再比较。
// demo shim 直接给小写，归一后两者一致。（此前 UI 按小写过滤，真实 app 的审批面板
// 从未匹配过任何状态——文案 sweep 实锤的契约断点。）
export const normApprovalStatus = (s: string): string =>
  s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
// 审批行入库后 status 已归一为小写——状态集合用 string（wire 的 ApprovalStatus 仅在桥边界）
export type ApprovalRow = Omit<ApprovalItem, "status"> & { status: string };
// R42（§6.6/S11）：设置对话框的分类（单实例，左分类 + 右内容）
// 二十一轮：分类加导航描述（大气化——图标 + 标签 + 一句话定位）
// ④ 记录审计：Agent 动作的时间线/导出入口（数据在核心加密记录库）
export type SettingsCat = "appearance" | "keys" | "terminal" | "triggers" | "credentials" | "agent" | "records" | "data" | "about";
export const SETTINGS_CATS: [SettingsCat, string, string][] = [
  ["appearance", "外观", "色板 · 字号 · 缩放"],
  ["keys", "快捷键", "新建 · 关签 · 分屏 · 面板"],
  ["terminal", "终端", "粘贴 · 复制 · 通知"],
  ["triggers", "输出触发器", "输出正则 → 通知 / 键序"],
  ["credentials", "凭据", "密钥与口令"],
  ["agent", "Agent 接入", "MCP 协作"],
  ["records", "记录审计", "时间线 · 导出"],
  ["data", "数据与备份", "本机快照 · 恢复"],
  ["about", "关于", "版本"],
];
export const settingsCatLabel = (c: SettingsCat): string => t(SETTINGS_CATS.find(([id]) => id === c)?.[1] ?? c);
export const settingsCatDesc = (c: SettingsCat): string => SETTINGS_CATS.find(([id]) => id === c)?.[2] ?? "";
export const settingsCatIcon: Record<SettingsCat, typeof IconPalette> = {
  appearance: IconPalette, keys: IconKeyboard, terminal: IconTerminal, triggers: IconZap,
  credentials: IconKeyRound, agent: IconPlug, records: IconHistory, data: IconSave, about: IconInfo,
};
// 最近处理（已决审批）六态标签：编辑后批准/超时/作废此前都被误显示成「✕ 拒绝」。
export const approvalResolvedLabel: Record<string, { text: string; cls: string }> = {
  approved: { text: "✓ 批准", cls: "ok" },
  approved_edited: { text: "✓ 批准（编辑后）", cls: "ok" },
  denied: { text: "✕ 拒绝", cls: "err" },
  timeout: { text: "⏱ 超时未审", cls: "err" },
  voided: { text: "⊘ 已作废（接管/会话关闭）", cls: "dim" },
};

// 认知状态 → 用户能看懂的标签
export const epistemicLabel = (s: string) =>
  t(s === "Confirmed" ? "已核实" : s === "NeedsRecheck" ? "需复核" : "未观测");

// 退出码 → 人话
export const exitText = (code: string): string =>
  t(code === "0" ? "成功" : code === "130" ? "Ctrl+C 中断" : code === "未知" ? "已结束（退出码未知）" : "退出码 {0}", code);

// 字节数 → 人话
export const fmtBytes = (n: number): string =>
  n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;

// 路径取文件名（本地与远端同用；末尾斜杠已过滤）。分隔符必须 POSIX/Windows 双认——
// Windows 拖拽与文件选择器给 C:\dir\f.ext 全反斜杠路径，只切 "/" 会把整个全路径
// 当文件名拼进 remote（2026-10-23 实锤：远端落盘文件名是 Windows 全路径）
export const pathBasename = (p: string): string => p.split(/[\\/]+/).filter(Boolean).pop() ?? "file";

// 审计动作 → 中文描述（未知动作原样显示）。全仓 29 个动作对齐清点过
// （五人走查·阿紫：「我 forward_start」裸英文漏出）——新动作必须两边同步补。
// 单独导出成常量：活动记录的「事件类型」筛选项要枚举它（函数体的字面量取不到 keys）。
export const AUDIT_LABELS: Record<string, string> = {
    session_created: "连接主机",
    session_closed: "断开会话",
    session_reconnect: "重连会话",
    shell_integration_inject: "注入 Shell 集成",
    host_upsert: "保存主机",
    host_delete: "删除主机",
    identity_create: "添加凭据",
    identity_delete: "删除凭据",
    exec: "执行命令",
    exec_cancel: "中断命令",
    exec_denied: "拦截危险命令",
    send_keys: "发送按键",
    approval_requested: "请求审批",
    approval_decision: "审批决定",
    approval_denied: "拒绝审批",
    approval_voided: "作废审批",
    takeover: "接管会话",
    handback: "交还会话",
    transfer_done: "传输完成",
    transfer_voided: "传输作废",
    transfer_failed: "传输失败",
    forward_start: "启动端口转发",
    forward_stop: "停止端口转发",
    auth_prompt_requested: "请求认证输入",
    auth_prompt_answered: "应答认证输入",
    host_key_confirm_requested: "请求指纹确认",
    host_key_decision: "指纹确认决定",
    host_key_trusted: "信任主机指纹",
    host_key_rejected: "拒绝主机指纹",
    // 审计 F8：以下与后端真实动作集对账补齐（此前 ~19 个动作在活动记录里裸英文、
    // 且「事件类型」筛选永远选不到）
    session_delegated: "委托会话",
    session_reconnect_stop: "停止重连",
    approval_timeout: "审批超时",
    collab_enabled: "启用协作",
    collab_disabled: "停用协作",
    collab_disable_failed: "停用协作失败",
    connection_failed: "连接失败",
    connection_cancelled: "取消连接",
    connection_cancelled_closed: "取消连接（会话已闭）",
    connection_cancel_close_failed: "取消连接收尾失败",
    forward_listen_failed: "转发监听失败",
    host_favorite: "收藏主机",
    auth_failed: "认证失败",
    upload: "上传文件",
    download: "下载文件",
    sftp_stat: "查看文件信息",
    transfer_cancel: "取消传输",
    transfer_retry: "重试传输",
    transfer_interrupted: "传输中断",
    transfer_list: "查看传输列表",
    transfer_decision: "传输冲突决定",
    transfer_decision_rejected: "冲突决定被拒",
    transfer_outcome_unknown: "传输结果未知",
    transfer_outcome_verified: "传输结果已核实",
    transfer_outcome_reverify: "传输结果复检",
    transfer_recovered_succeeded: "重启恢复传输完成",
    transfer_publish_blocked: "传输发布被阻",
    transfer_temp_clean_failed: "临时文件清理失败",
};
export const auditLabel = (a: string): string => t(AUDIT_LABELS[a] ?? a);

// 审批决定行：payload.decision 区分批准/编辑后批准/拒绝（旧库存量是 Debug 串
// "ApproveEdited(\"…\")"，按小写前缀兼容），命令本身由后端 audit 直接给实际放行文（PV R1）。
// goal_set/approval_voided 同样读 payload 细分（五人走查：清除≠更新；作废要给原因）。
export const decisionLabel = (ev: AuditEvent): string => {
  if (ev.action === "goal_set") return t(ev.payload_json?.cleared ? "清除任务目标" : "更新任务目标");
  if (ev.action === "approval_voided") {
    const r = ev.payload_json?.reason;
    return t(r === "takeover" ? "作废审批（接管）" : r === "session_closed" ? "作废审批（会话关闭）" : "作废审批");
  }
  if (ev.action !== "approval_decision") return auditLabel(ev.action);
  const d = (ev.payload_json?.decision ?? "").toLowerCase();
  if (d.startsWith("approve_edited") || d.startsWith("approveedited")) return t("批准（编辑后）");
  if (d.startsWith("deny")) return t("拒绝");
  if (d.startsWith("approve")) return t("批准");
  return auditLabel(ev.action);
};

// （原 `HIDDEN_AUDIT_ACTIONS` 客户端隐藏 `shell_integration_inject` 的常量随 R41 的
//  `timeline` 一并删除——活动记录是完整留痕视图，隐藏与后端分页 total 口径不可调和。
//  见本目录 README「取向登记」。）

// R41（§6.6）活动记录时间戳：含**日期**，与现场简报/后端审计口径一致（详情/记录要能跨天定位）
export const stampLocal = (ts: string): string => {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

// 时间展示 locale 跟随界面语言而非系统（审查二轮 FE2-8：en 界面+中文系统时
// 记录/设置时间形态倒挂）。sftp-panel 的同名本地实现一并收口到这里。
export const dateLocale = (): string => (localeNow() === "en" ? "en-US" : "zh-CN");

// 本机时区偏移说明（§6.6「时间含日期/时区说明」）——只算一次，随标题展示
export const TZ_NOTE = (() => {
  const off = -new Date().getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const a = Math.abs(off);
  return `UTC${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
})();

// R41（§6.6）「可筛…事件类型」：固定候选（auditLabel 全集 + goal_set），按中文名排序。
// 不从结果集反推——否则一加动作过滤，候选就跟着塌缩。
// `goal_set` 不在 AUDIT_LABELS 里（它的中文名按 payload 细分，见 decisionLabel），
// 不能走 auditLabel 回落成原始键名——否则下拉显示 `goal_set` 而列表显示「更新任务目标」，
// 用户对不上自己筛的是哪一项（rev-r41 低-1）。此处给覆盖两种细分的合并名。
// label 存**原中文键**、消费点渲染期 t()（activity-log-panel）——模块 import 期禁调
// t()，否则启动语言被冻进下拉、语言切换后翻不回来（i18n 铁律唯一违例已清）。
export const LOG_ACTION_OPTIONS: { v: string; label: string }[] = [...Object.keys(AUDIT_LABELS), "goal_set"]
  .map((v) => ({ v, label: v === "goal_set" ? "更新/清除任务目标" : (AUDIT_LABELS[v] ?? v) }))
  .sort((x, y) => x.label.localeCompare(y.label, "zh-CN"));

// IME 组合期守卫（§7.3 与 resolveAction 同口径：isComposing 与 keyCode 229 双查）：
// 中文输入法敲 Enter 是「确认候选词」，不是提交/导航。Enter 承载语义的输入框
// 一律先过这里（add-host/quick-connect 的 enterKey 是带 preventDefault 的封装）。
export function isImeComposing(e: { nativeEvent: { isComposing?: boolean }; keyCode?: number }): boolean {
  return e.nativeEvent.isComposing === true || e.keyCode === 229;
}

// 主机地址与端口（表单校验共用）：地址允许域名/IPv4/IPv6（IPv6 可带方括号与
// %scope），不带协议与端口；端口必须整串数字——parseInt("22abc") 的宽松解析会把
// 错输入悄悄连到 22。
export function hostAddressOk(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  if (s.includes(":")) {
    const body = s.startsWith("[") && s.endsWith("]") ? s.slice(1, -1) : s;
    return body.includes(":") && !body.includes(":::") && /^[0-9a-fA-F:.%_-]+$/.test(body);
  }
  return /^[a-zA-Z0-9._-]{1,253}$/.test(s);
}

/** 连接地址归一：ssh2 收裸地址，IPv6 的方括号在入库/建连前去掉。 */
export function normalizeHostAddress(raw: string): string {
  const s = raw.trim();
  return s.startsWith("[") && s.endsWith("]") ? s.slice(1, -1) : s;
}

/** 端口严格解析：整串 1–5 位数字且 1–65535，否则 null。 */
export function parsePort(raw: string): number | null {
  const s = raw.trim();
  if (!/^\d{1,5}$/.test(s)) return null;
  const p = Number(s);
  return p >= 1 && p <= 65535 ? p : null;
}

// 会话状态 → 标签 + 颜色类
export const stateLabel = (s: string): { text: string; cls: string } => {
  switch (s) {
    case "Connected": return { text: t("已连接"), cls: "ok" };
    case "Degraded": return { text: t("连接中断"), cls: "err" };
    case "Reconnecting": return { text: t("重连中…"), cls: "err" };
    // §6.4：重确认期连接已恢复、旧现场待核实——用琥珀色区分「掉线/重连失败」的红点。
    case "Reconfirming": return { text: t("已重连 · 待核实"), cls: "warn" };
    default: return { text: t("已断开"), cls: "dim" };
  }
};

/** §6.4 重确认说明句（进入时的一次性 toast 与工具栏状态胶囊的 title 共用）：
 *  连接已恢复、人类可继续操作；受限的是 Agent 的普通变更——Agent 掌控的会话
 *  点名「Agent 已暂停」。 */
export const reconfirmNote = (agentOwned: boolean): string =>
  t("已重连；旧现场待核实——你可以继续操作")
  + (agentOwned ? t("；Agent 已暂停（普通变更仍受限）") : "")
  + t("。");

// R26（§6.4「不缓冲输入」）：传输已断/重建中的会话一律拦截键入——
// Disconnected=核心拒绝；Degraded/Reconnecting=通道死亡（写必错），不排队给未来连接
export const inputBlockedState = (st: string): boolean =>
  st === "Disconnected" || st === "Degraded" || st === "Reconnecting";

// tauri 事件订阅的退订竞态兜底（审计 F2）：listen 是异步的——effect cleanup 先于
// promise resolve 时 `un?.()` 拿到的还是 undefined，第一条订阅永久泄漏（StrictMode
// 双挂载必现双份事件；快速切标签的 forward-event 在生产同样触发）。同文件
// onDragDropEvent 早已用 dead 标志修正过同型，此处统一收口。
export function tauriListen(p: Promise<() => void>): () => void {
  let un: (() => void) | undefined;
  let dead = false;
  p.then((f) => {
    if (dead) f();
    else un = f;
  }).catch(() => {});
  return () => {
    dead = true;
    un?.();
  };
}

// §7.4：弹窗 focus trap——打开时焦点入框、Tab/Shift+Tab 循环不出框、关闭时焦点
// 还原到触发控件（VoiceOver/纯键盘用户的回位锚点）。只用于带遮罩的模态弹窗。
// 关闭还原的锚点取自**焦点轨迹**（找茬五轮 D-4）：React 的 autoFocus 在 effect
// 之前把焦点搬进框内——打开的 effect setup 里再快照 activeElement 已是框内自己
// 的输入框，关闭时它已卸载、恢复被静默跳过、焦点落 body（提交路径焦点全灭的
// 根因）。document 级捕获监听滚动记录焦点持有者（模块级一次，覆盖所有弹层实例
// ——捕获相位先于任何 autoFocus），打开时取轨迹上最后一个框外持有者。
const focusTrail: HTMLElement[] = [];
if (typeof document !== "undefined") {
  document.addEventListener(
    "focusin",
    () => {
      const el = document.activeElement;
      if (el instanceof HTMLElement && focusTrail[focusTrail.length - 1] !== el) {
        focusTrail.push(el);
        if (focusTrail.length > 32) focusTrail.shift();
      }
    },
    true,
  );
}
const lastOutsideFocus = (box: HTMLElement): HTMLElement | null => {
  for (let i = focusTrail.length - 1; i >= 0; i--) {
    const el = focusTrail[i];
    if (el.isConnected && !box.contains(el)) return el;
  }
  return null;
};
// 打开中的模态栈（后进 = 最上层）：document 级 Tab/焦点守卫据此只让最上层生效。
const dialogStack: HTMLElement[] = [];
export function useDialogFocus(active: boolean, boxRef: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!active) return;
    const box = boxRef.current;
    if (!box) return;
    const prev = lastOutsideFocus(box);
    const focusables = () =>
      Array.from(
        box.querySelectorAll<HTMLElement>("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])"),
      ).filter((n) => !(n instanceof HTMLButtonElement && n.disabled) && n.offsetParent !== null);
    if (!box.contains(document.activeElement)) {
      // rev-r27 中-1：确认类模态的 danger 钮在 DOM 首位——初始焦点 [data-autofocus]
      // 优先（取消钮打标），不给破坏动作预武装；无标记回落首位
      (box.querySelector<HTMLElement>("[data-autofocus]") ?? focusables()[0])?.focus();
    }
    // 焦点陷阱挂在 document 捕获相位：此前挂在 box 上的 keydown 只在「焦点本来
    // 就在框内」时生效——设置面板里点说明文字/删掉一行按钮后焦点落 body，Tab
    // 直接跑到遮罩后的主界面。多弹层（设置上再弹确认）用栈判定最上层，避免
    // 底层把焦点抢回去。
    dialogStack.push(box);
    const isTop = () => dialogStack[dialogStack.length - 1] === box;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || !isTop()) return;
      const list = focusables();
      if (list.length === 0) return;
      const first = list[0];
      const last = list[list.length - 1];
      const inside = document.activeElement instanceof Node && box.contains(document.activeElement);
      // 焦点已逃逸（元素被删/点了非聚焦区）：任何方向的 Tab 都先拉回框内
      if (!inside) { e.preventDefault(); (e.shiftKey ? last : first).focus(); return; }
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    const onFocusIn = () => {
      if (!isTop()) return;
      const el = document.activeElement;
      // 焦点被鼠标点到遮罩外/body：拉回框内（不劫持框内正常移动）
      if (!(el instanceof Node) || !box.contains(el)) {
        (box.querySelector<HTMLElement>("[data-autofocus]") ?? focusables()[0])?.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocusIn, true);
      const i = dialogStack.lastIndexOf(box);
      if (i >= 0) dialogStack.splice(i, 1);
      if (prev?.isConnected) prev.focus();
    };
  }, [active, boxRef]);
}

// 后端错误 → 用户能看懂的一句话（原始错误放次要行）
export const friendlyError = (e: unknown): string => {
  const pe = parseWireError(e);
  // R21 凭据基础管理：引用检查拒删列出占用主机（§267 删除前检查引用）
  if (pe.kind === "identity_in_use") {
    const names = (pe.detail as { host_names?: string[] } | undefined)?.host_names ?? [];
    return names.length
      ? t("凭据仍被 {0} 台主机使用（{1}）——请先为这些主机改绑凭据或删除主机", names.length, names.join(t("、")))
      : t("凭据仍被主机使用——请先解除引用后再删除");
  }
  // 规则拒绝（同一会话不做两路视图）的文案核心已经写给用户看，且带着会话名——不过
  // 下面的英文片段启发式：会话名里带 master / dns / timeout（k8s-master、dnsmasq、
  // my-timeout）会被改写成凭据库 / 解析 / 超时的风马牛不相及的一句
  if (pe.kind === "view_conflict") return errMsg(e);
  const raw = errMsg(e);
  const r = raw.toLowerCase();
  if (r.includes("authfailed") || r.includes("authentication")) return t("认证失败：用户名或密码/密钥不正确");
  // 取消 2FA 走 ConnectFailed（含「人工应答被取消」），不是凭据错误——
  // 顺序须在 authfailed 判定之后、兜底之前，避免把「取消认证」引向改密码（PV R4）
  if (r.includes("人工应答被取消")) return t("2FA 认证未完成：人工应答被取消或超时，连接已中止（凭据未被改动，可重新连接）");
  if (r.includes("refused")) return t("连接被拒绝：端口不对，或主机上的 SSH 服务没有运行");
  if (r.includes("timeout") || r.includes("timed out") || r.includes("unreachable"))
    return t("连接超时：主机不可达（地址错误、网络不通或防火墙拦截）");
  if (r.includes("dns") || r.includes("name or service") || r.includes("nodename"))
    return t("地址无法解析：请检查主机名/IP 是否写对");
  if (r.includes("keychain") || r.includes("master")) return t("凭据库解锁失败：") + raw;
  // 凭据 blob 解不开 = 主密钥换了（用户走查实锤：密码主机全部由带 TINYSSH_MASTER_KEY 的
  // 开发实例加密，正式启动（钥匙串路径）实例读不开，横幅直出 "存储错误: decrypt failed"）
  if (r.includes("decrypt"))
    return t("凭据解密失败：本机主密钥与保存密码时不一致。编辑该主机重新输入密码并保存即可（会用当前密钥重新加密）；若多台主机同时如此，通常与应用启动方式变更有关");
  return raw;
};

let benchStarted = false;
export async function runBench() {
  if (benchStarted) return;
  benchStarted = true;
  const started = performance.now();
  let bytes = 0;
  let resyncs = 0;
  const channel = MkChannel() as { onmessage?: (msg: unknown) => void };
  channel.onmessage = (msg) => {
    if (msg instanceof ArrayBuffer || msg instanceof Uint8Array) {
      bytes += (msg as Uint8Array).byteLength;
      return;
    }
    let obj: Record<string, unknown> | null = null;
    if (typeof msg === "string") {
      try { obj = JSON.parse(msg); } catch { return; }
    } else if (typeof msg === "object" && msg !== null) {
      obj = msg as Record<string, unknown>;
    }
    if (!obj) return;
    if (obj.type === "resync") {
      resyncs += 1;
      invoke("read_screen", { sid: "bench" }).catch(() => {});
    } else if (obj.type === "done") {
      const seconds = Math.round((performance.now() - started) / 1000);
      invoke("bench_report", { bytes, resyncs, seconds });
    }
  };
  await invoke("bench_start", { onChunk: channel });
}

// Ctrl+单字符 → 控制字符（C0 集合，与真实终端一致）
export const ctrlCharOf = (key: string): string | null => {
  const c = key.toLowerCase().charCodeAt(0);
  if (c >= 97 && c <= 122) return String.fromCharCode(c - 96); // a-z → \x01-\x1a
  const map: Record<string, string> = {
    "[": "\x1b", "]": "\x1d", "\\": "\x1c", " ": "\x00", "@": "\x00",
    "?": "\x1f", "/": "\x1f", "2": "\x00", "3": "\x1b", "4": "\x1c",
    "5": "\x1d", "6": "\x1e", "7": "\x1f", "8": "\x7f",
  };
  return map[key] ?? null;
};

// Option/Alt → Meta 序列（ESC 前缀）。返回 null 表示不接管（交给 xterm 原生处理）。
// 方向键发 \x1bb/\x1bf 而非修饰参数形式（\x1b[1;3D）——readline/zsh 的词跳转直接可用。
// 用物理键位 ev.code 解码：macOS 下 ⌥字母 的 ev.key 是特殊字符（⌥b=∫），不能当 meta 目标。
export const altMetaSequence = (code: string | undefined, shift: boolean): string | null => {
  switch (code) {
    case "ArrowLeft": return "\x1bb";    // backward-word（⌥← 词跳转）
    case "ArrowRight": return "\x1bf";   // forward-word（⌥→ 词跳转）
    case "ArrowUp": return "\x1b[1;3A";  // tmux M-Up
    case "ArrowDown": return "\x1b[1;3B";
    case "Backspace": return "\x17";     // werase = backward-kill-word
    case "Delete": return "\x1bd";       // kill-word（前向删词）
    case "Enter": return "\x1b\r";
  }
  let c: string | null = null;
  if (code?.startsWith("Key")) c = code.slice(3).toLowerCase();
  else if (code?.startsWith("Digit")) c = code.slice(5);
  else if (code === "BracketLeft") c = "[";
  else if (code === "BracketRight") c = "]";
  else if (code === "Backslash") c = "\\";
  else if (code === "Minus") c = "-";
  else if (code === "Equal") c = "=";
  else if (code === "Comma") c = ",";
  else if (code === "Period") c = ".";
  else if (code === "Slash") c = "/";
  else if (code === "Semicolon") c = ";";
  else if (code === "Quote") c = "'";
  else if (code === "Space") c = " ";
  if (c === null) return null;
  return "\x1b" + (shift ? c.toUpperCase() : c);
};

// ⌘F 搜索配置（T16）：decorations 必须开启——onDidChangeResults 的计数仅在
// decorations 启用时上报（不配则恒 0，UI 会误显「无结果」）。
// 主题化（2026-11）：此前六色硬编码深色，浅色主题下匹配底 #3d4d63 上的正文只有
// 1.28:1。现按当前色板的 --accent/--bg 实时派生：匹配底 = accent 混入 bg，比例经
// 32 个色板×深浅全矩阵反算（深 28%/37%，浅 6%/10%），并留运行时兜底——若终端
// 前景（--text）对混合底仍 <4.5:1 就逐步降比例；边框/overview ruler 走 accent 系。
type Rgb = [number, number, number];

// 无 DOM（node 侧导入/单测）时的兜底：仍取旧深色档，浏览器内不会走到
const SEARCH_FALLBACK = {
  matchBackground: "#3d4d63",
  matchBorder: "#4a5a70",
  matchOverviewRuler: "#55616e",
  activeMatchBackground: "#8a6d2f",
  activeMatchBorder: "#d0b07a",
  activeMatchColorOverviewRuler: "#d0b07a",
};

const tokenRgb = (name: string): Rgb | null => {
  if (typeof document === "undefined" || !document.body) return null;
  const probe = document.createElement("span");
  probe.style.color = `var(${name})`;
  probe.style.display = "none";
  document.body.appendChild(probe);
  const raw = getComputedStyle(probe).color;
  probe.remove();
  const m = raw.match(/^rgba?\(([^)]+)\)$/);
  if (!m) return null;
  const p = m[1].split(",").map((x) => parseFloat(x));
  return p.length >= 3 ? ([p[0], p[1], p[2]] as Rgb) : null;
};

// sRGB 直接混合，与 styles.css 的 color-mix(in srgb) 同口径
const mixRgb = (a: Rgb, b: Rgb, p: number): Rgb =>
  [a[0] * p + b[0] * (1 - p), a[1] * p + b[1] * (1 - p), a[2] * p + b[2] * (1 - p)];

const cssRgb = (c: Rgb, alpha = 1): string =>
  alpha < 1
    ? `rgba(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])}, ${alpha})`
    : `rgb(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])})`;

const relLuminance = (c: Rgb): number => {
  const [r, g, b] = c.map((v) => {
    const x = v / 255;
    return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const contrastRatio = (a: Rgb, b: Rgb): number => {
  const l1 = relLuminance(a);
  const l2 = relLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};

let searchCacheKey = "";
let searchCacheValue = SEARCH_FALLBACK;

const deriveSearchDecorations = () => {
  const root = document.documentElement;
  const key = `${root.dataset.theme ?? "graphite"}|${root.dataset.chrome ?? "dark"}`;
  if (key === searchCacheKey) return searchCacheValue;
  const text = tokenRgb("--text");
  const bg = tokenRgb("--bg");
  const accent = tokenRgb("--accent");
  if (!text || !bg || !accent) return SEARCH_FALLBACK;
  const light = root.dataset.chrome === "light";
  // 匹配底保留可见着色又必须让正文读得清：按全矩阵上限取标称比例，
  // 运行时再向下夹取（低至 2% 仍不达标就直接用 bg——正文对 bg 本身已 ≥4.5）
  const safeMix = (nominal: number): Rgb => {
    let p = nominal;
    while (p > 0.02 && contrastRatio(text, mixRgb(accent, bg, p)) < 4.5) p -= 0.01;
    return mixRgb(accent, bg, p);
  };
  const value = {
    matchBackground: cssRgb(safeMix(light ? 0.06 : 0.28)),
    matchBorder: cssRgb(accent, 0.55),
    matchOverviewRuler: cssRgb(accent),
    activeMatchBackground: cssRgb(safeMix(light ? 0.1 : 0.37)),
    activeMatchBorder: cssRgb(accent),
    activeMatchColorOverviewRuler: cssRgb(accent),
  };
  searchCacheKey = key;
  searchCacheValue = value;
  return value;
};

// 查找条开关（本轮）：区分大小写 / 全词 / 正则。工厂按当前开关现造选项——
// addon-search 用选项值判「选项是否变了」，变了才重算全部高亮，故每次查找传新对象。
export type SearchOptionsInput = {
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
};

/**
 * addon-search 选项工厂。decorations 恒为真且用 getter：每次查找/重排都会重新读，
 * 主题或深浅切换后下一次查找自动换色，无需重建 find addon（计数也依赖它，关掉恒 0）。
 */
export function searchOptions(input?: SearchOptionsInput) {
  const opts: {
    caseSensitive: boolean;
    wholeWord: boolean;
    regex: boolean;
    readonly decorations: ReturnType<typeof deriveSearchDecorations>;
  } = {
    caseSensitive: input?.caseSensitive === true,
    wholeWord: input?.wholeWord === true,
    regex: input?.regex === true,
    get decorations() {
      return deriveSearchDecorations();
    },
  };
  return opts;
}

// §185 分屏窗格宽界：双窗格各不足 360 宽即退化单窗格；恢复带 6px 迟滞防抖。
// 分屏⑥轮起方向可选（lr=左右 / tb=上下）：竖排按高度退化——12 行/格 ≈190px 的
// 底限比横向宽松（列太窄易折行，行少些尚可滚动看），恢复带同款 6px 迟滞
export const SPLIT_PANE_MIN = 360;
export const SPLIT_DEGRADE_BELOW = SPLIT_PANE_MIN * 2;
export const SPLIT_RECOVER_AT = SPLIT_PANE_MIN * 2 + 6;
export const SPLIT_PANE_MIN_H = 190;
export const SPLIT_DEGRADE_BELOW_H = SPLIT_PANE_MIN_H * 2;
export const SPLIT_RECOVER_AT_H = SPLIT_PANE_MIN_H * 2 + 6;

// 分屏方向：lr=左右（主格在左）/ tb=上下（主格在上）。方向是「记住的上次选择」
// （Windows Terminal 惯例）：分屏菜单的方向选择写回，各入口（工具栏分屏钮/右键
// 菜单/⌘K 分屏项）不带显式方向时沿用
export type SplitDir = "lr" | "tb";
export type SplitPanes = { main: string; second: string; dir: SplitDir };
/** 每标签独立分屏组：一个 session 至多属于一个组；dir/frac/name/maximized 随组保存，
 * 切回该组成员即恢复。成员被关闭/移出时整组解散，幸存者回单窗格。 */
export type SplitGroup = SplitPanes & {
  id: string;
  frac: number;
  name: string | null;
  maximized: "main" | "second" | null;
};
/** 拖拽分割条的占比夹取界：主格 20%~80%，任何一侧都不小于可读下限 */
export const SPLIT_FRAC_MIN = 0.2;
export const SPLIT_FRAC_MAX = 0.8;

// 显示设置（路线图⑥）：字号范围与主题色板。偏好存 vault（settings KV，跨进程记忆），
// 浏览器演示模式退化为 localStorage。R27（§7.1/§244）：外观三态（跟随系统/深色/浅色，
// 新装默认跟随系统）走 ui.v2.workspace blob 的 chrome 域；二十二轮主题统一：主题色板
// 是唯一主题事实源，终端配色由色板×深浅派生（ui.theme/ui.theme.follow 双轨退役）；
// Tauri 下原生窗口外观（Overlay 红绿灯、原生面板）随外观同步。
export const FONT_MIN = 9;
export const FONT_MAX = 28;
// §7.2：终端默认字号 14px（用户可调，范围 9–28 保留；已存偏好优先于默认）
export const FONT_DEFAULT = 14;
// C8（R15）：字号迁到命名空间键；旧键 ui.font_size 由核心 V5 迁移写入新键后
// 保留不删（回退兼容），浏览器 demo 读新键缺失时回落旧键
export const SETTING_FONT = "ui.v2.terminal.font_size";
export const SETTING_FONT_LEGACY = "ui.font_size";
// 主题色板（2026-10-11）：统一主题族——既定应用 chrome，也经派生决定终端配色
// （二十二轮起单一事实源，ui.theme/ui.theme.follow 双轨退役）。
export const SETTING_PALETTE = "ui.palette";
// 本地终端一等公民轮：本机默认 shell（值为 list_local_shells 的 id；空串=系统默认
// $SHELL/PowerShell 回退）。真实域 vault settings KV，demo 域同镜像。
export const SETTING_LOCAL_SHELL = "ui.v2.terminal.local_shell";
// 启动自动开本地终端（KV；默认开——本地终端一等公民轮的既定产品行为；
// "0"=关：冷启动不再起任何本地 shell，需要时从本机卡/快捷键手动打开）
export const SETTING_AUTO_LOCAL = "ui.v2.terminal.auto_local";

// ---------------------------------------------------------------------------
// 终端品质（P0 轮）：字体族/连字/光标/滚屏/字距偏好（vault settings KV，
// demo 退 localStorage，与字号同工艺）。均在创建新终端时读取，改动即时应用到存量实例。
// ---------------------------------------------------------------------------
export const SETTING_TERM_FONT_FAMILY = "ui.v2.terminal.font_family";
export const SETTING_TERM_LIGATURES = "ui.v2.terminal.ligatures";
export const SETTING_TERM_CURSOR_STYLE = "ui.v2.terminal.cursor_style";
export const SETTING_TERM_CURSOR_BLINK = "ui.v2.terminal.cursor_blink";
export const SETTING_TERM_SCROLLBACK = "ui.v2.terminal.scrollback";
export const SETTING_TERM_LETTER_SPACING = "ui.v2.terminal.letter_spacing";
// tmux/全屏 TUI 鼠标上报滚轮的上报频率（见 terminal/wheel-batch.ts）：30/60/90/120
// = 每秒最多发送条数；"auto" = 跟随显示刷新率（实测 rAF 帧间隔，夹在 30–120Hz）。
export const SETTING_TERM_WHEEL_RATE = "ui.v2.terminal.wheel_rate";

/** 字体族选项（id → CSS 字体栈）。首位内置 Maple Mono CN（圆润 + 全量中文等宽，
 *  中文输出不再落到系统宋体）；JetBrains Mono 全量字形次席；其余按平台常见提供，
 *  找不到即浏览器按栈回落——不承诺"装了才有"。所有栈都垫 MiSans VF/雅黑：
 *  未内置 CJK 的字体（JetBrains/Consolas 等）中文输出经它们兜底，而非系统
 *  monospace 链的宋体（字体轮：终端「中文难看」的真正来源）。 */
export type TermFontChoice = { id: string; label: string; css: string };
/** 圈号（①②③…）单独交给系统符号字体：Maple/JetBrains 缺字形，MiSans/PingFang
 *  的圈号是窄高椭圆，终端里像被拉高（用户反馈 #20）。@font-face 见 styles.css，
 *  unicode-range 只覆盖圈号区段，拉丁/中文/框线仍走原字体栈。 */
const SYMBOLS = '"TinySSH Symbol Fallback", ';
export const TERM_FONTS: TermFontChoice[] = [
  {
    id: "maple",
    label: "Maple Mono 圆润中文等宽（内置）",
    // "Maple Mono CN CJK Bold" 只覆盖 CJK 粗体（用 Regular 字模，见 styles.css 的
    // #23 注释）；拉丁与框线仍由 Maple Bold 绘制。
    css: SYMBOLS + '"Maple Mono CN CJK Bold", "Maple Mono CN Term", "JetBrains Mono Term", "MiSans VF", "TinySSH CJK Fallback Mac", "TinySSH CJK Fallback Win", "Microsoft YaHei", monospace',
  },
  {
    id: "jetbrains",
    label: "JetBrains Mono（内置）",
    css: SYMBOLS + '"JetBrains Mono Term", "SF Mono", "Cascadia Mono", Menlo, Consolas, "MiSans VF", "TinySSH CJK Fallback Mac", "TinySSH CJK Fallback Win", "Microsoft YaHei", "Courier New", monospace',
  },
  {
    id: "jetbrains-nerd",
    label: "JetBrains Mono Nerd Font（若已安装）",
    css: SYMBOLS + '"JetBrainsMono Nerd Font", "JetBrainsMono NF", "JetBrains Mono Term", "Cascadia Mono", Consolas, "MiSans VF", "TinySSH CJK Fallback Mac", "TinySSH CJK Fallback Win", "Microsoft YaHei", monospace',
  },
  {
    id: "cascadia",
    label: "Cascadia Mono / Code（Windows）",
    css: SYMBOLS + '"Cascadia Mono", "Cascadia Code", Consolas, "MiSans VF", "TinySSH CJK Fallback Mac", "TinySSH CJK Fallback Win", "Microsoft YaHei", "Courier New", monospace',
  },
  {
    id: "consolas",
    label: "Consolas（Windows）",
    css: SYMBOLS + 'Consolas, "MiSans VF", "TinySSH CJK Fallback Mac", "TinySSH CJK Fallback Win", "Microsoft YaHei", "Courier New", monospace',
  },
  {
    id: "menlo",
    label: "SF Mono / Menlo（macOS）",
    css: SYMBOLS + '"SF Mono", Menlo, Monaco, "MiSans VF", "TinySSH CJK Fallback Mac", "TinySSH CJK Fallback Win", "Hiragino Sans GB", "Microsoft YaHei", monospace',
  },
  // 用户反馈（#16）：预设偏少。以下为常见等宽字体，装没装由设置页的就地探测
  // 如实提示；每一项都垫内置 JetBrains/Maple 与 CJK 字体，缺装时仍能正常显示。
  {
    id: "sarasa",
    label: "更纱黑体 Sarasa Mono SC（若已安装）",
    css: SYMBOLS + '"Sarasa Mono SC", "Sarasa Mono CL", "Sarasa Fixed SC", "Sarasa Term SC", "JetBrains Mono Term", "MiSans VF", "TinySSH CJK Fallback Mac", "TinySSH CJK Fallback Win", "Microsoft YaHei", monospace',
  },
  {
    id: "noto-cjk",
    label: "Noto Sans Mono CJK（若已安装）",
    css: SYMBOLS + '"Noto Sans Mono CJK SC", "Noto Sans Mono CJK", "Noto Sans Mono", "JetBrains Mono Term", "MiSans VF", "TinySSH CJK Fallback Mac", "TinySSH CJK Fallback Win", "Microsoft YaHei", monospace',
  },
  {
    id: "fira",
    label: "Fira Code（若已安装）",
    css: SYMBOLS + '"Fira Code", "Fira Mono", "JetBrains Mono Term", "MiSans VF", "TinySSH CJK Fallback Mac", "TinySSH CJK Fallback Win", "Microsoft YaHei", monospace',
  },
  {
    id: "source-code-pro",
    label: "Source Code Pro（若已安装）",
    css: SYMBOLS + '"Source Code Pro", "JetBrains Mono Term", "MiSans VF", "TinySSH CJK Fallback Mac", "TinySSH CJK Fallback Win", "Microsoft YaHei", monospace',
  },
  {
    id: "ibm-plex",
    label: "IBM Plex Mono（若已安装）",
    css: SYMBOLS + '"IBM Plex Mono", "JetBrains Mono Term", "MiSans VF", "TinySSH CJK Fallback Mac", "TinySSH CJK Fallback Win", "Microsoft YaHei", monospace',
  },
  {
    id: "ubuntu",
    label: "Ubuntu Mono（Linux）",
    css: SYMBOLS + '"Ubuntu Mono", "JetBrains Mono Term", "MiSans VF", "TinySSH CJK Fallback Mac", "TinySSH CJK Fallback Win", "Microsoft YaHei", monospace',
  },
  {
    id: "system",
    label: "系统等宽（ui-monospace）",
    css: SYMBOLS + 'ui-monospace, "SF Mono", "Cascadia Mono", Consolas, "MiSans VF", "TinySSH CJK Fallback Mac", "TinySSH CJK Fallback Win", "Microsoft YaHei", monospace',
  },
];
export const TERM_FONT_DEFAULT = TERM_FONTS[0].id;
export function termFontCss(id: string | null | undefined): string {
  return (TERM_FONTS.find((f) => f.id === id) ?? TERM_FONTS[0]).css;
}

export type TermCursorStyle = "block" | "bar" | "underline";
export const TERM_CURSOR_STYLES: { id: TermCursorStyle; label: string }[] = [
  { id: "block", label: "方块" },
  { id: "bar", label: "竖线" },
  { id: "underline", label: "下划线" },
];

/** 滚屏行数档（xterm scrollback）：默认 4000 控制多会话内存，长日志可升到 10000。 */
export const TERM_SCROLLBACKS = [2000, 4000, 6000, 8000, 10000];
export const TERM_SCROLLBACK_DEFAULT = 4000;
/** 旧版允许 5000/50000/100000 等持久化值；映射到最近的新档（等距取低档），
 *  旧版五个档位均不提高内存上限，也避免受控下拉框因无匹配项而空白。 */
export function parseTermScrollback(v: string | null | undefined): number {
  if (v == null || v.trim() === "") return TERM_SCROLLBACK_DEFAULT;
  const n = Number(v);
  if (!Number.isFinite(n)) return TERM_SCROLLBACK_DEFAULT;
  return TERM_SCROLLBACKS.reduce((best, cur) =>
    Math.abs(cur - n) < Math.abs(best - n) ? cur : best);
}
/** 字距（px，浮点可选） */
export const TERM_LETTER_SPACINGS = [0, 0.5, 1, 1.5, 2];
export const TERM_LETTER_SPACING_DEFAULT = 0;
/** 行高（xterm lineHeight 倍数）：历史硬编码 1.15，2026-12 主题⑧轮起成为偏好项——
 *  旧用户缺省仍 1.15（不改变既有阅读密度）；舒适阅读预设用 1.30。 */
export const SETTING_TERM_LINE_HEIGHT = "ui.v2.terminal.line_height";
export const TERM_LINE_HEIGHTS = [1.1, 1.15, 1.2, 1.25, 1.3, 1.4];
export const TERM_LINE_HEIGHT_DEFAULT = 1.15;
export function parseTermLineHeight(v: string | null | undefined): number {
  if (v == null || v.trim() === "") return TERM_LINE_HEIGHT_DEFAULT;
  const n = Number(v);
  if (!Number.isFinite(n)) return TERM_LINE_HEIGHT_DEFAULT;
  return TERM_LINE_HEIGHTS.reduce((best, cur) =>
    Math.abs(cur - n) < Math.abs(best - n) ? cur : best);
}
/** 滚轮上报频率档（每秒条数）与自动档。远端 tmux 每收一条滚轮要滚固定 3~5 行并
 *  重绘，频率越高越跟手、也越吃远端与链路；默认 60 与显示刷新同拍。 */
export type TermWheelRate = 30 | 60 | 90 | 120 | "auto";
export const TERM_WHEEL_RATES = [30, 60, 90, 120];
export const TERM_WHEEL_RATE_DEFAULT: TermWheelRate = 60;
export function parseTermWheelRate(v: string | null | undefined): TermWheelRate {
  if (v === "auto") return "auto";
  const n = Number(v);
  return (TERM_WHEEL_RATES as number[]).includes(n) ? (n as TermWheelRate) : TERM_WHEEL_RATE_DEFAULT;
}

export type Appearance = "system" | "dark" | "light";
export const APPEARANCES: { id: Appearance; label: string }[] = [
  { id: "system", label: "跟随系统" },
  { id: "dark", label: "深色" },
  { id: "light", label: "浅色" },
];

// 主题色板族：dot = [深色底, 深色 accent] 用于设置页色板芯片预览（亮态预览取同 accent）
// 主题④轮起芯片双面预览：dot=深色面 [底, accent]，lite=浅色面 [底, accent]——
// 拾色器如实呈现每族的深浅两副面孔（此前恒示深色面，浅色模式下选板全凭想象）
export type ChromePalette = { id: string; label: string; dot: [string, string]; lite: [string, string] };
export const PALETTES: ChromePalette[] = [
  { id: "graphite", label: "石墨", dot: ["#0a0e14", "#3ec3d3"], lite: ["#eef1f5", "#0a7280"] },
  { id: "ember", label: "暖烬", dot: ["#17171a", "#e07856"], lite: ["#f3f2f0", "#ad4726"] },
  { id: "ocean", label: "深海", dot: ["#0d1117", "#4c8dff"], lite: ["#eef2f7", "#2464ad"] },
  { id: "violet", label: "午夜", dot: ["#14111c", "#a78bfa"], lite: ["#f1f0fa", "#6553e8"] },
  { id: "noir", label: "鎏金", dot: ["#141210", "#c8a96e"], lite: ["#f1ede4", "#7d5a20"] },
  // 二十一轮扩四族（对表 Terminus 的主力板）：极光=翡翠薄荷 / 青瓷=黛青玉 /
  // 绯樱=樱粉玫瑰 / 曜石=钛银单色——色相与既有五族零重叠
  { id: "aurora", label: "极光", dot: ["#0e1712", "#46d7a5"], lite: ["#edf4ee", "#147a51"] },
  { id: "celadon", label: "青瓷", dot: ["#101917", "#7fd8c4"], lite: ["#edf3f1", "#0e7a66"] },
  { id: "sakura", label: "绯樱", dot: ["#1a1318", "#f0a8bc"], lite: ["#f7f0f3", "#b0486c"] },
  { id: "obsidian", label: "曜石", dot: ["#0f1013", "#cdd6e2"], lite: ["#f0f1f3", "#3c4654"] },
  // 主题③轮扩两族：霓虹=电光青×品红的夜航面板（唯一青→品红渐变族）/
  // 水墨=宣纸米白×朱砂印（唯一以亮色为身份的族，暗态转夜墨）
  { id: "neon", label: "霓虹", dot: ["#0a0a12", "#2fd6ec"], lite: ["#eef0f8", "#0b7291"] },
  { id: "ink", label: "水墨", dot: ["#161519", "#e06b4e"], lite: ["#f2efe7", "#b23a2e"] },
  // 主题⑤轮（程序员经典移植）：Nord / Gruvbox / Tokyo Night / Catppuccin——
  // 开发者工具圈辨识度最高的四套配色，按「族×深浅」双面体系各出两副面孔
  { id: "nord", label: "诺德", dot: ["#2e3440", "#88c0d0"], lite: ["#e8ecf1", "#3f6288"] },
  { id: "gruvbox", label: "复古", dot: ["#282828", "#fabd2f"], lite: ["#ede4c4", "#7d570b"] },
  { id: "tokyo", label: "东京夜", dot: ["#1a1b26", "#7aa2f7"], lite: ["#dfe2e9", "#1b5fc0"] },
  { id: "mocha", label: "摩卡", dot: ["#1e1e2e", "#cba6f7"], lite: ["#e4e8ef", "#7c30d8"] },
  // 主题⑥轮（墨水屏）：纸墨族——以「纸面墨字」为身份（亮态即本体：纸白×近黑墨字，
  // 语义色深墨低饱和、边框加浓——e-ink 面板灰阶慢刷残影敏感，专项 CSS 铲阴影/动画，
  // 见 styles.css eink 专项块；暗态转夜墨纸字）。终端 ANSI 低饱和保色相（墨分五色）
  { id: "eink", label: "墨水屏", dot: ["#191813", "#d5d1c6"], lite: ["#e7e4dc", "#26231d"] },
  // 主题⑦轮（极致护眼）：低蓝光苔纸族——暖橄榄灰而非纯黑、偏暖灰绿纸白而非纯白，
  // accent 用低饱和鼠尾草绿；语义色保留红/琥珀/橄榄区分，不靠牺牲可读性换柔和
  { id: "sage", label: "护眼", dot: ["#151813", "#9fbf8f"], lite: ["#e8e9df", "#3e6144"] },
  // 主题⑧轮（静林，GitHub #73）：长时间 SSH 的第二档护眼——比护眼更「林间」：
  // 夜间暖绿灰、日间暖纸白，正文对比度 7–10:1；同样低饱和保六色相（ANSI 按族生成）
  { id: "quiet-forest", label: "静林", dot: ["#252923", "#a8bd97"], lite: ["#e5e5d9", "#426048"] },
];
// 出厂色板族（2026-10-27 用户拍板）：东京夜——深色面靛夜底×晴空蓝、浅色面蓝墨
// 水面孔；终端 ANSI 16 色按族从 styles.css --ansi-0..15 派生，切族即整体换装。
// 首帧默认在 public/theme-boot.js 里同名镜像（首帧脚本读不到本模块），改默认两处同改
export const PALETTE_DEFAULT = "tokyo";

// ANSI 16 色基础预设（主题②轮起降级为**回落档**——按族真值在 styles.css 的
// --ansi-0..15（ansi-gen.mjs 生成、双审计复核），仅某槽未声明时逐键回落到这里。
// 不再作为独立「终端配色」清单外显；Solarized 等第三方预设随双轨早已退役）
export type ThemePreset = {
  id: string; label: string;
  bg: string; fg: string; theme: Record<string, string>;
};
export const THEMES: ThemePreset[] = [
  {
    id: "dark", label: "深色 ANSI 基础", bg: "#0f141c", fg: "#d2dae6",
    theme: {
      foreground: "#d2dae6", background: "#0f141c",
      cursor: "#3ec3d3", cursorAccent: "#0f141c", selectionBackground: "#2a3f52",
      black: "#1c2532", red: "#e57773", green: "#72c795", yellow: "#e0af68",
      blue: "#82a7f0", magenta: "#bb9af7", cyan: "#3ec3d3", white: "#c8d3e0",
      brightBlack: "#5a6b80", brightRed: "#f0938f", brightGreen: "#96dcb0", brightYellow: "#ecc489",
      brightBlue: "#a3c0f7", brightMagenta: "#d3b5fa", brightCyan: "#7ddce8", brightWhite: "#eef2f8",
    },
  },
  {
    id: "light", label: "浅色 ANSI 基础", bg: "#f7f7f2", fg: "#2a3138",
    theme: {
      foreground: "#2a3138", background: "#f7f7f2",
      cursor: "#2a3138", cursorAccent: "#f7f7f2", selectionBackground: "#b9c6d4",
      black: "#2a3138", red: "#c4392f", green: "#2e7d32", yellow: "#a67c00",
      blue: "#1a5fb4", magenta: "#a1346b", cyan: "#1a7f8a", white: "#d0d0cc",
      brightBlack: "#6b7681", brightRed: "#e05545", brightGreen: "#46a353", brightYellow: "#c29300",
      brightBlue: "#3a7fd5", brightMagenta: "#c74d94", brightCyan: "#33a3b0", brightWhite: "#ffffff",
    },
  },
];
export const themeById = (id: string): ThemePreset => THEMES.find((t) => t.id === id) ?? THEMES[0];
