// 终端/面板运行时工具与共享类型（从 App.tsx 拆出，零语义变更）

import type { Terminal } from "@xterm/xterm";
import type { SearchAddon } from "@xterm/addon-search";
import type { LigaturesAddon } from "@xterm/addon-ligatures";
import { WebglAddon } from "@xterm/addon-webgl";
import type { OutputThrottle } from "./checkpoint";
import type { PaneNode } from "./pane-grid.mjs";
import { imePunctToAscii } from "./ime-punct.mjs";
import type { WorkspaceTabs } from "../adapter/wire";
import type { TabEntry } from "../workspace/tab-state";
import { t } from "../i18n";

// —— UX 八轮（性能）：轮询对账 bailout ——
// invoke 每轮返回全新对象，引用必不同：不拦截则整棵树每 3 秒空转一轮重渲染，
// 并级联触发标题 setTitle IPC、workspace 写链、applyPanes 遍历等下游 effect。
// 结构相同则复用 prev 引用，所有依赖 sessions/hosts/…的 useMemo/effect 全部静默。
export function sameShape<T>(prev: T[], next: T[]): T[] {
  if (prev === next) return prev;
  if (prev.length !== next.length) return next;
  return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
}

// 稳定轮：对象版 bailout
export function sameJson<T>(prev: T, next: T): T {
  return prev !== null && JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
}

// 指纹门等待超时同样以 host_key_rejected 结算（核心侧消息「确认超时」），但那不是
// 用户的拒绝决定——横幅不能扣「是你主动拒绝」的帽子。
export const hostKeyGateTimedOut = (message: string | undefined): boolean =>
  !!message && message.includes("确认超时");

// tmux 联动偏好键（恢复现场轮）：单键 JSON。
export const SETTING_TMUX_PREFS = "tmux.v1.prefs";
/** tmux 联动偏好：auto = 勾了「下次断线自动恢复现场」的主机集；declined = 点过
 *  「不用了」的主机时间戳。只记按主机成立的偏好——「哪个标签接着哪个会话」是核心的
 *  视图记录（SessionInfo.tmux_attached / tmux_bound），前端不另存一份。 */
export type TmuxPrefs = { auto: Set<string>; declined: Record<string, number> };

/** 两份存档是否同一结构（只比标签与活动下标；写入时刻每次都变，不参与）。 */
export const sameTabs = (a: WorkspaceTabs | null, b: WorkspaceTabs): boolean =>
  !!a && a.active === b.active && JSON.stringify(a.tabs) === JSON.stringify(b.tabs);

/** 布局树的叶子键（先序）：`:main` 与各格的 tmux 会话名。 */
export const layoutLeafKeys = (n: PaneNode | null, acc: string[] = []): string[] => {
  if (!n) return acc;
  if (n.kids) { for (const k of n.kids) layoutLeafKeys(k, acc); return acc; }
  acc.push(n.key);
  return acc;
};

/** 组标签状态点聚合：显式按会话状态排序——err > 已断开 > warn > ok > dim。 */
export const SESSION_STATE_RANK: Record<string, number> = {
  Degraded: 5, Reconnecting: 5,
  Disconnected: 4, Closed: 4,
  Reconfirming: 3,
  Connected: 2,
};
export const sessionStateRank = (state: string): number => SESSION_STATE_RANK[state] ?? 0;

/** 组标签点击/键盘切换的落点会话：组内上次焦点成员，缺省 main。 */
export function entryFocusSid(e: TabEntry, groupFocus: Map<string, string>): string {
  return e.kind === "session" ? e.session.id : groupFocus.get(e.group.id) ?? e.group.main;
}

/** 标签闲置时长文案（terminal/activity.ts 的久未输出）：不满一小时报分钟，满一小时报时分。 */
export const idleText = (mins: number): string =>
  mins < 60 ? t("{0} 分钟无输出", mins) : t("{0} 小时 {1} 分钟无输出", Math.floor(mins / 60), mins % 60);

/** tmux 面板格子实例（会话内附加交互通道的前端视图）。 */
export type PaneTermEntry = {
  sid: string; paneId: number; name: string;
  /** 这个窗格视图的稳定身份（布局树/最大化/落焦按它记；改名不变，关格即消） */
  viewId: string;
  term: Terminal; cell: HTMLDivElement; body: HTMLDivElement;
  zoomBtn: HTMLButtonElement; search: SearchAddon;
  webgl: WebglAddon | null; liga: LigaturesAddon | null; bornAt: number; alive: boolean; deadWarned: boolean;
  throttle: OutputThrottle;
};

// 窗格最大化/还原钮图标（imperative DOM 用；lucide maximize-2/minimize-2 同形）
export const PANE_ZOOM_OFF_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
export const PANE_ZOOM_ON_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';
export const PANE_SWAP_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h13"/><polyline points="14 4 17 7 14 10"/><path d="M20 17H7"/><polyline points="10 14 7 17 10 20"/></svg>';

/** 面板格数上限（真实核心 handle.rs PANE_MAX / demo DEMO_PANE_MAX 同值）。 */
export const PANE_MAX = 5;

/** 布局树形状校验（工作空间轮）：持久化读回/写入前双向把关。 */
export function sanitizeLayoutTree(n: unknown): PaneNode | null {
  if (!n || typeof n !== "object") return null;
  const x = n as { key?: unknown; w?: unknown; dir?: unknown; kids?: unknown };
  const w = typeof x.w === "number" && Number.isFinite(x.w) && x.w > 0 ? x.w : 1;
  if (x.kids === undefined || x.kids === null) {
    if (typeof x.key !== "string" || !x.key) return null;
    if (x.dir !== undefined && x.dir !== null) return null;
    return { key: x.key, w };
  }
  if (!Array.isArray(x.kids) || x.kids.length < 2 || (x.dir !== "row" && x.dir !== "col")) return null;
  const kids: PaneNode[] = [];
  for (const k of x.kids) {
    const ok = sanitizeLayoutTree(k);
    if (!ok) return null;
    kids.push(ok);
  }
  return { dir: x.dir, w, kids };
}

/** 全局 WebGL 上下文预算（主终端 + tmux 格子共用）。 */
export const WEBGL_BUDGET = 14;

/** 挂 WebGL 渲染器（无 GPU/初始化失败静默回落 DOM）。 */
export function attachWebgl(e: { term: Terminal; webgl: WebglAddon | null }): void {
  if (e.webgl) return;
  try {
    const w = new WebglAddon({ customGlyphs: false });
    w.onContextLoss(() => { try { w.dispose(); } catch { /* 已释放 */ } if (e.webgl === w) e.webgl = null; });
    e.term.loadAddon(w);
    e.webgl = w;
  } catch { /* DOM 渲染器兜底 */ }
}

/** 卸 WebGL 渲染器回 DOM（显式 loseContext 真正归还浏览器 WebGL 上下文预算）。 */
export function detachWebgl(e: { term: Terminal; webgl: WebglAddon | null }): void {
  const w = e.webgl;
  if (!w) return;
  e.webgl = null;
  const canvases = e.term.element ? Array.from(e.term.element.querySelectorAll("canvas")) : [];
  try { w.dispose(); } catch { /* 已释放 */ }
  for (const c of canvases) {
    try {
      const gl = c.getContext("webgl2") || c.getContext("webgl");
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
    } catch { /* 非 webgl 画布 / 已释放 */ }
  }
}

/** 终端正文最小对比度（WCAG AA 4.5:1）。 */
export const TERM_MIN_CONTRAST = 4.5;

/** 拖拽布局：单格最小像素。 */
export const PANE_MIN_W = 180;
export const PANE_MIN_H = 100;

/** 死格键入一次性告示。 */
export function warnDeadPane(e: PaneTermEntry) {
  if (e.deadWarned) return;
  e.deadWarned = true;
  e.term.write(`\r\n\x1b[33m⚠ ${t("窗格已断开——键入未发送。")}\x1b[0m\r\n`);
}

let tmuxPrefixArm: { key: string; at: number } | null = null;

/** 捕获层每次直发控制字符/Meta 序列后调用：C-b 发往 tmux 目标即武装，其余一律解除。 */
export function armTmuxPrefix(key: string | null) {
  tmuxPrefixArm = key ? { key, at: performance.now() } : null;
}

/** 终端 onData 出口：本目标已武装则一次性消费——输入法标点还原成物理键位的 ASCII。 */
export function takeTmuxPrefixKey(key: string, d: string): { keys: string; chord: boolean; dollar: boolean } {
  const arm = tmuxPrefixArm;
  if (!arm) return { keys: d, chord: false, dollar: false };
  tmuxPrefixArm = null;
  if (arm.key !== key || performance.now() - arm.at > 5000) return { keys: d, chord: false, dollar: false };
  const keys = imePunctToAscii(d) ?? d;
  return { keys, chord: true, dollar: keys === "$" };
}

export const TMUX_FOLLOW_RENAME = [2500, 7000, 20000];
export const TMUX_FOLLOW_CHORD = [1500, 6000];
export const TMUX_FOLLOW_UNCONFIRMED = [3000, 8000, 20000, 45000];
const tmuxProbeFollowTimers = new Map<string, number[]>();
let tmuxProbeFollowHook: ((sid: string) => void) | null = null;

export function setTmuxProbeFollowHook(fn: ((sid: string) => void) | null) {
  tmuxProbeFollowHook = fn;
}

export function scheduleTmuxProbeFollow(sid: string, plan: readonly number[] = TMUX_FOLLOW_RENAME) {
  const prev = tmuxProbeFollowTimers.get(sid);
  if (prev) for (const id of prev) clearTimeout(id);
  const last = plan.length - 1;
  tmuxProbeFollowTimers.set(
    sid,
    plan.map((ms, i) =>
      window.setTimeout(() => {
        tmuxProbeFollowHook?.(sid);
        if (i === last) tmuxProbeFollowTimers.delete(sid);
      }, ms),
    ),
  );
}

/** 格子缓冲尾部的 tmux 收尾提示。 */
export function lastTmuxNotice(term: Terminal): string | null {
  const b = term.buffer.active;
  for (let end = b.length - 1, seen = 0; end >= 0 && seen < 12;) {
    let start = end;
    while (start > 0 && b.getLine(start)?.isWrapped) start--;
    let line = "";
    for (let i = start; i <= end; i++) line += b.getLine(i)?.translateToString(true) ?? "";
    end = start - 1;
    line = line.trim();
    if (!line) continue;
    seen++;
    if (/^\[(detached|exited|server exited|lost tty|terminated)/.test(line)
      || /can't find session|no server running|no sessions|session not found/i.test(line)) {
      return line.length > 120 ? line.slice(0, 120) + "…" : line;
    }
  }
  return null;
}

export type SearchPrefs = { caseSensitive: boolean; wholeWord: boolean; regex: boolean };
export const SEARCH_PREFS_DEFAULT: SearchPrefs = { caseSensitive: false, wholeWord: false, regex: false };

export type TouchBarState =
  | { kind: "sel"; sid: string; paneKey?: string; x: number; y: number }
  | { kind: "link"; x: number; y: number; url: string };
