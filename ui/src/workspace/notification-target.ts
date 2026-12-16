import { useEffect, useRef } from "react";
import { onAction } from "@tauri-apps/plugin-notification";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { inTauri } from "../adapter/bridge";
import { isMobilePlatform } from "../platform";

// 系统通知只带随机数字，sid 留在当前窗口内存内。过期或关闭后只恢复窗口。
export function useNotificationTarget(activate: (sid: string) => void) {
  const latest = useRef(activate);
  latest.current = activate;
  const targets = useRef(new Map<number, string>());
  useEffect(() => {
    if (!inTauri || isMobilePlatform()) return;
    let disposed = false;
    const listener = onAction(async ({ actionId, notification }) => {
      if (disposed || actionId !== "tap" || !notification) return;
      const sid = targets.current.get(notification.id);
      targets.current.delete(notification.id);
      const win = getCurrentWindow();
      await win.show().catch(() => {});
      await win.unminimize().catch(() => {});
      await win.setFocus().catch(() => {});
      if (sid && !disposed) latest.current(sid);
    }).catch(() => null);
    return () => {
      disposed = true;
      void listener.then(l => l?.unregister()).catch(() => {});
    };
  }, []);
  return (sid: string) => {
    const map = targets.current;
    let id: number;
    do { id = crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fffffff; } while (!id || map.has(id));
    if (map.size >= 128) map.delete(map.keys().next().value!);
    map.set(id, sid);
    return id;
  };
}
