import type { SessionInfo } from "../adapter/wire";
import type { TabEntry } from "./tab-state";

// 只改变可见标签。跨主机分屏仍是同一个实体，两侧均能找到它。
export function hostTabs(entries: TabEntry[], hostId: string | null): TabEntry[] {
  if (!hostId) return entries;
  return entries.filter(e => e.kind === "session"
    ? e.session.host_id === hostId
    : e.members.some(s => s.host_id === hostId));
}

export function hostMember(entry: TabEntry, hostId: string | null, preferred: string) {
  if (!hostId || entry.kind !== "group") return preferred;
  const members = entry.members.filter(s => s.host_id === hostId);
  return members.find(s => s.id === preferred)?.id ?? members[0]?.id ?? preferred;
}

// 同一分屏的两个成员可以是同一主机。先用本次运行的实际焦点，再按存档标签身份找回。
export type Visit = { host: string; tab: string; sid?: string };
export function recordVisit(recent: Visit[], visit: Visit): Visit[] {
  return [visit, ...recent.filter(v => v.host !== visit.host ||
    (v.tab !== visit.tab && (!visit.sid || v.sid !== visit.sid)))].slice(0, 256);
}

// 未命名会话的序号在本次运行中稳定。关掉「终端 1」不能让「终端 2」突然改名。
export function sessionNumbers(rows: SessionInfo[], previous: ReadonlyMap<string, number>) {
  const next = new Map<string, number>();
  const last = new Map<string, number>();
  const added: SessionInfo[] = [];
  for (const s of rows) {
    const number = previous.get(s.id);
    if (!number) { added.push(s); continue; }
    next.set(s.id, number);
    last.set(s.host_id, Math.max(number, last.get(s.host_id) ?? 0));
  }
  added.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id));
  for (const s of added) {
    const number = (last.get(s.host_id) ?? 0) + 1;
    next.set(s.id, number);
    last.set(s.host_id, number);
  }
  return next;
}

export function recentSession(entries: TabEntry[], hostId: string, recent: Visit[],
  { exclude, liveOnly }: { exclude?: string; liveOnly?: boolean } = {}) {
  const candidates = new Map<string, SessionInfo>();
  const tabs = new Map<string, SessionInfo>();
  for (const e of entries) {
    for (const s of e.kind === "session" ? [e.session] : e.members) {
      if (s.host_id !== hostId || s.id === exclude || s.state === "Closed" || (liveOnly && s.state === "Disconnected")) continue;
      candidates.set(s.id, s);
      if (!tabs.has(e.tabId)) tabs.set(e.tabId, s);
    }
  }
  for (const v of recent) {
    if (v.host !== hostId) continue;
    const session = (v.sid && candidates.get(v.sid)) || tabs.get(v.tab);
    if (session) return session;
  }
  const rows = [...candidates.values()];
  // 全部标签保留原来的直连行为。仅在没有访问记录时按创建时间回退。
  if (liveOnly) return rows.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  return rows.find(s => s.state === "Connected" || s.state === "Reconfirming") ?? rows[0];
}

export function readVisits(): Visit[] {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem("ui.hostTabVisits") ?? "[]");
    return Array.isArray(rows) ? rows.slice(0, 256)
      .filter(r => typeof r?.host === "string" && typeof r.tab === "string")
      .map(({ host, tab }) => ({ host, tab })) : [];
  } catch { return []; }
}
