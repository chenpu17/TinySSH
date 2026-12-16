import { useEffect, useRef, useState } from "react";
import type { GitAction, GitFile, GitRequest, GitResponse } from "../adapter/wire";
import { invoke } from "../adapter/bridge";
import { friendlyError } from "../app-data";
import { IconChevronLeft, IconFolder, IconPlus, IconRefresh } from "../icons";
import { t } from "../i18n";
import { safeProjectPath } from "../workspace/projects";
import "./project-git.css";

type Props = {
  sid: string;
  root: Pick<GitRequest,"path"|"route">;
  canCreate: boolean;
  back: () => void;
  openFolder: (path:string) => void;
  pending: (value:boolean) => void;
};

function validBranch(s: string) {
  return /^[a-z0-9_][a-z0-9._/-]{0,95}$/i.test(s) && !s.includes("..") && s !== "HEAD" &&
    s.split("/").every(p => !!p && !p.startsWith(".") && !p.endsWith(".") && !p.endsWith(".lock"));
}

type Patch = Extract<GitResponse,{kind:"diff"}>;
function FileDiff({patch}: {patch:Patch}) {
  if (patch.summary) return <p className="pg-message" role="status">{{
    binary:t("二进制文件，仅显示状态。"), large:t("差异过大，请在终端查看。"),
    empty:t("没有可显示的差异，请刷新列表。"), encoding:t("非 UTF-8 文件，仅显示状态。"),
  }[patch.summary]}</p>;
  return <pre className="mono pg-patch" data-testid="git-patch" tabIndex={0} dir="ltr">
    {patch.text.split("\n").map((line,i)=>{
      const type = line.startsWith("@@") ? "hunk" : line.startsWith("+++") || line.startsWith("---") ? "header" :
        line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : "normal";
      return <span key={i} data-line={type}>{line}{"\n"}</span>;
    })}
  </pre>;
}

export function ProjectGit({sid,root,canCreate,back,openFolder,pending}:Props) {
  const [mode,setMode] = useState<"status"|"trees">("status");
  const [rows,setRows] = useState<Extract<GitResponse,{kind:"status"|"trees"}>>();
  const [selection,setSelection] = useState<{file:string;staged:boolean}>();
  const [patch,setPatch] = useState<Patch>();
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const [creating,setCreating] = useState(false);
  const [confirming,setConfirming] = useState(false);
  const [branch,setBranch] = useState("");
  const [folder,setFolder] = useState("");
  const [added,setAdded] = useState("");
  const lock = useRef(false);
  const serial = useRef(0);
  const path = root.path.replace(/\/+$/,"");
  const parent = path.slice(0,path.lastIndexOf("/")+1);
  const target = parent + folder;
  const valid = validBranch(branch) && !!folder.trim() && !folder.startsWith(".") &&
    !folder.includes("/") && target !== path && safeProjectPath(target);
  const call = (action:GitAction) => invoke("project_git",{sid,request:{...root,action}});

  async function load(action: GitAction) {
    if (lock.current) return;
    const id = ++serial.current;
    const change = action.kind === "create";
    if (change) {
      lock.current = true;
      pending(true);
    }
    setError("");
    setPatch(undefined);
    setSelection(action.kind==="diff" ? action : undefined);
    setBusy(true);
    if (action.kind==="trees" || action.kind==="status") {
      setMode(action.kind);
      setRows(undefined);
      setCreating(false);
      setConfirming(false);
      setAdded("");
    }
    try {
      let data = await call(action);
      if (id!==serial.current) return;
      if (data.kind==="created" && change) {
        setAdded(action.target);
        setCreating(false);
        setConfirming(false);
        setBranch("");
        setFolder("");
        data=await call({kind:"trees"});
      }
      if (id!==serial.current) return;
      if (data.kind === "diff") setPatch(data);
      else if (data.kind !== "created") setRows(data);
    } catch (e) {
      if (id!==serial.current) return;
      if (change) {
        // 不确定时必须先核对状态，不允许连续点击补发。
        setCreating(false);
        setConfirming(false);
        setRows(undefined);
      }
      setError(friendlyError(e));
    } finally {
      if (change) { lock.current=false; pending(false); }
      if (id===serial.current) setBusy(false);
    }
  }

  useEffect(()=>{
    // 只有用户已经点击 Git 入口时才挂载。避免 StrictMode 重复请求。
    const timer=window.setTimeout(()=>void load({kind:"status"}),0);
    return ()=>{window.clearTimeout(timer); serial.current++;};
  },[]);
  const filter = (files: GitFile[], staged:boolean) => files.filter(row=>
    row.index!=="?" && (staged ? row.index : row.working)!==" ");
  return <div data-testid="project-git" className="project-git">
    <div className="pg-tools">
      <button className="ghost" data-testid="git-back" onClick={back} disabled={lock.current}><IconChevronLeft size={15}/>{t("项目收藏")}</button>
      <bdi dir="ltr" className="mono" title={root.path}>{root.path}</bdi>
      <div className="pg-modes">
        {(["status","trees"] as const).map(k=><button className="ghost" key={k} data-testid={"git-"+k}
          disabled={lock.current} aria-pressed={mode===k} onClick={()=>void load({kind:k})}>
          {k==="status" ? t("变更") : t("工作树")}
        </button>)}
      </div>
      <button className="ghost" disabled={busy} data-testid="git-refresh" aria-label={t("刷新")}
        onClick={()=>void load({kind:mode})}><IconRefresh size={15}/></button>
    </div>
    {error && <p role="alert" className="pg-error">{error}</p>}
    {busy && !selection && <p role="status" className="pg-message">{lock.current ? t("正在创建工作树…") : t("正在读取 Git 信息…")}</p>}
    {rows?.kind==="status" && <div className="pg-review">
      <div className="pg-list">
        {rows.limited && <p role="status">{t("仅显示部分变更，请在终端查看完整列表。")}</p>}
        {rows.skipped>0 && <p>{t("已跳过 {0} 个不支持的路径",rows.skipped)}</p>}
        {!rows.files.length && !rows.skipped && !rows.limited && <p>{t("工作区干净")}</p>}
        {(["working","index","new"] as const).map(group=>{
          const staged=group==="index";
          const files=group==="new" ? rows.files.filter(row=>row.index==="?") : filter(rows.files,staged);
          return files.length>0 && <div key={group}>
            <h4>{{working:t("未暂存"), index:t("已暂存"), new:t("未跟踪")}[group]} <small>{files.length}</small></h4>
            {files.map(row=><button key={row.path} className="ghost" title={row.path} data-testid={"git-file-"+group}
              aria-pressed={selection?.file===row.path && selection.staged===staged}
              disabled={!row.preview} onClick={()=>void load({kind:"diff",file:row.path,staged})}>
              <span>{staged ? row.index : row.working}</span><bdi dir="ltr">{row.path}</bdi>
            </button>)}
          </div>;
        })}
      </div>
      <div className="pg-preview" aria-busy={busy}>
        {selection && <bdi className="pg-file mono" dir="ltr" title={selection.file}>{selection.file}</bdi>}
        {patch ? <FileDiff patch={patch}/> : !error && <p className="pg-message">
          {busy ? t("正在读取 Git 信息…") : t("选择已跟踪文件查看差异。未跟踪文件只列名称。")}
        </p>}
      </div>
    </div>}
    {rows?.kind==="trees" && !busy && <div className="pg-trees">
      {added && <p role="status">{t("已创建工作树")} · <bdi>{added}</bdi></p>}
      {!creating && <>
        {rows.trees.map(tree=><div key={tree.path} className="pg-tree">
          <IconFolder size={16}/>
          <div><bdi>{tree.branch || t("未关联分支")} · {tree.head.slice(0,9)}</bdi>
            <small className="mono" dir="ltr" title={tree.path}>{tree.path}</small></div>
          {tree.locked && <small>{t("已锁定")}</small>}
          {tree.prunable ? <small>{t("目录不可用")}</small> :
            <button className="ghost" data-testid="git-save-folder" disabled={!safeProjectPath(tree.path)}
              onClick={()=>openFolder(tree.path)}>{t("查看项目")}</button>}
        </div>)}
        <footer>
          <button className="ghost" data-testid="git-new" disabled={!canCreate || !rows.head}
            onClick={()=>setCreating(true)}><IconPlus size={15}/>{t("新建工作树")}</button>
        </footer>
        {!canCreate && <p>{t("只读会话无法创建工作树。")}</p>}
        {!rows.head && <p>{t("需要已有提交才能创建工作树。")}</p>}
      </>}
      {creating && rows.head && <div className="pg-create">
        <label>{t("新分支")}<input autoComplete="off" spellCheck={false} maxLength={96} value={branch} disabled={confirming}
          data-testid="git-branch" placeholder="feature/next" onChange={e=>setBranch(e.target.value)}/></label>
        <label>{t("同级新目录")}<input autoComplete="off" maxLength={128} value={folder} disabled={confirming}
          data-testid="git-folder" placeholder="project-next" onChange={e=>setFolder(e.target.value)}/></label>
        <code dir="ltr">{target}</code>
        <p>{t("基于提交 {0} 创建新分支和独立目录。未提交的更改不会复制。",rows.head.slice(0,12))}</p>
        {(!valid && !!branch && !!folder) && <p role="alert">{t("请检查分支和目录名称。")}</p>}
        <footer>
          <button className="ghost" onClick={()=>confirming ? setConfirming(false) : setCreating(false)}>{t("取消")}</button>
          {confirming ? <button key="confirm" className="sc-send-btn" data-testid="git-create" disabled={!valid || !canCreate}
            onClick={()=>void load({kind:"create",branch,target,base:rows.head!})}>{t("确认创建工作树")}</button> :
          <button key="review" className="sc-send-btn" data-testid="git-review" disabled={!valid} onClick={()=>setConfirming(true)}>{t("核对信息")}</button>}
        </footer>
      </div>}
    </div>}
  </div>;
}
