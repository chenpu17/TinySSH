import { useLayoutEffect, useRef, useState } from "react";
import type { SessionInfo } from "../adapter/wire";
import { stateLabel } from "../app-data";
import { t } from "../i18n";
import { IconChevronDown, IconChevronRight } from "../icons";
import { noticeText, type ActiveAgents, type AgentNotice } from "../workspace/session-history";
import { AgentActivity, agentPhase, phaseText } from "./agent-activity";
import { SessionSymbol } from "./session-symbol";

export function HostTerminals({ title, rows, current, labels, agents, notices, live, resumed, endpoint, onSelect }: {
  title: string;
  rows: SessionInfo[];
  current: string | null;
  labels: ReadonlyMap<string, string>;
  agents: ActiveAgents;
  notices: ReadonlyMap<string, AgentNotice>;
  live: ReadonlySet<string>;
  resumed: ReadonlySet<string>;
  endpoint: (s: SessionInfo) => string;
  onSelect: (sid: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const list = useRef<HTMLDivElement>(null);
  // 切换顶部标签时只定位本组。轮询或收到新输出不应打断用户浏览。
  const selected = rows.find(s => s.id === current)?.id;
  useLayoutEffect(() => {
    if (!selected || !open) return;
    const el = list.current;
    const row = el?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!el || !row) return;
    const top = row.offsetTop;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + row.offsetHeight > el.scrollTop + el.clientHeight) {
      el.scrollTop = top + row.offsetHeight - el.clientHeight;
    }
  }, [selected, open]);

  return <div className="host-session-group host-terminals">
    <button type="button" className="ghost hp-group" data-testid="host-terminal-toggle"
      aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
      {title} <small>{rows.length}</small>
    </button>
    {open && <div className="host-terminal-list" ref={list}>
      {rows.map(s => {
        const notice = notices.get(s.id);
        const agent = agents.get(s.id) ?? notice;
        const phase = agentPhase(s, agents, live, notices, resumed);
        const label = labels.get(s.id) ?? s.host_name;
        const name = s.host_id.startsWith("quick-") ? s.host_name + " · " + label : label;
        const status = s.state !== "Connected" ? stateLabel(s.state).text : phase ? phaseText(phase)
          : notice ? noticeText(notice) : agent?.phase === "done" ? t("本轮已完成") : "";
        const hint = [...new Set([s.host_name, name, agent?.name, agent?.project, endpoint(s), status].filter(Boolean))].join(" · ");
        return <button type="button" key={s.id} className="ghost host-terminal"
          data-testid="host-terminal" data-sid={s.id} data-notice={notice?.kind}
          aria-current={s.id === current || undefined} title={hint}
          aria-label={t("切换到标签") + " · " + hint} onClick={() => onSelect(s.id)}>
          <SessionSymbol name={agent?.name || name} />
          <bdi>{name}</bdi>
          {phase ? <AgentActivity phase={phase} /> : status && <small>{status}</small>}
        </button>;
      })}
    </div>}
  </div>;
}
