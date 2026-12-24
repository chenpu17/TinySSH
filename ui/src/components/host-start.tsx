import type { Host, RemoteSessionRef } from "../adapter/wire";
import { ProjectIcon } from "./project-panel";
import type { Project } from "../workspace/projects";
import { IconFolder, IconChevronRight, IconPersistent, IconRefresh, IconTerminal } from "../icons";
import { t } from "../i18n";
import { remoteKey } from "../workspace/persistent";
import { endpointText } from "../workspace/identity";
import { agentLabel, sessionSummary, viewedAgo, type HistoryMap } from "../workspace/session-history";
import { HostSymbol } from "./host-symbol";
import { SessionSymbol } from "./session-symbol";

interface Props {
  projects: Project[];
  onProjects: (p?: Project) => void;
  host: Host;
  rows: RemoteSessionRef[];
  history: HistoryMap;
  attaching: ReadonlySet<string>;
  connecting: boolean;
  preferred: boolean;
  probing?: boolean;
  liveKeys?: ReadonlySet<string>;
  connect: () => void;
  resume: (row: RemoteSessionRef) => void;
  onCheckRemote?: () => void;
}

export function HostStart({projects, onProjects, host, rows, history, attaching, connecting, preferred, probing = false, liveKeys, connect, resume, onCheckRemote}: Props) {
  const local = host.id === "local";
  return <section className="host-empty" data-testid="host-empty">
    <div className="hs-content">
      <header>
        <HostSymbol id={host.id} local={local}/>
        <div><strong>{host.name}</strong><bdi className="mono">{local ? host.username : endpointText(host)}</bdi></div>
      </header>
      <div className="hs-options">
        <button type="button" disabled={connecting} className="ghost hs-option"
          data-testid="host-empty-connect" onClick={connect}>
          {preferred ? <IconPersistent size={19}/> : <IconTerminal size={19}/>}
          <span><b>{connecting ? t("连接中…") : local ? t("本地终端") : t("新建会话")}</b>
            {!local && <small>{preferred ? t("断线后任务继续运行") : t("直接进入终端，断线后任务可能结束")}</small>}
          </span>
          <IconChevronRight size={14}/>
        </button>
      </div>
      <div className="hs-projects">
        <button className="ghost" data-testid="host-projects" onClick={() => onProjects()}>
          <IconFolder size={15}/>{t("项目收藏")}
        </button>
        {!local && onCheckRemote && (
          <button type="button" className="ghost" data-testid="host-check-persistent"
            disabled={probing || connecting} onClick={onCheckRemote}>
            <IconRefresh size={14}/>{probing ? t("正在检查远端会话…") : t("检查远端持久会话")}
          </button>
        )}
        {projects.slice(0,3).map((p,i) => <button className="ghost" data-testid="host-project"
          key={i} title={p.path} onClick={() => onProjects(p)}><ProjectIcon tool={p.tool}/><bdi>{p.name}</bdi></button>)}
      </div>
      {rows.length>0 && <div className="hs-recent">
        <h3>{t("继续上次工作")}</h3>
        {rows.map(row => {
          const { name, tool, viewed } = sessionSummary(row, host.name, history);
          const agent = agentLabel(row.foreground_agent);
          const busy = attaching.has(remoteKey(row));
          return <button key={remoteKey(row)} className="ghost host-resume" disabled={busy || connecting}
            title={[name, agent ? t("{0} 运行中", agent) : tool && t("最近使用过 {0}", tool), viewed && t("上次查看 {0}", new Date(viewed).toLocaleString())].filter(Boolean).join(" · ")}
            onClick={()=>resume(row)}>
            <SessionSymbol name={agent || name} tool={tool}/><span>{name}</span>
            {viewed ? <time>{viewedAgo(viewed,Date.now())}</time> : liveKeys?.has(remoteKey(row)) && <time>{t("远端运行中")}</time>}
            <small>{busy ? t("接回中…") : t("继续")}</small>
          </button>;
        })}
      </div>}
    </div>
  </section>;
}
