import { temporary } from "../workspace/useSessionRetention";
// 确认对话框群（App.tsx 拆分③）：关闭会话、退出应用、删除主机、删除凭据四个对话框，
// 从 App.tsx 原样出仓——开合 state、各 dialogRef、useDialogFocus 焦点陷阱与
// confirmAction/confirmQuit 等动作全部留在宿主，本组件只收 props 呈现，零语义变更。
import { t } from "../i18n";
import type { SessionInfo } from "../adapter/wire";

// 危险动作确认 union（即 App.tsx 中 confirm state 的内联类型注解，宿主保留原注解）
export type ConfirmState =
  | { kind: "closeSession"; sid: string; hostName: string; paneCount: number; persistent?: boolean; onlyTemporary?: boolean; terminate?: [string, string] }
  | { kind: "deleteHost"; id: string; name: string }
  | { kind: "deleteIdentity"; id: string; label: string };

interface ConfirmDialogsProps {
  // 危险确认族（关闭会话 / 退出 / 删主机 / 删凭据）
  confirm: ConfirmState | null;
  setConfirm: (c: ConfirmState | null) => void;
  closeConfirmRef: { current: HTMLDivElement | null };
  confirmImpact: { forwards: number } | null;
  confirmAction: () => Promise<void>;
  /** 危险确认在途：按钮禁用并显示进行中文案，防双击重复执行/假失败 */
  confirmBusy: boolean;
  sessionLabels: ReadonlyMap<string,string>;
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
  quitSummary, sessionLabels, setQuitSummary, quitConfirmRef, confirmQuit, quitBusy, cancelQuit, delHostRef, delIdentRef,
}: ConfirmDialogsProps) {
  return (
    <>
        {confirm?.kind === "closeSession" && (
          <div className="confirm-mask" onClick={() => { if (!confirmBusy) setConfirm(null); }}>
            <div className="confirm-dialog" ref={closeConfirmRef} role="dialog" aria-modal="true" aria-labelledby="dlg-close-title" onClick={(e) => e.stopPropagation()}>
              {/* R23 §6.4/§342：入口统一命名「关闭会话」；影响行只说可查证的
                  （转发数），任务/传输状态未知时明确未知，不声称空闲 */}
              <div className="hk-title" id="dlg-close-title">{confirm.onlyTemporary ? t("关闭并结束「{0}」？", confirm.hostName) : confirm.terminate ? t("终止远端任务「{0}」？", confirm.hostName) : confirm.persistent ? t("分离「{0}」？", confirm.hostName) : t("关闭与 {0} 的会话？", confirm.hostName)}</div>
              <div>{confirm.terminate ? t("远端进程将停止，未保存的内容可能丢失。") : confirm.persistent ? t("关闭本地标签，远端任务继续运行。") : t("终端现场不可恢复——重连会是全新现场（记录保留）。")}</div>
              <ul className="session-impact">
                <li>{t("将受影响的转发：")}{confirmImpact ? (confirmImpact.forwards > 0 ? t("{0} 条（随会话关闭）", confirmImpact.forwards) : t("无")) : t("状态未知（查询失败）")}</li>
                <li>{t("正在运行的任务/传输：状态未知——如有重要作业请先确认")}</li>
                {confirm.paneCount > 0 && (
                  <li>{t("面板中的 {0} 个 tmux 格子会一并关闭视图；tmux 会话仍在远端运行。", String(confirm.paneCount))}</li>
                )}
              </ul>
              <div className="hk-actions">
                <button className={confirm.persistent && !confirm.terminate ? "primary" : "danger"} disabled={confirmBusy} onClick={confirmAction}>{confirmBusy ? t("关闭中…") : confirm.terminate ? t("终止远端任务") : confirm.persistent ? t("分离会话") : t("关闭会话")}</button>
                <button className="ghost" data-autofocus disabled={confirmBusy} onClick={() => setConfirm(null)}>{t("取消")}</button>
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
                {quitSummary.sessions.some(temporary) && <strong data-testid="quit-temporary">
                  {t("以下临时会话的远端任务将结束：{0}", quitSummary.sessions.filter(temporary).map(s=>[s.host_name, sessionLabels.get(s.id), s.persistent?.[0].slice(0,6)].filter(Boolean).join(" · ")).join(t("、")))}
                </strong>}
                {quitSummary.sessions.some(s => s.persistent) ? t("保持运行的任务可接回。普通连接、传输和转发将关闭。") : t("正在运行的命令与传输会被终止；传输处于提交中/结果待核实时不代表已全部取消。")}
                {!quitSummary.sessions.some(s => s.persistent) && t("会话不跨启动保留——下次启动可在欢迎页「重连上次会话」一键恢复届时仍打开的主机。")}
              </div>
              <div className="hk-actions">
                <button className="danger" disabled={quitBusy} onClick={() => void confirmQuit()}>{quitBusy ? t("正在退出…") : t("结束会话并退出")}</button>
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
                <button className="danger" disabled={confirmBusy} onClick={confirmAction}>{confirmBusy ? t("删除中…") : t("删除")}</button>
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
                <button className="danger" disabled={confirmBusy} onClick={confirmAction}>{confirmBusy ? t("删除中…") : t("删除凭据")}</button>
                <button className="ghost" data-autofocus disabled={confirmBusy} onClick={() => setConfirm(null)}>{t("取消")}</button>
              </div>
            </div>
          </div>
        )}
    </>
  );
}
