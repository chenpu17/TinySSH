import { useEffect, useRef } from "react";
import { onAction } from "@tauri-apps/plugin-notification";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { inTauri } from "../adapter/bridge";
import type { SessionInfo } from "../adapter/wire";
import { isMobilePlatform } from "../platform";

// 只把随机数字交给系统。不要把同名项目、主机名或复用的标签 ID 当成原会话。
function identity(s: SessionInfo) {
  return JSON.stringify([s.host_id, s.id, s.created_at, s.persistent ?? null]);
}

export class NotificationTargets {
  private readonly entries = new Map<number, string>();

  remember(session: SessionInfo) {
    let id: number;
    do { id = crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fffffff; }
    while (!id || this.entries.has(id));
    if (this.entries.size >= 128) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(id, identity(session));
    return id;
  }

  take(id: number, sessions: SessionInfo[]) {
    const target = this.entries.get(id);
    this.entries.delete(id);
    return target && sessions.find(s => s.state === "Connected" && identity(s) === target)?.id;
  }
}

export function useNotificationTarget(sessions: SessionInfo[], activate: (sid?: string) => void) {
  const live = useRef(sessions);
  live.current = sessions;
  const latest = useRef(activate);
  latest.current = activate;
  const targets = useRef<NotificationTargets | null>(null);
  targets.current ??= new NotificationTargets();
  useEffect(() => {
    if (!inTauri || isMobilePlatform()) return;
    let disposed = false;
    const listener = onAction(async ({ actionId, notification }) => {
      if (disposed || actionId !== "tap" || !notification) return;
      const win = getCurrentWindow();
      await win.show().catch(() => {});
      await win.unminimize().catch(() => {});
      await win.setFocus().catch(() => {});
      // 恢复窗口时可能已经关闭、重建或切换过会话。
      if (!disposed) latest.current(targets.current!.take(notification.id, live.current));
    }).catch(() => null);
    return () => {
      disposed = true;
      void listener.then(l => l?.unregister()).catch(() => {});
    };
  }, []);
  return (session: SessionInfo) => targets.current!.remember(session);
}
