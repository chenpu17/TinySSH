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
  /** 标签键（`s:<sid>` / `g:<gid>`）→ 标签 id。标签身份跨重启不变：分屏并入/退出
   *  只改标签的键，身份跟着「这张标签」走（见 reconcileTabIds 的迁移规则）。 */
  tabIds: Record<string, string>;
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
  return { groups: [], tabIds: {}, names: {}, order: [], entries: [], seq: 0, viewIds: {} };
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

/** 标签条条目的键（与 deriveTabEntries 的 key 同口径） */
export const tabKeyOfSid = (sid: string): string => `s:${sid}`;
export const tabKeyOfGroup = (gid: string): string => `g:${gid}`;

let tabSeq = 0;
/** 新标签 id：取法与 newViewId 相同（crypto.randomUUID，旧 WebView 退回时间戳尾巴）。 */
export function newTabId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c && typeof c.randomUUID === "function") return `t-${c.randomUUID()}`;
  tabSeq += 1;
  return `t-${Date.now().toString(36)}-${tabSeq.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 给标签键确定 id：恢复计划带来的 wanted 优先（事务重试不能换 identity），其次沿用
 *  已记的，最后新生成——首次采集时补上。 */
export function adoptTabId(st: TabState, key: string, wanted?: string | null): string {
  const id = (wanted && wanted.trim()) || st.tabIds[key] || newTabId();
  st.tabIds[key] = id;
  return id;
}

export function forgetTabId(st: TabState, key: string): void {
  delete st.tabIds[key];
}

/** 分屏组结构变了以后，把标签身份迁到新键上。规则（设计文档 §5.4）：
 *  - 并入：组标签继承「持有这张标签」的单标签身份——主格优先，主格没有（尚未采集
 *    过）取副格；被并入的另几张单标签随并入结束，身份不复用。
 *  - 解散：身份留给幸存的单标签成员——主格优先（组标签以主格为锚）；退出分屏两格
 *    都幸存时，主格继承、副格成为新标签（下次采集生成新 id）。
 *  - 现任组内成员不再占标签条，它们的单标签键清掉（避免旧 id 日后被误用）。
 *  只在 commitSplitGroups 调用；没有结构变化时是清理型空操作。
 *  成员死亡不是结构动作：关会话/后端剪除前，调用方先知道谁还活着，把组身份
 *  交给幸存者（主格可能正是死掉的那个），再让这里做普通解散。 */
export function reconcileTabIds(st: TabState, prev: SplitGroup[], next: SplitGroup[]): void {
  const prevIds = new Set(prev.map((g) => g.id));
  const nextIds = new Set(next.map((g) => g.id));
  const added = next.filter((g) => !prevIds.has(g.id));
  const gone = prev.filter((g) => !nextIds.has(g.id));
  const memberOf = new Set<string>();
  for (const g of next) { memberOf.add(g.main); memberOf.add(g.second); }

  // 先记下新组的继承来源再清成员键
  const inherits: Array<[string, string]> = [];
  for (const g of added) {
    const id = st.tabIds[tabKeyOfSid(g.main)] ?? st.tabIds[tabKeyOfSid(g.second)];
    if (id) inherits.push([tabKeyOfGroup(g.id), id]);
  }
  for (const g of gone) {
    const id = st.tabIds[tabKeyOfGroup(g.id)];
    delete st.tabIds[tabKeyOfGroup(g.id)];
    if (!id) continue;
    const survivors = [g.main, g.second].filter((sid) => !memberOf.has(sid));
    if (survivors.length === 0) continue;
    const heir = survivors.includes(g.main) ? g.main : survivors[0];
    st.tabIds[tabKeyOfSid(heir)] = id;
  }
  for (const sid of memberOf) delete st.tabIds[tabKeyOfSid(sid)];
  for (const [key, id] of inherits) st.tabIds[key] = id;
}
