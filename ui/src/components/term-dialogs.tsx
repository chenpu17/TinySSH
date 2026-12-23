// 终端交互确认/安全门对话框群（从 App.tsx 拆出，零语义变更）：
// - RestoreMask（恢复上次现场全屏阻断层）
// - HostKeyDialog（TOFU 首连/指纹变更告警）
// - AuthPromptDialog（双因素键盘交互认证）
// - PasteConfirmDialog（危险粘贴/多行粘贴/重跑确认）
// - Osc52Dialog（远端 OSC 52 写剪贴板询问）
// - DropUploadDialog（拖入终端上传目标目录确认）

import type { RefObject } from "react";
import type { PasteHit, PendingAuthPrompt, PendingHostKey, SessionInfo } from "../adapter/wire";
import { isImeComposing, pathBasename } from "../app-data";
import { t } from "../i18n";

export type PasteConfirmState = {
  sid: string;
  hostName: string;
  text: string;
  risk: PasteHit[];
  multi: boolean;
  kind: "paste" | "rerun" | "wall";
  liveStart?: string;
  paneKey?: string;
};

export type Osc52AskItem = { sid: string; text: string; source?: string };
export type PendingDropState = { paths: string[]; sid: string };

export function RestoreMask({
  restoring,
  cancelRestore,
}: {
  restoring: { done: number; total: number } | null;
  cancelRestore: () => void;
}) {
  if (!restoring) return null;
  return (
    <div className="restore-mask" data-testid="restore-mask" role="alertdialog" aria-modal="true" aria-label={t("正在恢复上次现场")}>
      <div className="restore-dialog">
        <div className="restore-spin spin" aria-hidden="true" />
        <b className="restore-title">{t("正在恢复上次现场")}</b>
        <span className="restore-sub">{t("正在处理 {0}/{1}，恢复完成后才能继续操作", restoring.done, restoring.total)}</span>
        <button className="btn" data-testid="restore-cancel" onClick={cancelRestore}>{t("取消恢复")}</button>
      </div>
    </div>
  );
}

export function HostKeyDialog({
  hk,
  hkDlgRef,
  decideHostKey,
  restoring,
  cancelRestore,
}: {
  hk: PendingHostKey | undefined;
  hkDlgRef: RefObject<HTMLDivElement | null>;
  decideHostKey: (hk: PendingHostKey, accept: boolean) => void;
  restoring: boolean;
  cancelRestore: () => void;
}) {
  if (!hk) return null;
  return (
    <div className="hk-mask hk-top">
      <div className={"hk-dialog" + (hk.issue === "Changed" ? " hk-danger" : "")} ref={hkDlgRef}
        role="alertdialog" aria-modal="true" aria-label={hk.issue === "Changed" ? t("主机指纹已变更") : t("首次连接确认")}>
        {hk.issue === "Changed" ? (
          <>
            <div className="hk-title hk-warn">⚠ {t("主机指纹已变更")}</div>
            <div>
              {t("主机")} <b>{hk.host_name}</b>{t("（{0}:{1}）的指纹与此前信任的记录不一致。", hk.address, hk.port)}
              {t("可能是服务器重装/换钥，也可能是")}<b className="hk-warn">{t("中间人攻击")}</b>{t("。请通过其他可信渠道核实后再继续。")}
            </div>
            <div className="hk-fp mono">{t("原指纹")}　{hk.previous_fingerprint}</div>
            <div className="hk-fp mono">{t("新指纹")}　{hk.fingerprint}</div>
            <div className="hk-actions">
              <button className="danger" onClick={() => decideHostKey(hk, true)}>{t("我已核实，更新指纹并连接")}</button>
              <button className="ghost" data-autofocus onClick={() => decideHostKey(hk, false)}>{t("拒绝连接")}</button>
            </div>
          </>
        ) : (
          <>
            <div className="hk-title">{t("首次连接确认")}{hk.jump_note ? t("（{0}·跳板机）", hk.jump_note) : ""}</div>
            <div>
              {hk.jump_note
                ? <>{t("经跳板连接目标前，须先信任跳板主机")} <b>{hk.host_name}</b>{t("（{0}:{1}）。请核对指纹后决定是否信任：", hk.address, hk.port)}</>
                : <>{t("首次连接主机")} <b>{hk.host_name}</b>{t("（{0}:{1}）。请核对服务器指纹（可向管理员确认）后决定是否信任：", hk.address, hk.port)}</>}
            </div>
            <div className="hk-fp mono">{hk.fingerprint}</div>
            <div className="hk-actions">
              <button onClick={() => decideHostKey(hk, true)}>{t("信任并连接")}</button>
              <button className="ghost" data-autofocus onClick={() => decideHostKey(hk, false)}>{t("取消")}</button>
            </div>
          </>
        )}
        {restoring && <div className="hk-actions"><button className="ghost" data-testid="restore-gate-cancel" onClick={cancelRestore}>{t("取消整个恢复")}</button></div>}
      </div>
    </div>
  );
}

export function AuthPromptDialog({
  ap,
  authDlgRef,
  authAnswer,
  setAuthAnswer,
  answerAuthPrompt,
  restoring,
  cancelRestore,
}: {
  ap: PendingAuthPrompt | undefined;
  authDlgRef: RefObject<HTMLDivElement | null>;
  authAnswer: string;
  setAuthAnswer: (v: string) => void;
  answerAuthPrompt: (id: string, answer: string) => Promise<void>;
  restoring: boolean;
  cancelRestore: () => void;
}) {
  if (!ap) return null;
  return (
    <div className="hk-mask hk-top">
      <div className="hk-dialog" ref={authDlgRef} role="alertdialog" aria-modal="true" aria-label={t("服务器请求认证输入（双因素）")}>
        <div className="hk-title">{t("服务器请求认证输入（双因素）")}{ap.jump_note ? t("（{0}·跳板机）", ap.jump_note) : ""}</div>
        <div>
          {t("主机")} <b>{ap.host_name}</b> {t("要求完成额外交互认证")}{ap.jump_note ? t("（目标连接须经此跳板转发）") : ""}{t("。请输入服务器要求的验证信息：")}
        </div>
        <div className="dim mono" style={{ margin: "6px 0", fontSize: "calc(11px * var(--ui-font-scale))" }}>{ap.prompt || ap.name || "verification"}</div>
        <input
          type={ap.echo ? "text" : "password"}
          value={authAnswer}
          onChange={(e) => setAuthAnswer(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !(e.nativeEvent.isComposing || e.keyCode === 229) && authAnswer.trim()) void answerAuthPrompt(ap.id, authAnswer); }}
          placeholder={ap.echo ? t("输入验证码") : t("输入验证码（输入不回显）")}
          autoFocus
          style={{ width: "100%" }}
        />
        <div className="hk-actions">
          <button disabled={!authAnswer.trim()} onClick={() => void answerAuthPrompt(ap.id, authAnswer)}>{t("提交验证")}</button>
          <button className="ghost" onClick={() => void answerAuthPrompt(ap.id, "")}>{t("取消认证")}</button>
        </div>
        <div className="dim" style={{ marginTop: 6, fontSize: "calc(11px * var(--ui-font-scale))" }}>{t("取消将终止本次连接认证。密码本身已在连接时自动填入，无需重复输入。")}</div>
        {restoring && <div className="hk-actions"><button className="ghost" data-testid="restore-gate-cancel" onClick={cancelRestore}>{t("取消整个恢复")}</button></div>}
      </div>
    </div>
  );
}

export function PasteConfirmDialog({
  pasteConfirm,
  pasteConfirmRef,
  onConfirm,
  onCancel,
}: {
  pasteConfirm: PasteConfirmState | null;
  pasteConfirmRef: RefObject<HTMLDivElement | null>;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  if (!pasteConfirm) return null;
  return (
    <div className="confirm-mask" onClick={onCancel}>
      <div className="confirm-dialog paste-dialog" ref={pasteConfirmRef} role="dialog" aria-modal="true" aria-labelledby="dlg-paste-title" onClick={(e) => e.stopPropagation()}>
        <div className="hk-title" id="dlg-paste-title" data-testid="paste-dialog-title">
          {pasteConfirm.risk.length
            ? (pasteConfirm.kind === "rerun"
              ? t("⚠ 危险命令重跑到 {0}？", pasteConfirm.hostName)
              : t("⚠ 危险内容粘贴到 {0}？", pasteConfirm.hostName))
            : (pasteConfirm.kind === "rerun"
              ? t("重跑多行命令到 {0}？", pasteConfirm.hostName)
              : t("粘贴多行内容到 {0}？", pasteConfirm.hostName))}
        </div>
        {pasteConfirm.risk.length ? (
          <div>{pasteConfirm.kind === "rerun"
            ? t("重跑命令命中内置危险命令形态——确认后重新执行，取消则不发送任何字节。")
            : t("粘贴内容命中内置危险命令形态——确认后才会发送，取消则不发送任何字节。")}</div>
        ) : (
          <div>{pasteConfirm.liveStart ? t("多行内容将发送到运行中的程序。") : pasteConfirm.kind === "wall"
            ? t("tmux 墙按字面逐字送达（无 bracketed paste）——换行会被远端立即执行。请确认内容；取消则不发送任何字节。")
            : pasteConfirm.kind === "rerun"
              ? t("命令含多行——重跑会按行依次执行。请确认；取消则不发送任何字节。")
              : t("目标终端未开启 bracketed paste——换行会被远端立即执行。请确认内容；取消则不发送任何字节。")}</div>
        )}
        {!pasteConfirm.liveStart && pasteConfirm.risk.length > 0 && (
          <ul className="paste-risk" data-testid="paste-risk-list">
            {pasteConfirm.risk.map((h, i) => (
              <li key={i}><b>{h.reason}</b><span className="mono dim">{h.segment}</span></li>
            ))}
          </ul>
        )}
        <pre className="paste-preview mono">{pasteConfirm.liveStart ? t("交互输入已隐藏") : pasteConfirm.text.length > 2000
          ? pasteConfirm.text.slice(0, 2000) + t("\n……（预览截断，共 {0} 字符）", pasteConfirm.text.length)
          : pasteConfirm.text}</pre>
        <div className="hk-actions">
          <button className="danger" data-testid="paste-send" onClick={onConfirm}>{pasteConfirm.kind === "rerun"
            ? (pasteConfirm.risk.length ? t("仍然重跑") : t("重跑"))
            : (pasteConfirm.risk.length ? t("仍然发送") : t("发送"))}</button>
          <button className="ghost" data-autofocus onClick={onCancel}>{t("取消")}</button>
        </div>
      </div>
    </div>
  );
}

export function Osc52Dialog({
  osc52Ask,
  queueLength,
  osc52AskRef,
  sessions,
  onAllow,
  onAllowForever,
  onDeny,
}: {
  osc52Ask: Osc52AskItem | null;
  queueLength: number;
  osc52AskRef: RefObject<HTMLDivElement | null>;
  sessions: SessionInfo[];
  onAllow: () => void;
  onAllowForever: () => void;
  onDeny: () => void;
}) {
  if (!osc52Ask) return null;
  return (
    <div className="confirm-mask" onClick={onDeny}>
      <div className="confirm-dialog paste-dialog" ref={osc52AskRef} role="dialog" aria-modal="true" aria-labelledby="dlg-osc52-title" onClick={(e) => e.stopPropagation()}>
        <div className="hk-title" id="dlg-osc52-title" data-testid="osc52-dialog">
          {t("远端请求写入剪贴板 ·")} {sessions.find((s) => s.id === osc52Ask.sid)?.host_name ?? t("该会话")}{osc52Ask.source ? ` · tmux:${osc52Ask.source}` : ""}
          {queueLength > 1 && (
            <span className="dim" style={{ marginLeft: 8 }}>{t("（另有 {0} 个请求排队）", queueLength - 1)}</span>
          )}
        </div>
        <div>{t("远端程序通过 OSC 52 转义序列请求改写你本机的剪贴板——允许后现有内容会被覆盖，拒绝则不写入任何字节。「始终允许」本次照写且此后不再询问（设置→终端 可改回）。读取类请求（查询）一律拒绝，不经此卡。")}</div>
        <pre className="paste-preview mono" data-testid="osc52-preview">{osc52Ask.text.length > 400
          ? osc52Ask.text.slice(0, 400) + t("……（预览截断，共 {0} 字符）", osc52Ask.text.length)
          : osc52Ask.text}</pre>
        <div className="hk-actions">
          <button className="danger" data-testid="osc52-allow" onClick={onAllow}>{t("允许写入")}</button>
          <button className="ghost" data-testid="osc52-allow-forever" onClick={onAllowForever}>{t("始终允许")}</button>
          <button className="ghost" data-autofocus data-testid="osc52-deny" onClick={onDeny}>{t("拒绝")}</button>
        </div>
      </div>
    </div>
  );
}

export function DropUploadDialog({
  pendingDrop,
  dropCardRef,
  hostName,
  pendingDropDir,
  setPendingDropDir,
  hasTrustedCwd,
  pendingDropErr,
  busy = false,
  onConfirm,
  onCancel,
}: {
  pendingDrop: PendingDropState | null;
  dropCardRef: RefObject<HTMLDivElement | null>;
  hostName: string;
  pendingDropDir: string;
  setPendingDropDir: (v: string) => void;
  hasTrustedCwd: boolean;
  pendingDropErr: string | null;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  if (!pendingDrop) return null;
  return (
    <div className="confirm-mask" onClick={onCancel}>
      <div className="confirm-dialog" ref={dropCardRef} role="dialog" aria-modal="true" aria-labelledby="dlg-drop-title"
        onKeyDown={(e) => { if (e.key === "Escape") onCancel(); }}
        onClick={(e) => e.stopPropagation()}>
        <div className="hk-title" id="dlg-drop-title">
          {t("上传到")} {hostName}{t("：")}
        </div>
        <div className="row" style={{ gap: 6 }}>
          <input
            className="mono" data-testid="drop-dir-input" data-autofocus
            style={{ flex: 1 }} aria-label={t("远端目标目录")}
            placeholder={pendingDropDir ? "" : t("远端目录（绝对路径，必填）")}
            value={pendingDropDir}
            disabled={busy}
            onChange={(e) => setPendingDropDir(e.target.value)}
            onKeyDown={(e) => { if (isImeComposing(e)) return; if (e.key === "Enter" && pendingDropDir.trim() && !busy) onConfirm(); }}
          />
        </div>
        <div className="dim" style={{ marginTop: 6, fontSize: "calc(12px * var(--ui-font-scale))" }} data-testid="drop-files-line">
          {t("{0} 个文件：", pendingDrop.paths.length)}{pendingDrop.paths.slice(0, 3).map((p) => pathBasename(p)).join(t("、"))}
          {pendingDrop.paths.length > 3 ? t(" 等 {0} 个", pendingDrop.paths.length) : ""}
        </div>
        {!hasTrustedCwd && (
          <div className="dim" style={{ marginTop: 4, fontSize: "calc(12px * var(--ui-font-scale))" }} data-testid="drop-no-cwd-hint">
            {t("该会话无可信工作目录（shell 集成未上报 cwd）——请填写远端目录。")}
          </div>
        )}
        {pendingDropErr && (
          <div className="err" style={{ marginTop: 4, fontSize: "calc(12px * var(--ui-font-scale))" }} data-testid="drop-err">{pendingDropErr}</div>
        )}
        <div className="hk-actions">
          <button className="ghost" disabled={busy} onClick={onCancel}>{t("取消")}</button>
          <button data-testid="drop-confirm" disabled={busy || !pendingDropDir.trim()} onClick={onConfirm}>
            {busy ? t("校验中…") : t("上传到此处")}
          </button>
        </div>
      </div>
    </div>
  );
}
