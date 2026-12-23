import { useRef, useState } from "react";
import { useDialogFocus } from "../app-data";
import { t } from "../i18n";
import { clampIntoView } from "./ctx-menus";
import type { RemoteSessionRef, SessionInfo } from "../adapter/wire";

export type SessionMenuTarget = { row: RemoteSessionRef; x: number; y: number };

export function SessionMenu({target, local, name, close, rename, open, detach, end, forget}: {
  target: SessionMenuTarget;
  local?: SessionInfo;
  name: string;
  close: () => void;
  rename: (value:string) => void;
  open: () => void;
  detach: () => void;
  end: () => void;
  forget?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(editing, ref);
  const act = (action: () => void) => () => { close(); action(); };
  if (editing) return <div className="confirm-mask" onClick={close}>
    <div ref={ref} className="confirm-dialog" role="dialog" aria-modal="true" aria-label={t("重命名会话")} onClick={e=>e.stopPropagation()}>
      <form onSubmit={e=>{e.preventDefault(); act(()=>rename(value.trim()))();}}>
        <label>{t("重命名会话")}
          <input className="sc-filter-input" data-testid="session-name" data-autofocus maxLength={64}
            value={value} onChange={e=>setValue(e.target.value)}/>
        </label>
        <div className="hk-actions">
          <button type="button" className="ghost" onClick={close}>{t("取消")}</button>
          <button type="submit" className="primary" disabled={!value.trim()}>{t("保存")}</button>
        </div>
      </form>
    </div>
  </div>;
  return <>
    <div className="pop-mask" onClick={close} onContextMenu={e=>{e.preventDefault(); close();}}/>
    <div className="ctx-menu" role="menu" data-testid="session-menu" ref={clampIntoView} style={{left:target.x,top:target.y}}>
      <div className="menu-target"><span>{name}</span></div>
      <button type="button" className="sm-item" role="menuitem" onClick={act(open)}>{local && local.state !== "Disconnected" ? t("切换到标签") : t("继续")}</button>
      <button type="button" className="sm-item" role="menuitem" onClick={()=>setEditing(true)}>{t("重命名会话")}</button>
      {local && <button type="button" className="sm-item" role="menuitem" onClick={act(detach)}>{t("断开连接")}</button>}
      {!local && forget && <button type="button" className="sm-item" role="menuitem" onClick={act(forget)}>{t("移除本机记录")}</button>}
      {(!local || (local.state==="Connected" && !local.persistent_read_only)) &&
        <button type="button" className="sm-item tm-danger" role="menuitem" onClick={act(end)}>{local ? t("结束会话") : t("接回并确认结束…")}</button>}
    </div>
  </>;
}
