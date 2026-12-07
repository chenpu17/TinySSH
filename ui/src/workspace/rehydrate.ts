// WebView 重载后的标签现场回填（纯函数）。
//
// macOS 上 WKWebView 的 Web 内容进程被系统回收（长时间运行后的内存压力）时，
// Tauri 会自动 `webview.reload()`（Windows/Linux 的 F5/Ctrl+R、渲染进程崩溃恢复、
// Android Activity 重建同理）：Rust 侧会话全部还在，前端内存态（自定名、标签序、
// 收纳、分屏组、视图身份）却随页面一起丢了。重建标签时若只按 `list_sessions`
// 的创建序与 host_name 出条目，用户改过的名字会变回原始主机名、顺序回到创建序、
// 分屏组合拆成一格一张标签——这就是 v1.1.1 反馈的「用久了胶囊标签名字与顺序
// 偶尔出错」以及同一现场的分屏散架。
//
// 回填只用**身份**认领：活会话句柄的 view_id（建连时 `set_view_id` 同步、随列表
// 下发）与工作空间存档面板的 view_id 相等即同一条。不做结构宽松匹配——存档可能
// 来自上一次运行（本运行从未武装），按主机/形状猜会把别的会话的名字张冠李戴；
// 身份认不到就退回句柄的 tab_name（名字对、顺序按创建序），不猜。
//
// 分屏组同样是前端内存态，但存档里有整组（方向/占比/最大化/落焦/组名），两个
// 面板都按身份认回时整组重建；只认回一半时按存档恢复事务的同一口径降级为
// 单格标签（不虚构缺失的另一格）。
//
// 只 `import type` 与 archive.ts 的一个版本常量：ui/test/workspace-model.cjs
// 转译后直接跑。
import type { SessionInfo, WorkspaceSplit, WorkspaceTabs } from "../adapter/wire";
import type { SplitDir } from "../app-data";
import { WORKSPACE_TABS_VERSION } from "./archive";

export interface RehydratedGroup {
  main: string;
  second: string;
  dir: SplitDir;
  frac: number;
  maximized: "main" | "second" | null;
  /** 存档里的落焦格（面板主/副） */
  focus: "main" | "second" | null;
  /** 组名（存档标签标题）；null = 自动命名 */
  name: string | null;
  /** 两格的成员与自定名（null = 未改名，展示回落 host_name） */
  members: Array<{ sid: string; title: string | null }>;
}

export type RehydratedTab =
  | {
    kind: "session";
    sid: string;
    /** 回填的自定名；null = 未改名/认不出（展示回落 host_name） */
    title: string | null;
    /** 存档里的标签身份；null = 新生成（认领不到/分屏副格） */
    tabId: string | null;
    /** 收纳态（存档里该标签 collapsed=true；分屏只认回一半时两格都继承） */
    collapsed: boolean;
  }
  | {
    kind: "group";
    group: RehydratedGroup;
    /** 存档里的标签身份（分屏标签是一张组标签）；null = 新生成 */
    tabId: string | null;
    collapsed: boolean;
  };

export interface LiveRehydratePlan {
  /** 标签条顺序：存档认领的按存档序在前，其余按入参序接后 */
  tabs: RehydratedTab[];
  /** 按身份认领到的存档面板数。0 = 存档来自别的运行（或没有），调用方不得据此武装
   *  存档——否则会把上一轮的现场结构覆盖成只剩当前活会话的空壳 */
  matched: number;
}

/** trim、截 64（与 archive.ts 的写入口径一致） */
const id_ = (s: unknown): string | null =>
  typeof s === "string" && s.trim() ? Array.from(s.trim()).slice(0, 64).join("") : null;
const title_ = (s: unknown): string | null =>
  typeof s === "string" && s.trim() ? Array.from(s.trim()).slice(0, 120).join("") : null;
/** 与 app-data 的 SPLIT_FRAC_MIN/MAX 同值；archive.ts 的出口已夹取，这里防御脏档 */
const FRAC_MIN = 0.2;
const FRAC_MAX = 0.8;
const normSplit = (s: WorkspaceSplit): {
  dir: SplitDir;
  frac: number;
  maximized: "main" | "second" | null;
  focus: "main" | "second" | null;
} => {
  const slot = (v: unknown): "main" | "second" | null => (v === "main" || v === "second" ? v : null);
  return {
    dir: s.dir === "tb" ? "tb" : "lr",
    frac: typeof s.frac === "number" && s.frac >= FRAC_MIN && s.frac <= FRAC_MAX ? s.frac : 0.5,
    maximized: slot(s.maximized),
    focus: slot(s.focus),
  };
};

export function planLiveRehydrate(arch: WorkspaceTabs | null, live: SessionInfo[]): LiveRehydratePlan {
  const byView = new Map<string, SessionInfo>();
  for (const s of live) {
    const vid = id_(s.view_id);
    if (vid && !byView.has(vid)) byView.set(vid, s);
  }
  const used = new Set<string>();
  const takenIds = new Set<string>();
  const tabs: RehydratedTab[] = [];
  let matched = 0;
  if (arch && arch.v === WORKSPACE_TABS_VERSION) {
    for (const tab of arch.tabs) {
      let tabId = id_(tab.tab_id);
      if (tabId && takenIds.has(tabId)) tabId = null;
      const claim = (): string | null => {
        const id = tabId;
        if (id) takenIds.add(id);
        tabId = null;
        return id;
      };
      // 先按面板序（主、副）收集认领成功的活会话；主机不符不认（跨运行脏档撞 id）
      const hits: Array<{ s: SessionInfo; title: string | null }> = [];
      for (const p of tab.panels) {
        const s = byView.get(id_(p.view_id) ?? "");
        if (!s || used.has(s.id) || s.host_id !== p.host_id) continue;
        // 句柄的 tab_name 比存档新（每次改名立刻同步；存档按结构变更防抖落盘），
        // 优先用它；面板名托底，单格标签再退到标签标题。
        hits.push({ s, title: title_(s.tab_name) ?? title_(p.title) });
      }
      if (hits.length === 0) continue;
      for (const h of hits) used.add(h.s.id);
      matched += hits.length;
      if (tab.split && tab.panels.length === 2 && hits.length === 2) {
        const [a, b] = hits;
        const split = normSplit(tab.split);
        tabs.push({
          kind: "group",
          tabId: claim(),
          collapsed: tab.collapsed === true,
          group: {
            main: a.s.id,
            second: b.s.id,
            dir: split.dir,
            frac: split.frac,
            maximized: split.maximized,
            focus: split.focus,
            // 分屏标签的标题就是组名；成员名在各自面板上，组名不冒充成员名
            name: title_(tab.title),
            members: [
              { sid: a.s.id, title: a.title },
              { sid: b.s.id, title: b.title },
            ],
          },
        });
        continue;
      }
      // 单格标签，或分屏只认回一半：每格一张标签（与恢复事务的降级口径一致）
      for (const h of hits) {
        tabs.push({
          kind: "session",
          sid: h.s.id,
          title: h.title ?? (tab.split ? null : title_(tab.title)),
          tabId: claim(),
          collapsed: tab.collapsed === true,
        });
      }
    }
  }
  for (const s of live) {
    if (used.has(s.id)) continue;
    tabs.push({ kind: "session", sid: s.id, title: title_(s.tab_name), tabId: null, collapsed: false });
  }
  return { tabs, matched };
}
