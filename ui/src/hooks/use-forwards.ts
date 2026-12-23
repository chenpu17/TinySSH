// 端口转发状态机与动作（T42 FR-8 / R40 §6.6，从 App.tsx 拆出，零语义变更）

import { useCallback, useEffect, useState, type MutableRefObject } from "react";
import { invoke, inTauri, listen } from "../adapter/bridge";
import { parseWireError } from "../adapter/errors";
import type { ForwardInfo, ForwardSpec } from "../adapter/wire";
import { friendlyError, tauriListen } from "../app-data";
import { t } from "../i18n";

export type PushToast = (
  kind: "ok" | "err" | "info",
  text: string,
  action?: { label: string; title: string; run: () => void },
  ttlMs?: number,
) => void;

export function isLoopbackAddr(a: string): boolean {
  const s = a.trim().toLowerCase();
  return s === "localhost" || s === "::1" || s === "0:0:0:0:0:0:0:1" || /^127(\.\d{1,3}){3}$/.test(s);
}

export function useForwards(
  sid: string | null,
  sidRef: MutableRefObject<string | null>,
  pushToast: PushToast,
) {
  const [forwards, setForwards] = useState<ForwardInfo[]>([]);
  const [fwdKind, setFwdKind] = useState<"Local" | "Remote" | "Dynamic">("Local");
  const [fwdPort, setFwdPort] = useState("");
  const [fwdLAddr, setFwdLAddr] = useState("127.0.0.1");
  const [fwdHost, setFwdHost] = useState("");
  const [fwdTPort, setFwdTPort] = useState("");
  const [fwdBusy, setFwdBusy] = useState(false);
  const [fwdExposeAck, setFwdExposeAck] = useState(false);
  const [fwdFieldErr, setFwdFieldErr] = useState<{ listen?: string; target?: string } | null>(null);
  const [fwdStopping, setFwdStopping] = useState<Set<string>>(new Set());
  const [fwdStopErr, setFwdStopErr] = useState<Record<string, string>>({});

  const refreshForwards = useCallback(async (): Promise<ForwardInfo[]> => {
    const s = sidRef.current;
    if (!s) { setForwards([]); return []; }
    try {
      const fs2 = await invoke("list_forwards", { sid: s });
      if (sidRef.current === s) setForwards(fs2);
      return fs2;
    } catch { return []; /* 会话已关 */ }
  }, [sidRef]);

  useEffect(() => {
    setForwards([]);
    if (!sid) return;
    void refreshForwards();
    const timer = setInterval(() => void refreshForwards(), 3000);
    const un = inTauri
      ? tauriListen(
          listen<{ session_id: string }>("forward-event", (e) => {
            if (e.payload?.session_id === sidRef.current) void refreshForwards();
          }),
        )
      : undefined;
    const unResync = inTauri
      ? tauriListen(
          listen<number>("forward-resync", () => {
            void refreshForwards();
          }),
        )
      : undefined;
    return () => { clearInterval(timer); un?.(); unResync?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid]);

  const fwdErrA11y = (group: "listen" | "target") => fwdFieldErr?.[group]
    ? { "aria-invalid": true as const, "aria-describedby": `fwd-err-${group}` }
    : {};

  const addForward = async () => {
    const s = sidRef.current;
    if (!s) return;
    const p = parseInt(fwdPort, 10);
    const tp = parseInt(fwdTPort, 10);
    const laddr = fwdLAddr.trim();
    const next: { listen?: string; target?: string } = {};
    if (!laddr) next.listen = t("监听地址不能为空（默认 127.0.0.1）");
    else if (!Number.isInteger(p) || p <= 0 || p > 65535) next.listen = t("监听端口必须是 1–65535 的数字");
    if (!next.listen && !isLoopbackAddr(laddr) && fwdKind === "Dynamic") {
      next.listen = t("SOCKS5 无认证，仅允许监听本机回环地址");
    } else if (!next.listen && !isLoopbackAddr(laddr) && !fwdExposeAck) {
      next.listen = t("非回环监听 {0} 将对本机所在网络可见——请勾选「我确认暴露范围」后再启动", laddr);
    }
    if (fwdKind !== "Dynamic" && (!fwdHost.trim() || !Number.isInteger(tp) || tp <= 0 || tp > 65535)) {
      next.target = t("目标主机与端口（1–65535）都要填");
    }
    if (next.listen || next.target) { setFwdFieldErr(next); return; }
    setFwdFieldErr(null);
    const spec: ForwardSpec = fwdKind === "Dynamic"
      ? { Dynamic: { listen_addr: laddr, listen_port: p } }
      : fwdKind === "Remote"
        ? { Remote: { listen_addr: laddr, listen_port: p, target_host: fwdHost.trim(), target_port: tp } }
        : { Local: { listen_addr: laddr, listen_port: p, target_host: fwdHost.trim(), target_port: tp } };
    setFwdBusy(true);
    try {
      const fid = await invoke("start_forward", { sid: s, spec });
      const fs2 = await refreshForwards();
      const st = fs2.find((f) => f.id === fid);
      if (st && st.state !== "Listening") {
        setFwdFieldErr({ listen: t("远端拒绝监听 {0}:{1}：{2}", laddr, p, st.error ?? t("未知错误")) });
        return;
      }
      setFwdPort(""); setFwdHost(""); setFwdTPort("");
      pushToast("ok", fwdKind === "Local" ? t("本地转发已启动：{0}", `${laddr}:${p}`) : fwdKind === "Remote" ? t("远程转发已启动：远端 {0}", `${laddr}:${p}`) : t("SOCKS5 已启动：{0}", `${laddr}:${p}`));
    } catch (e) {
      const pe = parseWireError(e);
      if (pe.kind === "forward_listen_failed") {
        const field = (pe.detail as { field?: string } | undefined)?.field === "target" ? "target" : "listen";
        setFwdFieldErr({ [field]: friendlyError(e) } as { listen?: string; target?: string });
      } else {
        pushToast("err", t("转发启动失败：{0}", friendlyError(e)));
      }
      await refreshForwards();
    } finally {
      setFwdBusy(false);
    }
  };

  const stopForward = async (id: string) => {
    const s = sidRef.current;
    if (!s) return;
    setFwdStopping((prev) => new Set(prev).add(id));
    setFwdStopErr((prev) => { const n = { ...prev }; delete n[id]; return n; });
    try {
      await invoke("stop_forward", { sid: s, id });
      await refreshForwards();
    } catch (e) {
      setFwdStopErr((prev) => ({ ...prev, [id]: friendlyError(e) }));
    } finally {
      setFwdStopping((prev) => { const n = new Set(prev); n.delete(id); return n; });
    }
  };

  return {
    forwards,
    fwdKind, setFwdKind,
    fwdPort, setFwdPort,
    fwdLAddr, setFwdLAddr,
    fwdHost, setFwdHost,
    fwdTPort, setFwdTPort,
    fwdBusy,
    fwdExposeAck, setFwdExposeAck,
    fwdFieldErr, setFwdFieldErr,
    fwdStopping,
    fwdStopErr,
    fwdErrA11y,
    addForward,
    stopForward,
    refreshForwards,
  };
}
