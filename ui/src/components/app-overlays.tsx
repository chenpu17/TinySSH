// 全局浮层组件（从 App.tsx 拆出，零语义变更）：ToastStack / BroadcastPopover

import type { RefObject } from "react";
import type { SessionInfo } from "../adapter/wire";
import { stateLabel } from "../app-data";
import { t } from "../i18n";

export type ToastItem = {
  id: number;
  kind: "ok" | "err" | "info";
  text: string;
  action?: { label: string; title: string; run: () => void };
};

export function ToastStack({
  toasts,
  dismiss,
}: {
  toasts: ToastItem[];
  dismiss: (id: number) => void;
}) {
  return (
    <div className="toast-stack">
      {toasts.map((tt) => {
        const act = tt.action;
        return (
          <div className={"toast " + tt.kind} key={tt.id} aria-live={tt.kind === "err" ? "assertive" : "polite"}>
            {tt.text}
            {act && (
              <button className="toast-act" data-testid="toast-action" title={act.title}
                onClick={() => { act.run(); dismiss(tt.id); }}>{act.label}</button>
            )}
            <button className="toast-x" title={t("关闭通知")} aria-label={t("关闭通知")}
              onClick={() => dismiss(tt.id)}>×</button>
          </div>
        );
      })}
    </div>
  );
}

export function BroadcastPopover({
  open,
  popRef,
  sessions,
  sid,
  labels,
  endpoint,
  broadcastTargets,
  toggleBroadcast,
  clearBroadcast,
  onClose,
}: {
  open: boolean;
  popRef: RefObject<HTMLDivElement | null>;
  sessions: SessionInfo[];
  sid: string | null;
  labels: ReadonlyMap<string, string>;
  endpoint: (s: SessionInfo) => string;
  broadcastTargets: string[];
  toggleBroadcast: (id: string) => void;
  clearBroadcast: () => void;
  onClose: () => void;
}) {
  if (!open) return null;
  return (
    <div className="broadcast-pop" ref={popRef} data-testid="broadcast-pop" role="dialog" aria-label={t("广播输入")}>
      <div className="bp-title">{t("广播输入")}</div>
      <div className="bp-note">{t("打字与 Ctrl/⌥ 控制键会同时发到勾选的会话；当前会话始终接收（勾选 = 切走后仍接收）。粘贴与块重跑只进当前会话，不广播。离线目标自动跳过并在其终端里告示。")}</div>
      {sessions.length === 0 ? (
        <div className="bp-empty" data-testid="broadcast-empty">{t("没有打开的会话。")}</div>
      ) : (
        <div className="bp-list">
          {sessions.map((s) => {
            const stl = stateLabel(s.state);
            const source = endpoint(s);
            const name = s.host_name + " · " + labels.get(s.id);
            return (
              <label key={s.id} className="bp-row" data-testid="broadcast-row" data-sid={s.id} data-state={s.state}>
                <input type="checkbox" data-testid="broadcast-check" checked={broadcastTargets.includes(s.id)}
                  onChange={() => toggleBroadcast(s.id)} />
                <span className="bp-target" title={[name, source].filter(Boolean).join(" · ")}>
                  <span className="bp-name"><bdi>{name}</bdi>{sid === s.id ? t("（当前）") : ""}</span>
                  {source && source !== s.host_name && <bdi className="bp-source mono">{source}</bdi>}
                </span>
                <span className={"bp-state " + stl.cls}>{stl.text}</span>
              </label>
            );
          })}
        </div>
      )}
      <div className="bp-foot">
        <button className="ghost" data-testid="broadcast-clear" disabled={broadcastTargets.length === 0}
          onClick={clearBroadcast}>{t("全部取消")}</button>
        <button className="primary" data-testid="broadcast-close" onClick={onClose}>{t("完成")}</button>
      </div>
    </div>
  );
}
