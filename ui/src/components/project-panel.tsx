import { useLayoutEffect, useRef, useState } from "react";
import type { Host, ProjectAction, RemoteSessionRef, SessionInfo } from "../adapter/wire";
import { IconFolder, IconPersistent, IconPlus, IconPencil, IconTrash, IconX } from "../icons";
import { t } from "../i18n";
import { endpointText } from "../workspace/identity";
import { projectCommand, projectLink, sameLink, type ProjectLink, projectTools, safeProjectName, safeProjectPath, type Project, type Tool } from "../workspace/projects";
import { ProjectGit } from "./project-git";
import { SessionSymbol } from "./session-symbol";
import "./project-panel.css";

const labels = { claude: "Claude Code", codex: "Codex", agy: "agy" };
export function ProjectIcon({tool}: {tool: Tool}) {
  return tool === "shell" ? <IconFolder size={16}/> : <SessionSymbol name={labels[tool]}/>;
}
interface Props {
  host: Host;
  git?: Pick<React.ComponentProps<typeof ProjectGit>, "sid"|"canCreate"> & {route: import("../adapter/wire").GitRequest["route"]};
  projects: Project[];
  selected?: Project;
  folder?: string;
  scope?: string;
  cwd: string | null;
  currentRef?: RemoteSessionRef;
  linked: (link: ProjectLink) => { ref: RemoteSessionRef; name: string; tool?: string; local?: string; available: boolean; busy: boolean } | undefined;
  resumeTask: (project: Project, ref: RemoteSessionRef, visible: () => boolean) => void;
  openTabs: { session: SessionInfo; name: string; path?: string }[];
  close: () => void;
  pick: (sid: string) => void;
  save: (project: Project, previous?: Project) => boolean;
  remove: (p: Project) => boolean;
  launch: (project: Project, action: ProjectAction) => void;
}

export function ProjectPanel({host, git, projects, selected, folder, scope, cwd, openTabs, currentRef, linked, resumeTask, close, pick, save, remove, launch}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [gitTarget, setGitTarget] = useState<string>();
  const [creating,setCreating] = useState(false);
  const [choice, setChoice] = useState(selected ?? projects[0]);
  const [editing, setEditing] = useState(!choice || (!!folder && !selected));
  const [removing, setRemoving] = useState(false);
  const [edit, setEdit] = useState<Project>();
  const [name, setName] = useState("");
  const [path, setPath] = useState(folder ?? cwd ?? "");
  const [tool, setTool] = useState<Tool>("shell");
  const [agyMode,setAgyMode] = useState<"agy"|"agy_hub"|"agy_history"|"conversation">("agy");
  const [conversation,setConversation] = useState("");
  const [resume, setResume] = useState(false);
  const [filter, setFilter] = useState("");
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const startEdit = (item?: Project) => {
    setEdit(item);
    setName(item?.name ?? "");
    setPath(item?.path ?? cwd ?? "");
    setTool(item?.tool ?? "shell");
    setEditing(true);
    setRemoving(false);
  };
  const choose = (p: Project) => {
    setGitTarget(undefined);
    setChoice(p);
    setEditing(false);
    setRemoving(false);
    setResume(false); setAgyMode("agy"); setConversation("");
    setFilter("");
  };
  const duplicate = projects.some(p => p !== edit && p.path === path && p.scope === scope);
  const unsupported = host.id !== "local" && host.shell_integration !== true;
  const blocked = !scope || scope !== choice?.scope || !!host.startup_command?.trim() || unsupported;
  const sameHost = !!scope && scope === choice?.scope;
  const associations = choice?.links ?? [];
  const tasks = associations.map(link => ({link, task: sameHost ? linked(link) : undefined}));
  const existing = openTabs.filter(tab => sameHost && tab.path === choice?.path && !tasks.some(x => x.task?.local === tab.session.id));
  const updateLinks = (links: ProjectLink[]) => {
    const next = { ...choice, links };
    if (save(next, choice)) setChoice(next);
  };
  const rebind = !!edit?.links?.length && (edit.scope !== scope || edit.path !== path);
  const action: ProjectAction = choice?.tool === "agy"
    ? agyMode === "conversation" ? {agy_conversation:conversation.trim()} : agyMode
    : resume && choice?.tool === "claude" ? "claude_resume" :
    resume && choice?.tool === "codex" ? "codex_resume" : choice?.tool;
  const withStatus = choice?.tool === "claude" ? (resume ? "claude_resume_status" : "claude_status")
    : choice?.tool === "codex" ? (resume ? "codex_resume_status" : "codex_status") : undefined;
  const visible = projects.filter(p => (p.name + " " + p.path).toLowerCase().includes(filter.toLowerCase()));
  const review = !!gitTarget && gitTarget === git?.sid && sameHost;
  const selection = useRef<Project | undefined>(undefined);
  useLayoutEffect(() => {
    selection.current = editing || removing || review ? undefined : choice;
    return () => { selection.current = undefined; };
  }, [choice, editing, removing, review]);
  const invalid = !safeProjectPath(path);
  const label = name.trim() || (path.split("/").filter(Boolean).at(-1) || host.name).slice(0,72);
  const invalidName = !safeProjectName(label);
  return <dialog ref={dialog} className={"project-panel" + (review ? " reviewing" : "")} data-testid="project-panel"
    onCancel={e => { e.preventDefault(); if (!creating) { if (review) setGitTarget(undefined); else close(); } }} aria-labelledby="projects-heading">
    <header>
      <div><strong id="projects-heading">{review ? t("Git 变更") : t("项目收藏")}</strong>
        <bdi>{host.id === "local" ? host.name : endpointText(host)}</bdi></div>
      <button className="ghost" aria-label={t("关闭")} disabled={creating} onClick={close}><IconX size={16}/></button>
    </header>
    {review && git ? <ProjectGit sid={git.sid} canCreate={git.canCreate} pending={setCreating}
      root={{path:choice.path,route:git.route}} back={()=>setGitTarget(undefined)}
      openFolder={path=>{
        const found = projects.find(p=>p.path===path && p.scope===scope);
        if (found) choose(found);
        else { setGitTarget(undefined); startEdit(); setPath(path); }
      }}/> : <div className="project-body">
      <aside>
        <button className="ghost" data-testid="project-new" onClick={() => startEdit()}><IconPlus size={15}/>{t("添加项目")}</button>
        {projects.length > 5 && <input value={filter} onChange={e => setFilter(e.target.value)}
          placeholder={t("筛选项目")} aria-label={t("筛选项目")}/>}
        {visible.map((p,i) => <button key={i} className="ghost project-row" data-testid="project-row"
          title={p.path} aria-pressed={editing ? edit === p : choice === p} onClick={() => choose(p)}>
          <ProjectIcon tool={p.tool}/><span><bdi>{p.name}</bdi><small dir="ltr">{p.path}</small></span>
        </button>)}
        {!visible.length && <small>{projects.length ? t("没有匹配的项目") : t("收藏常用目录，下次从这里打开。")}</small>}
      </aside>
      <section>
        {editing ? <>
          <h3>{edit ? t("编辑项目") : t("添加项目")}</h3>
          <label>{t("项目目录")}<input dir="ltr" className="mono" data-testid="project-path" placeholder="/srv/project"
            value={path} onChange={e => setPath(e.target.value)} autoComplete="off" /></label>
          <label>{t("显示名称")}<input data-testid="project-name" value={name} maxLength={72}
            placeholder={path.split("/").filter(Boolean).at(-1) || host.name} onChange={e => setName(e.target.value)}/></label>
          <label>{t("启动方式")}<select value={tool} data-testid="project-tool" onChange={e => setTool(e.target.value as Tool)}>
            {projectTools.map(k => <option key={k} value={k}>{k === "shell" ? t("只进入目录") : labels[k]}</option>)}
          </select></label>
          <p role="status">{!scope ? t("请先连接并核对主机指纹，再收藏项目。") :
            invalid && path ? t("请填写绝对路径，暂不支持特殊字符和上级目录。") :
            invalidName ? t("名称包含不支持的字符，请修改。") :
            duplicate ? t("已收藏此目录，请编辑已有项目。") :
            rebind ? t("更换目录或连接身份会解除原有会话关联。") :
            t("请确认目录。名称、路径和连接标识保存在本机。")}</p>
          <footer>
            {choice && <button className="ghost" onClick={() => choose(choice)}>{t("取消")}</button>}
            <button className="sc-send-btn" data-testid="project-save" disabled={!scope || invalid || invalidName || duplicate}
              onClick={() => {
                const item = { hostId: host.id, scope: scope!, path, name: label, tool, links: rebind ? undefined : edit?.links };
                if (save(item,edit)) choose(item);
              }}>{t("保存项目")}</button>
          </footer>
        </> : choice && <>
          <div className="project-head"><ProjectIcon tool={choice.tool}/><h3><bdi>{choice.name}</bdi></h3>
            <button className="ghost" aria-label={t("编辑项目")} data-testid="project-edit" onClick={() => startEdit(choice)}><IconPencil size={14}/></button>
            <button className="ghost" aria-label={t("移除收藏")} data-testid="project-remove" onClick={() => setRemoving(!removing)}><IconTrash size={14}/></button>
          </div>
          <div className="project-path mono" dir="ltr">{choice.path}</div>
          {removing ? <>
            <p>{t("只移除本机收藏，保留目录、文件和终端。")}</p>
            <footer><button className="ghost" onClick={() => setRemoving(false)}>{t("取消")}</button>
              <button className="ghost" data-testid="project-confirm-remove" onClick={() => {
                if (!remove(choice)) return;
                const next = projects.find(p => p !== choice);
                if (next) choose(next); else close();
              }}>{t("确认移除")}</button></footer>
          </> : <>
            {tasks.length > 0 && <div className="project-links">
              {tasks.map(({link, task}) => <div key={link.session_id + link.session_epoch} className="project-link">
                <button className="ghost project-switch" data-testid="project-task" disabled={!task?.available || task.busy}
                  onClick={() => { if (task?.local) pick(task.local); else if (task) resumeTask(choice, task.ref, () => selection.current === choice); }}>
                  {task?.tool ? <SessionSymbol name={task.tool}/> : <IconPersistent size={15}/>}
                  <bdi title={link.session_id}>{task?.name ?? t("关联不可用")}
                    {!task?.name.endsWith(" · " + link.session_id.slice(0,5)) && " · " + link.session_id.slice(0,6)}
                  </bdi>
                  <span>{task?.busy ? t("接回中…") : task?.local ? t("切回终端") : t("接回")}</span>
                </button>
                <button data-testid="project-unlink" className="ghost" aria-label={t("解除关联，保留远端任务")} title={t("解除关联，保留远端任务")}
                  onClick={() => updateLinks(associations.filter(x => x !== link))}><IconX size={13}/></button>
              </div>)}
            </div>}
            {currentRef && sameHost && associations.length < 64 && !associations.some(x => sameLink(x,currentRef)) &&
              <button className="ghost project-bind" data-testid="project-bind"
                onClick={() => updateLinks([projectLink(currentRef), ...associations])}>
                <IconPersistent size={15}/>{t("关联当前持久会话")}
              </button>}
            {existing.map(({session, name}) => <button key={session.id} data-testid="project-switch" className="ghost project-switch"
              onClick={() => pick(session.id)}><bdi>{name}</bdi><span>{t("切回终端")}</span></button>)}
            {(choice.tool === "codex" || choice.tool === "claude") &&
              <label className="project-check"><input type="checkbox" data-testid="project-resume"
                checked={resume} onChange={e => setResume(e.target.checked)}/>{t("打开工具自带的历史选择器")}</label>}
            {choice.tool === "agy" && <>
              <label>{t("agy 启动方式")} <select data-testid="agy-mode" value={agyMode} onChange={e=>setAgyMode(e.target.value as typeof agyMode)}>
                <option value="agy">{t("新对话")}</option>
                <option value="agy_hub">Hub · localhost:4400</option>
                <option value="agy_history">{t("列出最近 20 个对话")}</option>
                <option value="conversation">{t("按对话 ID 恢复")}</option>
              </select></label>
              {agyMode === "conversation" && <input aria-label={t("对话 ID")} placeholder={t("对话 ID")} data-testid="agy-id" value={conversation} maxLength={128} onChange={e=>setConversation(e.target.value)}/>}
              {agyMode === "agy_hub" && <p>{t("启动后打开终端中的链接。SSH 需要确认转发，勿分享登录链接。")}</p>}
              {agyMode === "agy_history" && <p>{t("在新终端显示 agy 的历史列表。复制 ID 后在这里选择恢复。")}</p>}
            </>}
            {choice.tool !== "shell" && <code>{projectCommand(action)}</code>}
            <p role="status">{!scope || scope !== choice.scope ? t("连接身份已变更，请核对并重新保存。") :
              host.startup_command?.trim() ? t("此主机已配置启动命令，请手动打开项目。") :
              unsupported ? t("请先启用 Shell 集成，再启动项目。") :
              t("在新终端进入目录。仅支持已启用集成的 Bash 和 Zsh。")}</p>
            <footer>
              {git && sameHost && <button className="ghost" data-testid="project-git-open"
                title={t("仅在信任的仓库中打开。通过当前连接运行 Git。")}
                onClick={()=>setGitTarget(git.sid)}>{t("Git 变更")}</button>}
              {withStatus && <button className="ghost" data-testid="project-launch-status" disabled={blocked}
                title={t("仅本次启动启用状态提醒，不改配置文件。请在工具内核对信任提示。")}
                onClick={() => launch(choice,withStatus)}>{t("带提醒启动")}</button>}
              <button className="sc-send-btn" data-testid="project-launch" disabled={blocked || projectCommand(action) === undefined}
              onClick={() => launch(choice,action)}>{existing.length || tasks.length ? t("另开终端") : t("在新终端打开")}</button></footer>
          </>}
        </>}
      </section>
    </div>}
  </dialog>;
}
