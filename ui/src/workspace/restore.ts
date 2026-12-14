// 恢复计划（纯函数）：把「恢复什么」先算成一个与建连、DOM 无关的计划，App 里的
// 恢复事务只负责照计划执行。两个入口的差别全部收在这里：
//  - planSceneRestore     「恢复上次现场」：成员以退出快照为准（按钮上的条数就是
//                         它），结构向工作空间存档借——分屏的另一半、布局树、缩放、
//                         焦点、标签序。
//  - planWorkspaceRestore 「重连上次会话」：结构以工作空间存档为准，不带滚回内容。
// 除纯模块 archive.ts 外只 `import type`：ui/test/workspace-model.cjs 用 typescript
// 转译后直接跑，带运行时依赖的 import 会断。
import type {
  PaneLayoutNode, RestoreEntry, WorkspacePanel, WorkspaceSplit, WorkspaceTab, WorkspaceTabs,
} from "../adapter/wire";
import { PANE_LIMIT, WORKSPACE_TABS_VERSION } from "./archive";

export interface RestorePanelSpec {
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
  /** 本机面板建会话时选的 shell 路径；null = 默认解析/非本机（恢复时原样新开） */
  shell: string | null;
  /** 面板主视图的稳定 id；null = 无（旧存档/旧前端，认领退回结构签名） */
  viewId: string | null;
  /** 退出快照（「恢复上次现场」才有）；null = 只恢复结构 */
  content: RestoreEntry | null;
}
export interface RestoreTabSpec {
  /** 标签身份：存档带回的 tabId；null = 旧存档（恢复后新生成） */
  tabId: string | null;
  /** 分屏标签的组名；单面板标签恒 null（自定名落在面板上） */
  title: string | null;
  split: WorkspaceSplit | null;
  /** 1–2 个面板；[0] 是分屏的主格 */
  panels: RestorePanelSpec[];
  /** 收纳（暂不关注）：恢复后仍是短胶囊；缺省 = 未收纳（旧档天然兼容） */
  collapsed: boolean;
}
export interface RestorePlan {
  /** 标签按恢复后的次序 */
  tabs: RestoreTabSpec[];
  /** 活动标签下标；null = 退回「最后一个连上的」 */
  active: number | null;
}

const title_ = (s: unknown): string | null => (typeof s === "string" && s.trim()) || null;
/** 身份字段归一：trim、截 64（与 archive.ts 的写入口径一致） */
const id_ = (s: unknown): string | null =>
  typeof s === "string" && s.trim() ? Array.from(s.trim()).slice(0, 64).join("") : null;
/** 快照与存档算同一时刻的容差：受控退出时存档先冲刷、快照随后由核心采集，
 *  两者相差「会话收口」的时长（核心侧有数秒到十余秒的预算）。超出即认为来自
 *  不同的运行，不能互相作证。 */
const SAME_RUN_SLACK_MS = 120_000;

function fromEntry(e: RestoreEntry): RestorePanelSpec {
  return {
    hostId: e.host_id,
    persistent: e.persistent,
    title: title_(e.tab_name),
    tmux: e.tmux_session ?? null,
    panes: (Array.isArray(e.tmux_panes) ? e.tmux_panes : []).slice(0, PANE_LIMIT),
    layout: null,
    zoom: null,
    focus: null,
    shell: e.local_shell ?? null,
    viewId: e.view_id ?? null,
    content: e,
  };
}
function fromPanel(p: WorkspacePanel): RestorePanelSpec {
  return {
    hostId: p.host_id,
    persistent: p.persistent,
    title: title_(p.title),
    tmux: p.tmux ?? null,
    panes: [...(p.panes ?? [])],
    layout: p.layout ?? null,
    zoom: p.zoom ?? null,
    focus: p.focus ?? null,
    shell: p.shell ?? null,
    viewId: p.view_id ?? null,
    content: null,
  };
}
/** 快照条目认领了存档面板：结构取存档（它至少与快照一样新），内容取快照。 */
function fromClaimed(tab: WorkspaceTab, pi: number, e: RestoreEntry): RestorePanelSpec {
  const p = fromPanel(tab.panels[pi]);
  // 结构的 shell 取存档（它至少与快照一样新）；旧存档没有这个字段时退回快照带的。
  // 视图 id 同理：存档优先，旧存档缺字段时沿用快照身份（下次退出起存档就有 id 了）。
  return {
    ...p,
    title: effTitle(tab, pi) ?? title_(e.tab_name),
    shell: p.shell ?? e.local_shell ?? null,
    viewId: p.viewId ?? e.view_id ?? null,
    content: e,
  };
}

/** 存档里一个面板的有效自定名：分屏成员取自己的；单面板标签取标签名。 */
const effTitle = (tab: WorkspaceTab, pi: number): string | null =>
  title_(tab.panels[pi].title) ?? (tab.split ? null : title_(tab.title));
/** 结构签名：主机 + 主视图接着的 tmux 会话 + 格子序 + 有效自定名 + 本机 shell。
 *  shell 进签名是为了同主机的两张本机标签各用各的 shell 时，即使手拖过标签序，
 *  快照条目也能认回自己那张（否则同为「无 tmux、无格子、未改名」，签名全等）。 */
const sig = (x: { host_id: string; tmux?: string | null; panes?: string[]; title?: string | null; shell?: string | null }) =>
  JSON.stringify([x.host_id, x.tmux ?? null, x.panes ?? [], title_(x.title), x.shell ?? null]);
const sigOfPanel = (tab: WorkspaceTab, pi: number) =>
  sig({ host_id: tab.panels[pi].host_id, tmux: tab.panels[pi].tmux, panes: tab.panels[pi].panes, title: effTitle(tab, pi), shell: tab.panels[pi].shell });
const sigOfEntry = (e: RestoreEntry) =>
  sig({ host_id: e.host_id, tmux: e.tmux_session, panes: e.tmux_panes, title: e.tab_name, shell: e.local_shell });
/** 宽松匹配：主机、主视图接着的会话、本机 shell 都相容（自定名或格子有出入）。
 *  shell 只在两边都有值时要求相等——升级前的旧存档没有这个字段，不能因此拒认；
 *  两边都有且不同则是另一个本机标签（各用各的 shell），不许张冠李戴。 */
const loose = (p: WorkspacePanel, e: RestoreEntry) =>
  p.host_id === e.host_id && (p.tmux ?? null) === (e.tmux_session ?? null)
  && (!p.shell || !e.local_shell || p.shell === e.local_shell);

const latestEntryMs = (entries: RestoreEntry[]): number => {
  let max = 0;
  for (const e of entries) {
    const ms = Date.parse(e.saved_at);
    if (Number.isFinite(ms) && ms > max) max = ms;
  }
  return max;
};

/** 「恢复上次现场」的计划。每条快照恰好对应一个面板（按钮上的条数不变）：
 *  - 存档与快照是同一次运行（受控退出）：快照条目在存档里认领面板——先按结构签名
 *    全等，再按「主机 + 主视图会话」宽松匹配；被认领的标签整张恢复（分屏的另一半
 *    即使没有快照也照建，只是不回填滚回）。认不到的条目按自己带的形状恢复成普通标签。
 *  - 存档比快照旧得多（中间那次运行没武装，只有自动本机）：存档不作证，条目各成标签。
 *  - 没有存档：同上。 */
export function planSceneRestore(arch: WorkspaceTabs | null, entries: RestoreEntry[]): RestorePlan {
  const alone = (): RestorePlan => ({
    tabs: entries.map((e) => ({ tabId: null, title: null, split: null, panels: [fromEntry(e)], collapsed: false })),
    active: null,
  });
  if (!arch || arch.v !== WORKSPACE_TABS_VERSION || arch.tabs.length === 0) return alone();
  const newest = latestEntryMs(entries);
  if (newest > 0 && newest - (arch.saved_at ?? 0) > SAME_RUN_SLACK_MS) return alone();

  // 每张存档标签：面板下标 → 认领它的快照条目
  const claims: Array<Map<number, RestoreEntry>> = arch.tabs.map(() => new Map());
  const matched = new Set<RestoreEntry>();
  // 一条快照只认一个面板：同主机的分屏两半可能签名全等（都是未改名的纯 shell），
  // 若不在此停手，一条条目会占掉两个面板，另一半的条目被挤成额外标签——结构变多。
  const sameRemote = (p: WorkspacePanel, e: RestoreEntry) =>
    (p.persistent ?? []).join("/") === (e.persistent ?? []).join("/");
  const take = (e: RestoreEntry, strict: boolean) => {
    const want = sigOfEntry(e);
    for (let ti = 0; ti < arch.tabs.length; ti++) {
      for (let pi = 0; pi < arch.tabs[ti].panels.length; pi++) {
        if (claims[ti].has(pi) || !sameRemote(arch.tabs[ti].panels[pi], e)) continue;
        const hit = sigOfPanel(arch.tabs[ti], pi) === want || (!strict && loose(arch.tabs[ti].panels[pi], e));
        if (hit) { claims[ti].set(pi, e); matched.add(e); return; }
      }
    }
  };
  // 身份优先：两边都有 view_id 且相等（主机也须相同，防跨运行脏档撞 id）就是同一个
  // 面板——同主机分屏两半签名全等时，结构签名认不出谁是谁，只有 id 认得出。
  const takeByIdentity = (e: RestoreEntry) => {
    if (!e.view_id) return;
    for (let ti = 0; ti < arch.tabs.length; ti++) {
      for (let pi = 0; pi < arch.tabs[ti].panels.length; pi++) {
        const p = arch.tabs[ti].panels[pi];
        if (!sameRemote(p, e) || claims[ti].has(pi) || p.view_id !== e.view_id || p.host_id !== e.host_id) continue;
        claims[ti].set(pi, e);
        matched.add(e);
        return;
      }
    }
  };
  // 第一遍按身份、第二遍全等（两个同主机、同形状的标签各认各的条目）、最后才放宽；
  // 身份认不到的条目仍走结构签名——旧存档/旧快照没有 id 的路径不变。
  for (const e of entries) takeByIdentity(e);
  for (const e of entries) if (!matched.has(e)) take(e, true);
  for (const e of entries) if (!matched.has(e)) take(e, false);

  const tabs: RestoreTabSpec[] = [];
  let active: number | null = null;
  arch.tabs.forEach((tab, ti) => {
    if (claims[ti].size === 0) return;
    const panels = tab.panels.map((_, pi) => {
      const e = claims[ti].get(pi);
      return e ? fromClaimed(tab, pi, e) : fromPanel(tab.panels[pi]);
    });
    const split = tab.split && panels.length === 2 ? tab.split : null;
    const tabTitle = title_(tab.title);
    if (!split) {
      // 单面板标签：自定名落在面板上（标签没有自己的名字）
      panels[0] = { ...panels[0], title: panels[0].title ?? tabTitle };
    }
    if (arch.active === ti) active = tabs.length;
    tabs.push({ tabId: id_(tab.tab_id), title: split ? tabTitle : null, split, panels, collapsed: tab.collapsed === true });
  });
  for (const e of entries) if (!matched.has(e)) tabs.push({ tabId: null, title: null, split: null, panels: [fromEntry(e)], collapsed: false });
  return { tabs, active };
}

/** 「重连上次会话」的计划：照存档逐标签重建，不带内容。没有可恢复的结构回 null。 */
export function planWorkspaceRestore(arch: WorkspaceTabs | null): RestorePlan | null {
  if (!arch || arch.v !== WORKSPACE_TABS_VERSION || arch.tabs.length === 0) return null;
  const tabs = arch.tabs.map((tab): RestoreTabSpec => {
    const panels = tab.panels.map(fromPanel);
    const split = tab.split && panels.length === 2 ? tab.split : null;
    const tabTitle = title_(tab.title);
    if (!split) panels[0] = { ...panels[0], title: panels[0].title ?? tabTitle };
    return { tabId: id_(tab.tab_id), title: split ? tabTitle : null, split, panels, collapsed: tab.collapsed === true };
  });
  return { tabs, active: arch.active ?? null };
}

/** 计划里的面板总数（遮罩进度的分母）。 */
export function planPanelCount(plan: RestorePlan): number {
  return plan.tabs.reduce((n, tab) => n + tab.panels.length, 0);
}

function primaryPanel(tab: RestoreTabSpec) {
  return tab.panels[tab.split && (tab.split.maximized ?? tab.split.focus) === "second" ? 1 : 0];
}

// 恢复组内焦点，原目标失效时仍保留能够显示的另一格。
export function restoredPanel(tab: RestoreTabSpec, live: (panel: RestorePanelSpec) => boolean) {
  const primary = primaryPanel(tab);
  return primary && live(primary) ? primary : tab.panels.find(live);
}

// 组内可见面板与整个窗口的键盘目标分开选。按主机时，失效目标只可回退到
// 同一台主机。无可用面板时返回这台主机的空态，避免把输入导向另一台服务器。
export function restoreDestination(
  plan: RestorePlan, live: (p: RestorePanelSpec) => boolean,
  visits: readonly {host: string; tab: string}[] | null,
) {
  const wanted = plan.active === null ? undefined : plan.tabs[plan.active];
  const primary = wanted && primaryPanel(wanted);
  if (visits && primary && !live(primary)) {
    const host = primary.hostId;
    const candidates = new Map<string, RestorePanelSpec>();
    let first: RestorePanelSpec | undefined;
    for (const tab of plan.tabs) {
      const panel = tab.panels.find(p => p.hostId === host && live(p));
      if (!panel) continue;
      first ??= panel;
      if (tab.tabId) candidates.set(tab.tabId, panel);
    }
    const recent = visits.find(v => v.host === host && candidates.has(v.tab));
    return { panel: recent ? candidates.get(recent.tab) : first, emptyHost: first ? null : host };
  }
  const tab = wanted?.panels.some(live) ? wanted : [...plan.tabs].reverse().find(t => t.panels.some(live));
  return { panel: tab && restoredPanel(tab, live), emptyHost: null };
}
