import { useCallback, useRef, useState } from "react";
import { invoke } from "../adapter/bridge";
import { t } from "../i18n";
import { isMobilePlatform } from "../platform";
import type { Host, RemoteDaemonProbe } from "../adapter/wire";

function ids(key: string): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(raw)) return raw.filter(id => typeof id === "string");
  } catch { /* 无偏好 */ }
  return [];
}

export interface SessionOffer {
  sid: string;
  hostId: string;
  hostName: string;
  probe: RemoteDaemonProbe;
}

// 沿用旧主机偏好。升级后旧“托管”也只断开，永不根据历史选择结束任务。
export function useSessionRetention(toast: (kind:"err", text:string)=>void) {
  const [preferred, setPreferred] = useState(() => new Set([...ids("ui.persistentHosts"), ...ids("ui.managedHosts.v1")]));
  const saved = useRef(preferred);
  const [muted, setMuted] = useState(() => new Set(ids("ui.persistenceMuted")));
  const prompted = useRef(new Set<string>());
  const [offer, setOffer] = useState<SessionOffer>();
  const [detach, setDetach] = useState(() => {
    try { return localStorage.getItem("ui.detachOnClose") === "1"; } catch { return false; }
  });
  const save = useCallback((key: string, value: string) => {
    try { localStorage.setItem(key, value); }
    catch { toast("err", t("未能保存主机偏好，本次运行仍有效")); }
  }, [toast]);
  const dismiss = useCallback((id: string, never = false) => {
    prompted.current.add(id);
    setOffer(prev => prev?.hostId === id ? undefined : prev);
    if (never) {
      setMuted(prev => {
        const next = new Set(prev);
        next.add(id);
        save("ui.persistenceMuted", JSON.stringify([...next]));
        return next;
      });
    }
  }, [save]);
  const configure = useCallback((id: string, enabled: boolean, remove = false) => {
    if (id === "local" || id.startsWith("quick-")) return;
    const next = new Set(saved.current);
    if (enabled) next.add(id); else next.delete(id);
    saved.current = next;
    setPreferred(next);
    save("ui.persistentHosts", JSON.stringify([...next]));
    save("ui.managedHosts.v1", "[]");
    dismiss(id, !enabled && !remove);
    if (enabled || remove) {
      setMuted(prev => {
        if (!prev.has(id)) return prev;
        const copy = new Set(prev);
        copy.delete(id);
        save("ui.persistenceMuted", JSON.stringify([...copy]));
        return copy;
      });
    }
  }, [dismiss, save]);
  const suggest = useCallback(async (host: Host, sid: string, current: () => boolean) => {
    const id = host.id;
    const skip = () => prompted.current.has(id) || muted.has(id) || saved.current.has(id) || !current();
    if (isMobilePlatform() || id === "local" || id.startsWith("quick-") || skip()) return;
    const probe = await invoke("probe_persistent_host", {sid, platformOnly: true}).catch(() => null);
    if (!probe?.supported || skip()) return;
    prompted.current.add(id);
    setOffer({sid, hostId:id, hostName:host.name, probe});
  }, [muted]);
  const rememberDetach = (on: boolean) => {
    setDetach(on);
    save("ui.detachOnClose", on ? "1" : "0");
  };
  return { preferred, muted, configure, offer, dismiss, suggest, detach, rememberDetach };
}
