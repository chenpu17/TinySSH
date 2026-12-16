import { useCallback, useRef, useState } from "react";
import { invoke } from "../adapter/bridge";
import type { SessionInfo } from "../adapter/wire";
import { friendlyError } from "../app-data";
import { t } from "../i18n";

// 仅记录用户允许助手处理新标签的主机。当前会话的选择只由后端附件持有。
const key = "ui.managedHosts.v1";
export function useSessionRetention(refresh: () => Promise<unknown>, toast: (kind:"ok"|"err", text:string)=>void) {
  const [managed, setManaged] = useState(() => {
    try {
      const ids: unknown = JSON.parse(localStorage.getItem(key) || "[]");
      if (Array.isArray(ids)) return new Set<string>(ids.filter(id=>typeof id==="string"));
    } catch { /* 未授权 */ }
    return new Set<string>();
  });
  const managedRef = useRef(managed);
  const configure = useCallback((id: string, enabled: boolean) => {
    const next = new Set(managedRef.current);
    if (enabled) next.add(id); else next.delete(id);
    managedRef.current = next;
    setManaged(next);
    try { localStorage.setItem(key, JSON.stringify([...next])); }
    catch { toast("err",t("未能保存主机偏好，本次运行仍有效")); }
  }, [toast]);
  const pending = useRef(new Set<string>());
  const [busy,setBusy] = useState<ReadonlySet<string>>(new Set());
  const change = async (session: SessionInfo, keepRunning: boolean) => {
    const { id: sid, persistent, state, persistent_read_only } = session;
    if (!persistent || state !== "Connected" || persistent_read_only || pending.current.has(sid)) return;
    pending.current.add(sid);
    setBusy(new Set(pending.current));
    try {
      const [remoteId,epoch] = persistent;
      await invoke("set_session_retention", {sid,remoteId,epoch,keepRunning});
      await refresh();
      toast("ok",keepRunning ? t("已保持运行，关闭标签后可接回") : t("已改为关闭时结束，当前任务继续运行"));
    } catch (e) {
      toast("err",friendlyError(e));
    } finally {
      pending.current.delete(sid);
      setBusy(new Set(pending.current));
    }
  };
  return { managed, configure, change, busy };
}

export function temporary(s: SessionInfo) {
  return !!s.persistent && !!s.end_on_close && !s.persistent_read_only && s.state === "Connected";
}
