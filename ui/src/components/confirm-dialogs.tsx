import { useRef } from "react";
// 确认对话框群（App.tsx 拆分③）：关闭会话、退出应用、删除主机、删除凭据四个对话框，
// 从 App.tsx 原样出仓——开合 state、各 dialogRef、useDialogFocus 焦点陷阱与
// confirmAction/confirmQuit 等动作全部留在宿主，本组件只收 props 呈现，零语义变更。
import { t } from "../i18n";
import type { SessionInfo } from "../adapter/wire";

// 危险动作确认 union（即 App.tsx 中 confirm state 的内联类型注解，宿主保留原注解）
export type ConfirmState =
  | { kind: "closeSession"; sid: string; hostName: string; paneCount: number; persistent?: boolean; hostId: string; choice?: [string, string]; terminate?: [string, string] }
  | { kind: "deleteHost"; id: string; name: string }
  | { kind: "deleteIdentity"; id: string; label: string };

interface ConfirmDialogsProps {
  // 危险确认族（关闭会话 / 退出 / 删主机 / 删凭据）
  confirm: ConfirmState | null;
  setConfirm: (c: ConfirmState | null) => void;
  closeConfirmRef: { current: HTMLDivElement | null };
  confirmImpact: { forwards: number } | null;
  confirmAction: (action?: "remember" | "end") => Promise<void>;
  transferCount: number;
  /** 危险确认在途：按钮禁用并显示进行中文案，防双击重复执行/假失败 */
  confirmBusy: boolean;
  sessionLabels: ReadonlyMap<string,string>;
  autoRestore: boolean;
  quitSummary: { sessions: SessionInfo[]; forwards: number } | null;
  setQuitSummary: (v: { sessions: SessionInfo[]; forwards: number } | null) => void;
  quitConfirmRef: { current: HTMLDivElement | null };
  confirmQuit: () => Promise<void>;
  quitBusy: boolean;
  cancelQuit: () => void | Promise<void>;
  delHostRef: { current: HTMLDivElement | null };
  delIdentRef: { current: HTMLDivElement | null };
}

export function ConfirmDialogs({
  confirm, setConfirm, closeConfirmRef, confirmImpact, confirmAction, confirmBusy,
  autoRestore, transferCount, quitSummary, sessionLabels, setQuitSummary, quitConfirmRef, confirmQuit, quitBusy, cancelQuit, delHostRef, delIdentRef,
}: ConfirmDialogsProps) {
  const remember = useRef<HTMLInputElement>(null);
  return (
    <>
        {confirm?.kind === "closeSession" && (
          <div className="confirm-mask" onClick={() => { if (!confirmBusy) setConfirm(null); }}>
            <div className="confirm-dialog" ref={closeConfirmRef} role="dialog" aria-modal="true" aria-labelledby="dlg-close-title" onClick={(e) => e.stopPropagation()}>
              {/* R23 §6.4/§342：入口统一命名「关闭会话」；影响行只说可查证的
                  （转发数），任务/传输状态未知时明确未知，不声称空闲 */}
              <div className="hk-title" id="dlg-close-title">{confirm.terminate ? t("终止远端任务「{0}」？", confirm.hostName)
                : confirm.choice ? t("关闭「{0}」？", confirm.hostName)
                : confirm.persistent ? t("断开「{0}」？", confirm.hostName) : t("关闭与 {0} 的会话？", confirm.hostName)}</div>
              <div>{confirm.terminate ? t("远端进程将停止，未保存的内容可能丢失。")
                : confirm.choice ? t("断开连接后，可从左栏继续。结束会话会停止远端进程，未保存的内容可能丢失。")
                : confirm.persistent ? t("关闭本地标签，远端任务继续运行。") : t("终端现场不可恢复——重连会是全新现场（记录保留）。")}</div>
              <ul className="session-impact">
                <li>{t("将受影响的转发：")}{confirmImpact ? (confirmImpact.forwards > 0 ? t("{0} 条（随会话关闭）", confirmImpact.forwards) : t("无")) : t("状态未知（查询失败）")}</li>
                <li>{confirm.persistent ? t("此连接的文件传输和端口转发将停止。") : t("正在运行的任务/传输：状态未知——如有重要作业请先确认")}</li>
                {confirm.paneCount > 0 && (
                  <li>{t("面板中的 {0} 个 tmux 格子会一并关闭视图；tmux 会话仍在远端运行。", String(confirm.paneCount))}</li>
                )}
              </ul>
              {confirm.choice && <label className="remember-detach">
                <input type="checkbox" disabled={confirmBusy} ref={remember} data-testid="remember-detach" />
                {t("以后关闭持久标签时直接断开")}
              </label>}
              <div className="hk-actions">
                <button type="button" className="ghost" data-autofocus disabled={confirmBusy} onClick={() => setConfirm(null)}>{t("取消")}</button>
                {confirm.choice && <button type="button" className="danger" disabled={confirmBusy} data-testid="end-session"
                  onClick={()=>void confirmAction("end")}>{t("结束会话")}</button>}
                <button type="button" className={confirm.persistent && !confirm.terminate ? "primary" : "danger"}
                  disabled={confirmBusy} onClick={()=>void confirmAction(remember.current?.checked ? "remember" : undefined)}>
                  {confirmBusy ? t("关闭中…") : confirm.terminate ? t("终止远端任务") : confirm.persistent ? t("断开连接") : t("关闭会话")}
                </button>
              </div>
            </div>
          </div>
        )}
        {quitSummary && (
          <div className="confirm-mask">
            <div className="confirm-dialog" ref={quitConfirmRef} role="dialog" aria-modal="true" aria-labelledby="dlg-quit-title" onClick={(e) => e.stopPropagation()}>
              <div className="hk-title" id="dlg-quit-title">{t("退出 TinySSH？")}</div>
              <div>
                {t("活动会话 {0} 个", quitSummary.sessions.length)}
                {quitSummary.sessions.length > 0 && (
                  <>{t("（{0}）", quitSummary.sessions.map((s) => s.host_name).join(t("、")))}</>
                )}
                {t("，转发 {0} 条。", quitSummary.forwards)}
              </div>
              <div className="dim" style={{ marginTop: 6, fontSize: "calc(12px * var(--ui-font-scale))" }}>
                {quitSummary.sessions.some(s => s.persistent) && <div>{t("持久会话仅断开，远端任务继续运行。")}</div>}
                {quitSummary.sessions.some(s => !s.persistent) && <div>
                  {t("普通 SSH 和本地终端将关闭，任务可能结束。")}
                  {quitSummary.sessions.filter(s => !s.persistent).map(s => sessionLabels.get(s.id) || s.host_name).join(t("、"))}
                </div>}
                <div>{t("端口转发和文件传输将停止。进行中的传输有 {0} 项。", transferCount)}</div>
                {quitSummary.sessions.length > 0 && <div>
                  {autoRestore ? t("下次启动会自动恢复工作区。普通 SSH 和本机终端将新开 Shell。")
                    : t("下次启动可手动恢复工作区。可在「设置 → 终端」开启自动恢复。")}
                </div>}
              </div>
              <div className="hk-actions">
                <button className={quitSummary.sessions.some(s=>!s.persistent) || transferCount || quitSummary.forwards ? "danger" : "primary"} disabled={quitBusy} onClick={() => void confirmQuit()}>{quitBusy ? t("正在退出…") : t("退出 TinySSH")}</button>
                <button className="ghost" data-autofocus disabled={quitBusy} onClick={() => void cancelQuit()}>{t("取消")}</button>
              </div>
            </div>
          </div>
        )}
        {confirm?.kind === "deleteHost" && (
          <div className="confirm-mask" onClick={() => { if (!confirmBusy) setConfirm(null); }}>
            <div className="confirm-dialog" ref={delHostRef} role="dialog" aria-modal="true" aria-labelledby="dlg-delhost-title" onClick={(e) => e.stopPropagation()}>
              <div className="hk-title" id="dlg-delhost-title">{t("删除主机 {0}？", confirm.name)}</div>
              <div>{t("主机将从列表移除；已保存的凭据不会被删除（到「凭据」分类单独管理），已建立的会话不受影响。")}</div>
              <div className="hk-actions">
                <button className="danger" disabled={confirmBusy} onClick={()=>void confirmAction()}>{confirmBusy ? t("删除中…") : t("删除")}</button>
                <button className="ghost" data-autofocus disabled={confirmBusy} onClick={() => setConfirm(null)}>{t("取消")}</button>
              </div>
            </div>
          </div>
        )}
        {confirm?.kind === "deleteIdentity" && (
          <div className="confirm-mask" onClick={() => { if (!confirmBusy) setConfirm(null); }}>
            <div className="confirm-dialog" ref={delIdentRef} role="dialog" aria-modal="true" aria-labelledby="dlg-delident-title" onClick={(e) => e.stopPropagation()}>
              <div className="hk-title" id="dlg-delident-title">{t("删除凭据 {0}？", confirm.label)}</div>
              <div>{t("仍被主机引用的凭据会被拒绝并列出主机；已保存的凭据独立存在，删除前请确认没有主机依赖它。")}</div>
              <div className="hk-actions">
                <button className="danger" disabled={confirmBusy} onClick={()=>void confirmAction()}>{confirmBusy ? t("删除中…") : t("删除凭据")}</button>
                <button className="ghost" data-autofocus disabled={confirmBusy} onClick={() => setConfirm(null)}>{t("取消")}</button>
              </div>
            </div>
          </div>
        )}
    </>
  );
}
