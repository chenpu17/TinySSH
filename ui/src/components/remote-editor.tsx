import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "../adapter/bridge";
import { errMsg } from "../adapter/errors";
import { friendlyError } from "../app-data";
import { t } from "../i18n";
import type { ToastItem } from "./app-overlays";

type Target = { sid: string; path: string; host: string };
type Editing = Target & { token: string; local: string };
export function useRemoteEditor(sid: string | null, toast: (kind:"err"|"info", message:string, action?: ToastItem["action"], ttlMs?: number)=>void) {
  const [preview,setPreview] = useState<(Target & {token:string; text:string; editable:boolean}) | null>(null);
  const [edit,setEdit] = useState<Editing | null>(null);
  const [status,setStatus] = useState("");
  const [pending,setPending] = useState(false);
  const [paused,setPaused] = useState(false);
  const [busy,setBusy] = useState(false);
  const dialog=useRef<HTMLDialogElement>(null);
  const request=useRef(0);
  useLayoutEffect(()=>{ request.current++; setPreview(null); },[sid]);
  useLayoutEffect(()=>{
    if (!preview) return;
    const el=dialog.current!;
    el.showModal();
    return ()=>el.close();
  },[preview]);
  const open=async (target:Target)=>{
    if (edit || busy) { toast("info",t("请先结束已有编辑")); return; }
    const id=++request.current;
    try {
      const {text,token,editable}=await invoke("remote_editor",{ ...target,op:"preview",token:"" });
      if(id===request.current && token && text!==undefined) setPreview({...target,text,token,editable:editable===true});
    } catch(e){ if(id===request.current) toast("err",friendlyError(e)); }
  };
  const start=async ()=>{
    if (!preview?.editable || busy || preview.sid!==sid) return;
    setBusy(true);
    try {
      const {sid,path,host,token}=preview;
      const result=await invoke("remote_editor",{sid,path,token,op:"start"});
      if(result.local && result.token){
        setEdit({sid,path,host,local:result.local,token:result.token});
        setPaused(false);setPending(false);setStatus(t("等待本机保存"));
      }
    } catch(e){ toast("err",friendlyError(e)); }
    finally {setBusy(false);setPreview(null);}
  };
  useEffect(()=>{
    if(!edit || paused || busy)return;
    let stopped=false;
    let timer:number;
    const sync=async ()=>{
      try {
        const result=await invoke("remote_editor",{...edit,op:"sync"});
        if(stopped)return;
        setPending(!!result.pending);
        if(result.saved)setStatus(t("已回写远端") + " · " + new Date().toLocaleTimeString());
        timer=window.setTimeout(sync,1200);
      }catch(e){
        if(stopped)return;
        // 超时等通用错误映射会吞掉需要用户核对的远端暂存或原件路径。
        const raw=errMsg(e);
        setStatus(raw.includes("/.tinyssh-") ? raw : friendlyError(e));
        setPaused(true);
      }
    };
    timer=window.setTimeout(sync,1200);
    return ()=>{stopped=true;clearTimeout(timer);};
  },[edit,paused,busy]);
  const reveal = (path:string) => void invoke("reveal_path",{path}).catch(e=>toast("err",friendlyError(e)));
  const retry=async ()=>{
    if(!edit || !paused || busy)return;
    setBusy(true);
    try {
      const result=await invoke("remote_editor",{...edit,op:"retry"});
      setPending(!!result.pending);
      setStatus(t("等待本机保存"));
      setPaused(false);
    } catch(e) {
      const raw=errMsg(e);
      setStatus(raw.includes("/.tinyssh-") ? raw : friendlyError(e));
    } finally {setBusy(false);}
  };
  const stop=async ()=>{
    if(!edit||busy)return;
    setBusy(true);
    try {
      const result=await invoke("remote_editor",{...edit,op:"stop"});
      if(result.kept)toast("info",t("未同步的副本已保留在 {0}",edit.local),{
        label:t("定位本机副本"), title:edit.local, run:()=>reveal(edit.local)
      },0);
      setEdit(null);
    }catch(e){toast("err",friendlyError(e));}
    finally{setBusy(false);}
  };
  return { open, modal:!!preview, view:<>
    {preview && <dialog className="clip-image text-preview" ref={dialog} data-testid="remote-preview"
      onCancel={e=>{e.preventDefault(); if(!busy)setPreview(null);}} aria-label={t("文本预览")}>
      <bdi>{preview.host} · {preview.path}</bdi>
      <pre className="mono">{preview.text}</pre>
      <p>{!preview.editable ? t("当前会话、文件权限或服务器不支持安全回写，仅可预览。") : t("用系统文本编辑器打开本机临时副本，保存后自动回写此文件。结束前请关闭编辑器。")}</p>
      <footer><button className="ghost" disabled={busy} onClick={()=>setPreview(null)}>{t("取消")}</button>
        {preview.editable && <button data-testid="edit-start" disabled={busy} onClick={()=>void start()}>{t("打开并允许回写")}</button>}</footer>
    </dialog>}
    {edit && <aside className="edit-status" data-testid="edit-status" role="status">
      <bdi>{edit.host} · {edit.path}</bdi>
      <span className={paused?"err":"dim"}>{paused?t("回写已暂停")+" · "+status:pending?t("本机有改动，等待回写…"):status}</span>
      {paused && <small className="mono">{edit.local}</small>}
      <div className="edit-actions">
        {paused && <button data-testid="edit-retry" disabled={busy} onClick={()=>void retry()}>{t("重试同步")}</button>}
        <button className="ghost" data-testid="edit-reveal" onClick={()=>reveal(edit.local)}>{t("定位本机副本")}</button>
        <button data-testid="edit-stop" className="ghost" disabled={busy} onClick={()=>void stop()}>{t("结束编辑")}</button>
      </div>
    </aside>}
  </> };
}
