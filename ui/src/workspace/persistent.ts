import type { RemoteSessionRef, SessionInfo } from "../adapter/wire";

// 远端任务可能重用同名，甚至同一 ID。只有三项都匹配才能转到本地标签。
export function localForRemote(sessions: SessionInfo[], row: RemoteSessionRef) {
  return sessions.find(s => s.state !== "Closed" && s.host_id === row.host_id && s.persistent?.[0] === row.session_id &&
    s.persistent[1] === row.session_epoch);
}

export const remoteKey = (row: RemoteSessionRef) =>
  JSON.stringify([row.host_id, row.session_id, row.session_epoch]);
