import { useEffect, useState } from "react";
import type { RemoteSessionRef, SessionInfo } from "../adapter/wire";
import { stateLabel } from "../app-data";
import { t } from "../i18n";
import { IconChevronDown, IconChevronRight } from "../icons";
import { localForRemote, remoteKey } from "../workspace/persistent";
import { AgentActivity, agentPhase, phaseText } from "./agent-activity";
import { SessionSymbol } from "./session-symbol";
import { agentLabel, noticeText, type AgentNotice, sessionSummary, viewedAgo, type ActiveAgents, type HistoryMap } from "../workspace/session-history";

export function HostPersistent({ remoteAgents, live, resumed, notices, activeAgents, history, host, rows, savedKeys, sessions, current, names, pending, onOpen, onMenu, selected }: {
  host: string;
  live: ReadonlySet<string>;
  resumed: ReadonlySet<string>;
  history: HistoryMap;
  activeAgents: ActiveAgents;
  remoteAgents: ActiveAgents;
  notices: ReadonlyMap<string, AgentNotice>;
  rows: RemoteSessionRef[];
  savedKeys?: ReadonlySet<string>;
  sessions: SessionInfo[];
  current: string | null;
  names: Record<string, string>;
  pending: ReadonlySet<string>;
  onOpen: (row: RemoteSessionRef) => void;
  onMenu: (row: RemoteSessionRef, x:number, y:number) => void;
  selected: boolean;
}) {
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? selected;
  const [, refreshTime] = useState(0);
  useEffect(() => {
    if (!open || !rows.length) return;
    const timer = window.setInterval(() => refreshTime(tick => tick + 1), 60000);
    return () => window.clearInterval(timer);
  }, [open, rows.length]);
  if (!rows.length) return null;
  const now = Date.now();
  return (
    <div className="host-session-group host-persistent">
      {rows.length > 0 && <>
        <button type="button" className="ghost hp-group" data-testid="host-persistent-toggle"
          aria-expanded={open} onClick={() => setExpanded(!open)}>
          {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
          {t("持久会话")} <small>{rows.length}</small>
        </button>
        {open && rows.map(row => {
          const key = remoteKey(row);
          const local = localForRemote(sessions, row);
          const active = local?.id === current;
          const info = local ? activeAgents.get(local.id) : remoteAgents.get(key);
          const notice = local && notices.get(local.id);
          const agent = info?.name || (!local ? agentLabel(row.foreground_agent) : undefined);
          const phase = local ? agentPhase(local, activeAgents, live, notices, resumed) : info?.phase === "done" ? undefined : info?.phase;
          const { name, viewed, tool } = sessionSummary(row, host, history, local && names[local.id], (info ?? notice)?.project);
          const ago = active ? "" : viewedAgo(viewed, now);
          const connection = local ? stateLabel(local.state).text : (savedKeys && !savedKeys.has(key) ? t("远端运行中") : t("已断开"));
          const activity = phase ? phaseText(phase) : info?.phase === "done" ? t("本轮已完成") : notice ? noticeText(notice) : "";
          const state = [connection, local?.persistent_read_only && t("观察中"), activity].filter(Boolean).join(" · ");
          const busy = pending.has(remoteKey(row));
          const action = busy ? t("接回中…") : local && local.state !== "Disconnected" ? t("切换到标签") : t("继续");
          return <button type="button" key={remoteKey(row)} className="ghost hp-session" data-notice={notice?.kind}
            data-readonly={local?.persistent_read_only ? "1" : undefined}
            aria-current={active || undefined} aria-label={[action, name, state, agent && t("{0} 运行中", agent), ago].filter(Boolean).join(" · ")}
            title={[name, state, info?.project, phase && phaseText(phase), notice && noticeText(notice), name !== row.name && row.name, row.session_id.slice(0, 8), agent ? t("{0} 运行中", agent) : tool && t("最近使用过 {0}", tool), viewed && t("上次查看 {0}", new Date(viewed).toLocaleString()), action].filter(Boolean).join(" · ")}
            onContextMenu={e=>{e.preventDefault(); e.stopPropagation(); onMenu(row, e.clientX, e.clientY);}}
            disabled={busy} data-testid="host-persistent-session" onClick={() => onOpen(row)}>
            <SessionSymbol name={agent || name} tool={tool} />
            <span className="hp-info">
              <span className="hp-heading">
                <bdi>{name}</bdi>
                {phase && <AgentActivity phase={phase} />}
              </span>
              <span className="hp-meta">
                <span className="hp-state">{busy ? action : state}</span>
                {agent && !name.includes(agent) ? <span className="hp-agent">{agent}</span> : ago && viewed && <time dateTime={new Date(viewed).toISOString()}>{ago}</time>}
              </span>
            </span>
          </button>;
        })}
      </>}
    </div>
  );
}
