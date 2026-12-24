import type { RemoteSessionRef, SessionInfo } from "../adapter/wire";

// 远端任务可能重用同名，甚至同一 ID。只有三项都匹配才能转到本地标签。
export function localForRemote(sessions: SessionInfo[], row: RemoteSessionRef) {
  return sessions.find(s => s.state !== "Closed" && s.host_id === row.host_id && s.persistent?.[0] === row.session_id &&
    s.persistent[1] === row.session_epoch);
}

export const remoteKey = (row: Pick<RemoteSessionRef, "host_id" | "session_id" | "session_epoch">) =>
  JSON.stringify([row.host_id, row.session_id, row.session_epoch]);

// 合并本机 Vault 索引与远端实时运行清单：保留本机序与历史，同时补齐其他设备新建的远端运行中会话。
export function mergePersistentRefs(
  localRefs: RemoteSessionRef[],
  liveByHost: ReadonlyMap<string, RemoteSessionRef[]>,
): RemoteSessionRef[] {
  if (!liveByHost.size) return localRefs;
  const liveMap = new Map<string, RemoteSessionRef>();
  for (const rows of liveByHost.values()) {
    for (const row of rows) liveMap.set(remoteKey(row), row);
  }
  const seen = new Set<string>();
  const merged: RemoteSessionRef[] = [];
  for (const local of localRefs) {
    const key = remoteKey(local);
    seen.add(key);
    const live = liveMap.get(key);
    merged.push(live ? {
      ...local,
      name: local.name || live.name,
      cols: live.cols,
      rows: live.rows,
      foreground_agent: live.foreground_agent ?? local.foreground_agent,
    } : local);
  }
  for (const rows of liveByHost.values()) {
    for (const live of rows) {
      const key = remoteKey(live);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(live);
    }
  }
  return merged;
}
