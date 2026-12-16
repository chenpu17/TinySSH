import type { Host, RemoteSessionRef } from "../adapter/wire";
import { ProjectIcon } from "./project-panel";
import type { Project } from "../workspace/projects";
import { IconFolder, IconChevronRight, IconPersistent, IconTerminal } from "../icons";
import { t } from "../i18n";
import { remoteKey } from "../workspace/persistent";
import { endpointText } from "../workspace/identity";
import { sessionSummary, viewedAgo, type HistoryMap } from "../workspace/session-history";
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
  managed: boolean;
  preferred: boolean;
  connect: (mode: "direct" | "persistent" | "managed") => void;
  resume: (row: RemoteSessionRef) => void;
}

export function HostStart({projects, onProjects, host, rows, history, attaching, connecting, managed, preferred, connect, resume}: Props) {
  const local = host.id === "local";
  const choices = local ? ["direct"] as const : managed && !preferred ? ["managed","direct"] as const : preferred ? ["persistent","direct"] as const : ["direct","persistent"] as const;
  return <section className="host-empty" data-testid="host-empty">
    <div className="hs-content">
      <header>
        <HostSymbol id={host.id} local={local}/>
        <div><strong>{host.name}</strong><bdi className="mono">{local ? host.username : endpointText(host)}</bdi></div>
      </header>
      <div className="hs-options">
        {choices.map((mode,i) => {
          const keep = mode === "persistent";
          const flexible = mode === "managed";
          return <button type="button" key={mode} disabled={connecting}
            className="ghost hs-option" data-testid={i===0?"host-empty-connect":"host-empty-alternative"}
            data-mode={mode} onClick={()=>connect(mode)}>
            {keep || flexible ? <IconPersistent size={19}/> : <IconTerminal size={19}/>}
            <span><b>{connecting ? t("连接中…") : local ? t("本地终端") : flexible ? t("新建托管终端") : keep ? t("新建持久会话") : t("新建普通 SSH")}</b>
              {!local && <small>{flexible ? t("关闭时结束，随时可开启「保持运行」") : keep ? preferred ? t("断线后任务继续运行") : t("先连接并检查助手，确认后才安装") : t("直接进入终端，断线后任务可能结束")}</small>}
            </span>
            <IconChevronRight size={14}/>
          </button>;
        })}
      </div>
      <div className="hs-projects">
        <button className="ghost" data-testid="host-projects" onClick={() => onProjects()}>
          <IconFolder size={15}/>{t("项目收藏")}
        </button>
        {projects.slice(0,3).map((p,i) => <button className="ghost" data-testid="host-project"
          key={i} title={p.path} onClick={() => onProjects(p)}><ProjectIcon tool={p.tool}/><bdi>{p.name}</bdi></button>)}
      </div>
      {rows.length>0 && <div className="hs-recent">
        <h3>{t("继续上次工作")}</h3>
        {rows.map(row => {
          const { name, tool, viewed } = sessionSummary(row, host.name, history);
          const busy = attaching.has(remoteKey(row));
          return <button key={remoteKey(row)} className="ghost host-resume" disabled={busy || connecting}
            title={[name, tool && t("最近使用过 {0}", tool), viewed && t("上次查看 {0}", new Date(viewed).toLocaleString())].filter(Boolean).join(" · ")}
            onClick={()=>resume(row)}>
            <SessionSymbol name={name} tool={tool}/><span>{name}</span>
            {viewed && <time>{viewedAgo(viewed,Date.now())}</time>}
            <small>{busy ? t("接回中…") : t("接回")}</small>
          </button>;
        })}
      </div>}
    </div>
  </section>;
}
