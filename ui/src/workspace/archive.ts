// 工作空间存档（纯函数）：运行态 → 标签结构域（ui.v2.workspace.tabs），以及旧形状
// （sessions 域，按主机记）与它的双向换算。不碰 DOM、不碰 React、不读 ref——App 在
// 写入时刻一次性采集运行态快照传进来；恢复事务（restore.ts）只读这里的产物。
// 本文件只允许 `import type`：ui/test/workspace-model.cjs 用 typescript 转译后直接跑。
import type {
  HostPaneCombo, PaneLayoutNode, WorkspacePanel, WorkspaceSplit, WorkspaceTab, WorkspaceTabs,
} from "../adapter/wire";
import type { SplitDir } from "../app-data";

export const WORKSPACE_TABS_VERSION = 1;
/** 一个面板里面板窗格的上限（与核心 PANE_MAX 同值） */
export const PANE_LIMIT = 5;
/** 分屏占比的合法区间（与 SPLIT_FRAC_MIN / SPLIT_FRAC_MAX 同值） */
const FRAC_MIN = 0.2;
const FRAC_MAX = 0.8;
const TITLE_MAX = 120;
const SLOT = new Set(["main", "second"]);

/** 写入时刻的运行态快照，已按标签序。App 负责把 tab 序与各 ref 读成这个形状。 */
export interface ArchivePanelInput {
  hostId: string;
  persistent?: WorkspacePanel["persistent"];
  /** 自定名；null = 未改名 */
  title: string | null;
  /** 主视图接着的 tmux 会话名；null = 普通 shell */
  tmux: string | null;
  /** 面板窗格的 tmux 会话名，顺序 = 格子顺序 */
  panes: string[];
  layout: PaneLayoutNode | null;
  /** 最大化中的叶子键（`:main` 或 tmux 会话名）；null = 无 */
  zoom: string | null;
  /** 上次落焦的 tmux 会话名；null = 主视图 */
  focus: string | null;
  /** 本机面板建会话时选的 shell 路径；null = 默认解析/非本机 */
  shell: string | null;
  /** 面板主视图的稳定 id；null = 未下发（旧会话/核心侧自建） */
  viewId: string | null;
}
export interface ArchiveSplitInput {
  dir: SplitDir;
  frac: number;
  maximized: "main" | "second" | null;
  focus: "main" | "second" | null;
}
export interface ArchiveTabInput {
  /** 标签身份（TabEntity.id，运行态实体表的 id）；null = 尚未定（下次采集补上） */
  tabId: string | null;
  /** 单面板标签 = 自定名；分屏标签 = 组名；null = 自动命名 */
  title: string | null;
  split: ArchiveSplitInput | null;
  panels: ArchivePanelInput[];
  /** 收纳（暂不关注）：只写 true，未收纳保持旧档形状（缺字段 = false） */
  collapsed?: boolean;
}
export interface ArchiveInput {
  tabs: ArchiveTabInput[];
  /** 活动标签下标；null = 不记得 */
  active: number | null;
}

/** 旧形状（十五轮）：sessions 域。`last` = 打开会话的主机清单（去重按标签序），
 *  `panes` = 每台主机的第一份 tmux 面板组合（同主机多标签在这里表达不了）。 */
export interface LegacySessions {
  last: string[];
  panes: HostPaneCombo[];
}

const normTitle = (s: unknown): string | null => {
  if (typeof s !== "string") return null;
  const v = s.trim();
  return v ? Array.from(v).slice(0, TITLE_MAX).join("") : null;
};
const normList = (v: unknown, max: number): string[] => {
  const out: string[] = [];
  if (!Array.isArray(v)) return out;
  for (const x of v) {
    if (typeof x !== "string" || !x || out.includes(x)) continue;
    out.push(x);
    if (out.length >= max) break;
  }
  return out;
};
const normFrac = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v >= FRAC_MIN && v <= FRAC_MAX ? v : 0.5;
const normSlot = (v: unknown): "main" | "second" | null => (typeof v === "string" && SLOT.has(v) ? (v as "main" | "second") : null);
const normDir = (v: unknown): SplitDir => (v === "tb" ? "tb" : "lr");

const normShell = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? Array.from(v.trim()).slice(0, 1024).join("") : null;

/** 视图 id：短标识，截断到与核心同值（64 字符） */
const normViewId = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? Array.from(v.trim()).slice(0, 64).join("") : null;

/** 标签 id：同视图 id 的归一（前端自生成的短标识） */
const normTabId = normViewId;

const normPanel = (p: WorkspacePanel): WorkspacePanel => {
  const panes = normList(p.panes, PANE_LIMIT);
  // attach 与格子重名不成立（核心防呆保证），兜底过滤——两路视图撞车不变式
  const tmux = p.tmux && !panes.includes(p.tmux) ? p.tmux : null;
  return {
    host_id: p.host_id,
    ...(p.persistent ? { persistent: p.persistent } : {}),
    title: normTitle(p.title),
    tmux,
    panes,
    layout: p.layout ?? null,
    zoom: p.zoom ?? null,
    focus: p.focus ?? null,
    // 只有本机面板才有 shell 选择；别的面板写了也不认（不虚构本机语义）
    shell: p.host_id === "local" ? normShell(p.shell) : null,
    view_id: normViewId(p.view_id),
  };
};

const normSplit = (s: WorkspaceSplit | null | undefined): WorkspaceSplit | null => {
  if (!s || typeof s !== "object") return null;
  return { dir: normDir(s.dir), frac: normFrac(s.frac), maximized: normSlot(s.maximized), focus: normSlot(s.focus) };
};

/** 运行态快照 → 存档。逐字段归一（去重、截断、占比夹取、非法枚举回缺省）：
 *  盘上的形状只由这里与 sanitizeWorkspaceTabs 两个出口决定。 */
export function buildWorkspaceTabs(input: ArchiveInput, now: number): WorkspaceTabs {
  const tabs: WorkspaceTab[] = [];
  for (const tab of input.tabs ?? []) {
    const panels = (tab.panels ?? []).slice(0, 2)
      .map((p): WorkspacePanel => normPanel({
        host_id: p.hostId,
        persistent: p.persistent,
        title: p.title,
        tmux: p.tmux ?? null,
        panes: p.panes,
        layout: p.layout ?? null,
        zoom: p.zoom ?? null,
        focus: p.focus ?? null,
        shell: p.shell ?? null,
        view_id: p.viewId ?? null,
      }))
      .filter((p) => !!p.host_id);
    if (panels.length === 0) continue;
    const split = panels.length === 2 && tab.split ? normSplit(tab.split) : null;
    tabs.push({
      tab_id: normTabId(tab.tabId), title: normTitle(tab.title), split, panels,
      ...(tab.collapsed ? { collapsed: true } : {}),
    });
  }
  const active = Number.isInteger(input.active) && input.active! >= 0 && input.active! < tabs.length ? input.active : null;
  return { v: WORKSPACE_TABS_VERSION, tabs, active, saved_at: now };
}

/** 盘上读回的标签结构域 → 可信形状。形状不合法、版本不认识、一个合法标签都没有
 *  时回 null（调用方落回旧形状）。布局树只查「是不是对象」，叶子/容器的细校验在
 *  套用前由 sanitizeLayoutTree 做。 */
export function sanitizeWorkspaceTabs(raw: unknown): WorkspaceTabs | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== WORKSPACE_TABS_VERSION || !Array.isArray(r.tabs)) return null;
  const tabs: WorkspaceTab[] = [];
  for (const t of r.tabs as unknown[]) {
    if (!t || typeof t !== "object") continue;
    const tab = t as Record<string, unknown>;
    const panels: WorkspacePanel[] = [];
    for (const p of (Array.isArray(tab.panels) ? tab.panels : []) as unknown[]) {
      if (!p || typeof p !== "object") continue;
      const pan = p as Record<string, unknown>;
      if (typeof pan.host_id !== "string" || !pan.host_id) continue;
      if (pan.persistent != null && (!Array.isArray(pan.persistent) || pan.persistent.length !== 2 ||
          !pan.persistent.every(x => typeof x === "string" && /^[a-f0-9]{32}$/.test(x)) ||
          pan.host_id === "local" || pan.tmux || (Array.isArray(pan.panes) && pan.panes.length))) continue;
      panels.push(normPanel({
        persistent: pan.persistent as WorkspacePanel["persistent"],
        host_id: pan.host_id,
        title: normTitle(pan.title),
        tmux: typeof pan.tmux === "string" && pan.tmux ? pan.tmux : null,
        panes: normList(pan.panes, PANE_LIMIT),
        layout: pan.layout && typeof pan.layout === "object" ? (pan.layout as PaneLayoutNode) : null,
        zoom: typeof pan.zoom === "string" && pan.zoom ? pan.zoom : null,
        focus: typeof pan.focus === "string" && pan.focus ? pan.focus : null,
        shell: normShell(pan.shell),
        view_id: normViewId(pan.view_id),
      }));
      if (panels.length === 2) break;
    }
    if (panels.length === 0) continue;
    const split = panels.length === 2 && tab.split && typeof tab.split === "object"
      ? normSplit(tab.split as WorkspaceSplit)
      : null;
    tabs.push({
      tab_id: normTabId(tab.tab_id), title: normTitle(tab.title), split, panels,
      ...(tab.collapsed === true ? { collapsed: true } : {}),
    });
  }
  if (tabs.length === 0) return null;
  const active = typeof r.active === "number" && Number.isInteger(r.active) && r.active >= 0 && r.active < tabs.length
    ? r.active : null;
  return { v: WORKSPACE_TABS_VERSION, tabs, active, saved_at: typeof r.saved_at === "number" ? r.saved_at : 0 };
}

/** 存档 → 旧形状。降级兼容：旧版本只认 sessions 域，照旧能读出主机清单与每台
 *  主机的第一份组合；新版本自己不再读它（结构以 tabs 域为准）。 */
export function legacySessionsOf(tabs: WorkspaceTab[]): LegacySessions {
  const last: string[] = [];
  const panes: HostPaneCombo[] = [];
  for (const tab of tabs) {
    for (const p of tab.panels) {
      if (!last.includes(p.host_id)) last.push(p.host_id);
      // 面板组合只收 SSH 且真在用面板的会话（与旧写入口径一致）
      if (p.host_id === "local") continue;
      if (p.panes.length === 0 && !p.tmux) continue;
      panes.push({ host_id: p.host_id, sessions: p.panes, attached: p.tmux, layout: p.layout ?? null });
    }
  }
  return { last, panes };
}

/** 旧形状 → 存档（升级前的库、或新版本从没武装过时盘上只有 sessions 域）。
 *  每台主机的每份组合各成一张单面板标签；没有组合的主机一张普通标签。
 *  旧形状不记跨主机的标签序与分屏，这里无从恢复。主机清单为空 = 上次全部
 *  关闭，回 null（入口不出现）。 */
export function legacyTabs(sessions: unknown): WorkspaceTabs | null {
  if (!sessions || typeof sessions !== "object") return null;
  const sp = sessions as { last?: unknown; panes?: unknown };
  const hosts = normList(sp.last, 256);
  if (hosts.length === 0) return null;
  const combos = (Array.isArray(sp.panes) ? sp.panes : []) as Array<Record<string, unknown>>;
  const tabs: WorkspaceTab[] = [];
  for (const hostId of hosts) {
    const mine = combos.filter((c) => c?.host_id === hostId);
    if (mine.length === 0) {
      tabs.push({ title: null, split: null, panels: [{ host_id: hostId, title: null, tmux: null, panes: [], layout: null, zoom: null, focus: null }] });
      continue;
    }
    for (const c of mine) {
      const layout = c.layout && typeof c.layout === "object" ? (c.layout as PaneLayoutNode) : null;
      tabs.push({
        title: null,
        split: null,
        panels: [{
          host_id: hostId,
          title: null,
          tmux: typeof c.attached === "string" && c.attached ? c.attached : null,
          panes: normList(c.sessions, PANE_LIMIT),
          layout,
          zoom: null,
          focus: null,
        }],
      });
    }
  }
  return { v: WORKSPACE_TABS_VERSION, tabs, active: null, saved_at: 0 };
}
