// 标签（Tab）的结构：实体表、分屏组、自定名，以及标签条条目。设计文档 §5.1 的 Tab
// 在运行态的样子。
//
// Stage 2 的第二刀：这些账原先散在 App.tsx 的四个 ref 里（splitGroupsRef /
// splitGroupSeqRef / tabNamesRef / tabOrderRef / tabEntriesRef），各写各的。收成一个
// 对象后只有一个存放处——语义与原先逐字段相同，React state 仍是渲染真源，这个对象是
// 同一份数据的 ref 镜像（供回调与节拍定时器读最新值），App 用 useRef 持有它。
//
// 第三刀（标签实体）：标签不再由「会话表 × 分屏组」临时派生、身份记在派生键上，而是
// 有实体表 `tabs`——每张标签一个 `{id, kind, ref}`，数组顺序就是标签条顺序。分屏结构
// 变化时迁移的是实体本身（并入：主格实体变成组实体；解散：组实体变回主格实体），身份
// 跟着「这张标签」走，不再靠键的搬运。会话/分屏组只是实体指向的对象。
//
// 只放结构。tmux 绑定与客户端身份归核心（Stage B，`tmux_view.rs`）；面板的布局树、
// 最大化与落焦在 `view-state.ts` 的 ViewState。
import type { SessionInfo } from "../adapter/wire";
import type { SplitGroup } from "../app-data";

/** 一张标签的实体：身份与挂接对象。`ref` 是会话 sid（单标签）或分屏组 id（组标签）。 */
export interface TabEntity {
  /** 标签身份 tabId：新建时生成，跨重启不变（并入/解散时跟着「这张标签」走） */
  id: string;
  kind: "session" | "group";
  ref: string;
  /** 收纳（暂不关注）：胶囊缩短并稳定排到标签条右侧；会话照常在线，
   *  点击仍可打开视图。跟着实体走，并入/解散时随身份迁移；缺省 = 未收纳。 */
  collapsed?: boolean;
}

/** 标签条条目（一组一标签，Termius 式）：独立会话=一个标签；分屏组=一个组标签，
 *  成员不再单独占位。条目顺序来自实体表（`TabState.tabs`）。 */
export type TabEntry =
  | { key: string; tabId: string; kind: "session"; session: SessionInfo; collapsed: boolean }
  | { key: string; tabId: string; kind: "group"; group: SplitGroup; members: SessionInfo[]; collapsed: boolean };

/** 标签条条目的键（与实体口径一致）：结构键，拖拽/落点提示用；身份看 `tabId`。 */
export const tabKeyOfSid = (sid: string): string => `s:${sid}`;
export const tabKeyOfGroup = (gid: string): string => `g:${gid}`;

/** 按实体表把「当前该显示的标签」摆出来：实体指向的会话/分屏组还在才出现。 */
export function deriveTabEntries(sessions: SessionInfo[], groups: SplitGroup[], tabs: TabEntity[]): TabEntry[] {
  const bySid = new Map(sessions.map((s) => [s.id, s] as const));
  const byGid = new Map(groups.map((g) => [g.id, g] as const));
  const out: TabEntry[] = [];
  for (const e of tabs) {
    if (e.kind === "session") {
      const s = bySid.get(e.ref);
      if (s) out.push({ key: tabKeyOfSid(e.ref), tabId: e.id, kind: "session", session: s, collapsed: e.collapsed === true });
      continue;
    }
    const g = byGid.get(e.ref);
    if (!g) continue;
    const members = [g.main, g.second]
      .map((id) => bySid.get(id))
      .filter((m): m is SessionInfo => !!m);
    if (members.length) out.push({ key: tabKeyOfGroup(g.id), tabId: e.id, kind: "group", group: g, members, collapsed: e.collapsed === true });
  }
  return out;
}

/** 标签条显示序：稳定分区——未收纳保持原序在前，已收纳保持原序在后。
 *  底层实体表仍是唯一顺序真源；展开即回到原来的逻辑位置。 */
export function displayTabEntries(entries: TabEntry[]): TabEntry[] {
  return [...entries.filter((e) => !e.collapsed), ...entries.filter((e) => e.collapsed)];
}

/** 短胶囊上的两个字：按码点取（与存档截断同口径），空名安全返回空串。 */
export function tabShortLabel(label: string): string {
  return Array.from(label.trim()).slice(0, 2).join("");
}

/** 按会话 sid 找它所属的标签实体（分屏成员落到组实体上）。 */
export function tabEntityOfSid(st: TabState, sid: string): TabEntity | null {
  const g = st.groups.find((x) => x.main === sid || x.second === sid);
  return g ? tabEntityOf(st, "group", g.id) : tabEntityOf(st, "session", sid);
}

/** 设置收纳状态；实体不存在返回 false。 */
export function setTabCollapsed(st: TabState, tabId: string, collapsed: boolean): boolean {
  const e = st.tabs.find((x) => x.id === tabId);
  if (!e) return false;
  e.collapsed = collapsed;
  return true;
}

export interface TabState {
  /** 分屏组（结构）：一个 session 至多属于一个组 */
  groups: SplitGroup[];
  /** 标签实体表：顺序即标签条顺序（第三刀；身份不再记在派生键上） */
  tabs: TabEntity[];
  /** 会话 sid → 自定标签名；后端也记一份（快照带名，同生同灭） */
  names: Record<string, string>;
  /** 会话 sid → 视图 id（面板主视图的稳定身份）。这是「结构」而非展示态：工作空间
   *  存档按它把面板与退出快照对齐，恢复后回填到新会话；后端也记一份（快照带 id，
   *  同生同灭——同主机分屏两半结构签名全等时，只有身份能区分谁是谁）。 */
  viewIds: Record<string, string>;
  /** 由实体表与会话/分屏组拼出的标签条条目（渲染期同步，供节拍定时器读最新值） */
  entries: TabEntry[];
  /** 分屏组 id 的自增序号（`sg-${seq}`） */
  seq: number;
}

export function createTabState(): TabState {
  return { groups: [], tabs: [], names: {}, entries: [], seq: 0, viewIds: {} };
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

let tabSeq = 0;
/** 新标签 id：取法与 newViewId 相同（crypto.randomUUID，旧 WebView 退回时间戳尾巴）。 */
export function newTabId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c && typeof c.randomUUID === "function") return `t-${c.randomUUID()}`;
  tabSeq += 1;
  return `t-${Date.now().toString(36)}-${tabSeq.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 实体表里指向某结构的标签；没有返回 null。 */
export function tabEntityOf(st: TabState, kind: TabEntity["kind"], ref: string): TabEntity | null {
  return st.tabs.find((e) => e.kind === kind && e.ref === ref) ?? null;
}

/** 给某个结构确定标签身份：恢复计划带来的 wanted 优先（事务重试不能换 identity），
 *  其次沿用已记的，最后新生成——首次采集时补上。没有实体就先建一个（追加到表尾，
 *  会话/分屏组的自然顺序由 syncTabEntities 摆）。 */
export function adoptTabEntity(st: TabState, kind: TabEntity["kind"], ref: string, wanted?: string | null): string {
  const existing = tabEntityOf(st, kind, ref);
  const id = (wanted && wanted.trim()) || existing?.id || newTabId();
  if (existing) existing.id = id;
  else st.tabs.push({ id, kind, ref });
  return id;
}

/** 结构已消失（会话关闭/组解散）：实体随之忘掉，id 不复用。 */
export function forgetTabEntity(st: TabState, kind: TabEntity["kind"], ref: string): void {
  st.tabs = st.tabs.filter((e) => !(e.kind === kind && e.ref === ref));
}

/** 会话/组按标签条顺序摊平成会话 id 序（组内主格在前）——会话列表的排序口径。 */
export function flattenTabOrder(st: TabState): string[] {
  const out: string[] = [];
  for (const e of st.tabs) {
    if (e.kind === "session") { out.push(e.ref); continue; }
    const g = st.groups.find((x) => x.id === e.ref);
    if (g) out.push(g.main, g.second);
  }
  return out;
}

/** 结构变了以后把实体表对齐到现场：会话/组没了的实体移除，新出现的结构补实体。
 *  只在渲染期调用（App 的 tabEntries memo），顺序：已有实体保持相对序，新实体按会话
 *  表里的位置插入（组看最早成员），与旧「派生 + 手拖序」的口径一致。 */
export function syncTabEntities(st: TabState, sessions: SessionInfo[], groups: SplitGroup[]): void {
  const bySid = new Map(sessions.map((s) => [s.id, s] as const));
  const byGid = new Map(groups.map((g) => [g.id, g] as const));
  const grouped = new Set<string>();
  const groupOfSid = new Map<string, SplitGroup>();
  for (const g of groups) {
    grouped.add(g.main); grouped.add(g.second);
    groupOfSid.set(g.main, g); groupOfSid.set(g.second, g);
  }
  // 会话关闭 / 组解散 / 被并入后不再单独占位
  st.tabs = st.tabs.filter((e) => (e.kind === "session"
    ? bySid.has(e.ref) && !grouped.has(e.ref)
    : byGid.has(e.ref)));
  // 期望的结构（与会话表序一致）
  const want: Array<{ kind: TabEntity["kind"]; ref: string }> = [];
  const seen = new Set<string>();
  for (const s of sessions) {
    const g = groupOfSid.get(s.id);
    if (!g) { want.push({ kind: "session", ref: s.id }); continue; }
    if (seen.has(g.id)) continue;
    seen.add(g.id);
    want.push({ kind: "group", ref: g.id });
  }
  const have = new Set(st.tabs.map((e) => `${e.kind}:${e.ref}`));
  const posOfSid = new Map(sessions.map((s, i) => [s.id, i] as const));
  const posOf = (e: TabEntity): number => {
    if (e.kind === "session") return posOfSid.get(e.ref) ?? Number.MAX_SAFE_INTEGER;
    const g = byGid.get(e.ref);
    if (!g) return Number.MAX_SAFE_INTEGER;
    return Math.min(posOfSid.get(g.main) ?? Number.MAX_SAFE_INTEGER, posOfSid.get(g.second) ?? Number.MAX_SAFE_INTEGER);
  };
  for (const w of want) {
    if (have.has(`${w.kind}:${w.ref}`)) continue;
    const ent: TabEntity = { id: newTabId(), kind: w.kind, ref: w.ref };
    const p = posOf(ent);
    let at = st.tabs.findIndex((e) => posOf(e) > p);
    if (at < 0) at = st.tabs.length;
    st.tabs.splice(at, 0, ent);
    have.add(`${w.kind}:${w.ref}`);
  }
}

/** 分屏结构变了以后，把标签身份迁到新实体上。规则（设计文档 §5.4）：
 *  - 并入：组标签继承「持有这张标签」的单标签实体——主格优先，主格没有（尚未采集
 *    过/不在表里）取副格；被并入的另一格实体随并入结束，身份不复用。
 *  - 解散：组实体变回主格实体（身份保留）；退出分屏两格都幸存时，副格紧随其后成为
 *    新标签（新 id，不复用组身份）。
 *  - 现任组内成员不再占标签条，它们的单标签实体清掉（避免旧 id 日后被误用）。
 *  只在 commitSplitGroups 调用；没有结构变化时是清理型空操作。
 *  成员死亡不是结构动作：关会话/后端剪除前不需要手动交接——剪除时整组消失、幸存者
 *  不在 memberOf 里，解散规则自然会把它认成继承人（主格可能正是死掉的那个）。 */
export function reconcileTabEntities(st: TabState, prev: SplitGroup[], next: SplitGroup[]): void {
  const prevIds = new Set(prev.map((g) => g.id));
  const nextIds = new Set(next.map((g) => g.id));
  const added = next.filter((g) => !prevIds.has(g.id));
  const gone = prev.filter((g) => !nextIds.has(g.id));
  const memberOf = new Set<string>();
  for (const g of next) { memberOf.add(g.main); memberOf.add(g.second); }

  // 1) 新组先认领主格（其次副格）的单标签实体，原位变成组实体
  for (const g of added) {
    const e = st.tabs.find((x) => x.kind === "session" && (x.ref === g.main || x.ref === g.second));
    if (!e) continue;
    const src = st.tabs.find((x) => x.kind === "session" && x.ref === g.main) ?? e;
    src.kind = "group";
    src.ref = g.id;
  }
  // 2) 解散的组：实体变回幸存者；两格都幸存时另一格紧随其后成为新标签
  for (const g of gone) {
    const e = st.tabs.find((x) => x.kind === "group" && x.ref === g.id);
    if (!e) continue;
    const survivors = [g.main, g.second].filter((sid) => !memberOf.has(sid));
    if (!survivors.length) { st.tabs = st.tabs.filter((x) => x !== e); continue; }
    const heir = survivors.includes(g.main) ? g.main : survivors[0];
    e.kind = "session";
    e.ref = heir;
    if (survivors.length === 2) {
      const other = survivors.find((sid) => sid !== heir)!;
      st.tabs.splice(st.tabs.indexOf(e) + 1, 0, { id: newTabId(), kind: "session", ref: other });
    }
  }
  // 3) 现任组内成员不再单独占标签
  st.tabs = st.tabs.filter((e) => !(e.kind === "session" && memberOf.has(e.ref)));
}

/** 恢复事务组装完后按计划序摆实体表：`ids` 是「既有标签在前、计划面板接后」的会话
 *  id 序；已有实体（含组）按最早成员的位置排，缺实体的会话先补上。 */
export function seedTabOrder(st: TabState, groups: SplitGroup[], ids: string[]): void {
  const rank = new Map(ids.map((id, i) => [id, i] as const));
  const grouped = new Set<string>();
  for (const g of groups) { grouped.add(g.main); grouped.add(g.second); }
  for (const sid of ids) {
    if (!grouped.has(sid) && !st.tabs.some((e) => e.kind === "session" && e.ref === sid)) {
      st.tabs.push({ id: newTabId(), kind: "session", ref: sid });
    }
  }
  const rankOf = (e: TabEntity): number => {
    if (e.kind === "session") return rank.get(e.ref) ?? Number.MAX_SAFE_INTEGER;
    const g = groups.find((x) => x.id === e.ref);
    if (!g) return Number.MAX_SAFE_INTEGER;
    return Math.min(rank.get(g.main) ?? Number.MAX_SAFE_INTEGER, rank.get(g.second) ?? Number.MAX_SAFE_INTEGER);
  };
  st.tabs = [...st.tabs].sort((a, b) => rankOf(a) - rankOf(b));
}
