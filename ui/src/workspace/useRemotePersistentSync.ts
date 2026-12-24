import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "../adapter/bridge";
import type { RemoteSessionRef, SessionInfo } from "../adapter/wire";
import { isMobilePlatform } from "../platform";
import { localForRemote, remoteKey } from "./persistent";

type Target = { hostId: string; sid: string; persistent: boolean };

const SILENT_PROBE_COOLDOWN_MS = 15_000;

// 自动发现并同步远端运行中的持久会话（含其他设备创建的会话）：
// 1. 已有连接 SSH 会话的主机：复用该连接（--no-autospawn）持续同步；
// 2. 选中未开标签的主机起始页时：按严格静默门控（已保存指纹 + 无交互认证 + 4s 超时 + --no-autospawn）
//    短探测一次，发现后直接显示在主机页与左侧导航树，无需先开普通 SSH 标签；
// 3. 用户主动点击「检查远端持久会话」时：显式探测（允许正常 TOFU/2FA，仍 --no-autospawn 且零标签副作用）。
export function useRemotePersistentSync(
  sessions: SessionInfo[],
  localRefs: RemoteSessionRef[],
  mutedHosts: ReadonlySet<string>,
  onPossiblePrune: () => void,
  selectedHostId: string | null = null,
) {
  const [liveByHost, setLiveByHost] = useState<ReadonlyMap<string, RemoteSessionRef[]>>(new Map());
  const [probingHostIds, setProbingHostIds] = useState<ReadonlySet<string>>(new Set());
  const localRefsRef = useRef(localRefs);
  localRefsRef.current = localRefs;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const mutedRef = useRef(mutedHosts);
  mutedRef.current = mutedHosts;
  const onPruneRef = useRef(onPossiblePrune);
  onPruneRef.current = onPossiblePrune;
  const refreshers = useRef(new Map<string, () => void>());
  const probedHostsRef = useRef(new Set<string>());
  const silentCooldownRef = useRef(new Map<string, number>());
  const probeInFlightRef = useRef(new Map<string, Promise<RemoteSessionRef[] | null>>());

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

  const probeHost = useCallback(async (hostId: string, silent: boolean): Promise<RemoteSessionRef[] | null> => {
    if (isMobilePlatform() || !hostId || hostId === "local") return null;
    if (silent) {
      if (mutedRef.current.has(hostId)) return null;
      const hasConnected = sessionsRef.current.some(
        s => s.kind === "ssh" && s.state === "Connected" && s.host_id === hostId,
      );
      if (hasConnected) return null;
      const last = silentCooldownRef.current.get(hostId) ?? 0;
      if (last && performance.now() - last < SILENT_PROBE_COOLDOWN_MS) return null;
      silentCooldownRef.current.set(hostId, performance.now());
    }
    const existing = probeInFlightRef.current.get(hostId);
    if (existing && silent) return existing;

    const run = (async () => {
      setProbingHostIds(prev => {
        if (prev.has(hostId)) return prev;
        const next = new Set(prev);
        next.add(hostId);
        return next;
      });
      try {
        const rows = await invoke("discover_remote_sessions_host", { hostId, silent });
        if (Array.isArray(rows)) {
          probedHostsRef.current.add(hostId);
          applyDirectory(hostId, rows);
          return rows;
        }
        return null;
      } catch (e) {
        if (silent) return null;
        throw e;
      } finally {
        probeInFlightRef.current.delete(hostId);
        setProbingHostIds(prev => {
          if (!prev.has(hostId)) return prev;
          const next = new Set(prev);
          next.delete(hostId);
          return next;
        });
      }
    })();

    probeInFlightRef.current.set(hostId, run);
    return run;
  }, [applyDirectory]);

  useEffect(() => {
    if (!selectedHostId || selectedHostId === "local" || isMobilePlatform()) return;
    void probeHost(selectedHostId, true);
  }, [selectedHostId, probeHost]);

  useEffect(() => {
    const targets: Target[] = JSON.parse(signature);
    const activeHosts = new Set(targets.map(t => t.hostId));
    setLiveByHost(prev => {
      let changed = false;
      for (const key of prev.keys()) {
        if (!activeHosts.has(key) && !probedHostsRef.current.has(key)) changed = true;
      }
      if (!changed) return prev;
      const next = new Map<string, RemoteSessionRef[]>();
      for (const [k, v] of prev) {
        if (activeHosts.has(k) || probedHostsRef.current.has(k)) next.set(k, v);
      }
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

  return { liveByHost, applyDirectory, refreshHost, probeHost, probingHostIds };
}
