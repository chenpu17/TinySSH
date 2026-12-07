// WebView 重载后的标签现场回填（纯函数）。
//
// macOS 上 WKWebView 的 Web 内容进程被系统回收（长时间运行后的内存压力）时，
// Tauri 会自动 `webview.reload()`：Rust 侧会话全部还在，前端内存态（自定名、
// 标签序、收纳、视图身份）却随页面一起丢了。重建标签时若只按 `list_sessions`
// 的创建序与 host_name 出条目，用户改过的名字会变回原始主机名、顺序也回到创建
// 序——这就是 v1.1.1 反馈的「用久了胶囊标签名字与顺序偶尔出错」。
//
// 回填只用**身份**认领：活会话句柄的 view_id（建连时 `set_view_id` 同步、随列表
// 下发）与工作空间存档面板的 view_id 相等即同一条。不做结构宽松匹配——存档可能
// 来自上一次运行（本运行从未武装），按主机/形状猜会把别的会话的名字张冠李戴；
// 身份认不到就退回句柄的 tab_name（名字对、顺序按创建序），不猜。
//
// 只 `import type` 与 archive.ts 的一个版本常量：ui/test/workspace-model.cjs
// 转译后直接跑。
import type { SessionInfo, WorkspaceTabs } from "../adapter/wire";
import { WORKSPACE_TABS_VERSION } from "./archive";

export interface RehydratedTab {
  sid: string;
  /** 回填的自定名；null = 未改名/认不出（展示回落 host_name） */
  title: string | null;
  /** 存档里的标签身份；null = 新生成（认领不到/分屏副格） */
  tabId: string | null;
  /** 收纳态（存档里该标签 collapsed=true；分屏标签的两个成员都继承） */
  collapsed: boolean;
}

export interface LiveRehydratePlan {
  /** 每个在册会话恰好一条，按标签条顺序：存档认领的按存档序在前，其余按入参序接后 */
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
      for (const p of tab.panels) {
        const s = byView.get(id_(p.view_id) ?? "");
        if (!s || used.has(s.id) || s.host_id !== p.host_id) continue;
        used.add(s.id);
        matched++;
        // 句柄的 tab_name 比存档新（每次改名立刻同步；存档按结构变更防抖落盘），
        // 优先用它；分屏标签的组名不是成员名——成员名在各自面板上。
        const title = title_(s.tab_name)
          ?? title_(p.title)
          ?? (tab.split ? null : title_(tab.title))
          ?? null;
        tabs.push({ sid: s.id, title, tabId, collapsed: tab.collapsed === true });
        // 标签身份只给这张存档标签的第一个幸存面板（分屏副格恢复后是另一张标签）
        if (tabId) { takenIds.add(tabId); tabId = null; }
      }
    }
  }
  for (const s of live) {
    if (used.has(s.id)) continue;
    tabs.push({ sid: s.id, title: title_(s.tab_name), tabId: null, collapsed: false });
  }
  return { tabs, matched };
}
