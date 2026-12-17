import { useEffect, useMemo, useState } from "react";
import { invoke } from "../adapter/bridge";
import type { SessionInfo } from "../adapter/wire";
import { agentLabel, type ActiveAgents } from "./session-history";

// 一台已连接主机只读取一次列表。快照仅决定图标，不授予 Hooks、输入或通知权限。
export function useForegroundAgents(sessions: SessionInfo[], commands: ActiveAgents) {
  const signature = JSON.stringify(sessions.flatMap(s =>
    s.state === "Connected" && s.persistent ? [[s.host_id, s.id, ...s.persistent]] : []));
  const [observed, setObserved] = useState(new Map<string,string>());
  useEffect(() => {
    const live: [string,string,string,string][] = JSON.parse(signature);
    const sources = new Map(live.map(([host,sid]) => [host,sid]));
    let disposed = false;
    const cleanups: (() => void)[] = [];
    setObserved(prev => prev.size ? new Map() : prev);
    for (const [host,sid] of sources) {
      let timer: number | undefined, busy = false, supported = true;
      const read = async () => {
        if (disposed || busy || !supported) return;
        if (document.hidden && !document.hasFocus()) return;
        window.clearTimeout(timer);
        busy = true;
        const rows = await invoke("persistent_agents", {sid}).catch(() => []);
        busy = false;
        if (disposed) return;
        if (rows === null) supported = false;
        setObserved(prev => {
          const next = new Map(prev);
          let changed = false;
          for (const [h,local,id,epoch] of live) {
            if (h !== host) continue;
            const name = agentLabel(rows?.find(r => r[0] === id && r[1] === epoch)?.[2]);
            if (name === next.get(local)) continue;
            changed = true;
            if (name) next.set(local,name);
            else next.delete(local);
          }
          return changed ? next : prev;
        });
        if (supported) timer = window.setTimeout(read, 8000);
      };
      void read();
      document.addEventListener("visibilitychange",read);
      window.addEventListener("focus",read);
      cleanups.push(() => {
        window.clearTimeout(timer);
        document.removeEventListener("visibilitychange",read);
        window.removeEventListener("focus",read);
      });
    }
    return () => { disposed = true; cleanups.forEach(stop => stop()); };
  }, [signature]);
  return useMemo(() => {
    if (!observed.size) return commands;
    const result = new Map(commands);
    for (const [sid,name] of observed) {
      if (!commands.has(sid)) result.set(sid,{name});
    }
    return result;
  }, [commands,observed]);
}
