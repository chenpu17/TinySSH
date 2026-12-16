import { useEffect, useRef, useState } from "react";
import { invoke } from "../adapter/bridge";
import type { SessionInfo } from "../adapter/wire";
import type { Endpoint } from "./identity";

// 编辑主机后，已打开的 SSH 仍连着旧地址。只读取建连快照，按连接 ID 缓存；
// 保留指纹以校验转发授权，不保留凭据。列表轮询和切换标签均复用在途查询。
export function useSessionEndpoints(sessions: SessionInfo[]) {
  const [snapshot, setSnapshot] = useState(new Map<string, Endpoint>());
  const requests = useRef(new Map<string, Promise<Endpoint | null>>());
  useEffect(() => {
    const cache = requests.current;
    const live = new Set(sessions.filter(s => s.kind !== "local").map(s => s.id));
    for (const id of cache.keys()) if (!live.has(id)) cache.delete(id);
    if (live.size === snapshot.size && [...live].every(id => snapshot.has(id))) return;
    let stale = false;
    const rows = [...live].map(async id => {
      if (!cache.has(id)) {
        cache.set(id, invoke("session_detail", { sid: id })
          .then(({ address, username, port, fingerprint, auth_type, identity_id, jump_host_id, jump_chain }) =>
            ({ address, username, port, fingerprint, auth_type, identity_id, jump_host_id, jump_chain }))
          .catch(() => null));
      }
      return [id, await cache.get(id)!] as const;
    });
    void Promise.all(rows).then(results => {
      if (stale) return;
      const next = new Map<string, Endpoint>();
      for (const [id, endpoint] of results) {
        if (endpoint) next.set(id, endpoint);
        else cache.delete(id);
      }
      setSnapshot(next);
    });
    return () => { stale = true; };
  }, [sessions]); // 快照不可变；失败项等下一次列表刷新再查
  return snapshot;
}
