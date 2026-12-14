import { useEffect, useRef, useState } from "react";
import { useDialogFocus, friendlyError } from "../app-data";
import { invoke } from "../adapter/bridge";
import type { RemoteSessionRef, SessionInfo } from "../adapter/wire";
import { IconRefresh, IconStop, IconTerminal } from "../icons";
import { t } from "../i18n";

export interface PersistentInstallCardProps {
  hostName: string;
  targetArch: string;
  version: string;
  sizeLabel: string;
  installed?: boolean;
  supported?: boolean;
  detail?: string | null;
  statusMessage?: string | null;
  bundleDir?: string;
  onBundleDirChange?: (dir: string) => void;
  onPickBundleDir?: () => void;
  busy?: boolean;
  onAuthorize: (name: string) => void;
  hostId: string;
  preferPersistent: boolean;
  setPreferred: (checked: boolean) => void;
  sessions: SessionInfo[];
  onAttach: (ref: RemoteSessionRef, local?: SessionInfo) => void;
  onTerminate: (local: SessionInfo, name: string) => void;
  onDecline: () => void;
}

/**
 * Explicit user-consent inline card for installing `tinyssh-sessiond` (TDD §6, v2.0 UX §3.1).
 * Never uploads remote binaries silently; declining leaves Direct/tmux SSH 100% intact.
 */
export function PersistentInstallCard({
  hostName,
  targetArch,
  version,
  sizeLabel,
  installed = false,
  supported = true,
  detail = null,
  statusMessage = null,
  bundleDir = "",
  onBundleDirChange,
  onPickBundleDir,
  busy = false,
  onAuthorize, hostId, preferPersistent, setPreferred, sessions, onAttach, onTerminate,
  onDecline,
}: PersistentInstallCardProps) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(true, ref);
  const [name, setName] = useState("");
  const [revision, setRevision] = useState(0);
  const [remote, setRemote] = useState<RemoteSessionRef[] | null>(null);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    if (!installed) return;
    let active = true;
    setRemote(null);
    setFailure("");
    invoke("list_remote_sessions", { hostId }).then(rows => {
      if (active) setRemote(rows);
    }).catch(e => { if (active) setFailure(friendlyError(e)); });
    return () => { active = false; };
  }, [installed, hostId, revision]);
  const [showOffline, setShowOffline] = useState(false);
  const canProceed = supported || installed || bundleDir.trim().length > 0;

  return (
    <div className="conn-timeline-overlay pi-overlay" data-testid="persistent-install-card">
      <div ref={ref} className="conn-timeline-card pi-card" role="dialog" aria-modal="true" aria-label={installed ? t("持久会话") : t("安装持久会话助手")}>
        <div className="conn-timeline-head">
          <span className="conn-timeline-host">{installed ? t("持久会话") : t("启用原生持久会话")}</span>
          <span className="dim mono">{hostName}</span>
        </div>
        {installed ? <>
          <div className="pi-directory-head">
            <span className="dim">{t("运行中")} · {targetArch}</span>
            <button className="ghost icon-btn" disabled={busy} title={t("刷新")} aria-label={t("刷新")}
              onClick={() => setRevision(n => n + 1)}><IconRefresh size={14} /></button>
          </div>
          <div className="pi-directory" data-testid="persistent-directory">
            {failure ? <div role="alert">{failure}</div> : !remote ? t("正在查询远端会话…") :
              !remote.length ? t("暂无运行中的持久会话") : remote.map(row => {
                const local = sessions.find(x => x.host_id === hostId && x.persistent?.[0] === row.session_id &&
                  x.persistent[1] === row.session_epoch);
                return <div className="pi-row" key={row.session_id + row.session_epoch}>
                  <IconTerminal size={16} />
                  <span className="pi-identity"><bdi>{row.name}</bdi>
                    <small className="mono dim">{row.cols} × {row.rows} · {row.session_id.slice(0, 8)}</small>
                  </span>
                  <button type="button" className="ghost" disabled={busy} data-testid="persistent-attach"
                    onClick={() => onAttach(row, local)}>{local ? t("切换到标签") : t("接回")}</button>
                  {local?.persistent_read_only ? <small>{t("只读")}</small> : local && <button className="ghost icon-btn pi-stop" title={t("终止远端任务")}
                    aria-label={t("终止远端任务")} disabled={busy} data-testid="persistent-terminate"
                    onClick={() => onTerminate(local, row.name)}><IconStop size={14} /></button>}
                </div>;
              })}
          </div>
        </> : <>
        <p className="pi-desc">
          {t("将在远端用户私有目录部署轻量助手 tinyssh-sessiond，断网或合盖后远端任务与 Claude Code / Codex 会话持续存活。")}
        </p>
        <dl className="pi-meta mono">
          <dt>{t("目标平台")}</dt>
          <dd>{targetArch}</dd>
          <dt>{t("版本与体积")}</dt>
          <dd>v{version} · {sizeLabel}</dd>
          <dt>{t("安装路径")}</dt>
          <dd>~/.tinyssh/sessiond/versions/{version}/</dd>
        </dl>
        {detail && !supported && (
          <div className="sc-trunc-note" data-testid="persistent-unsupported-note">
            {detail}
          </div>
        )}
        <ul className="pi-guarantees">
          <li>{t("无需 root 权限、不新增任何网络监听端口")}</li>
          <li>{t("不修改远端 ~/.bashrc / ~/.zshrc，拒绝后保持普通 SSH 零影响")}</li>
          <li>{t("发布产物经 Ed25519 签名清单与 SHA-256 校验后原子提交")}</li>
        </ul>
        {!installed && onBundleDirChange && (
          <div className="pi-offline">
            <button
              type="button"
              className="ghost pi-offline-toggle"
              disabled={busy}
              onClick={() => setShowOffline((v) => !v)}
            >
              {showOffline ? t("收起离线包选项") : t("内网主机？指定本地离线助手目录（可选）")}
            </button>
            {showOffline && (
              <div className="pi-offline-row">
                <input
                  type="text"
                  className="sc-filter-input mono"
                  data-testid="persistent-bundle-dir-input"
                  placeholder={t("含二进制、.manifest.json 与 .sig 的本地目录路径")}
                  value={bundleDir}
                  disabled={busy}
                  onChange={(e) => onBundleDirChange(e.target.value)}
                />
                {onPickBundleDir && (
                  <button
                    type="button"
                    className="ghost sc-pill-btn"
                    disabled={busy}
                    onClick={onPickBundleDir}
                  >
                    {t("选择目录")}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        </>}
        <label className="pi-create">
          {t("新建持久会话")}
          <input value={name} disabled={busy} placeholder={hostName} maxLength={64} data-testid="persistent-name"
            onChange={e => setName(e.currentTarget.value)} />
        </label>
        {installed && <label className="pi-default">
          <input type="checkbox" data-testid="persistent-default" disabled={busy} checked={preferPersistent}
            onChange={e => setPreferred(e.target.checked)} />
          {t("此主机默认使用持久会话")}
        </label>}
        {statusMessage && (
          <div className="pi-status mono" data-testid="persistent-install-status">
            {statusMessage}
          </div>
        )}
        <div className="pi-actions">
          <button type="button" className="ghost" disabled={busy} onClick={onDecline}>
            {installed ? t("关闭") : t("暂不安装（继续普通 SSH）")}
          </button>
          <button
            type="button"
            className="sc-send-btn"
            disabled={busy || !canProceed}
            onClick={() => onAuthorize(name.trim() || hostName)}
          >
            {busy
              ? (statusMessage || t("正在校验并启用…"))
              : installed
                ? t("立即启用持久会话")
                : t("授权安装并启用")}
          </button>
        </div>
      </div>
    </div>
  );
}
