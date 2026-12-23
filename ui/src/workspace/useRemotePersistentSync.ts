import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "../adapter/bridge";
import type { RemoteSessionRef, SessionInfo } from "../adapter/wire";
import { isMobilePlatform } from "../platform";
import { localForRemote, remoteKey } from "./persistent";

type Target = { hostId: string; sid: string; persistent: boolean };

// 在已连接 SSH 主机上自动发现并同步远端运行中的持久会话（含其他设备创建的会话）。
// 仅复用已有连接且 --no-autospawn，绝不新开 SSH 连接或静默拉起守护进程。
export function useRemotePersistentSync(
  sessions: SessionInfo[],
  localRefs: RemoteSessionRef[],
  mutedHosts: ReadonlySet<string>,
  onPossiblePrune: () => void,
) {
  const [liveByHost, setLiveByHost] = useState<ReadonlyMap<string, RemoteSessionRef[]>>(new Map());
  const localRefsRef = useRef(localRefs);
  localRefsRef.current = localRefs;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const onPruneRef = useRef(onPossiblePrune);
  onPruneRef.current = onPossiblePrune;
  const refreshers = useRef(new Map<string, () => void>());

  const signature = useMemo(() => {
    if (isMobilePlatform()) return "[]";
    const byHost = new Map<string, Target>();
    for (const s of sessions) {
      if (s.kind !== "ssh" || s.state !== "Connected") continue;
      const persistent = Boolean(s.persistent);
      if (!persistent && mutedHosts.has(s.host_id)) continue;
      const prev = byHost.get(s.host_id);
      if (!prev || (!prev.persistent && persistent)) {
        byHost.set(s.host_id, { hostId: s.host_id, sid: s.id, persistent });
      }
    }
    return JSON.stringify([...byHost.values()].sort((a, b) => a.hostId.localeCompare(b.hostId)));
  }, [sessions, mutedHosts]);

  const applyDirectory = useCallback((hostId: string, rows: RemoteSessionRef[]) => {
    setLiveByHost(prev => {
      if (JSON.stringify(prev.get(hostId)) === JSON.stringify(rows)) return prev;
      const next = new Map(prev);
      next.set(hostId, rows);
      return next;
    });
    const liveKeys = new Set(rows.map(remoteKey));
    const hasMissingLocal = localRefsRef.current.some(
      r => r.host_id === hostId && !liveKeys.has(remoteKey(r)) && !localForRemote(sessionsRef.current, r),
    );
    if (hasMissingLocal) onPruneRef.current();
  }, []);

  useEffect(() => {
    const targets: Target[] = JSON.parse(signature);
    const activeHosts = new Set(targets.map(t => t.hostId));
    setLiveByHost(prev => {
      let changed = false;
      for (const key of prev.keys()) if (!activeHosts.has(key)) changed = true;
      if (!changed) return prev;
      const next = new Map<string, RemoteSessionRef[]>();
      for (const [k, v] of prev) if (activeHosts.has(k)) next.set(k, v);
      return next;
    });

    let disposed = false;
    const cleanups: (() => void)[] = [];
    for (const { hostId, sid, persistent } of targets) {
      let timer: number | undefined;
      let busy = false;
      let hasDaemon = persistent;
      let lastRun = 0;

      const sync = async (force: boolean) => {
        if (disposed) return;
        if (!force && document.hidden && !document.hasFocus()) return;
        if (!force && !persistent && (!hasDaemon || performance.now() - lastRun < 15000)) return;
        if (busy) return;
        window.clearTimeout(timer);
        busy = true;
        lastRun = performance.now();
        const rows = await invoke("discover_remote_sessions", { sid }).catch(() => null);
        busy = false;
        if (disposed) return;
        if (Array.isArray(rows)) {
          hasDaemon = true;
          applyDirectory(hostId, rows);
        } else if (!persistent) {
          hasDaemon = false;
        }
        if (persistent) timer = window.setTimeout(() => void sync(false), 8000);
      };

      const onWake = () => {
        if (persistent || hasDaemon) void sync(false);
      };
      refreshers.current.set(hostId, () => void sync(true));
      void sync(true);
      document.addEventListener("visibilitychange", onWake);
      window.addEventListener("focus", onWake);
      cleanups.push(() => {
        window.clearTimeout(timer);
        document.removeEventListener("visibilitychange", onWake);
        window.removeEventListener("focus", onWake);
      });
    }
    return () => {
      disposed = true;
      refreshers.current.clear();
      cleanups.forEach(stop => stop());
    };
  }, [signature, applyDirectory]);

  const refreshHost = useCallback((hostId: string) => {
    refreshers.current.get(hostId)?.();
  }, []);

  return { liveByHost, applyDirectory, refreshHost };
}
