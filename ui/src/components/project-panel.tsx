import { useLayoutEffect, useRef, useState } from "react";
import type { Host, ProjectAction, SessionInfo } from "../adapter/wire";
import { IconFolder, IconPlus, IconPencil, IconTrash, IconX } from "../icons";
import { t } from "../i18n";
import { endpointText } from "../workspace/identity";
import { projectCommand, projectTools, safeProjectName, safeProjectPath, type Project, type Tool } from "../workspace/projects";
import { SessionSymbol } from "./session-symbol";
import "./project-panel.css";

const labels = { claude: "Claude Code", codex: "Codex", agy: "agy" };
export function ProjectIcon({tool}: {tool: Tool}) {
  return tool === "shell" ? <IconFolder size={16}/> : <SessionSymbol name={labels[tool]}/>;
}
interface Props {
  host: Host;
  projects: Project[];
  selected?: Project;
  folder?: string;
  scope?: string;
  cwd: string | null;
  openTabs: { session: SessionInfo; name: string; path?: string }[];
  close: () => void;
  pick: (sid: string) => void;
  save: (project: Project, previous?: Project) => boolean;
  remove: (p: Project) => boolean;
  launch: (project: Project, action: ProjectAction) => void;
}

export function ProjectPanel({host, projects, selected, folder, scope, cwd, openTabs, close, pick, save, remove, launch}: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [choice, setChoice] = useState(selected ?? projects[0]);
  const [editing, setEditing] = useState(!choice || (!!folder && !selected));
  const [removing, setRemoving] = useState(false);
  const [edit, setEdit] = useState<Project>();
  const [name, setName] = useState("");
  const [path, setPath] = useState(folder ?? cwd ?? "");
  const [tool, setTool] = useState<Tool>("shell");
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
    setChoice(p);
    setEditing(false);
    setRemoving(false);
    setResume(false);
    setFilter("");
  };
  const duplicate = projects.some(p => p !== edit && p.path === path && p.scope === scope);
  const unsupported = host.id !== "local" && host.shell_integration !== true;
  const blocked = !scope || scope !== choice?.scope || !!host.startup_command?.trim() || unsupported;
  const existing = openTabs.filter(tab => tab.path === choice?.path);
  const action: ProjectAction = resume && choice?.tool === "claude" ? "claude_resume" :
    resume && choice?.tool === "codex" ? "codex_resume" : choice?.tool;
  const visible = projects.filter(p => (p.name + " " + p.path).toLowerCase().includes(filter.toLowerCase()));
  const invalid = !safeProjectPath(path);
  const label = name.trim() || (path.split("/").filter(Boolean).at(-1) || host.name).slice(0,72);
  const invalidName = !safeProjectName(label);
  return <dialog ref={dialog} className="project-panel" data-testid="project-panel"
    onCancel={e => { e.preventDefault(); close(); }} aria-labelledby="projects-heading">
    <header>
      <div><strong id="projects-heading">{t("项目收藏")}</strong>
        <bdi>{host.id === "local" ? host.name : endpointText(host)}</bdi></div>
      <button className="ghost" aria-label={t("关闭")} onClick={close}><IconX size={16}/></button>
    </header>
    <div className="project-body">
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
            t("请确认目录。名称、路径和连接标识保存在本机。")}</p>
          <footer>
            {choice && <button className="ghost" onClick={() => choose(choice)}>{t("取消")}</button>}
            <button className="sc-send-btn" data-testid="project-save" disabled={!scope || invalid || invalidName || duplicate}
              onClick={() => {
                const item = { hostId: host.id, scope: scope!, path, name: label, tool };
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
            {existing.map(({session, name}) => <button key={session.id} data-testid="project-switch" className="ghost project-switch"
              onClick={() => pick(session.id)}><bdi>{name}</bdi><span>{t("切回终端")}</span></button>)}
            {(choice.tool === "codex" || choice.tool === "claude") &&
              <label className="project-check"><input type="checkbox" data-testid="project-resume"
                checked={resume} onChange={e => setResume(e.target.checked)}/>{t("打开工具自带的历史选择器")}</label>}
            {choice.tool !== "shell" && <code>{projectCommand(action)}</code>}
            <p role="status">{!scope || scope !== choice.scope ? t("连接身份已变更，请核对并重新保存。") :
              host.startup_command?.trim() ? t("此主机已配置启动命令，请手动打开项目。") :
              unsupported ? t("请先启用 Shell 集成，再启动项目。") :
              t("在新终端进入目录。仅支持已启用集成的 Bash 和 Zsh。")}</p>
            <footer><button className="sc-send-btn" data-testid="project-launch" disabled={blocked}
              onClick={() => launch(choice,action)}>{existing.length ? t("另开终端") : t("在新终端打开")}</button></footer>
          </>}
        </>}
      </section>
    </div>
  </dialog>;
}
