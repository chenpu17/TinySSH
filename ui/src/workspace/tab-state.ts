// 标签（Tab）的结构：分屏组、自定名、手拖顺序，以及由「会话表 × 分屏组」派生出的
// 标签条条目。设计文档 §5.1 的 Tab 字段在运行态的样子。
//
// Stage 2 的第二刀：这些账原先散在 App.tsx 的四个 ref 里（splitGroupsRef /
// splitGroupSeqRef / tabNamesRef / tabOrderRef / tabEntriesRef），各写各的。收成一个
// 对象后只有一个存放处——语义与原先逐字段相同，React state 仍是渲染真源，这个对象是
// 同一份数据的 ref 镜像（供回调与节拍定时器读最新值），App 用 useRef 持有它。
//
// 只放结构。tmux 绑定与客户端身份归核心（Stage B，`tmux_view.rs`）；面板的布局树、
// 最大化与落焦在 `view-state.ts` 的 ViewState。
import type { SessionInfo } from "../adapter/wire";
import type { SplitGroup } from "../app-data";

/** 标签条条目（一组一标签，Termius 式）：独立会话=一个标签；分屏组=一个组标签，
 *  成员不再单独占位。组标签落在该组最早成员在 sessions 中的位置——拖拽重排后
 *  组内成员被摊平成相邻项（见 App.tsx 的 reorderTabEntries），位置即为条目序。 */
export type TabEntry =
  | { key: string; kind: "session"; session: SessionInfo }
  | { key: string; kind: "group"; group: SplitGroup; members: SessionInfo[] };

export function deriveTabEntries(sessions: SessionInfo[], groups: SplitGroup[]): TabEntry[] {
  const bySid = new Map(sessions.map((s) => [s.id, s] as const));
  const groupOfSid = new Map<string, SplitGroup>();
  for (const g of groups) { groupOfSid.set(g.main, g); groupOfSid.set(g.second, g); }
  const seen = new Set<string>();
  const out: TabEntry[] = [];
  for (const s of sessions) {
    const g = groupOfSid.get(s.id);
    if (!g) { out.push({ key: `s:${s.id}`, kind: "session", session: s }); continue; }
    if (seen.has(g.id)) continue;
    seen.add(g.id);
    const members = [g.main, g.second]
      .map((id) => bySid.get(id))
      .filter((m): m is SessionInfo => !!m);
    out.push({ key: `g:${g.id}`, kind: "group", group: g, members });
  }
  return out;
}

export interface TabState {
  /** 分屏组（结构）：一个 session 至多属于一个组 */
  groups: SplitGroup[];
  /** 会话 sid → 自定标签名；后端也记一份（快照带名，同生同灭） */
  names: Record<string, string>;
  /** 会话 sid → 视图 id（面板主视图的稳定身份）。这是「结构」而非展示态：工作空间
   *  存档按它把面板与退出快照对齐，恢复后回填到新会话；后端也记一份（快照带 id，
   *  同生同灭——同主机分屏两半结构签名全等时，只有身份能区分谁是谁）。 */
  viewIds: Record<string, string>;
  /** 手拖出来的标签序（组内成员摊平成相邻 id）；空 = 沿用会话表顺序 */
  order: string[];
  /** 由会话表与分屏组派生的标签条条目（渲染期同步，供节拍定时器读最新值） */
  entries: TabEntry[];
  /** 分屏组 id 的自增序号（`sg-${seq}`） */
  seq: number;
}

export function createTabState(): TabState {
  return { groups: [], names: {}, order: [], entries: [], seq: 0, viewIds: {} };
}

let viewSeq = 0;
/** 新视图 id：优先 crypto.randomUUID；旧 WebView/纯模块测试无此 API 时退回
 *  时间戳 + 自增 + 随机尾巴（同一进程内不重复即可——id 只在本机存档与快照间对齐）。 */
export function newViewId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c && typeof c.randomUUID === "function") return `v-${c.randomUUID()}`;
  viewSeq += 1;
  return `v-${Date.now().toString(36)}-${viewSeq.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 给会话确定视图 id 并记入结构域：恢复计划的 wanted 优先（新建的 sid 本就缺席，
 *  但事务重试同一面板时不能换 identity），其次沿用已记的，最后新生成。 */
export function adoptViewId(st: TabState, sid: string, wanted?: string | null): string {
  const id = (wanted && wanted.trim()) || st.viewIds[sid] || newViewId();
  st.viewIds[sid] = id;
  return id;
}

/** 会话已关闭：身份跟着消失（id 不复用；不删只是长期运行的一点内存）。 */
export function forgetViewId(st: TabState, sid: string): void {
  delete st.viewIds[sid];
}
