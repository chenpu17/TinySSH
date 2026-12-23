import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "../adapter/bridge";
import type { SessionInfo } from "../adapter/wire";
import { t } from "../i18n";
import { agentLabel, type ActiveAgents } from "./session-history";

export type AlertTool = "codex" | "claude";
type Rows = Awaited<ReturnType<typeof invoke<"persistent_agents">>>;
export type PromptState = "ready" | "busy" | "legacy";
type Target = { sid: string; remoteId: string; epoch: string };

// 等待新 shell 的首个提示符。只重读状态，永不重发输入，不自动申请写入权。
export async function launchWithAlerts(target: Target, tool: AlertTool, fresh: boolean, current: () => boolean) {
  const deadline = performance.now() + 4000;
  const check = () => {
    if (!current() || document.hidden || !document.hasFocus())
      throw new Error(t("当前标签或输入目标已改变，未启动工具"));
  };
  for (;;) {
    check();
    const rows = await invoke("persistent_agents", {sid: target.sid});
    check();
    const row = rows?.find(([id,epoch]) => id === target.remoteId && epoch === target.epoch);
    if (rows === null || (row && !row[3])) throw new Error(t("带提醒启动需要新版助手，请在任务结束后更新并重启助手"));
    if (row?.[3] === "ready" && !row[2]) break;
    if (!fresh || row?.[2] || performance.now() >= deadline) throw new Error(t("请先回到空闲的 Bash 或 Zsh 提示符"));
    await new Promise(resolve => window.setTimeout(resolve, 200));
  }
  return invoke("launch_persistent_agent", {...target, tool});
}

// 一台已连接主机只复用一个 bridge。OSC 只能唤醒一次节流查询，不直接触发通知或改状态。
export function useForegroundAgents(sessions: SessionInfo[], commands: ActiveAgents) {
  const signature = JSON.stringify(sessions.flatMap(s =>
    s.state === "Connected" && s.persistent ? [[s.host_id, s.id, ...s.persistent]] : []));
  const [observed, setObserved] = useState(new Map<string, Rows>());
  const readers = useRef(new Map<string, () => void>());
  const refreshAgents = useCallback((sid: string) => readers.current.get(sid)?.(), []);
  useEffect(() => {
    const live: [string,string,string,string][] = JSON.parse(signature);
    const sources = new Map(live.map(([host,sid]) => [host,sid]));
    let disposed = false;
    const cleanups: (() => void)[] = [];
    setObserved(prev => prev.size ? new Map() : prev);
    for (const [host,sid] of sources) {
      let timer: number | undefined, busy = false, supported = true, pending = false, nextRead = 0;
      const read = async () => {
        if (disposed || !supported || (document.hidden && !document.hasFocus())) return;
        if (busy) { pending = true; return; }
        window.clearTimeout(timer);
        busy = true;
        nextRead = performance.now() + 600;
        const rows = await invoke("persistent_agents", {sid}).catch(() => [] as const);
        busy = false;
        if (disposed) return;
        if (rows === null) supported = false;
        setObserved(prev => JSON.stringify(prev.get(host)) === JSON.stringify(rows)
          ? prev : new Map(prev).set(host, rows && [...rows]));
        if (supported) timer = window.setTimeout(read, pending ? 600 : 8000);
        pending = false;
      };
      const wake = () => {
        if (disposed || !supported) return;
        // 在途查询可能仍返回旧阶段，合并为一次尾随查询，不被常规 8s 定时器覆盖。
        if (busy) { pending = true; return; }
        window.clearTimeout(timer);
        timer = window.setTimeout(read, Math.max(0, nextRead - performance.now()));
      };
      for (const [h,local] of live) if (host === h) readers.current.set(local, wake);
      void read();
      document.addEventListener("visibilitychange",read);
      window.addEventListener("focus",read);
      cleanups.push(() => {
        window.clearTimeout(timer);
        document.removeEventListener("visibilitychange",read);
        window.removeEventListener("focus",read);
      });
    }
    return () => { disposed = true; readers.current.clear(); cleanups.forEach(stop => stop()); };
  }, [signature]);
  return useMemo(() => {
    const activeAgents = new Map(commands);
    const remoteAgents = new Map<string,NonNullable<ReturnType<ActiveAgents["get"]>>>();
    const prompts = new Map<string,PromptState>();
    for (const [host,rows] of observed) {
      for (const [id, epoch, tool, status] of rows ?? []) {
        const name = agentLabel(tool ?? undefined);
        const phase = status === "working" || status === "waiting" || status === "done" ? status : undefined;
        if (name) remoteAgents.set(JSON.stringify([host,id,epoch]), {name,phase});
      }
    }
    for (const s of sessions) {
      if (!s.persistent || s.state !== "Connected") continue;
      const [id,epoch] = s.persistent;
      const rows = observed.get(s.host_id);
      const row = rows?.find(r => r[0] === id && r[1] === epoch);
      if (rows === null || (row && !row[3])) prompts.set(s.id,"legacy");
      else if (row) prompts.set(s.id,row[3] === "ready" && !row[2] ? "ready" : "busy");
      const agent = remoteAgents.get(JSON.stringify([s.host_id,id,epoch]));
      if (agent && (!commands.has(s.id) || agent.phase)) activeAgents.set(s.id,{...commands.get(s.id), ...agent});
    }
    return {activeAgents, remoteAgents, prompts, refreshAgents};
  }, [commands,observed,sessions,refreshAgents]);
}
